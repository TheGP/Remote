package com.thegp.remotecodex

import java.io.File

/** Runs the voice model on this phone with transcribe.cpp. Calls block and belong on one background thread. */
internal class SpeechModel(private val file: File) {
    private var handle = 0L

    fun load() {
        if (handle == 0L) handle = open(file.path)
    }

    fun unload() {
        if (handle != 0L) close(handle)
        handle = 0
    }

    /** Writes down 16 kHz mono speech, leaving out fillers such as "um". */
    fun text(samples: FloatArray): String {
        // The model refuses clips too short to hold a word.
        if (samples.size < 1600) return ""
        load()
        return write(handle, samples).decodeToString().trim()
    }

    companion object {
        /** The model needs a 64-bit ARM phone. */
        val supported = runCatching { System.loadLibrary("speech") }.isSuccess

        @JvmStatic private external fun open(file: String): Long
        @JvmStatic private external fun write(handle: Long, samples: FloatArray): ByteArray
        @JvmStatic private external fun close(handle: Long)
    }
}
