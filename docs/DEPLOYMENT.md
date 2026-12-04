# Deploying Tulsa

This page sets Tulsa up as a long-running service. It covers:
- the HTTP API with live sessions, for the Orca plugin;
- the MCP server over HTTP, for gateways;
- the optional voice and face pieces.

The examples use systemd user units and a checkout at `~/tulsa`. If you use another checkout path, update `WorkingDirectory` in the units.

## 1. Build

```sh
cd ~/tulsa
mise install          # Node 24, pnpm 10
pnpm install
pnpm check
pnpm build            # writes dist/
```

Check free disk first with `df -h /` (the face-analyzer image is about 1 GB).

## 2. Environment file

All configuration lives in `~/.config/tulsa/env`, outside the repo. Start from
the commented example:

```sh
mkdir -p ~/.config/tulsa
cp .env.example ~/.config/tulsa/env
chmod 600 ~/.config/tulsa/env
```

Set at least the following.

| Key | Value |
| --- | --- |
| `TULSA_BIND` | `127.0.0.1:8787` for a local client or `<tailnet-ip>:8787` for a remote client |
| `TULSA_API_TOKEN`, `TULSA_LIVE_TOKEN`, `TULSA_MCP_TOKEN`, `TULSA_ADMIN_TOKEN` | One per role, each `openssl rand -hex 32`, all different. See [Tokens](#tokens) |
| `ELEVENLABS_API_KEY` | Speech-to-text for files and live: ElevenLabs Scribe is the default (`TULSA_STT_PROVIDER`). See [Transcription and sensitive clients](#transcription-and-sensitive-clients) |
| `OPENAI_API_KEY` | Reports and meeting questions (`gpt-6.2-sol`), and live pills (`gpt-6-luna`) |
| `ANTHROPIC_API_KEY` | Screen understanding (Claude), and Claude for anything you switch back to it (`TULSA_REPORT_PROVIDER=anthropic`, ...) |
| `TULSA_OWNER_NAME` | Your name, for the mic channel of laptop recordings |
| `TULSA_ORCA_BOT` | The Orca bot that receives proposed action items |

To set the Deepgram key, run the following in an interactive terminal. Python
prompts without echoing the key or passing it as a command-line argument.
Writing to the existing file preserves its permissions.

```sh
python3 - <<'PYTHON'
from getpass import getpass
from pathlib import Path
import re

path = Path.home() / ".config/tulsa/env"
lines = path.read_text().splitlines()
key = getpass("Deepgram API key: ")
if not key:
    raise SystemExit("Empty key; file unchanged")
lines = [line for line in lines if not re.match(r"^\s*#?\s*DEEPGRAM_API_KEY=", line)]
lines.append("DEEPGRAM_API_KEY=" + key)
path.write_text("\n".join(lines) + "\n")
PYTHON
```

### Transcription and sensitive clients

Speech-to-text runs on **ElevenLabs** by default for files and live audio. Deepgram, OpenAI and local stay selectable
with `TULSA_STT_PROVIDER` and `TULSA_LIVE_STT_PROVIDER`.

- **EU and retention.** ElevenLabs' EU data residency
  (`ELEVENLABS_BASE_URL=https://api.eu.residency.elevenlabs.io`) and zero
  retention (`ELEVENLABS_ZERO_RETENTION=1`) are **Enterprise-only**. Without
  Enterprise, audio is processed and kept under ElevenLabs' default terms,
  outside Tulsa's control.
- **For sensitive meetings, turn cloud processing off when creating the meeting.**
  This applies the privacy gate to every cloud provider, including language
  models. For local transcription, configure `TULSA_STT_PROVIDER=local`
  and install the [sherpa-onnx models](STT.md#local-sherpa-onnx-no-cloud).
- **Deepgram** remains the option for an EU endpoint and zero retention on a
  normal plan (`TULSA_STT_PROVIDER=deepgram`,
  `DEEPGRAM_BASE_URL=https://api.eu.deepgram.com`).

Reports and meeting questions run on **OpenAI** (`gpt-6.2-sol`). Screen
understanding stays on Claude, and pills on `gpt-6-luna`. Each switches back
with `TULSA_REPORT_PROVIDER`, `TULSA_ASK_PROVIDER`, `TULSA_SCREEN_PROVIDER` (see
[MODELS.md](MODELS.md)).

A few rules for this file:
- Keys live only here. Never put them in the repo, in logs or in a prompt.
- `~` is expanded by Tulsa itself, so paths like `TULSA_DATA_DIR=~/.local/share/tulsa` work under systemd too.
- The file is read by both `node --env-file` and systemd's `EnvironmentFile`. Keep one `KEY=value` per line, with no quotes and no inline comments after values.

### Tokens

Each role has its own token (F8, decided on 2026-12-02):

| Token | Who holds it | What it allows |
| --- | --- | --- |
| `TULSA_API_TOKEN` | Plugin (API token) | The HTTP API: meetings, uploads, reports, people, notices |
| `TULSA_LIVE_TOKEN` | Plugin (live token) | Live sessions on `/live` only |
| `TULSA_MCP_TOKEN` | An MCP gateway | MCP read tools only. Never write tools, never `ask_meetings` (no cloud calls) |
| `TULSA_ADMIN_TOKEN` | You, rarely | Deleting meetings over HTTP; the full MCP surface over HTTP |

Rules for these tokens:
- Each must be at least 32 characters, varied, and different from the others.
- `openssl rand -hex 32` gives a good one.
- After 20 failed attempts from one address within 10 minutes, that address is
  refused for 15 minutes.

**Migrating from one token.** An env file with only `TULSA_API_TOKEN` keeps
working: that token serves every role, as before, and the service logs
`auth.single_token` at start. To switch:

1. Generate the three new tokens and add `TULSA_LIVE_TOKEN`, `TULSA_MCP_TOKEN`
   and `TULSA_ADMIN_TOKEN` in one edit. Once any of them is set, all four are
   required, and a short or repeated one is refused at start.
2. If the existing `TULSA_API_TOKEN` is shorter than 32 characters, replace it
   too.
3. Restart the services.
4. In the plugin, enter the live token in "Live token". Keep the API token as
   it is.
5. Give a gateway the MCP token, not the API token.

**Plain HTTP.** Tulsa speaks plain HTTP, so it only listens on loopback or a
Tailscale address: `0.0.0.0` and LAN addresses are refused. The plugin also
refuses `http://` to anything other than loopback, Tailscale addresses or
MagicDNS names (`tulsa`, `*.ts.net`).

### Optional: voice and face identification

Both need `TULSA_TEMPLATE_KEY` (`openssl rand -base64 32`), which encrypts the
templates. Without it, biometrics stay off.

- **Voice:** set `TULSA_VOICE_MODEL` to a sherpa-onnx speaker-embedding model
  file. `.env.example` says which one.
- **Faces:** build the container once, then set the analyzer:

  ```sh
  docker build -t tulsa-face-analyzer:0.1.0 face-analyzer
  ```

  ```
  TULSA_FACE_ANALYZER=docker
  TULSA_FACE_IMAGE=tulsa-face-analyzer:0.1.0
  ```

  See [face-analyzer/README.md](../face-analyzer/README.md).

### Optional: limits

Every limit is off (0) by default. The following values are examples.

```
# 5 GiB per meeting, 100 GiB for all meeting media
TULSA_QUOTA_MEETING_BYTES=5368709120
TULSA_QUOTA_TOTAL_BYTES=107374182400
TULSA_MAX_STT_JOBS=2
TULSA_MAX_FACE_JOBS=1
TULSA_MAX_LIVE_SESSIONS=2
```

The values are yours to pick. They are explained in `.env.example`.

## 3. systemd user units

`~/.config/systemd/user/tulsa.service` runs the HTTP API and live sessions:

```ini
[Unit]
Description=Tulsa meeting service (HTTP API and live sessions)
After=network-online.target

[Service]
WorkingDirectory=%h/tulsa
EnvironmentFile=%h/.config/tulsa/env
ExecStart=%h/.local/bin/mise exec -- node dist/cli/main.js serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`~/.config/systemd/user/tulsa-mcp.service` runs MCP over HTTP. You only need it
for an MCP gateway, see [MCP.md](MCP.md):

```ini
[Unit]
Description=Tulsa MCP server (streamable HTTP, read-only)
After=network-online.target

[Service]
WorkingDirectory=%h/tulsa
EnvironmentFile=%h/.config/tulsa/env
Environment=TULSA_MCP_BIND=127.0.0.1:8788
ExecStart=%h/.local/bin/mise exec -- node dist/mcp/main.js http
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Local agents on the server use the stdio transport instead, started by the agent
itself:
- Claude Code and other agents (read-only):
  `~/.local/bin/mise exec -C ~/tulsa -- node --env-file ~/.config/tulsa/env dist/mcp/main.js stdio`;
- the configured Orca bot only: the same command with `stdio --write`.

`mise exec -C` picks Node 24 from the repo's `mise.toml` whatever the agent's
PATH is.

Enable and start the units:

```sh
systemctl --user daemon-reload
systemctl --user enable --now tulsa.service
loginctl enable-linger "$USER"   # keep user services running without a login session
```

Check that it runs:

```sh
systemctl --user status tulsa.service
journalctl --user -u tulsa.service -n 20
# Use this for the default loopback bind:
curl --fail --show-error --silent http://127.0.0.1:8787/health
# Use this instead when TULSA_BIND is the tailnet IPv4 address:
curl --fail --show-error --silent "http://$(tailscale ip -4):8787/health"
```

When Tulsa binds to its tailnet address, use that address for the local
health check. From another tailnet device, use your server's MagicDNS name.

Logs carry ids, counts and statuses only, never transcript text or keys.

## 4. Connect the laptop

In the Orca plugin, enter the URL that reaches your Tulsa API and the token. See
[plugin/README.md](../plugin/README.md). Capture always runs on the laptop,
never on the server.

## 5. Update

```sh
cd ~/tulsa
git pull --ff-only
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm check && mise exec -- pnpm build
systemctl --user restart tulsa.service tulsa-mcp.service
```

Store migrations run on start. They are append-only, so an older database is
upgraded in place.

## Data and backups

| What | Where |
| --- | --- |
| Database and media (recordings, `live.wav`) | `TULSA_DATA_DIR` (default `~/.local/share/tulsa`) |
| Meeting notes | `TULSA_MEMORY_ROOT` (default `~/memory`) |
| Keys and settings | `~/.config/tulsa/env` |

Back up the data folder with the service stopped, or take a consistent copy of
the database while it runs:
`sqlite3 ~/.local/share/tulsa/tulsa.db ".backup /path/to/tulsa-backup.db"`.

Keep `TULSA_TEMPLATE_KEY` with the backup. Without it, the encrypted templates
can't be read.

Keep meeting content out of source control and shared storage.
