package com.thegp.remotecodex

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.text.InputType
import android.util.Base64
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection
import kotlin.math.roundToInt

private const val documentRequest = 2
private const val routerKey = "openrouter-key"

internal class MobileTools(private val activity: Activity) {
    private val storage = activity.getSharedPreferences("private-settings", Activity.MODE_PRIVATE)
    private val secrets = PairingKey(activity, "remote-openrouter")
    private val worker = Executors.newFixedThreadPool(2)
    private val routerCalls = ConcurrentHashMap<Long, () -> Unit>()
    private var document: ((Uri?) -> Unit)? = null
    val picking get() = document != null
    val configured get() = storage.contains(routerKey)

    fun cancelRouter(id: Long) { routerCalls.remove(id)?.invoke() }

    fun close() {
        routerCalls.keys.forEach { cancelRouter(it) }
        worker.shutdownNow()
    }

    fun configure(done: (Boolean) -> Unit) {
        val input = EditText(activity).apply {
            hint = if (configured) "Replace saved API key" else "OpenRouter API key"
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            isSaveEnabled = false
        }
        val dialog = AlertDialog.Builder(activity).setTitle("OpenRouter")
            .setMessage("Titles send the first 4,000 characters of unnamed conversations to OpenRouter. Workflow checks send your rules and the agent’s reply. Charges may apply. The key stays encrypted on this phone.")
            .setView(input).setNegativeButton("Cancel", null).setPositiveButton("Save", null)
        if (configured) dialog.setNeutralButton("Remove key") { _, _ -> storage.edit().remove(routerKey).apply() }
        val shown = dialog.show()
        shown.setOnDismissListener { input.text.clear(); done(configured) }
        shown.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val key = input.text.toString().trim()
            if (key.isEmpty() || key.length > 1024 || key.any { it !in '!'..'~' }) {
                input.error = "Enter an API key without spaces."
            } else {
                runCatching { storage.edit().putString(routerKey, secrets.seal(key.toByteArray())).apply() }
                    .onSuccess { shown.dismiss() }.onFailure { input.error = "Could not protect this key with Android Keystore." }
            }
        }
    }

    private fun readLimited(input: InputStream, limit: Int): String = input.use {
        val bytes = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val count = it.read(buffer)
            if (count < 0) break
            require(bytes.size() + count <= limit) { "File or response too large." }
            bytes.write(buffer, 0, count)
        }
        bytes.toString("UTF-8")
    }

    private fun router(id: Long, body: String): JSONObject {
        val saved = storage.getString(routerKey, null) ?: error("Add an OpenRouter key in Settings.")
        val payload = JSONObject(body)
        require(payload.getInt("max_tokens") in 1..64 && body.length <= 256000)
        val http = URL("https://openrouter.ai/api/v1/chat/completions").openConnection() as HttpsURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 8000
            http.readTimeout = 20000
            http.requestMethod = "POST"
            http.doOutput = true
            http.setRequestProperty("Content-Type", "application/json")
            val key = secrets.unseal(saved)
            try { http.setRequestProperty("Authorization", "Bearer " + String(key, Charsets.UTF_8)) }
            finally { key.fill(0) }
            if (routerCalls.replace(id) { Thread { http.disconnect() }.start() } == null) return JSONObject()
            http.outputStream.use { it.write(body.toByteArray()) }
            val status = http.responseCode
            val response = JSONObject().put("status", status)
            if (status in 200..299) response.put("data", JSONObject(readLimited(http.inputStream, 512 * 1024)))
            return response
        } finally { http.disconnect() }
    }

    private fun image(uri: Uri): JSONObject {
        val source = ImageDecoder.createSource(activity.contentResolver, uri)
        var bitmap = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            val longest = maxOf(info.size.width, info.size.height)
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            if (longest > 2048) decoder.setTargetSize(maxOf(1, (info.size.width * 2048.0 / longest).roundToInt()),
                maxOf(1, (info.size.height * 2048.0 / longest).roundToInt()))
        }
        try {
            val data = ByteArrayOutputStream()
            while (true) {
                data.reset()
                check(bitmap.compress(Bitmap.CompressFormat.JPEG, 85, data))
                if (data.size() <= 300 * 1024) break
                val smaller = Bitmap.createScaledBitmap(bitmap, maxOf(1, bitmap.width * 3 / 4), maxOf(1, bitmap.height * 3 / 4), true)
                bitmap.recycle()
                bitmap = smaller
            }
            return JSONObject().put("name", "Photo.jpg").put("size", data.size())
                .put("url", "data:image/jpeg;base64," + Base64.encodeToString(data.toByteArray(), Base64.NO_WRAP))
        } finally { bitmap.recycle() }
    }

    fun handle(id: Long, method: String, params: JSONObject, done: (Any, String?) -> Unit) {
        fun runTask(task: () -> Any) {
            worker.execute {
                try { done(task(), null) }
                catch (_: Exception) {
                    done(JSONObject.NULL, when (method) {
                        "app/router" -> "OpenRouter request failed. Check your key and connection."
                        "app/image" -> "Cannot read this image. Choose another photo."
                        else -> "Cannot read or write shortcuts. Choose a JSON file up to 2 MiB."
                    })
                }
            }
        }
        if (method == "app/router") {
            routerCalls[id] = {}
            runTask {
                try { router(id, params.getString("body")) }
                finally { routerCalls.remove(id) }
            }
            return
        }
        if (picking) { done(JSONObject.NULL, "Finish choosing a file first."); return }
        val export = method == "app/export"
        val picker = Intent(if (export) Intent.ACTION_CREATE_DOCUMENT else Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE).setType(if (method == "app/image") "image/*" else "application/json")
        if (export) picker.putExtra(Intent.EXTRA_TITLE, "remote-shortcuts.json")
        document = { uri ->
            if (uri == null) done(JSONObject.NULL, null)
            else runTask {
                require(uri.scheme == "content")
                when (method) {
                    "app/image" -> image(uri)
                    "app/export" -> {
                        activity.contentResolver.openOutputStream(uri, "wt")!!.use { it.write(params.getString("text").toByteArray()) }
                        true
                    }
                    else -> readLimited(activity.contentResolver.openInputStream(uri)!!, 2 * 1024 * 1024)
                }
            }
        }
        try {
            @Suppress("DEPRECATION")
            activity.startActivityForResult(picker, documentRequest)
        } catch (_: Exception) { document = null; done(JSONObject.NULL, "File picker unavailable.") }
    }

    fun result(request: Int, uri: Uri?) {
        if (request != documentRequest) return
        val callback = document
        document = null
        callback?.invoke(uri)
    }
}
