package com.example.pitchscale

import androidx.compose.runtime.remember
import androidx.compose.ui.window.ComposeUIViewController
import platform.UIKit.UIViewController

fun MainViewController(): UIViewController = ComposeUIViewController {
    val controller = remember { IosPitchController(nativeAudio = null) }
    PitchScalerApp(controller = controller)
}

fun MainViewControllerWithNativeAudio(nativeAudio: IosNativeAudioDelegate): UIViewController = ComposeUIViewController {
    val controller = remember(nativeAudio) { IosPitchController(nativeAudio = nativeAudio) }
    PitchScalerApp(controller = controller)
}
