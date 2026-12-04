# Tulsa for Android

The Compose app starts in demo mode with synthetic meetings. To build it locally with JDK 21
and Android SDK 36, enter `mobile/android` and run
`./gradlew lintDebug testDebugUnitTest assembleDebug`. Install the debug APK
from the Android workflow artifact or run
`adb install -r app/build/outputs/apk/debug/app-debug.apk` over USB.

Run `./gradlew recordPaparazziDebug` to render light and dark screenshots
without an emulator. These are rendering smoke tests and review previews.
The Android workflow uploads both PNGs. Default builds and CI artifacts omit
the Nothing SDK and hide the **Rear Glyph signals** setting.

## Connect to Tulsa

Open Settings and enter the server origin, API token and live token from the
[Tulsa client API](SERVER.md). Connect the
phone to your tailnet and use the Tulsa operator's HTTPS origin with a trusted
certificate, for example a private Tailscale Serve address. The client uses
HTTPS and WSS and disables redirects and proxies. Editing the URL clears the
token fields so each server receives only credentials entered for it. Connection details are encrypted on-device
using an Android Keystore key. Use **Use demo data** to remove them.

The optional approval token is the server's admin token. It enables the
confirmed approval of a single proposal in Tulsa. Recording starts after a
notice confirmation and Android microphone permission, and ends when Tulsa
leaves the foreground. Session audio is streamed directly as 16 kHz PCM and is
never saved on the handset. **View live room** starts a read-only subscription.
For a new room, choose whether the server may use cloud providers. Local-only
recording needs compatible local server providers for both speech and live notes.
Android room capture requests filtered roster snapshots. Recording and viewing
a room show the latest completed turn and talk share from the server's current
roster. Anonymous voices show their room labels. When the server withdraws a
name, share, or excerpt, the next snapshot replaces the previous display.
When the server ends the room, Android stops recording or viewing and refreshes
the meeting details. Demo rehearsals use synthetic turns without microphone access.

## Nothing Phone (4a) Glyph Bar

For local hardware testing, build with `./gradlew -Ptulsa.glyph=true assembleDebug`
from `mobile/android`. Gradle uses Bash, curl and sha256sum to download and
verify the pinned SDK AAR in `.gradle/vendor/`. The opt-in APK is written to
`app/build/glyph/outputs/apk/debug/app-debug.apk`. Keep that APK local while
redistribution permission is unverified. See [Third-party terms](THIRD_PARTY.md#nothing-glyph-sdk).

The Phone (4a) ships with Android 16 and a rear Glyph Bar made of 63 mini LEDs.
Nothing's Glyph Developer Kit exposes six addressable white zones, A1 through A6
(top to bottom, SDK indexes 0 through 5), through `GlyphManager`. The Phone
(4a) is detected by `Common.is25111()` and registered as `Glyph.DEVICE_25111`.
The SDK has no documented control for the separate recording LED. The Phone (4a)
Pro uses a 13 × 13 Glyph Matrix instead. Both SDKs are distributed in one AAR.

- [Nothing Phone (4a) specifications](https://mt.nothing.tech/products/phone-4a)
- [Glyph Developer Kit and Phone (4a) channel map](https://github.com/Nothing-Developer-Programme/Glyph-Developer-Kit/tree/8ee807a9312a640b0d43051450924e3446bc1d78)
- [Glyph Matrix devices and capabilities](https://github.com/Nothing-Developer-Programme/GlyphMatrix-Developer-Kit#supported-devices)

Declare `com.nothing.ketchum.permission.ENABLE` and application metadata named
`NothingKey`. Nothing documents an API key exemption when targeting Android 16
or later. Tulsa targets API 36 and sets a non-secret manifest value for SDK
compatibility. No Nothing account or private key is needed for this target.
For the SDK's debug route, use `NothingKey=test` and enable debugging with
`adb shell settings put global nt_glyph_interface_debug_enable 1`. The device
disables this setting after 48 hours.

The Glyph SDK requires Android 14 or newer and its documented debug flow is
foreground-only. Bind to the system service, register once connected, open a
session before writing frames, and close it when finished. Treat registration or
service failure as unavailable. The SDK's built-in `displayProgress` documents
other strips, so use successive frames of the six Phone (4a) zones for progress.
The public SDK does not document a brightness scale or a maximum update rate
for Phone (4a) toggles. Keep patterns short and avoid frequent updates.

On the Phone (4a), enable **Rear Glyph signals** in Tulsa Settings. The
signals are optional and available while Tulsa is in the foreground, with
Do Not Disturb and Battery Saver off and at least 20% battery.

| Tulsa activity | Glyph Bar |
| --- | --- |
| Recording | Bottom zone (A6) for 550 ms about every eight seconds |
| New live note | Top two zones (A1–A2) for 650 ms |
| New action item in the live room | Top three zones (A1–A3) for 650 ms |
| Waiting for a report | Top zone (A1) flashes at most every eight seconds |
| Report completes | All six zones for 1.5 seconds |
| Latest completed turn changes speaker | A4 for 300 ms, at most once every five seconds |

Report generation is an HTTP request with an indeterminate duration, so
the two report signals show waiting and completion. Busy live signals share
a short cooldown. Other Android devices use the on-screen feedback.

For a debug hardware check, enable USB debugging in Android developer
options, authorize your computer, then run:

```sh
adb install -r app/build/glyph/outputs/apk/debug/app-debug.apk
adb shell settings put global nt_glyph_interface_debug_enable 1
```

Enable the phone's Glyph Interface, open Tulsa, enable **Rear Glyph signals**
and start a demo rehearsal. It produces the recording, speaker, note and
action signals without microphone access. Stop the rehearsal and choose
**Generate report** to check the report signal. A physical phone and its
Glyph service are still required to verify the light output.
