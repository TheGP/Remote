package com.thegp.remotecodex

/** Finds where a long recording can be cut without splitting a word. Keep in step with SpeechPause in Microphone.swift. */
internal object SpeechPause {
    private const val frame = Microphone.sampleRate / 10
    private const val settledAfter = 120
    private const val longest = 250
    private const val edge = 20

    /** The number of samples up to a pause, or null while the recording is short or the person keeps talking. */
    fun cut(samples: FloatArray): Int? {
        val frames = samples.size / frame
        if (frames < settledAfter) return null
        val power = FloatArray(frames) { index ->
            var sum = 0f
            for (at in index * frame until (index + 1) * frame) sum += samples[at] * samples[at]
            sum
        }
        // A pause is 0.3 seconds that are much quieter than the rest. The newest words may still change.
        val quietest = (edge until frames - edge).minBy { power[it - 1] + power[it] + power[it + 1] }
        val quiet = (power[quietest - 1] + power[quietest] + power[quietest + 1]) / 3
        if (quiet >= power.average() * 0.03 && frames < longest) return null
        return quietest * frame + frame / 2
    }
}
