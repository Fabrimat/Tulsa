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
   on the server, for notified people who did not opt out. Includes the template view and delete
   UI.
7. **Face tracking** (implemented: enroll, identify, appearances; analyzer container on the server with YuNet and SFace). Recorded video only, local ONNX models, notified people
   who did not opt out.
8. **Laptop capture.** Recording from Orca desktop and uploading to the server.
   Mic and system audio go on two channels of one WAV file (plugin, ffmpeg).
   Tulsa transcribes each channel separately: the mic is "me", the system
   channel is diarized.

## Mode B: live copilot (started 2026-11-30)

the user decided to start Mode B without waiting for real-meeting tests of
Mode A. The design, PR plan and open decisions are in [MODE-B.md](MODE-B.md).
