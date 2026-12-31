package com.thegp.remotecodex

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlin.concurrent.thread

/** Records speech as 16 kHz mono, the format the voice model reads. The caller holds the microphone permission. */
internal class Microphone {
    private val parts = ArrayList<FloatArray>()
    @Volatile private var recording = false
    private var worker: Thread? = null

    /** Ends by itself after [longestSeconds] or when the phone takes the microphone away, and then calls [onEnded]. */
    @SuppressLint("MissingPermission")
    fun start(longestSeconds: Int, onEnded: () -> Unit) {
        val smallest = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT)
        val recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, sampleRate, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_FLOAT, maxOf(smallest, sampleRate * 4))
        try {
            check(recorder.state == AudioRecord.STATE_INITIALIZED) { "The microphone is not available." }
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "Another app is using the microphone." }
        } catch (failure: Exception) {
            recorder.release()
            throw failure
        }
        parts.clear()
        recording = true
        worker = thread(name = "microphone") {
            val buffer = FloatArray(sampleRate / 10)
            var left = longestSeconds * sampleRate
            while (recording && left > 0) {
                val read = recorder.read(buffer, 0, buffer.size, AudioRecord.READ_BLOCKING)
                if (read <= 0) break
                synchronized(parts) { parts += buffer.copyOf(read) }
                left -= read
            }
            recorder.stop()
            recorder.release()
            if (recording) onEnded()
        }
    }

    /** Ends the recording and returns everything that was said. */
    fun stop(): FloatArray {
        recording = false
        worker?.join()
        worker = null
        return recorded(0).also { parts.clear() }
    }

    /** What was recorded after the first [start] samples. Safe on any thread. */
    fun recorded(start: Int): FloatArray = synchronized(parts) {
        val speech = FloatArray(maxOf(0, parts.sumOf { it.size } - start))
        var at = -start
        for (part in parts) {
            val skipped = maxOf(0, -at)
            if (skipped < part.size) part.copyInto(speech, at + skipped, skipped)
            at += part.size
        }
        speech
    }

    companion object { const val sampleRate = 16_000 }
}
