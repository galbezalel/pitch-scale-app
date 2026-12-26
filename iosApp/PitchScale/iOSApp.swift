import SwiftUI
import ComposeApp

@main
struct PitchScaleApp: App {
    var body: some Scene {
        WindowGroup {
            ComposeView()
                .ignoresSafeArea(.all)
        }
    }
}

struct ComposeView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> UIViewController {
        MainViewControllerKt.MainViewControllerWithNativeAudio(
            nativeAudio: IosNativeSoundTouchEngine.shared
        )
    }

    func updateUIViewController(_ uiViewController: UIViewController, context: Context) {}
}
