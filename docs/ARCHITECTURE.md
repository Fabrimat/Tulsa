# Tulsa architecture

Tulsa turns a meeting recording, or a transcript you already have, into a
transcript with speakers, a report (summary, decisions, action items), a
distilled note in central memory, and action items proposed to the user as Orca
bot items. Nothing goes to agents or external tools until he approves it.

This document covers Mode A (after the meeting). Mode B (the live copilot) is
designed in [MODE-B.md](MODE-B.md).

## Principles

1. **Glue over platform.** Tulsa doesn't build its own speech-to-text,
   diarization or meeting bot. It uses a cloud STT provider behind an adapter,
   imports transcripts Teams, Meet and Zoom already produce, and plugs in
   existing models for voice and face identification.
2. **The user decides, Tulsa makes it visible.** Compliance (who may be
   recorded, which client allows which processing) is the user's
   responsibility. Tulsa enforces the per-meeting switches the user sets, shows
   what was processed and where, and helps inform participants. It holds no
   built-in client blocklist.
3. **Content stays home.** Raw audio, video, transcripts and biometric templates
   live only in Tulsa's own storage. Only the distilled note goes to central
   memory.
4. **Propose, never act.** Tulsa doesn't write to ClickUp, Slack, GitHub or any
   other external system by itself.

## Stack: TypeScript on Node 24

- The Orca plugin (panel, palette command) is TypeScript. Sharing types between
  the service, the MCP server and the plugin removes a whole class of drift.
- Both the official MCP SDK and the Anthropic SDK are first-class in TypeScript.
- An earlier transcription app (Deepgram plus Claude) is TypeScript/Node,
  so its patterns carry over.
- Node 24 ships `node:sqlite`, so storage needs no native dependency. That
  matters on both server and the laptop.
- Tooling: pnpm, `tsc` (strict), ESLint (typescript-eslint strict), Vitest.
  `mise.toml` pins Node and pnpm, and CI runs the same versions through
  `jdx/mise-action`.

Alternatives considered: Go, which MCP gateway uses, has no plugin story in Orca
and a weaker LLM SDK. Python has the best ML ecosystem, but the ML here sits
behind cloud APIs or small sidecars, so it doesn't need to own the service.

## Where things run

```
 Laptop (Orca desktop)                     server (headless, CPU)
 ┌───────────────────────────┐            ┌──────────────────────────────────────┐
 │ Orca plugin "Tulsa"       │  HTTPS     │ tulsa service (Node)                 │
 │  - meetings panel         │  over      │  - HTTP API (token, loopback default)│
 │  - upload / record cmd    ├──Tailscale─►  - pipeline: ingest → report         │
 │  - capture (follow-up)    │            │  - SQLite + media dir (own storage)  │
 └───────────────────────────┘            │  - MCP server (stdio / HTTP)         │
                                          └──┬──────────┬──────────┬─────────────┘
                                             │          │          │
                              cloud STT  ◄───┘          │          └──► ~/memory (memory index)
                              Claude API ◄──────────────┘               orca bot item add
                              (only if the meeting allows cloud)
```

- **Capture** happens on the laptop, never on server, which has no audio
  devices. Mode A takes uploads first; recording from the laptop is a follow-up
  slice.
- **Processing** happens on tulsa. CPU-only work (import, matching small
  embeddings, writing notes) runs locally. Heavy STT runs in the cloud, and only
  when the meeting has `cloudProcessing` on.

## Pipeline (Mode A)

```
upload/import ─► Meeting (client tag, settings) ─► Transcript (segments, speaker labels)
                                                     │
                     voiceprint/face match (opt-in) ─┤  label → person, notified and not opted out
                                                     ▼
                                   Report (summary, decisions) + ActionItems (proposed)
                                                     │
                              ┌──────────────────────┼──────────────────────┐
                              ▼                      ▼                      ▼
                     memory note (~/memory)   Orca bot items          processing ledger
                     scoped per client        (approve / reject)      shown in report + UI
```

1. **Create the meeting.** It needs a title, a client tag (`internal` or a
   client slug) and an explicit `cloudProcessing` choice. Voiceprints and face
   tracking default to off.
2. **Ingest.** There are two paths:
   - *Import* `.vtt`, `.srt` or `.txt` transcripts from Teams, Meet or Zoom.
     Speaker labels come from the file. No STT runs, and this step always runs
     locally.
   - *Transcribe* audio or video through the `SttProvider` adapter (Deepgram by
     default, with diarization). A fake provider covers tests.
   - *Laptop recordings* use the `mic-system` layout: channel 0 is the
     organizer's microphone, channel 1 the system audio. Deepgram runs with
     `multichannel=true`. The mic channel becomes one speaker, `M1`, named
     `TULSA_OWNER_NAME`. The system channel is diarized into `S1`, `S2`, and so
     on. Separating "me" from "them" this way needs no biometrics. Headphones
     avoid the other participants leaking into the mic channel.
3. **Identify speakers (optional).** See the biometrics section below. Without
   it, names come from participant lists and transcript labels, and unmapped
   speakers stay `Speaker 1`, `Speaker 2`, and so on.
4. **Report.** Claude writes the summary, decisions and action items through
   the `LlmProvider` adapter. Model ids come from config. Keys come from the
   environment and are never logged.
5. **Write the memory note.** A distilled Markdown note goes into the central
   memory folder (see below). The raw transcript is never copied there.
6. **Propose action items.** They are stored with status `proposed`, then
   surfaced as Orca bot items with Approve and Reject options. The lifecycle is
   `proposed → approved | rejected`, and `approved → delivered` happens only
   after approval. Delivery to ClickUp or to agents is a separate, explicit step.

Every step that touches content needs an `Authorization` from
`src/privacy/policy.ts`, and each step appends a `ProcessingEvent` (what, where,
when) to the meeting's ledger. The report and the UI render that ledger.

## Privacy model

Three per-meeting switches decide what may happen. The user sees and sets them.

| Switch | Default | Effect |
| --- | --- | --- |
| `cloudProcessing` | must be chosen | Allows cloud STT and the cloud LLM. When off, only local steps run (import, matching, note). |
| `voiceprints` | off | Matches diarized speakers against enrolled voice templates. |
| `faceTracking` | off | Tracks and identifies faces in recorded video. |

`authorize()` is the only place these switches are checked. Adapters require
the `Authorization` it returns, so the type checker catches a forgotten check.

**Participant notices.** `buildParticipantNotice()` produces a ready text that
says what will happen: recording, transcription, cloud processors, and voice or
face identification. The user sends or pastes it; Tulsa never contacts anyone.
For each person and meeting, a `ParticipantNotice` records when they were
notified and through which channel, plus a biometric consent state (`unknown`,
`given`, `refused` or `withdrawn`).

**Who can be identified.** Biometric data is special-category data (GDPR art. 9),
and compliance is the user's responsibility. the user's decisions of 2026-11-30:
- A notice is enough. When the meeting's switch is on, Tulsa may enroll or match
  voice and face templates for people recorded as notified, with consent
  `unknown` or `given`.
- `refused` or `withdrawn` excludes the person: no template creation and no
  matching. The opt-out is stored on the person (`people.biometric_opt_out_at`),
  so it follows them into every meeting and survives meeting deletion. Only an
  explicit `given` lifts it. `authorize()` requires the opt-out list for
  biometric steps and fails closed without it. `saveTemplate()` refuses to
  create a template for an opted-out person.
- People not recorded as notified stay anonymous speaker labels.

Templates a person already had are kept until the user deletes them (per person
or per kind). They're simply never used again.

**Biometric templates** (voiceprints, face embeddings):
- They belong to a `Person`, never to a meeting.
- They're encrypted at rest with AES-256-GCM. The key is `TULSA_TEMPLATE_KEY`,
  kept outside the repo. Each ciphertext is bound to its template id, person and
  kind through AAD, so a template moved to another person fails to decrypt.
- They're listed by metadata only. Plaintext comes out only for the matcher.
- Users can view and delete them per person or per kind. Deleting a person
  cascades to their templates and notices.
- Without a key configured, biometric features stay disabled.

**Storage.** Raw media, transcripts and templates stay in `TULSA_DATA_DIR`
(SQLite plus a media folder, mode 0700). Deleting a meeting deletes the meeting
and everything Tulsa stores for it: media, transcript, report, action items and
ledger. It doesn't touch the note already written to `~/memory`, or Orca bot
items already created (the user's decision, 2026-11-30). Templates belong to
people, so they stay too.

**Logs.** Logs carry ids, counts, durations and statuses only, never transcript
text, names from meetings or secrets. The `Secret` wrapper redacts keys in JSON,
`inspect` and string conversion.

## Biometrics design (shared with Mode B)

Two adapters, so implementations can change and Mode B can reuse them on live
streams:

- `VoiceprintExtractor`: audio span → embedding (`Float32Array`), with
  `cosine` matching against the templates of eligible people (notified, not opted out).
- `FaceTracker`: video → face tracks (time ranges plus a per-track embedding),
  matched the same way.

Implementations follow glue over platform. None of them is trained by us.

**Voice (implemented):**
- `src/biometrics/` holds `VoiceEmbedder` and `VoiceprintService`.
- The real embedder is **sherpa-onnx** (`sherpa-onnx-node`, a prebuilt CPU
  addon, installed as an optional dependency). It runs a speaker-verification
  ONNX model chosen with `TULSA_VOICE_MODEL`, for example 3D-Speaker ERes2Net
  (512 dimensions, about 40 MB). Embedding runs locally on server, so no
  biometric data goes to the cloud.
- **Enroll** (`tulsa voice-enroll`, or `POST /meetings/:id/voiceprints/enroll`)
  is a human action: "speaker S2 in this meeting is Ada". It reads that
  speaker's speech (up to 30 s) from the meeting's WAV, from the right channel
  for laptop recordings, and stores the embedding encrypted.
- **Identify** (`tulsa voice-identify`, or
  `POST /meetings/:id/voiceprints/identify`) embeds each speaker label and
  compares it, by cosine similarity, with the templates of the people eligible
  for this meeting: notified, and not opted out. It assigns at most one person
  per label (threshold `TULSA_VOICE_THRESHOLD`, default 0.6) and names the
  matched labels in the transcript.
- Templates from a different model are never compared.
- Voice needs the audio as 16-bit PCM WAV, which the laptop recorder writes.
  Other formats would need ffmpeg, which the server host doesn't have.
- Neither enroll nor identify is on MCP, so meeting text can't trigger them.

**Face (implemented):**
- `FaceService` mirrors the voice service:
  - **enroll** is "track F2 in this meeting is Ada";
  - **identify** answers "who is on camera when".
- It sits behind a `FaceAnalyzer` adapter (video → face tracks with one
  embedding each). The same eligibility rules, encrypted templates and
  `assign()` matching apply.
- Only appearances of identified, eligible people are stored
  (`face_appearances`: who, which track, when, score). Embeddings of faces
  that match nobody are dropped after the call. Enroll analyzes the video
  again instead of keeping track embeddings around.
- The real analyzer is the **face-analyzer container** on server (the user's
  choice, 2026-11-30). It uses OpenCV Zoo models: YuNet detector (MIT) and
  SFace embeddings (Apache-2.0).
- Tulsa starts it once per uploaded video with no network, a read-only root
  filesystem and the video mounted read-only. Nothing is installed on the
  host. See [face-analyzer/README.md](../face-analyzer/README.md).
- `TULSA_FACE_ANALYZER=docker` turns it on. `fake` remains for tests.

Both have fake implementations for tests, on synthetic tones and frames only.

## Memory notes (memory index)

The MCP gateway `memory index` namespace and the local `~/memory` folder are the
same store: memory index indexes `~/memory`, and another memory client reads the same
folder. Tulsa runs on server next to that folder, so it writes Markdown files
straight into `TULSA_MEMORY_ROOT` (default `~/memory`). memory index picks them up
through inotify, and Tulsa needs no MCP client for this.

Scope is per client, by folder: `meetings/<client-tag>/<date>-<slug>.md`, with
frontmatter carrying `client`, `project`, `meeting_id`, `source: tulsa` and
`trust: untrusted`. The note holds the summary, decisions, action items and a
short processing section (the switches, and each step with where it ran). It
holds no transcript and no biometric information. Meeting-derived text is
flattened and escaped, so it can't add headings, front matter or links.

Every reported meeting gets a note, client meetings included. There is no
per-meeting memory switch (the user's decision, 2026-11-30). The client tag in
the folder and frontmatter makes the notes easy to find, scope and remove by
hand.

Participation statistics (talk time, turns, questions and interruptions per
speaker) **stay in Tulsa only** and never go into the note (the user's
decision, 2026-12-02). They are computed on demand from the transcript, for
the meeting detail, the panel and MCP `get_meeting`, and are never stored. A
note lasts a long time and other agents read it, while an opt-out can't reach
it; per-person statistics there would amount to a profile.

## Action items as Orca bot items

Orca bots can track items for their owner (`orca bot item add/set`). An item
with status `needs-you` and `--ask/--option` shows quick-reply buttons.

Orca accepts item writes only from a bot's own chat on the Orca host. This is
checked in Orca's `bots.items.*` write methods. So the Tulsa server can't push
items; a dedicated Orca bot (for example `meetings`) pulls them:

1. Tulsa stores action items as `proposed` and has no `proposalRef` yet.
2. The bot, woken by an automation or by Tulsa, asks Tulsa for pending items
   (MCP `action_items`). It adds each one as its own item: title, owner, due
   date, a link back to the meeting, and Approve and Reject quick replies. Then
   it records the item reference in Tulsa (`ActionItemSink` /
   `OrcaBotItemSink`, run in the bot's process).
3. the user answers on the item. The bot relays the answer to Tulsa
   (`approve_action_item` / `reject_action_item`, with the single-use
   `approval_ref` that Tulsa issued once when the item was surfaced), and Tulsa
   records `approved` or `rejected`. At the terminal, `tulsa approve` and
   `tulsa reject` do the same. Notices and consent answers are recorded only by
   a person, in the plugin or the CLI, never over MCP.
4. Only approved items may go to agents or ClickUp, and that step is still
   explicit and separate.

The sink is an adapter with a fake for tests.

## MCP server

It exposes read tools over the store (`list_meetings`, `get_meeting` with the
processing ledger, `search`, `action_items`, `participant_notice`, `people`) and
a few writes that stay inside Tulsa: approval relay (with a single-use reference), surfaced-item references,
and person records. Notices, consent and template deletion are for a person (plugin or CLI). It runs over stdio for local agents and
over stateless streamable HTTP for gateways. Details and setup are in
[MCP.md](MCP.md).

### Registering in MCP gateway (later, documentation only)

Add Tulsa as one more upstream in MCP gateway's admin UI:
- URL: `http://<tailnet-host>:8788/mcp` (see [MCP.md](MCP.md))
- Auth mode: `static`, header `Authorization: Bearer <TULSA_API_TOKEN>`
- Namespace: your choice, for example `tulsa` or alongside `memory index`

Tulsa doesn't depend on MCP gateway and needs no changes to it.

## Orca plugin

The plugin lives in [`plugin/`](../plugin/README.md). It has a sidebar panel
and a palette command:

- The panel lists meetings and creates them, with an explicit cloud choice and
  the voice and face switches. It uploads a local file, writes the report, and
  shows the summary, decisions, action items and the processing ledger.
- The command is **Tulsa: Status**.

Panels have no network access, so the plugin's worker, running on the laptop,
calls Tulsa's HTTP API. The URL is a plugin setting, and the token is an
encrypted plugin secret. Approvals happen on the Orca bot items, not in the
panel. A People card records who was notified (or objects) and runs voice and face enroll and identify through the HTTP API. The plugin also records on the laptop: mic and system audio go on two channels of one WAV file, uploaded with `layout=mic-system`.

## Configuration

All configuration comes from the environment. See [`.env.example`](../.env.example);
keep the real file in `~/.config/tulsa/env`. Secrets never appear in the repo,
logs or prompts.
