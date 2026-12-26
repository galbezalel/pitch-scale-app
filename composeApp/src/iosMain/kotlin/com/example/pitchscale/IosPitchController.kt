package com.example.pitchscale

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.UIKitInteropInteractionMode
import androidx.compose.ui.viewinterop.UIKitInteropProperties
import androidx.compose.ui.viewinterop.UIKitView
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.readValue
import platform.AVFAudio.AVAudioSession
import platform.AVFAudio.AVAudioSessionCategoryPlayback
import platform.AVFAudio.setActive
import platform.CoreGraphics.CGRectZero
import platform.Foundation.NSBundle
import platform.Foundation.NSNumber
import platform.Foundation.NSString
import platform.Foundation.NSURL
import platform.Foundation.NSURLRequest
import platform.Foundation.NSUTF8StringEncoding
import platform.Foundation.stringWithContentsOfFile
import platform.WebKit.WKAudiovisualMediaTypeNone
import platform.WebKit.WKScriptMessage
import platform.WebKit.WKScriptMessageHandlerProtocol
import platform.WebKit.WKUserContentController
import platform.WebKit.WKUserScript
import platform.WebKit.WKUserScriptInjectionTime
import platform.WebKit.WKWebView
import platform.WebKit.WKWebViewConfiguration
import platform.darwin.NSObject

@OptIn(ExperimentalForeignApi::class, ExperimentalComposeUiApi::class)
class IosPitchController(
    private val nativeAudio: IosNativeAudioDelegate? = null
) : PitchEngineController {

    private val isRunningState = mutableStateOf(false)
    private val semitonesState = mutableStateOf(0)
    private val amplitudeState = mutableStateOf(0.0f)
    private val statusTextState = mutableStateOf("Play music below, then tap Start")
    private val selectedModeState = mutableStateOf(MODE_YT_MUSIC)

    override val isRunning = isRunningState
    override val semitones = semitonesState
    override val amplitude = amplitudeState
    override val statusText = statusTextState
    override val selectedModeId = selectedModeState
    override val hasEmbeddedPlayer = true
    override val startRoutingNotice: RoutingNotice? = null

    override val modeOptions: List<ModeOption> = listOf(
        ModeOption(id = MODE_YT_MUSIC, label = "YT Music"),
        ModeOption(id = MODE_YOUTUBE, label = "YouTube"),
        ModeOption(id = MODE_SOUNDCLOUD, label = "SoundCloud")
    )

    private var webView: WKWebView? = null

    private val bridgeHandler = object : NSObject(), WKScriptMessageHandlerProtocol {
        override fun userContentController(
            userContentController: WKUserContentController,
            didReceiveScriptMessage: WKScriptMessage
        ) {
            val body = didReceiveScriptMessage.body as? Map<*, *> ?: return
            when (body["type"] as? String) {
                "m4aSegment" -> {
                    val b64 = body["m4aBase64"] as? String ?: return
                    val startSec = (body["startSec"] as? NSNumber)?.doubleValue ?: 0.0
                    val durationSec = (body["durationSec"] as? NSNumber)?.doubleValue ?: 0.0
                    val expectedTotalSec = (body["expectedTotalSec"] as? NSNumber)?.doubleValue ?: durationSec
                    val prependedSec = (body["prependedSec"] as? NSNumber)?.doubleValue ?: 0.0
                    val overlapSec = (body["overlapSec"] as? NSNumber)?.doubleValue ?: 0.0
                    nativeAudio?.enqueueM4aSegment(
                        startSec = startSec,
                        durationSec = durationSec,
                        expectedTotalSec = expectedTotalSec,
                        prependedSec = prependedSec,
                        overlapSec = overlapSec,
                        base64M4a = b64
                    )
                }
                "clock" -> {
                    val time = (body["time"] as? NSNumber)?.doubleValue ?: 0.0
                    val paused = (body["paused"] as? Boolean)
                        ?: ((body["paused"] as? NSNumber)?.boolValue ?: true)
                    val rate = (body["rate"] as? NSNumber)?.doubleValue ?: 1.0
                    nativeAudio?.updateClock(currentTime = time, isPaused = paused, playbackRate = rate)
                }
                "resetTimeline" -> {
                    nativeAudio?.resetTimeline()
                }
                "status" -> {
                    val msg = body["message"] as? String
                    if (!msg.isNullOrBlank() && isRunningState.value) {
                        statusTextState.value = msg
                    }
                }
            }
        }
    }

    init {
        configureBackgroundAudioSession()
    }

    private fun configureBackgroundAudioSession() {
        try {
            val session = AVAudioSession.sharedInstance()
            session.setCategory(AVAudioSessionCategoryPlayback, error = null)
            session.setActive(true, error = null)
        } catch (_: Throwable) {}
    }

    private fun loadBundledResource(name: String, ext: String): String {
        val path = NSBundle.mainBundle.pathForResource(name, ofType = ext) ?: return ""
        return NSString.stringWithContentsOfFile(path, encoding = NSUTF8StringEncoding, error = null) ?: ""
    }

    private fun urlForMode(modeId: String): String = when (modeId) {
        MODE_YOUTUBE -> PitchConfig.URL_YOUTUBE
        MODE_SOUNDCLOUD -> PitchConfig.URL_SOUNDCLOUD
        else -> PitchConfig.URL_YOUTUBE_MUSIC
    }

    override fun selectMode(modeId: String) {
        selectedModeState.value = modeId
        nativeAudio?.resetTimeline()
        val url = NSURL.URLWithString(urlForMode(modeId)) ?: return
        webView?.loadRequest(NSURLRequest.requestWithURL(url))
    }

    override fun startEngine() {
        isRunningState.value = true
        statusTextState.value = "Active Pitch Shifting (Native SoundTouch)"
        nativeAudio?.start(semitones = semitonesState.value.toDouble())
        evalJs(
            "if (window.__PitchScalerEngine) {" +
                "window.__PitchScalerEngine.setSemitones(${semitonesState.value});" +
                "window.__PitchScalerEngine.setEnabled(true);" +
            "}"
        )
    }

    override fun stopEngine() {
        isRunningState.value = false
        amplitudeState.value = 0f
        statusTextState.value = "Play music below, then tap Start"
        nativeAudio?.stop()
        evalJs("window.__PitchScalerEngine && window.__PitchScalerEngine.setEnabled(false);")
    }

    override fun setSemitones(value: Int) {
        val clamped = PitchConfig.clampSemitones(value)
        semitonesState.value = clamped
        nativeAudio?.setSemitones(semitones = clamped.toDouble())
        evalJs("window.__PitchScalerEngine && window.__PitchScalerEngine.setSemitones($clamped);")
    }

    private fun evalJs(script: String) {
        webView?.evaluateJavaScript(script, completionHandler = null)
    }

    @Composable
    override fun PlatformMainContent() {
        UIKitView(
            modifier = Modifier.fillMaxSize(),
            properties = UIKitInteropProperties(
                interactionMode = UIKitInteropInteractionMode.NonCooperative,
                isNativeAccessibilityEnabled = true
            ),
            factory = {
                val contentController = WKUserContentController()
                contentController.addScriptMessageHandler(bridgeHandler, name = "pitchScalerBridge")

                if (nativeAudio != null) {
                    contentController.addUserScript(
                        WKUserScript(
                            source = "window.__PITCH_SCALER_HAS_NATIVE_DSP = true;",
                            injectionTime = WKUserScriptInjectionTime.WKUserScriptInjectionTimeAtDocumentStart,
                            forMainFrameOnly = false
                        )
                    )
                }

                val workletLoader = loadBundledResource("worklet-loader", "js")
                val engineJs = loadBundledResource("pitch-engine", "js")

                if (workletLoader.isNotEmpty()) {
                    contentController.addUserScript(
                        WKUserScript(
                            source = workletLoader,
                            injectionTime = WKUserScriptInjectionTime.WKUserScriptInjectionTimeAtDocumentStart,
                            forMainFrameOnly = false
                        )
                    )
                }
                if (engineJs.isNotEmpty()) {
                    contentController.addUserScript(
                        WKUserScript(
                            source = engineJs,
                            injectionTime = WKUserScriptInjectionTime.WKUserScriptInjectionTimeAtDocumentStart,
                            forMainFrameOnly = false
                        )
                    )
                }

                val config = WKWebViewConfiguration().apply {
                    userContentController = contentController
                    allowsInlineMediaPlayback = true
                    allowsPictureInPictureMediaPlayback = true
                    mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone
                }

                val wv = WKWebView(frame = CGRectZero.readValue(), configuration = config)
                wv.allowsBackForwardNavigationGestures = true
                webView = wv

                NSURL.URLWithString(urlForMode(selectedModeState.value))?.let { url ->
                    wv.loadRequest(NSURLRequest.requestWithURL(url))
                }
                wv
            }
        )
    }

    companion object {
        private const val MODE_YT_MUSIC = "yt_music"
        private const val MODE_YOUTUBE = "youtube"
        private const val MODE_SOUNDCLOUD = "soundcloud"
    }
}
