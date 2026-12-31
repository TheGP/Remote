package com.thegp.remotecodex

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Turns speech into text for the chat page's microphone button. Everything runs on this phone.
 * It belongs to the app, because turning the phone replaces the page before the text is written. Use it on the main thread.
 */
internal class Dictation private constructor(context: Context) {
    private enum class Phase { Unsupported, Missing, Downloading, Ready, Listening, Working }

    /** Receives the new status for the page. */
    var onChange: ((JSONObject) -> Unit)? = null
    val listening get() = phase == Phase.Listening
    private val main = Handler(Looper.getMainLooper())
    private val file = SpeechModelFile(context)
    private val model = SpeechModel(file.location)
    private val microphone = Microphone()
    private val network = Executors.newSingleThreadExecutor()
    private val writer = Executors.newSingleThreadExecutor()
    private var progress = 0.0
    /** What the page shows while the person talks. The final text replaces it. */
    private var live = ""
    @Volatile private var following = false
    /** Kept until the page has placed the text, so reloading the page does not lose it. */
    private var result: JSONObject? = null
    private var resultCount = 0
    private var phase = when {
        !SpeechModel.supported -> Phase.Unsupported
        file.isReady -> Phase.Ready
        else -> Phase.Missing
    }

    /** [askPermission] calls back with whether the app may use the microphone. */
    fun act(action: String, askPermission: ((Boolean) -> Unit) -> Unit) {
        when {
            action == "download" && phase == Phase.Missing -> download()
            action == "cancel" && phase == Phase.Downloading -> file.cancelled = true
            action == "start" && phase == Phase.Ready && result == null -> askPermission { allowed -> start(allowed) }
            action == "stop" -> stop()
            action == "discard" && phase == Phase.Listening -> {
                following = false
                microphone.stop()
                writer.execute { model.unload() }
                change(Phase.Ready)
            }
            action == "placed" -> { result = null; live = "" }
        }
    }

    fun status(error: String? = null): JSONObject = JSONObject()
        .put("phase", phase.name.lowercase()).put("bytes", SpeechModelFile.bytes).put("progress", progress)
        .putOpt("live", live.ifEmpty { null }).putOpt("error", error).putOpt("result", result)

    fun stop() {
        if (phase != Phase.Listening) return
        following = false
        val speech = microphone.stop()
        change(Phase.Working)
        writer.execute {
            val text = runCatching { model.text(speech) }
            model.unload()
            main.post {
                text.onSuccess {
                    if (it.isNotEmpty()) result = JSONObject().put("id", ++resultCount).put("text", it)
                    change(Phase.Ready, if (it.isEmpty()) "No speech was heard." else null)
                }.onFailure { change(Phase.Ready, "Could not turn your speech into text: ${it.message}") }
            }
        }
    }

    private fun start(allowed: Boolean) {
        if (phase != Phase.Ready) return
        if (!allowed) { change(Phase.Ready, "Allow the microphone for Remote in Settings to dictate."); return }
        try { microphone.start(longestSeconds = 600) { main.post { stop() } } }
        catch (failure: Exception) { change(Phase.Ready, "The microphone could not be started: ${failure.message}"); return }
        live = ""
        following = true
        change(Phase.Listening)
        // A failure ends this quietly, because it shows up again when the final text is written.
        writer.execute { runCatching { follow() } }
    }

    /** Writes along while the person talks, about once a second. The part before a pause is done, so long dictation stays fast. */
    private fun follow() {
        var done = ""
        var start = 0
        var count = 0
        model.load()
        while (following) {
            val began = System.nanoTime()
            val samples = microphone.recorded(start)
            if (samples.size - count >= Microphone.sampleRate / 2) {
                val cut = SpeechPause.cut(samples)
                val text = model.text(if (cut == null) samples else samples.copyOf(cut))
                val all = listOf(done, text).filter { it.isNotEmpty() }.joinToString(" ")
                if (cut != null) {
                    done = all
                    start += cut
                    count = 0
                    continue
                }
                count = samples.size
                main.post {
                    if (following && phase == Phase.Listening && all != live) {
                        live = all
                        change(Phase.Listening)
                    }
                }
            }
            // A slow phone gets as much rest as work, so it does not run hot. Stopping does not have to wait for it.
            val worked = (System.nanoTime() - began) / 1_000_000
            val until = System.nanoTime() + maxOf(1000 - worked, worked) * 1_000_000
            while (following && System.nanoTime() < until) Thread.sleep(20)
        }
    }

    private fun download() {
        file.cancelled = false
        progress = 0.0
        change(Phase.Downloading)
        network.execute {
            val end = runCatching { file.download { main.post { if (phase == Phase.Downloading) { progress = it; change(phase) } } } }
            main.post {
                change(if (file.isReady) Phase.Ready else Phase.Missing,
                    end.exceptionOrNull()?.let { "The voice model could not be downloaded: ${it.message}" })
            }
        }
    }

    private fun change(next: Phase, error: String? = null) {
        phase = next
        onChange?.invoke(status(error))
    }

    companion object {
        private var shared: Dictation? = null
        fun of(context: Context) = shared ?: Dictation(context.applicationContext).also { shared = it }
    }
}
