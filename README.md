# Pitch Scaler

Real-time pitch shifting for music playing on your device, from −12 to +12 semitones. Available for **Android**, **iOS** and **macOS**.

![Pitch Scaler Icon](composeApp/src/androidMain/res/mipmap-xxxhdpi/ic_launcher.png)

## Features

### macOS (14.2+)
- Captures all system audio (Spotify, Apple Music, browsers, DAWs, etc.) using Core Audio Process Taps.
- The original audio is muted automatically while the engine is on; shifted audio plays through your current output device and responds to the normal volume keys.
- No virtual audio drivers required.
- Runs from the menu bar, with an optional Dock icon.

### Android (API 29+)
- **Standard mode:** captures other apps' audio via `AudioPlaybackCapture` and routes shifted audio to headphones or the speaker.
- **Shizuku mode (optional):** with [Shizuku](https://shizuku.rikka.app/) running, audio is intercepted and replayed on the regular media stream for fully seamless playback and volume control.

### iOS (16+)
- Built-in player for **YouTube Music**, **YouTube** and **SoundCloud**, with background and lock-screen playback.
- **Safari Web Extension** for pitch shifting supported sites directly in Safari (Settings → Safari → Extensions → Pitch Scaler).

## Tech Stack
- Kotlin Multiplatform + Compose Multiplatform UI
- [SoundTouch](https://codeberg.org/soundtouch/soundtouch) C++ DSP (Android NDK, iOS, macOS)
- Core Audio Process Taps (macOS), AVAudioEngine (iOS), AudioPlaybackCapture / AudioPolicy (Android)

## Project Structure
| Path | Contents |
| --- | --- |
| `composeApp/` | App UI, state and platform integrations (`commonMain`, `androidMain`, `iosMain`, `desktopMain`) |
| `native/soundtouch/` | SoundTouch library, C API and native audio players |
| `native/macos/` | macOS Core Audio tap engine |
| `shared-web/` | Web audio engine used by the iOS player and Safari extension |
| `iosApp/` | Xcode project (XcodeGen `project.yml`), iOS host app and Safari extension |

## Building
```bash
# Android APK + iOS Simulator app + macOS app
./build-all.sh

# Android APK + iOS device app + macOS app
./build-all.sh --device
```

Outputs:
- `dist/PitchScale-android.apk`
- `dist/PitchScale-ios.app.zip`
- `dist/Pitch Scaler.app`

### Installing on an iPhone
Open `iosApp/PitchScale.xcodeproj` in Xcode, select your device and signing team, and press **⌘R**.
