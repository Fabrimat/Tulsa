# Tulsa

Meeting intelligence for Orca, running on your own server. Tulsa does
two things:

- **After a meeting (Mode A).** You upload a recording or import a
  Teams/Meet/Zoom transcript. Tulsa produces:
  - a transcript with speakers;
  - a report: summary, decisions and action items;
  - a distilled note in central memory (`~/memory`);
  - action items proposed to you as Orca bot items.
- **During a meeting (Mode B, live copilot).** The Orca plugin streams your mic
  and the meeting audio to Tulsa. Tulsa transcribes live and shows short
  **pills** (a decision just taken, an open question, a relevant earlier fact)
  in the panel and the status bar.

Nothing reaches agents or external tools until you approve it. Tulsa proposes;
you decide.

## What you get

| Feature | Where |
| --- | --- |
| Transcripts from uploads (ElevenLabs by default; Deepgram, OpenAI or local) or imported `.vtt`/`.srt`/`.txt` | API, CLI, plugin |
| Report, memory note, proposed action items | API, CLI, MCP, plugin |
| Live transcript and pills, optional screen understanding | Plugin (`/live` WebSocket) |
| Brief before a meeting: open items, recent decisions | MCP `meeting_brief`, plugin |
| Commitments from earlier meetings that came up (maybe done, slipping) | MCP `commitment_updates`, plugin |
| Participation: talk time, turns, questions, interruptions per speaker | MCP `get_meeting`, plugin |
| Questions over a client's meetings, with citations | MCP `ask_meetings` |
| Voice and face identification (opt-in, notified people only) | CLI, plugin |
| What was processed where (processing ledger) | Every meeting |

## Privacy switches

Every meeting has four switches. You set them; Tulsa enforces them on every
step through one choke point (`authorize()` in `src/privacy/policy.ts`).

| Switch | Default | Allows |
| --- | --- | --- |
| Cloud processing | none: you choose when creating the meeting | Cloud speech-to-text, Claude/OpenAI for reports, pills and answers |
| Voiceprints | off | Naming speakers by voice |
| Face tracking | off | "On camera" from video or live frames |
| Screen capture | off | Live descriptions of the meeting window (text only, no images kept) |

Rules that hold whatever the switches say:
- Biometric identification only applies to people recorded as notified.
- Anyone who refuses or withdraws consent is excluded everywhere, and their
  voice-derived names are removed.
- Templates are encrypted with `TULSA_TEMPLATE_KEY`. Lifting an opt-out and
  deleting templates are CLI-only.

Tulsa writes a ready notice for participants and keeps track of who was
notified. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start (development)

```sh
mise install        # Node 24, pnpm 10
pnpm install
pnpm check          # typecheck, lint, test, Node load check
pnpm build
```

Try it with fake providers and synthetic data:

```sh
export TULSA_DATA_DIR=$(mktemp -d) TULSA_MEMORY_ROOT=$(mktemp -d)
export TULSA_STT_PROVIDER=fake TULSA_LLM_PROVIDER=fake
id=$(pnpm -s tulsa create --title "Synthetic sync" --client internal --cloud no)
pnpm -s tulsa ingest "$id" test/fixtures/teams.vtt
pnpm -s tulsa report "$id"
pnpm -s tulsa show "$id"
```

Never commit keys or real meeting content. Tests and fixtures use synthetic
data only.

## Run it

- **Thin clients:** see [server mode](docs/SERVER.md) and the [client API](docs/API.md).
- **Browser app (PWA):** see [docs/WEB.md](docs/WEB.md).
- **Deployment:** see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). It covers the env file,
  systemd user units for the API and MCP, the face-analyzer image and limits.
- **Configuration:** environment variables only. They are listed with comments
  in [`.env.example`](.env.example); the real file lives at
  `~/.config/tulsa/env`, outside the repo.
- **CLI:** `pnpm tulsa help` (or `node dist/cli/main.js help`).

## Parts

| Part | Folder | Docs |
| --- | --- | --- |
| Service: HTTP API, live sessions, store, providers | `src/` | [ARCHITECTURE](docs/ARCHITECTURE.md), [MODE-B](docs/MODE-B.md) |
| MCP server (stdio and streamable HTTP) | `src/mcp/` | [MCP](docs/MCP.md) |
| Orca plugin (panel, recorder, live client) | `plugin/` | [plugin/README](plugin/README.md) |
| Face analyzer container | `face-analyzer/` | [face-analyzer/README](face-analyzer/README.md) |

Also see [docs/ROADMAP.md](docs/ROADMAP.md), and the code analysis with its
open questions in [docs/ANALYSIS-2026-12.md](docs/ANALYSIS-2026-12.md).

## License

Tulsa is licensed under the [Apache License 2.0](LICENSE). Third-party software, SDKs and model weights have their own terms. See [NOTICE](NOTICE) and the [third-party license inventory](docs/THIRD_PARTY.md).
