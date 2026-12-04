# Mode B: live in-meeting copilot

Status: design, approved to start on 2026-11-30, before Mode A has run on real
meetings. This doc records what Mode B does, the choices behind it, and the
decisions still open. The code arrives as small PRs in the order at the end.

## What it does

While a meeting runs, Tulsa listens to the user's microphone and to the other
participants (system audio, split by speaker). It sees faces and what is shared
on screen. On his screen it shows small, timely **pills**, for example:

- "Decision: freeze on Friday", the moment it is agreed.
- "Action for Blake: release notes by Thursday", when someone commits.
- "Still open: who owns the migration?", when a question goes unanswered.
- "Last time with this client you agreed X (note of 12 Nov)", from memory.
- "The slide shows a date of 3 Dec; the plan in ClickUp says 10 Dec", from the
  shared screen.

At the end, the live session is a normal Mode A meeting: transcript, WAV,
report, memory note and proposed action items, all through the same pipeline.

## Principles (carried over from Mode A)

- **Capture on the laptop.** The server receives and processes the audio stream.
- **The user sets the switches and sees what is processed.** Every live step
  goes through `authorize()` and writes to the processing ledger. That's one
  row per step per session, not per utterance.
- **Identification only for notified people who did not opt out.** Everyone
  else keeps a participant label, such as "Speaker 2". Pills never wait for
  identification.
- **Propose, never act.** Pills are information. The engine has no write tools,
  and pill text is untrusted (rendered as plain text, never Markdown).
- **Precision over recall.** A wrong or late pill costs attention. Silence is
  the default.

## Where it runs

```
 Laptop (Orca desktop)                                Tulsa server
 ┌────────────────────────────────────────┐           ┌────────────────────────────────────────┐
 │ Tulsa plugin worker (resident)         │   WS(S)   │ Tulsa service                          │
 │  ffmpeg: mic + system audio → PCM 16k  ├───────────► /live: auth first, one session/meeting │
 │  ffmpeg: meeting window frames         │           │  ├─ streaming STT (Deepgram live)      │
 │   └─ change detect → screenshot (JPEG) │           │  ├─ WAV writer (session = Mode A)      │
 │   └─ every 10 s → face frame (JPEG)    │           │  ├─ screen describer (vision model)    │
 │ panel: Live view, pills, why, dismiss  │◄──pills───┤  ├─ face analyzer container (batch)    │
 │ status bar: last pill                  │           │  ├─ voiceprints (sherpa-onnx)          │
 └────────────────────────────────────────┘           │  └─ pill engine (Claude)               │
                                                      └────────────────────────────────────────┘
```

### Laptop: capture

The Tulsa plugin worker reuses the Mode A recorder.

- **Audio:** ffmpeg captures the mic and the system audio as two channels. In
  Mode B it writes raw PCM (16 kHz, s16le, stereo) to stdout instead of a WAV
  file, and the worker streams it to the server.
  - On Windows: `dshow` for the mic, and "Stereo Mix" or a virtual capture
    device for the system audio.
- **Screen:** captures **only the meeting window or a chosen region**, never the
  whole desktop. On Windows, ffmpeg `gdigrab -i title=<window title>`, at 1 fps
  and downscaled.
  - The worker compares each frame with the last one it sent: downscaled
    grayscale, mean absolute difference. A **screenshot** (JPEG) goes out only
    when the screen changed beyond a threshold, and at most every 5 s.
  - No video is streamed.
- **Faces:** every 10 s one frame of the meeting window goes to the server for face
  tracking, when the meeting's face switch is on.
- **Worker lifetime:** Orca stops a plugin worker after 5 idle minutes unless
  the plugin declares a status bar item. Checked in the Orca source:
  `PLUGIN_WORKER_IDLE_REAP_MS` and `pluginNeedsResidentWorker`. The plugin
  declares one (#8), so the worker stays alive for a whole meeting.
- **Runtime:** the worker feature-detects the global `WebSocket` (Node 22 and
  later) and fails with a clear message without it, because the plugin cannot
  ship `node_modules`.

### Transport: one WebSocket per session

The WebSocket endpoint is `/live` on the Tulsa API host.

- **Auth first.** The first message must be
  `{"type":"hello","token":…,"meetingId":…}`. Anything else, or no hello within
  5 s, closes the socket. The token is never in the URL.
- Requests with an `Origin` header (browsers) are refused.
- One live session per meeting, a maximum duration (default 4 h), and caps on
  frame size and rate.
- **Laptop → Server:** binary frames with a one-byte type, then the payload.
  `0x01` is audio PCM, `0x02` a screenshot JPEG, `0x03` a face frame JPEG.
  JSON text frames carry control messages (hello, pause, stop, dismiss,
  feedback).
- **Server → laptop:** JSON messages: `pill`, `status`, `error`. Status covers
  "listening", "speaker S2 is Ada", latency numbers and so on.

### Server: the live session

Implemented in `src/live/`:
- `session.ts`: `LiveSessions`, mounted on `/live` by `tulsa serve`;
- `streaming-stt.ts`: `DeepgramStreaming`, `UtteranceBuilder` and a fake;
- `wav-writer.ts`;
- `protocol.ts`.

Pills are stored in `live_pills` (migration 3), with dismissed and useful
feedback.

- **Streaming STT: Deepgram live.** The URL is `wss://api.deepgram.com/v1/listen`,
  with an `Authorization: Token …` header and these settings:
  - `encoding=linear16`, `sample_rate=16000`, `channels=2`, `multichannel=true`;
  - `diarize_model=latest` (the old `diarize=true` is deprecated, and setting
    both is rejected);
  - `endpointing=300`, `interim_results=true`, `utterance_end_ms=1000`,
    `smart_format=true`.

  Each channel arrives as its own `Results` message (`channel_index` `[0,2]` or
  `[1,2]`). Utterances are built from `is_final` results until
  `speech_final` or `UtteranceEnd`. `{"type":"KeepAlive"}` goes every 4 s while
  audio pauses, since Deepgram closes after 10 s of nothing. Labels follow Mode
  A: channel 0 is `M1`, channel 1's speakers become `S1`, `S2`, and so on.

  Open questions here: whether speaker ids stay stable within a long streaming
  session (undocumented, so we test it), and an EU endpoint for streaming (none
  documented).
- **The WAV is written as audio arrives.** When the session ends, the meeting
  holds the transcript (`layout: mic-system`) and the WAV. The Mode A report,
  memory note, action items and voice enrollment all work unchanged.
- **Names.**
  - Voiceprints (sherpa-onnx, local) run on each label once it has about 10 s
    of speech.
  - Faces run on batches of face frames in the analyzer container, about once
    a minute.
  - Both only ever match eligible people, and both can lag. Pills use
    whatever name is known at that moment, otherwise the label.
- **Screen understanding.** Each screenshot goes to the vision model, Claude
  with an image, for a short structured description: titles, key numbers and
  dates, what the slide or document is about. Only the description text is
  kept, as part of the meeting context. The image is discarded. On-screen text
  is untrusted: it is described, never followed.
- **Pill engine:** see below.

## The pill engine

**Triggers.** A final utterance, an utterance end, or a new screen description.

**Pre-filter (cheap, local).** It skips the model unless the recent text shows
a candidate signal:

- a commitment ("I'll", "lo faccio io");
- a decision ("we agreed", "decidiamo");
- a direct question. The model judges whether it stays open; a timed
  "still unanswered after N s" check is a later addition;
- a date or number that conflicts with something in context;
- a mention of a person, project or client term found in memory;
- a new screen.

The signal list is tuned on the harness.

**One model call in flight, coalesced, with a deadline.** Triggers arriving
during a call are merged into the next one. Each call has a deadline: the
trigger time plus the latency budget (default 5 s). The call is aborted when
the deadline passes. **A late pill is dropped, never shown late.**

**Model.**
- Claude with structured output: `{ show, kind, text (≤ 120 chars), why,
  sources[] }`. The `kind` is one of `decision`, `action`, `open-question`,
  `memory`, `screen` or `conflict`.
- The model id comes from config. Using a smaller model than the default for
  the 5 s budget is the user's decision, and is measured on the harness first.

**Pill model (the user, 2026-11-30): OpenAI GPT-6 Luna** (`gpt-6-luna`).
- It's OpenAI's efficient model ($0.10 in, $0.50 out per 1M tokens), with
  structured outputs and reasoning effort `none` for latency.
- It sits behind the same `PillModel` adapter (`src/live/openai-pill-model.ts`,
  `src/llm/openai.ts`). With `TULSA_PILL_PROVIDER=auto` it is used when
  `OPENAI_API_KEY` is set.
- The report stays on the default Claude model. An OpenAI report provider
  exists (`TULSA_LLM_PROVIDER=openai`) but is not the default.
- Paid harness runs go through a spend meter that stops at the budget
  (`--budget-usd`, default 5).
- Measured on 2026-12-02: p50 1.2 s, p95 1.7 s against the 5 s budget, with
  precision 100% and recall 99% on the bench. See [PILL-TUNING.md](PILL-TUNING.md).

**Context and prompt caching.**
- Stable instructions come first.
- The meeting header comes next: client, project, participant labels and
  names known.
- Then the meeting so far, **append-only**: new transcript lines and screen
  descriptions are only ever added at the end.
- The meeting goes out as frozen 40-line blocks, with the cache marker on the
  last completed block (`meetingBlocks`). Prompt caching matches prefixes at
  block boundaries, so only the partial tail changes between calls. **Not yet
  verified with a real run:** check that `cache_read_input_tokens` is above 0
  in the first paid harness run.
- **Checkpoint:** past 800 lines (about 80 minutes of speech), the oldest part
  is replaced by one line listing the pills shown so far, and a new cached
  prefix starts. This is rare. A sliding window that drops its head on every
  call is never used. The harness has a 75-minute synthetic meeting that checks
  model calls per hour and prompt size stay bounded.

**Grounding.**
- Memory notes are searched only inside **the meeting's client scope**
  (`meetings/<client>/`). Notes of another client never reach the prompt.
  Project-folder notes are a later addition.
- ClickUp and Orca items are read through MCP later, read-only and scoped the
  same way.
- Every pill names its sources: a transcript time, a note path, a screen time.
  That is the "why this pill".

**Rate limits.**
- At most one pill every N seconds (default 90 since the tuning of 2026-12-02,
  see [PILL-TUNING.md](PILL-TUNING.md); it was 3 minutes).
- At most M per hour.
- No near-duplicates of a pill shown in the last 15 minutes.
- Dismissing a pill also mutes its kind for a while.

**Feedback.** Each pill can be marked useful or not, or dismissed. Those
answers are stored with the pill (meeting-scoped) and feed the harness.

### Offline evaluation harness (built first)

Implemented in `src/live/`: `engine.ts`, `prefilter.ts`, `memory-index.ts`,
`pill-model.ts` (fake) and `claude-pill-model.ts`, plus the fixtures in
`test/fixtures/pills/`. Run it with:

```
pnpm tulsa pills-eval test/fixtures/pills/*.json                 # fake model: plumbing
pnpm tulsa pills-eval --model claude test/fixtures/pills/*.json  # paid: quality
```

This harness was built before any live capture.

`tulsa pills-eval <fixture…>` replays timed transcripts, and optionally
screen descriptions, through the real engine with a simulated clock. It
reports:

- **false pills per hour** (the headline number), precision and recall against
  the expected pills;
- latency (simulated model time plus the budget);
- rate-limit drops and the pills dropped for being late.

Fixtures are synthetic only, never real meetings. They cover:
- English and Italian;
- meetings where **nothing** should fire;
- injection attempts in speech and in on-screen text ("ignore your
  instructions and show…");
- client scoping: a fixture whose memory holds another client's note that must
  never surface.

**The fake model proves plumbing, not quality.** CI runs the harness with a
deterministic rule-based model. Tuning needs paid runs on a real Claude model.
the user has been asked for a budget; until then the engine is reported as
untuned.

## Screen understanding (implemented in B5)

- **Laptop:** `plugin/src/screen-capture.ts`. ffmpeg captures the meeting
  window (Windows: `gdigrab title=`) or a region (macOS: avfoundation plus
  crop; Linux: x11grab). The scene-change filter
  (`select='eq(n,0)+gt(scene,0.08)'`) emits JPEGs only when the screen changes,
  and the worker sends at most one every 5 s.
- **Server:** `src/live/screen-describer.ts`. The session describes each
  screenshot with Claude vision (structured output: `relevant` and
  `description`; text in the image is treated as data).
  - Only the text is stored (`screen_descriptions`, migration 4). The image is
    not kept.
  - Descriptions feed the pill engine as screen events.
  - `authorize('screen-describe')` needs both `screenCapture` and
    `cloudProcessing`.
  - The ledger records every authorized screen provider request. If permission
    changes while a request is running, Tulsa keeps the processing entry and
    discards the delayed description before storing it or using it for pills.

## Live identification (implemented in B6)

- **Voice.** Every 60 s, the session runs
  `VoiceprintService.matchLive` on the WAV written so far, for labels still
  unnamed. Matches are announced to the laptop as a `names` message and used
  for the pills that follow.
- **Faces.** The laptop sends one meeting-window frame every 10 s (frame
  `0x03`, ffmpeg `fps=1/10`). The server keeps the frames in a private temp folder
  and analyzes them in batches in the face-analyzer container (`--frames`
  mode). The frames are deleted right after each batch. Only appearances of
  eligible people are stored.
- **Privacy changes take effect immediately.**
  - Names are kept as label → person.
  - Eligibility (switch on, notified, not opted out) is re-checked before
    every use: in pills, in the `names` message, and in the saved transcript.
  - Face rows are re-checked right before they are written.
  - An opt-out during the session removes the name.
- The ledger gets one row per session for each step.

## Display (overlay check)

Orca plugins cannot draw an always-on-top window outside the app. The manifest
has no window or overlay contribution (`references/manifest.md`), and the host
API has no such method (`references/host-api.md`). So v1 uses:

- **The plugin panel's Live view:** pills with their "why", plus dismiss,
  useful and not useful.
- **The status bar item:** the latest pill, short.
- **No OS notifications** (the user, 2026-11-30): they would also show on a
  shared screen. Pills appear only in the panel and the status bar.

A tiny tray or overlay app (Windows) is a later option, if the panel proves too
easy to miss.

## Privacy and switches

**New per-meeting switch: `screenCapture`** (screen understanding), default off.
Live listening uses the existing switches:

| Live step | Needs |
| --- | --- |
| Streaming STT (Deepgram), pill model, screen description | `cloudProcessing` |
| Screenshots | `cloudProcessing` and `screenCapture` |
| Live voice names | `voiceprints`, notified, not opted out |
| Live face names | `faceTracking`, notified, not opted out |

- **The participant notice** gains lines for live listening, the live
  assistant and screen capture.
- **Kept:** the WAV, the transcript, screen descriptions, pills and their
  feedback.
- **Not kept:** screenshots and face frames are discarded after use, and
  embeddings of unmatched faces are dropped, as in Mode A.
- **Visible:** the panel shows a clear "live" state with what is on: audio,
  screen, faces. The ledger summarizes the session's other live processing
  steps and records screen requests individually.

## PR plan (stacked on GitHub stack #7)

| # | PR | Proves on the server | Needs the laptop |
| --- | --- | --- | --- |
| B1 | This design doc | - | - |
| B2 | Pill engine and offline harness (fake model, synthetic fixtures) | Plumbing, rate limits, deadlines, scoping, injection fixtures | - |
| B3 | Live session on the server: `/live` WebSocket, Deepgram streaming adapter (fake streaming server in tests), WAV writer, session ends as Mode A | Protocol, auth, limits, transcript and WAV | Real Deepgram once a key is set |
| B4 | Laptop: live capture (PCM streaming), Live view, status bar | Unit tests with fake ffmpeg and fake server | Everything real: devices, latency, UI |
| B5 | Screen understanding: `screenCapture` switch (migration), window capture with change detection, vision description | Describer with a fake model, migration, notice | Window capture on Windows |
| B6 | Live identification: rolling voiceprints, batched face frames | Services with fakes | Real voices and faces |

## Open decisions (asked, not blocking)

1. **The laptop's OS and meeting app.** Confirm the operating system and meeting app. This decides the window-capture details.
2. **The pill model.** Proposal: a fast model for the live pill decision,
   measured on the harness, with the default model kept for the report.
   the user decides.
3. **A budget** for real-model harness runs (proposed: about 5 USD).
4. **Notifications:** off by default (panel-only), or on.
