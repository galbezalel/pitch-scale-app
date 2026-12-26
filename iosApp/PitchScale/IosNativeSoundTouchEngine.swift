import Foundation
import AVFoundation
import QuartzCore
import ComposeApp

/// Thin Swift CoreAudio host + background M4A decoder.
/// 100% of real-time sample reading, FIFO buffering, and SoundTouch WSOLA DSP runs inside
/// `-O3` compiled C++ (`ios_timeline_player.cpp`) with non-blocking `try_lock()` so Swift Debug
/// overhead / ARC never runs on the CoreAudio hardware render thread.
final class IosNativeSoundTouchEngine: NSObject, IosNativeAudioDelegate {

    static let shared = IosNativeSoundTouchEngine()

    private let engineSampleRate: Double = 44100.0
    private let decodeQueue = DispatchQueue(label: "com.galbezalel.pitchscale.m4adecode", qos: .userInitiated)
    private var timelineGenLock = os_unfair_lock_s()
    private var timelineGeneration: UInt64 = 0

    private var audioEngine: AVAudioEngine?
    private var sourceNode: AVAudioSourceNode?

    override private init() {
        super.init()
        ios_st_init(UInt32(engineSampleRate))
    }

    // MARK: - IosNativeAudioDelegate

    func start(semitones: Double) {
        ensureAudioEngineStarted()
        ios_st_set_semitones(Float(semitones))
        ios_st_set_enabled(1)
    }

    func stop() {
        ios_st_set_enabled(0)
    }

    func setSemitones(semitones: Double) {
        ios_st_set_semitones(Float(semitones))
    }

    func resetTimeline() {
        os_unfair_lock_lock(&timelineGenLock)
        timelineGeneration &+= 1
        os_unfair_lock_unlock(&timelineGenLock)
        ios_st_reset_timeline()
    }

    func updateClock(currentTime: Double, isPaused: Bool, playbackRate: Double) {
        ios_st_update_clock(
            currentTime,
            CACurrentMediaTime(),
            isPaused ? 1 : 0,
            playbackRate
        )
    }

    func enqueueM4aSegment(
        startSec: Double,
        durationSec: Double,
        expectedTotalSec: Double,
        prependedSec: Double,
        overlapSec: Double,
        base64M4a: String
    ) {
        os_unfair_lock_lock(&timelineGenLock)
        let genAtEnqueue = timelineGeneration
        os_unfair_lock_unlock(&timelineGenLock)

        decodeQueue.async { [weak self] in
            guard let self = self else { return }
            guard let data = Data(base64Encoded: base64M4a, options: .ignoreUnknownCharacters),
                  !data.isEmpty else { return }

            let tmpURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("ps_\(UUID().uuidString).m4a")
            do {
                try data.write(to: tmpURL, options: .atomic)
                defer { try? FileManager.default.removeItem(at: tmpURL) }

                let file = try AVAudioFile(forReading: tmpURL)
                let srcFormat = file.processingFormat
                let totalFrames = AVAudioFrameCount(file.length)
                guard totalFrames > 0 else { return }

                guard let pcmBuf = AVAudioPCMBuffer(pcmFormat: srcFormat, frameCapacity: totalFrames) else { return }
                try file.read(into: pcmBuf)
                let nFrames = Int(pcmBuf.frameLength)
                guard nFrames > 0, let chData = pcmBuf.floatChannelData else { return }

                let sr = srcFormat.sampleRate
                let chCount = Int(srcFormat.channelCount)
                let leftPtr = chData[0]
                let rightPtr = chCount > 1 ? chData[1] : chData[0]

                let decodedDurSec = Double(nFrames) / sr
                // AVAudioFile automatically strips 2112 leading priming frames from standalone AAC M4As.
                // Since JS prepends 3 AAC frames (3072 samples > 2112), all `durationSec` samples of `seg`
                // remain 100% intact at the tail of `pcmBuf`, starting at exact offset `decodedDurSec - durationSec`!
                let bufferAtStartSec = max(0.0, decodedDurSec - durationSec)
                let usableDur = max(0.0, decodedDurSec - bufferAtStartSec)
                let endSec = startSec + min(durationSec + 0.005, usableDur)
                let validOverlapSec = overlapSec > 0.0 ? min(overlapSec, bufferAtStartSec) : 0.0
                guard endSec > startSec else { return }

                os_unfair_lock_lock(&self.timelineGenLock)
                let stillValid = (self.timelineGeneration == genAtEnqueue)
                os_unfair_lock_unlock(&self.timelineGenLock)

                if stillValid {
                    ios_st_push_segment(
                        startSec,
                        endSec,
                        bufferAtStartSec,
                        validOverlapSec,
                        sr,
                        leftPtr,
                        rightPtr,
                        UInt32(nFrames)
                    )
                }
            } catch {
                try? FileManager.default.removeItem(at: tmpURL)
            }
        }
    }

    // MARK: - CoreAudio Engine

    private func ensureAudioEngineStarted() {
        if let eng = audioEngine, eng.isRunning { return }

        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        // Use a comfortable ~23ms hardware IO buffer duration for ultra-stable background/UI playback
        try? session.setPreferredIOBufferDuration(0.023)
        try? session.setActive(true)

        if audioEngine == nil {
            let eng = AVAudioEngine()
            guard let format = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: engineSampleRate,
                channels: 2,
                interleaved: false
            ) else { return }

            let node = AVAudioSourceNode(format: format) { _, _, frameCount, audioBufferList -> OSStatus in
                let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
                if abl.count >= 2,
                   let outL = abl[0].mData?.assumingMemoryBound(to: Float.self),
                   let outR = abl[1].mData?.assumingMemoryBound(to: Float.self) {
                    ios_st_render(outL, outR, UInt32(frameCount), CACurrentMediaTime())
                }
                return noErr
            }

            eng.attach(node)
            eng.connect(node, to: eng.mainMixerNode, format: format)
            self.sourceNode = node
            self.audioEngine = eng
        }

        try? audioEngine?.start()
    }
}
