# Tulsa code analysis, December 2026

Scope: the whole repository at the top of stack #7 (`feat/meeting-windows`,
PRs #4 to #22 on top of the merged #1 to #3):

- the service (`src/`, about 6,500 lines);
- the Orca plugin (`plugin/src/`);
- the face-analyzer container;
- tests (193 cases), CI and docs.

Method:
- my own pass over the code;
- two independent reviews, one for correctness and one for security and
  privacy, each checked against the code and reproduced where marked;
- a coverage run (v8).

Findings are ranked by impact. Each has an id (F1 and up) that the proposals
and PRs refer to.

## Summary

The core privacy design holds:
- Every content-processing step goes through `authorize()`.
- Every HTTP, MCP and WebSocket endpoint checks the token with a timing-safe
  compare.
- Prompts escape untrusted text.
- No process is spawned through a shell.
- Docker runs locked down.

The weak spots are in the newest code, the live sessions (Mode B):
- **Unhandled promise rejections** can crash the whole process, and every live
  transcript with it.
- A **crafted WAV** can hang the event loop.
- Several **retention gaps** keep derived data after an opt-out or a switch-off.
- The parts that only run on the laptop (plugin worker, panel) have **no
  tests**.

## Findings

### High

| Id | Finding | Where | Evidence |
| --- | --- | --- | --- |
| F1 | **Unhandled rejections crash the process.** `void engine.push()` (a spent OpenAI budget rethrows), `void #identify()`, the WAV writer queue and `saveLivePill` after a meeting delete can all reject with no handler. Node 24 then exits: every live session dies, and its transcript is lost (written only at the end). | `src/live/session.ts`, `src/live/wav-writer.ts`, `src/live/engine.ts` | Reproduced (budget case) |
| F2 | **A crafted WAV hangs the event loop.** A WAV with `channels=0` makes the frame count `Infinity`, and the decode loop never ends. Reachable by uploading `x.wav`, then voice enroll or identify. | `src/biometrics/wav.ts` | Reproduced (60-byte file) |
| F3 | **An agent can approve its own action items over MCP.** The "surfaced to the user" gate is only `proposalRef` being set. Any MCP client can set it with `mark_action_item_surfaced`, then call `approve_action_item`. `record_notified` likewise lets an agent make someone eligible for biometrics. | `src/mcp/server.ts` | Code reading |

### Medium

| Id | Finding | Where |
| --- | --- | --- |
| F4 | **An opt-out leaves voice-derived names behind.** Face appearances are purged, but speaker names from voiceprints (and the participant links) stay in transcripts. | `src/store/store.ts`, `src/biometrics/voiceprints.ts`, `src/live/session.ts` |
| F5 | **Live session end is not single-flight.** A second `end()` (stop, then close) resolves at once, so a quick reconnect can read a half-written transcript or WAV. A reconnect with no speech also resets the status to `created`. | `src/live/session.ts` |
| F6 | **Uploads can destroy media.** A failed upload with the same name deletes the good file, and an upload named `live.wav` overwrites the live recording. | `src/ingest/service.ts` |
| F7 | **Time bases are inconsistent after a reconnect.** Segments are offset by earlier audio, but face frames, pills and screen descriptions are session-relative. Face track labels also collide across batches. | `src/live/session.ts` |
| F8 | **One token for everything.** The MCP gateway token can also call the full HTTP API: delete meetings, run biometrics, lift opt-outs. | `src/http/server.ts`, `src/mcp/http.ts`, `src/live/session.ts` |
| F9 | **Linux, macOS and region capture grab a fixed screen rectangle.** If the meeting window moves or something covers it, other content is captured. | `plugin/src/screen-capture.ts` |
| F10 | **A voice label is given up on too early.** Retries count even when the label had too little speech to try. | `src/live/session.ts`, `src/biometrics/voiceprints.ts` |
| F11 | **Live capture dying on the laptop is not reported.** ffmpeg exits after start and the panel still says live. | `plugin/src/live-client.ts`, `plugin/src/worker.ts` |

### Low

| Id | Finding | Where |
| --- | --- | --- |
| F12 | Screen descriptions stay after screen capture is turned off. Nothing reads them yet. | `src/store/store.ts` |
| F13 | Orphan face frames (`live-frames-*`, `live-batch-*`) stay after a crash. There is no startup sweep. | `src/live/session.ts` |
| F14 | No quotas. Uploads can fill the disk, Docker runs have no concurrency limit, and `readWav` loads whole files (OOM risk on hours-long WAVs). | several |
| F15 | `GET /meetings?limit=abc` returns 500. `.txt` imports without speaker names collapse into one segment and lose their timestamps. | `src/http/server.ts`, `src/ingest/importers.ts` |
| F16 | No brute-force throttling. The token floor is 16 characters, and unauthenticated WebSocket sockets have a 1 MB payload limit. | `src/http/server.ts`, `src/live/session.ts` |
| F17 | Plain `http`/`ws` is accepted to any host, not only loopback or Tailscale. | `plugin/src/client.ts`, `src/config/config.ts` |
| F18 | MCP has no client scoping: any caller sees every client's meetings. | `src/mcp/server.ts` |
| F19 | Memory notes of deleted meetings, or of meetings with cloud processing off, can still feed cloud pills of the same client. | `src/live/memory-index.ts` |

### Tests and coverage

Line coverage is 75% overall. By area:

| Area | Line coverage |
| --- | --- |
| Store, policy, ingest, report, engine | 90 to 100% |
| `plugin/src/worker.ts` | 0% |
| `plugin/src/panel.tsx` | 0% |
| `src/cli/main.ts` | 0% |
| `src/mcp/main.ts` | 0% |

The plugin worker can be imported in plain Node, since it uses `orca/worker`
types only, so it can be tested with a fake `orca` object. The panel needs
Orca's test runtime, which only the desktop app ships.

### Docs and DX

- **The README is stale.** It covers three switches (there are four), and
  doesn't cover Mode B, the CLI commands or how to run the service.
- There is no single "run it on the server" page (systemd user unit, env file,
  face-analyzer build).
- `docs/ROADMAP.md` lags `docs/MODE-B.md`.

### Performance

At today's data volume nothing is urgent.
- `store.search` parses up to 500 transcripts per call (fine for hundreds of
  meetings).
- `readWav` is O(file size) in memory (F14).

## Proposals

Value and effort are 1 to 3 (3 is high). "the user" means a product decision,
an account or a behaviour change that is his to make.

### Fixes (one PR each; P1 to P8 implemented in this batch, P9 next)

| # | Proposal | Fixes | Value | Effort | Risk |
| --- | --- | --- | --- | --- | --- |
| P1 | Live sessions never take the process down: catch every fire-and-forget promise, stop pills (not the session) when the budget is spent, add a process-level last-resort handler that logs the error name only | F1 | 3 | 1 | low |
| P2 | Harden the WAV parser: validate the format, cap sizes, bounds-checked chunks | F2 | 3 | 1 | low |
| P3 | Single-flight session end; restore the previous status; refuse to delete a meeting while it is live | F5 | 2 | 1 | low |
| P4 | Opt-out and switch-off also remove voice-derived names, screen descriptions and orphan frames (startup sweep) | F4, F12, F13 | 3 | 2 | low |
| P5 | Atomic uploads (temp file, then rename); reserved names refused | F6 | 2 | 1 | low |
| P6 | Live time bases: offset pills, screen and face times on reconnect; unique track labels per batch; count voice retries only when tried | F7, F10 | 2 | 1 | low |
| P7 | Report live capture dying on the laptop (`onExit`), and test the plugin worker with a fake `orca` | F11, coverage | 2 | 2 | low |
| P8 | Input validation: `limit` and other query numbers; timestamped `.txt` imports keep their timestamps | F15 | 1 | 1 | low |
| P9 | README rewrite and a "run on the server" guide (second batch) | Docs | 2 | 1 | none |

### Additions and new directions

| # | Proposal | Value | Effort | Risk | Status |
| --- | --- | --- | --- | --- | --- |
| D1 | **Participation analytics.** Talk time per speaker, interruptions, longest monologue and question count, from the transcript alone (no cloud, no biometrics). Shown in the meeting detail, the panel and MCP. Not in the memory note: it is long-lived and read by agents, and opt-outs can't reach it. | 2 | 1 | low | Implemented in this batch |
| D2 | **Pre-meeting brief.** Before a meeting with a client: the open action items of that client, the last decisions and the last meeting date, from Tulsa's own store (not the notes in `~/memory`). Exposed as MCP `meeting_brief` and shown on a meeting before it is recorded, where a live session is started. | 3 | 2 | low | Implemented in this batch |
| D3 | **Commitment tracker across meetings.** When a later meeting mentions an open action item (owner plus key terms), propose "maybe done" or "slipping". Needs an LLM call per meeting, or a careful heuristic, plus a UX decision. | 3 | 3 | medium | Second batch: local heuristic, proposals only |
| D4 | **Ask your meetings.** Questions over transcripts and notes with citations (MCP `ask`), scoped by client. Uses the existing LLM, and needs a decision on which meetings may be sent to a cloud model for this. | 3 | 2 | medium | Second batch: cloud only for meetings that allow it |

### For the user (not implemented: decision, account or behaviour change)

- **F3, MCP approvals.** Options:
  - (a) move `approve`/`reject`, `record_notified` and `record_consent` out of MCP, to the CLI and plugin only;
  - (b) make the bot item reference server-issued and one-time;
  - (c) keep as is.

  Recommendation: (b) for approvals and (a) for notices and consent.
  **Decided 2026-12-02: implemented as recommended.**
- **F8, scoped tokens** (decided 2026-12-02: implemented, with a single-token migration path). Separate tokens for MCP (read), the API and live, plus an admin token for opt-out lifting. This changes how the MCP gateway and the plugin are configured.
- **F9, window-accurate capture on Linux** (second batch: done with `-window_id`; still to test on his Xorg session). Use `x11grab -window_id` and re-locate the window every few seconds. It needs testing on his Xorg session, and pausing when the window is covered is a UX choice.
- **F14, quotas** (second batch: the keys exist, all off by default; he picks the values). Disk quota per meeting and in total, and a concurrency limit for Docker and STT. The values are his.
- **F16 and F17** (decided 2026-12-02: implemented with F8). A stricter token policy, and refusing plain `http` outside loopback and Tailscale. Both change configuration that already works.
- **F18, client scoping in MCP.** This depends on who will hold MCP tokens.
- **F19.** Whether notes of deleted or cloud-off meetings may ground future cloud pills.
- **D1 in the memory note.** Decided 2026-12-02: no, participation stays in Tulsa only.
- **D3 and D4** (above).
- **Pending from before:** the OpenAI key for pill tuning and latency measurement.
