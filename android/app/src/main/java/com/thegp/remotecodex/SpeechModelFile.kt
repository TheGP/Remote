package com.thegp.remotecodex

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** Downloads the voice model once and keeps it on the phone. An interrupted download continues where it stopped. */
internal class SpeechModelFile(context: Context) {
    val location = File(context.noBackupFilesDir, "speech/" + source.substringAfterLast('/'))
    private val part = File(location.path + ".part")
    @Volatile var cancelled = false

    val isReady get() = location.isFile

    fun download(onProgress: (Double) -> Unit) {
        if (!location.parentFile!!.isDirectory && !location.parentFile!!.mkdirs()) throw IOException("There is no room for it.")
        if (part.length() > bytes) part.delete()
        if (part.length() < bytes) receive(onProgress)
        if (cancelled) return
        if (checksum(part) != sha256) {
            part.delete()
            throw IOException("It did not arrive complete. Try again.")
        }
        if (!part.renameTo(location)) throw IOException("It could not be saved.")
    }

    private fun receive(onProgress: (Double) -> Unit) {
        val connection = URL(source).openConnection() as HttpURLConnection
        connection.connectTimeout = 20_000
        connection.readTimeout = 20_000
        if (part.length() > 0) connection.setRequestProperty("Range", "bytes=${part.length()}-")
        try {
            val code = connection.responseCode
            if (code != HttpURLConnection.HTTP_OK && code != HttpURLConnection.HTTP_PARTIAL) throw IOException("The server answered $code.")
            FileOutputStream(part, code == HttpURLConnection.HTTP_PARTIAL).use { output ->
                val buffer = ByteArray(1 shl 16)
                var total = part.length()
                var shown = -1L
                connection.inputStream.use { input ->
                    while (!cancelled) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        total += read
                        val percent = total * 100 / bytes
                        if (percent != shown) onProgress(total.toDouble() / bytes)
                        shown = percent
                    }
                }
            }
        } finally { connection.disconnect() }
    }

    companion object {
        // Cohere Transcribe 2 Nano (Apache-2.0), converted for transcribe.cpp. Keep in step with SpeechModelFile.swift.
        const val source = "https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11/cohere-transcribe-2.0-nano-Q4_K_M.gguf"
        const val bytes = 334_728_224L
        private const val sha256 = "96685bb54510d43e6cd7c729d02931a232466721cc4de3cec5d5d4f3438bcf81"

        private fun checksum(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(1 shl 16)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    digest.update(buffer, 0, read)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
    }
}
