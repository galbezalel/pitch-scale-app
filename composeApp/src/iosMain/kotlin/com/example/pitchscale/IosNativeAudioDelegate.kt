package com.example.pitchscale

/**
 * Implemented in Swift by IosNativeSoundTouchEngine, running the exact same shared C++ SoundTouch
 * library (native/soundtouch) on a dedicated real-time CoreAudio AVAudioEngine render thread.
 */
interface IosNativeAudioDelegate {
    fun start(semitones: Double)
    fun stop()
    fun setSemitones(semitones: Double)
    fun resetTimeline()
    fun enqueueM4aSegment(
        startSec: Double,
        durationSec: Double,
        expectedTotalSec: Double,
        prependedSec: Double,
        overlapSec: Double,
        base64M4a: String
    )
    fun updateClock(currentTime: Double, isPaused: Boolean, playbackRate: Double)
}
