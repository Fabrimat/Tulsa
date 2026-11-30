# Roadmap

## Mode A: after the meeting (in progress)

Delivered in small PRs, at most three open at a time.

1. **Skeleton.** Stack, toolchain, CI, data model, store, per-meeting
   processing switches, participant notices and notified records, encrypted
   biometric template storage.
2. **Ingest.** File upload, the transcript importer (`.vtt`, `.srt`, `.txt`)
   and the STT adapter (Deepgram with diarization, plus a fake), producing a
   stored transcript.
3. **Report.** The summarizer (summary, decisions, action items), the memory
   note in `~/memory/meetings/<client>/`, and action items proposed as Orca bot
   items.
4. **MCP server.** `list_meetings`, `get_meeting`, `search`, `action_items`,
   `notice`, and approval tools.
5. **Orca plugin.** Panel (meetings, switches, ledger, upload) and a palette
   command.
6. **Speaker identification** (voice implemented: sherpa-onnx, enroll and identify, CLI and HTTP). Voiceprint enrollment and matching, run locally
   on server, for notified people who did not opt out. Includes the template view and delete
   UI.
7. **Face tracking** (core implemented: enroll, identify, appearances; the real analyzer waits on where video is decoded). Recorded video only, local ONNX models, notified people
   who did not opt out.
8. **Laptop capture.** Recording from Orca desktop and uploading to tulsa.
   Mic and system audio go on two channels of one WAV file (plugin, ffmpeg).
   Tulsa transcribes each channel separately: the mic is "me", the system
   channel is diarized.

## Mode B: live copilot (design only, no code yet)

Gate: start only after about 10 real meetings have gone through Mode A, so its
prompts, notes and action items are proven.

Concept: during a meeting, short on-screen "pills" in Orca desktop. Examples:
a decision just made, an action item with its owner, a question that is still
open, a fact pulled from memory ("last time with this client we agreed X").

What Mode A already keeps open for it:
- **Streaming ingest.** `SttProvider` is an adapter. A streaming variant (the
  Deepgram live websocket) can emit the same `TranscriptSegment` shape
  incrementally.
- **Speaker identification.** `VoiceprintExtractor` and `FaceTracker` work on
  spans or frames, not whole files, so live audio and video frames can reuse
  them. Enrolled templates and notified records are shared with Mode A.
- **The same switches and ledger.** A live session is a `Meeting` with the same
  `ProcessingSettings`. Each live step goes through `authorize()` and writes
  `ProcessingEvent`s, so Mode B gets the same visibility.
- **Pills reuse report types.** A pill is a `Decision`, a proposed
  `ActionItem` or a memory hit. At the end of the meeting the accumulated items
  become the normal Mode A report.
- **Capture already on the laptop.** Mode B's audio and video capture extends
  the laptop recording from slice 8. server keeps processing.

Open questions for Mode B: latency budget per pill, how the notice text changes
for live identification, and whether pills are visible only to the user or
shareable.
