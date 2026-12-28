import Foundation
import AVFoundation
import QuartzCore
import UIKit
import WebKit
import ComposeApp

/// Thin Swift CoreAudio host + background M4A decoder.
/// 100% of real-time sample reading, FIFO buffering, and SoundTouch WSOLA DSP runs inside
/// `-O3` compiled C++ (`ios_timeline_player.cpp`) with non-blocking `try_lock()` so Swift Debug
/// overhead / ARC never runs on the CoreAudio hardware render thread.
///
/// For captured streams the web player plays a silent copy, so this engine is the only audible
/// output: it runs whenever media is playing, and "engine off" simply means 0 semitones.
final class IosNativeSoundTouchEngine: NSObject, IosNativeAudioDelegate {

    static let shared = IosNativeSoundTouchEngine()

    private let engineSampleRate: Double = 44100.0
    private let decodeQueue = DispatchQueue(label: "com.galbezalel.pitchscale.m4adecode", qos: .userInitiated)
    private var timelineGenLock = os_unfair_lock_s()
    private var timelineGeneration: UInt64 = 0

    private var audioEngine: AVAudioEngine?
    private var sourceNode: AVAudioSourceNode?
    private var renderFormat: AVAudioFormat?

    private var pitchActive = false
    private var requestedSemitones: Double = 0
    private var lastStartAttempt: CFTimeInterval = 0

    private weak var cachedWebView: WKWebView?
    private var isMediaPlaying = false
    private var wasPlayingBeforeBackground = false
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid
    private var bgHeartbeatTimer: DispatchSourceTimer?
    private var lastActivePlaybackWallTime: CFTimeInterval = CACurrentMediaTime()

    override private init() {
        super.init()
        ios_st_init(UInt32(engineSampleRate))
        ios_st_set_semitones(0)
        ios_st_set_enabled(1)
        configureSession()
        installObservers()
    }

    // MARK: - IosNativeAudioDelegate

    func start(semitones: Double) {
        pitchActive = true
        requestedSemitones = semitones
        ios_st_set_semitones(Float(semitones))
        ensureAudioEngineStarted(force: true)
    }

    func stop() {
        pitchActive = false
        ios_st_set_semitones(0)
    }

    func setSemitones(semitones: Double) {
        requestedSemitones = semitones
        if pitchActive {
            ios_st_set_semitones(Float(semitones))
        }
    }

    func resetTimeline() {
        os_unfair_lock_lock(&timelineGenLock)
        timelineGeneration &+= 1
        os_unfair_lock_unlock(&timelineGenLock)
        ios_st_reset_timeline()
    }

    func updateClock(currentTime: Double, isPaused: Bool, playbackRate: Double) {
        isMediaPlaying = !isPaused
        if !isPaused {
            lastActivePlaybackWallTime = CACurrentMediaTime()
        }
        ios_st_update_clock(
            currentTime,
            CACurrentMediaTime(),
            isPaused ? 1 : 0,
            playbackRate
        )
        // Watchdog: playback is happening, make sure CoreAudio (and background WebContent lease) is running
        if !isPaused {
            ensureAudioEngineStarted(force: false)
            if UIApplication.shared.applicationState != .active && bgHeartbeatTimer == nil {
                startBackgroundHeartbeat()
            }
        }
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

    private func configureSession() {
        let session = AVAudioSession.sharedInstance()
        if session.category != .playback || !session.categoryOptions.contains(.mixWithOthers) {
            try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        }
        // Use a comfortable ~23ms hardware IO buffer duration for ultra-stable background/UI playback
        try? session.setPreferredIOBufferDuration(0.023)
        try? session.setActive(true)
    }

    private func updateOutputLatency() {
        let session = AVAudioSession.sharedInstance()
        ios_st_set_output_latency(session.outputLatency + session.ioBufferDuration)
    }

    private func buildEngineIfNeeded() {
        guard audioEngine == nil else { return }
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
        sourceNode = node
        renderFormat = format
        audioEngine = eng
    }

    private func ensureAudioEngineStarted(force: Bool) {
        if let eng = audioEngine, eng.isRunning { return }
        let now = CACurrentMediaTime()
        if !force && now - lastStartAttempt < 1.0 { return }
        lastStartAttempt = now

        configureSession()
        buildEngineIfNeeded()
        guard let eng = audioEngine else { return }
        if let node = sourceNode, let fmt = renderFormat {
            // Re-establish the graph in case a route / hardware format change invalidated it
            eng.disconnectNodeOutput(node)
            eng.connect(node, to: eng.mainMixerNode, format: fmt)
        }
        eng.prepare()
        try? eng.start()
        updateOutputLatency()
    }

    // MARK: - WKWebView Lookup & Background Transition Bridge

    private func findWebView() -> WKWebView? {
        if let cached = cachedWebView, cached.superview != nil {
            return cached
        }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        for scene in scenes {
            for window in scene.windows {
                if let found = Self.searchWebView(in: window) {
                    cachedWebView = found
                    return found
                }
            }
        }
        return nil
    }

    private static func searchWebView(in view: UIView) -> WKWebView? {
        if let wv = view as? WKWebView {
            return wv
        }
        for sub in view.subviews {
            if let found = searchWebView(in: sub) {
                return found
            }
        }
        return nil
    }

    private func evalOnWebView(_ script: String) {
        findWebView()?.evaluateJavaScript(script, completionHandler: nil)
    }

    private func beginTransitionBackgroundTask() {
        endTransitionBackgroundTask()
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "PitchScaleBgAudioTransition") { [weak self] in
            self?.endTransitionBackgroundTask()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { [weak self] in
            self?.endTransitionBackgroundTask()
        }
    }

    private func endTransitionBackgroundTask() {
        guard bgTaskId != .invalid else { return }
        let id = bgTaskId
        bgTaskId = .invalid
        UIApplication.shared.endBackgroundTask(id)
    }

    private func startBackgroundHeartbeat() {
        if bgHeartbeatTimer != nil {
            pumpBackgroundKeepAlive()
            return
        }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now(), repeating: 1.0, leeway: .milliseconds(100))
        timer.setEventHandler { [weak self] in
            self?.pumpBackgroundKeepAlive()
        }
        bgHeartbeatTimer = timer
        timer.resume()
    }

    private func stopBackgroundHeartbeat() {
        bgHeartbeatTimer?.cancel()
        bgHeartbeatTimer = nil
    }

    private func pumpBackgroundKeepAlive() {
        guard UIApplication.shared.applicationState != .active else {
            stopBackgroundHeartbeat()
            return
        }
        let now = CACurrentMediaTime()
        if isMediaPlaying {
            lastActivePlaybackWallTime = now
        }
        // If paused continuously for > 3 minutes in background, release WebContent keep-alive to save battery
        if !isMediaPlaying && !wasPlayingBeforeBackground && (now - lastActivePlaybackWallTime) > 180.0 {
            evalOnWebView("window.__PitchScalerEngine && window.__PitchScalerEngine.releaseKeepAlive && window.__PitchScalerEngine.releaseKeepAlive();")
            stopBackgroundHeartbeat()
            return
        }
        if isMediaPlaying || wasPlayingBeforeBackground {
            ensureAudioEngineStarted(force: false)
        }
        guard let wv = findWebView() else { return }
        // Overlapping `callAsyncJavaScript` Promise leases hold WebKit's `"RunJavaScript"`
        // `ProcessThrottler::BackgroundActivity` assertion continuously on `WebContent` + `Networking`
        // so iOS never suspends YouTube Music's JS segment fetcher after 60 seconds of screen lock.
        wv.callAsyncJavaScript(
            "if (window.__PitchScalerEngine && window.__PitchScalerEngine.acquireKeepAliveLease) { return window.__PitchScalerEngine.acquireKeepAliveLease(); } return false;",
            arguments: [:],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    // MARK: - Interruptions, Route, Configuration & App Lifecycle Observers

    private func installObservers() {
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(handleInterruption(_:)),
                       name: AVAudioSession.interruptionNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleRouteChange(_:)),
                       name: AVAudioSession.routeChangeNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleMediaServicesReset(_:)),
                       name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleEngineConfigurationChange(_:)),
                       name: .AVAudioEngineConfigurationChange, object: nil)
        nc.addObserver(self, selector: #selector(handleWillResignActive(_:)),
                       name: UIApplication.willResignActiveNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleDidEnterBackground(_:)),
                       name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleWillEnterForeground(_:)),
                       name: UIApplication.willEnterForegroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(handleDidBecomeActive(_:)),
                       name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func handleWillResignActive(_ note: Notification) {
        wasPlayingBeforeBackground = isMediaPlaying
        if isMediaPlaying {
            lastActivePlaybackWallTime = CACurrentMediaTime()
        }
        beginTransitionBackgroundTask()
        // Deselect <video>.videoTracks BEFORE didEnterBackground reaches WebKit so WebKit
        // classifies the media element as audio-only and allows background playback.
        evalOnWebView("window.__PitchScalerEngine && window.__PitchScalerEngine.onHostBackground(true);")
        if wasPlayingBeforeBackground {
            ensureAudioEngineStarted(force: false)
            startBackgroundHeartbeat()
        }
    }

    @objc private func handleDidEnterBackground(_ note: Notification) {
        beginTransitionBackgroundTask()
        evalOnWebView("window.__PitchScalerEngine && window.__PitchScalerEngine.onHostBackground(true);")
        if wasPlayingBeforeBackground || isMediaPlaying {
            ensureAudioEngineStarted(force: true)
            startBackgroundHeartbeat()
        }
        for delay in [0.15, 0.5] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, UIApplication.shared.applicationState != .active else { return }
                if self.wasPlayingBeforeBackground || self.isMediaPlaying {
                    self.ensureAudioEngineStarted(force: false)
                }
                self.evalOnWebView("window.__PitchScalerEngine && window.__PitchScalerEngine.ensureBackgroundPlayback();")
            }
        }
    }

    @objc private func handleWillEnterForeground(_ note: Notification) {
        stopBackgroundHeartbeat()
        endTransitionBackgroundTask()
        evalOnWebView("window.__PitchScalerEngine && window.__PitchScalerEngine.onHostBackground(false);")
        if isMediaPlaying || wasPlayingBeforeBackground {
            ensureAudioEngineStarted(force: false)
        }
    }

    @objc private func handleDidBecomeActive(_ note: Notification) {
        stopBackgroundHeartbeat()
        wasPlayingBeforeBackground = false
        evalOnWebView("window.__PitchScalerEngine && window.__PitchScalerEngine.onHostBackground(false);")
    }

    @objc private func handleInterruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw),
              type == .ended else { return }
        DispatchQueue.main.async { [weak self] in
            self?.ensureAudioEngineStarted(force: true)
        }
    }

    @objc private func handleRouteChange(_ note: Notification) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.updateOutputLatency()
            if self.audioEngine != nil {
                self.ensureAudioEngineStarted(force: true)
            }
        }
    }

    @objc private func handleEngineConfigurationChange(_ note: Notification) {
        guard let eng = note.object as? AVAudioEngine else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, eng === self.audioEngine else { return }
            self.ensureAudioEngineStarted(force: true)
        }
    }

    @objc private func handleMediaServicesReset(_ note: Notification) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.audioEngine?.stop()
            self.audioEngine = nil
            self.sourceNode = nil
            self.renderFormat = nil
            self.ensureAudioEngineStarted(force: true)
        }
    }
}
