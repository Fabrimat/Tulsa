# Tulsa plugin for Orca

A thin Orca plugin on top of the Tulsa service. It gives you:

- a **Tulsa meetings** sidebar panel, where you can:
  - list meetings;
  - create one, choosing cloud processing explicitly and the voice and face
    switches;
  - upload a recording or transcript from this computer;
  - write the report;
  - before a meeting is recorded, see **Before the meeting**: the client's open
    action items, recent decisions and last meeting;
  - see the summary, decisions and action items, **participation** (talk time
    per speaker), and **what was processed and where**;
- a **Tulsa: Status** palette command.

The **Tulsa meetings (native)** panel provides the same views using Orca controls.
Both mounted panels check a worker-local privacy revision every five seconds as a
backup to opt-out notifications. A worker restart also changes this revision.
With running frame timers, an unanswered check hides cached meeting details and
live content within ten seconds of the last verified check's start. Recovery
reloads the selected meeting using the service's current privacy rules.

Panels have no network access, so all calls to Tulsa go through the plugin's
worker. The worker runs on the computer with Orca's desktop app (your laptop),
reads the file you pick (or records the meeting) and streams it to Tulsa on the server.

Review and decide surfaced proposals in your configured Orca bot, then use
**Refresh approvals** in the meeting to see the recorded decision. See
[`docs/MCP.md`](https://github.com/Fabrimat/Tulsa/blob/main/docs/MCP.md).

## Live copilot (Mode B)

The **Live copilot** card on a meeting starts a live session. The worker runs
the same ffmpeg capture as the recorder (mic plus system audio). It streams raw
PCM to Tulsa's `/live` WebSocket, authenticated with the token in the first
message.

Tulsa transcribes the audio live and sends **pills** back. Each pill shows:
- its text, as plain text;
- **why**, and its sources;
- **Useful**, **Not useful** and **Dismiss** buttons.

The status bar shows that Tulsa is live and previews the latest undismissed
pill. Dismiss a pill from the panel to clear it without interrupting capture.
The tooltip shows the capture source and state. Tulsa never shows OS
notifications, because they would also appear on a shared screen. The panel
withholds live utterances until Tulsa can verify participant exclusions.
Laptop suggestions pause for the session when an opt-out applies and Tulsa
cannot attribute speech safely. A withdrawal clears suggestions from the
panel and status bar while capture continues. The panel requires a Tulsa
service that confirms the speaker privacy state before it shows suggestions.

If the audio capture stops on its own (a device unplugged, ffmpeg crashing),
the panel says so and the live session ends cleanly, so Tulsa keeps what it
heard.

**Stop live** ends the session. Tulsa keeps the WAV and writes the transcript,
so the meeting continues as a normal Mode A meeting (report, memory note,
action items).

Live mode needs:
- permission for the configured speech-to-text and suggestion providers. Local-only meetings can start with local providers;
- Node's built-in `WebSocket` in Orca's plugin worker (current Orca has it).

You can't record and run live at the same time.

### Which window is watched (Teams, Meet, Discord)

Screen understanding and face frames watch **one meeting window**, chosen in
this order:

1. A **screen region** (`x,y,width,height`), if set.
2. On Windows, an exact **window title**, if set.
3. Otherwise the open **Teams, Google Meet or Discord window**, found by its
   title ("Meeting app": Auto, Teams, Meet, Discord or Off).
   - On Windows the title comes from PowerShell's window list.
   - On Linux, `xwininfo` gives the window's id and position (the
     `x11-utils` package). With ffmpeg 5.1 or newer, `x11grab -window_id`
     records **that window only** and follows it when it moves. Older ffmpeg
     falls back to the window's screen area at start, and the panel says so.
   - Call windows are preferred over the app's main window, for example
     "Weekly sync | Microsoft Teams".

Limits:
- **Linux needs an Xorg session.** Under Wayland, `x11grab` only records black
  frames, so screen and face capture are refused with a clear message. Audio
  works either way.
- The window is located when the live session starts. On Windows (and on
  Linux with older ffmpeg), moving it afterwards means stopping and starting
  live again.
- On Linux, a window covered by another one may still show the covering
  content unless the desktop uses a compositor (GNOME and KDE on Xorg do).
- On Windows, `gdigrab` records a minimized window as black.

macOS stays best-effort: set a region.

### Screen understanding (optional)

When the meeting's **Screen understanding** switch is on, and cloud processing
is too, the live session also watches the screen. It captures **only the
meeting window**:
- **Windows:** the "Meeting window title" setting, for example
  `Microsoft Teams`;
- **Linux:** the meeting window found above, or a region (`x,y,width,height`);
- **macOS:** a region (`x,y,width,height`).

It never captures the whole desktop. ffmpeg's scene-change filter keeps only
frames where the screen changed, and the worker sends at most one every 5 s.
Tulsa describes each one with a vision model and keeps **only the text**; the
image is never stored. With no window or region set, screen capture stays off.

## People and identification

Each meeting's **People** card does the following:
- Lists people. You can add a person, mark them as **notified** for this
  meeting, and record that they **object**, which opts them out of voice and
  face identification everywhere.
- Shows the identification controls when the meeting's voice or face switch is
  on:
  - **Identify voices** and **Identify faces** run on the Tulsa host.
  - **Enroll** teaches Tulsa a voice from a speaker label (S2), or a face from a
    face track (F2). Only notified people who haven't opted out can be picked.
- Shows the speaker names and "on camera" appearances once identification has
  run.

Lifting an opt-out and deleting templates stay CLI-only on the Tulsa host
(`lift-opt-out`, `delete-templates`).

## In the room (one microphone)

For an in-person meeting, choose **Audio: In the room** on the Record or Live
card. Tulsa then works like this:
- It records **one** device: the "Room microphone device" setting, or the
  Microphone device if that is empty.
- Everyone is on that one channel. Tulsa tells the voices apart by
  diarization (S1, S2...). Nobody is assumed to be you: there is no M1.
- Names come from voiceprints, and only for people recorded as notified who
  didn't opt out, as for online calls.

The same works for a file recorded elsewhere: upload it with `layout=room`
(CLI: `tulsa ingest <id> <file> --layout room`).

Recommended setup:
- **A USB conference speakerphone** (omnidirectional, with echo cancelling),
  for example a Jabra Speak or Anker PowerConf class device. Put it in the
  middle of the table, 1 to 2 m from everyone. A laptop's built-in mic,
  pointed at one person, works poorly.
- **For 6 to 8 people or a long table, a second puck** chained to the first,
  if your device supports it. Tulsa still sees one channel.
- **A quiet room:** close the door, no music. Fans and air conditioning lower
  diarization quality more than they lower transcription quality.

Limits:
- **Overlapping speech:** when two people talk at once, both voices are
  attributed to one speaker.
- **Similar voices, and people who say only a few words,** may be merged or
  split across labels.
- **Hybrid meetings** (some people in the room, some on a call played through
  a speaker): the room mic also picks up the speaker, so remote voices land on
  the same channel. Echo cancelling on a speakerphone helps, but for hybrid
  meetings prefer the laptop mode, where the call audio comes as system audio.
- **Speech-to-text has to separate everyone from voice alone,** so
  transcription and diarization are weaker than with the laptop mode's two
  channels.

## Recording on the laptop

The panel's **Record on this computer** card records a meeting with ffmpeg.

It captures two sources into one 16 kHz WAV file, each on its own channel:
- channel 0 is your **microphone**;
- channel 1 is the **system audio**, meaning the other participants.

Tulsa can then tell you apart from the others without any biometrics.

**Stop and upload** finishes the file, uploads it to the meeting with
`layout=mic-system`, and deletes the local copy once Tulsa has it. If the upload
fails, the file stays in the temp folder and the error names its path.

What you need on the laptop:
- **ffmpeg** on the PATH, or its path in the `ffmpeg` setting.
- **A system audio source**, set in Settings → Plugins → Tulsa:
  - **macOS:** a loopback device such as BlackHole 2ch. Route the meeting app's
    output through it, for example with a Multi-Output Device. Devices are
    avfoundation names or indexes (`ffmpeg -f avfoundation -list_devices true -i ""`).
  - **Linux:** the output monitor, from `pactl list short sources` (`*.monitor`).
  - **Windows:** "Stereo Mix" or a virtual capture device
    (`ffmpeg -hide_banner -list_devices true -f dshow -i dummy`). See
    [Windows (x64 and ARM64)](#windows-x64-and-arm64).

Send the participant notice before you record. The card warns when nobody is
recorded as notified.

## Windows (x64 and ARM64)

The plugin is plain TypeScript run by Orca's Node worker, with no native
addons, so the same files run on Windows x64 and Windows on Arm (for example
Snapdragon X laptops). What it needs from the PC:

- **ffmpeg**, for recording, live audio and screen frames (DirectShow `dshow`
  for audio, `gdigrab` for the meeting window);
- **Windows PowerShell**, to find the meeting window. It ships with Windows,
  native on ARM64, so there is nothing to install.

CI runs the plugin's tests on `windows-latest` (x64) and `windows-11-arm`
(ARM64), including a smoke test of the ffmpeg command line the worker builds.

### ffmpeg on Windows ARM64

Install a native ARM64 build. The ffmpeg project links to two Windows builds
(<https://ffmpeg.org/download.html>), and only one of them has ARM64:

- **BtbN builds**, native ARM64. With winget:

  ```powershell
  winget install --id BtbN.FFmpeg.GPL -e
  ```

  The winget manifest has both an `x64` and an `arm64` installer, and winget
  picks the one that matches the PC. You can also download the zip by hand from
  <https://github.com/BtbN/FFmpeg-Builds/releases>:
  - pick `ffmpeg-master-latest-winarm64-gpl.zip`, or `ffmpeg-n<version>-latest-winarm64-gpl-<version>.zip`
    for a release branch;
  - check it against `checksums.sha256` on the same page;
  - unzip it, for example to `C:\Tools\ffmpeg`.
- **gyan.dev builds** (`winget install Gyan.FFmpeg`, or `scoop install ffmpeg`)
  are x64 only. They still run on Windows 11 on Arm, which runs unmodified x64
  apps through emulation (Prism since 24H2), but more slowly. See
  <https://learn.microsoft.com/windows/arm/apps-on-arm-x86-emulation>.

Then:

1. Check the build. `ffmpeg -hide_banner -devices` must list `dshow` and
   `gdigrab`.
2. Restart Orca. winget adds ffmpeg to the PATH, but only programs started
   afterwards see it. Or set the plugin's **ffmpeg** setting to the full path:
   - winget: `%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe`, expanded;
   - a manual install: for example `C:\Tools\ffmpeg\bin\ffmpeg.exe`.

   A path copied with Explorer's "Copy as path" works with its quotes. It
   must be the `.exe`: a `.cmd` or `.bat` wrapper can't be started. If
   ffmpeg can't be started, the panel says "ffmpeg was not found".

### System audio on Windows ARM64

ffmpeg on Windows records only capture devices (DirectShow). None of its
documented input devices records what the speakers play (WASAPI loopback). The
other participants therefore need a capture device that carries the system
audio:

- **Stereo Mix.** It is part of the audio driver, and many laptops don't have
  it, including many Arm laptops. To look for it, open Sound settings →
  More sound settings → Recording, then right-click → Show disabled devices.
  If it is there, enable it and use its exact name.
- **VB-CABLE**, a free virtual audio cable whose current driver pack supports
  ARM64 (<https://vb-audio.com/Cable/>). Use the newest package; the old one
  has no ARM64 driver.
  1. Unzip it, run the setup as administrator, then reboot.
  2. In the meeting app, set the speaker to **CABLE Input**.
  3. To still hear the call, open More sound settings → Recording →
     **CABLE Output** → Properties → Listen. Tick "Listen to this device" and
     choose your headphones or speakers.
  4. In the plugin, set **System audio device** to the cable's name, usually
     `CABLE Output (VB-Audio Virtual Cable)`.
- **VoiceMeeter** (standard edition), from the same vendor, also lists ARM64
  support (<https://vb-audio.com/Voicemeeter/>), if you need a mixer.

Avoid DirectShow capture *filters* such as `virtual-audio-capturer`: they are
DLLs loaded into ffmpeg, and an ARM64 process can only load ARM64 DLLs
(<https://learn.microsoft.com/windows/arm/arm64ec>). A virtual cable is a
driver and works with either ffmpeg.

### Device names

Device names must match exactly. The defaults (`Microphone`, `Stereo Mix`)
rarely do. List them with:

```powershell
ffmpeg -hide_banner -list_devices true -f dshow -i dummy
```

Copy the names marked `(audio)`, without the quotes, into **Microphone
device** and **System audio device**. When a recording or live session can't
open a device, the panel's error lists the audio devices it found.

### Meeting window on Windows

The window finder asks PowerShell for each program's main window title. If
Teams opens the call in a second window, and the panel doesn't name it, set
**Meeting window title** or a **screen region** instead.

## Install

The plugin lives in `plugin/`, not at the repository root. A Git install
reads only a repository's root, so `orca plugin install Fabrimat/Tulsa` and
`.../tree/main/plugin` URLs don't work. Every release tag `vX.Y.Z` runs the
**Plugin release** workflow, which offers two ways instead.

**From a URL (the `orca-plugin` branch).** The workflow pushes the packaged
plugin to the `orca-plugin` branch, with `orca-plugin.json` at its root and the
version set to the tag:

```sh
orca plugin install Fabrimat/Tulsa@orca-plugin
# the same, as a page URL:
orca plugin install https://github.com/Fabrimat/Tulsa/tree/orca-plugin
```

This plugin runs code, so the first run stops with `approval_required` and
lists what it asks for. Re-run with the `--approve <fingerprint>` it prints if
the list matches [What it asks for](#what-it-asks-for).
`orca plugin update` then follows the branch to the newest release.

**From the release zip.** Each GitHub release has
`tulsa-orca-plugin-vX.Y.Z.zip`, with `orca-plugin.json` at the root of the zip,
and a `.sha256` file next to it. Orca does not install a zip directly:

1. Download both files and check the hash:
   - Windows: `Get-FileHash tulsa-orca-plugin-vX.Y.Z.zip`, then compare the
     hash with the one in the `.sha256` file;
   - Linux: `sha256sum -c tulsa-orca-plugin-vX.Y.Z.zip.sha256`.
2. Unzip into a folder you keep, for example `C:\Tools\tulsa-plugin` or
   `~/opt/tulsa-plugin`.
3. Run `orca plugin install <that folder>`.

To update, unzip the new release over the folder and install again.

**From a clone.** Run `orca plugin install ./plugin`.

## What it asks for

`orca plugin inspect ./plugin --json`:

- `trusted-worker`: its own Node.js worker, which calls the Tulsa API;
- `settings:own`: the Tulsa URL;
- `secrets:own`: the Tulsa API token and the optional live token, kept in
  Orca's encrypted secrets file. It
  never appears in settings or logs.

## Set up

1. On the server, run the Tulsa API on the tailnet address with a token. Put both
   values in `~/.config/tulsa/env`:
   - `TULSA_BIND=<tailnet-ip>:8787`
   - `TULSA_API_TOKEN=<openssl rand -hex 32>`, plus `TULSA_LIVE_TOKEN`,
     `TULSA_MCP_TOKEN` and `TULSA_ADMIN_TOKEN` (see [`docs/DEPLOYMENT.md`](https://github.com/Fabrimat/Tulsa/blob/main/docs/DEPLOYMENT.md))

   Then start it with
   `node --env-file ~/.config/tulsa/env dist/cli/main.js serve`.
2. On the laptop, install the plugin (see [Install](#install)). Orca shows
   what it asks for; approve it if it matches the list above.
3. Open the **Tulsa meetings** panel and enter the URL
   (for example, `https://tulsa.example.com`), the API token and the live token.
   If the live token is blank, the plugin uses the API token for both.

   Plain `http://` is accepted only for loopback, Tailscale addresses and
   MagicDNS names (`tulsa`, `*.ts.net`); any other host needs `https://`.

## Room microphone and room demo

Choose **In the room** in a meeting to capture a single microphone. The
live roster shows anonymous labels and authorized voice matches. For matched,
diarized voices it shows estimated turns, share of matched speech, overlapping
starts and the voiceprint similarity score. Excerpts require current matches
for all known participants and detected voices and are hidden on overlapping
turns. Providers without live diarization can capture audio but leave voices
unverified. Room mode saves the transcript when you stop.

Rename changes a matched voice's display label for the session. Merge combines
two labels already matched to the same person. These corrections apply to the
live roster. Older Tulsa services can capture audio without the full roster.

The **Tulsa room demo** panel runs independently with 2–32 synthetic voices. Use
**Play stream** to see how turns appear and **Rename** or **Merge** to correct
the demo roster. Corrections last until you change the voice count or reopen
the panel. The demo uses no microphone, credentials or meeting records.

## Develop

No build step: Orca transpiles `src/*.ts(x)` when it loads them.

- `src/client.ts` is the HTTP client, with no Orca imports. The main repo's
  test suite (`test/plugin-client.test.ts`) runs it against the real Tulsa
  HTTP API with fake providers. It runs in CI.
- `src/worker.ts` uses `orca/worker` for types only, so `test/plugin-worker.test.ts`
  drives it with a fake `orca` object against the real API and `/live`, with a
  stand-in ffmpeg. It runs in CI.
- On a machine with the Orca desktop app:
  - `orca plugin types ./plugin` writes `.orca/types`;
  - `npx tsc -p plugin` type-checks the panel and worker;
  - `orca plugin dev watch ./plugin --check --shot ./plugin/.orca/shots` reloads
    on save and takes screenshots.
- `orca plugin validate ./plugin --json` checks the manifest.

The Orca plugin commands `types`, `test` and `check` require the desktop app.
