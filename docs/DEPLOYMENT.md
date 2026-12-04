# Running Tulsa on server

This page sets Tulsa up as a long-running service on tulsa. It covers:
- the HTTP API with live sessions, for the Orca plugin;
- the MCP server over HTTP, for gateways;
- the optional voice and face pieces.

Everything runs as your user, with systemd **user** units. Nothing here changes
Tailscale or other self-hosted services: the API only binds to
server's existing tailnet address.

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
| `TULSA_BIND` | `<tailnet-host>:8787`. The plugin on the laptop reaches the API here |
| `TULSA_API_TOKEN`, `TULSA_LIVE_TOKEN`, `TULSA_MCP_TOKEN`, `TULSA_ADMIN_TOKEN` | One per role, each `openssl rand -hex 32`, all different. See [Tokens](#tokens) |
| `ELEVENLABS_API_KEY` | Speech-to-text for files and live: ElevenLabs Scribe is the default (`TULSA_STT_PROVIDER`). See [Transcription and sensitive clients](#transcription-and-sensitive-clients) |
| `OPENAI_API_KEY` | Reports and meeting questions (`gpt-6.2-sol`), and live pills (`gpt-6-luna`) |
| `ANTHROPIC_API_KEY` | Screen understanding (Claude), and Claude for anything you switch back to it (`TULSA_REPORT_PROVIDER=anthropic`, ...) |
| `TULSA_OWNER_NAME` | Your name, for the mic channel of laptop recordings |
| `TULSA_ORCA_BOT` | The Orca bot that receives proposed action items |

Add a key without it reaching the screen or the shell history (here the
Deepgram one):

```sh
read -rs -p 'DEEPGRAM_API_KEY: ' k && K="$k" python3 -c 'import os,re;p=os.path.expanduser("~/.config/tulsa/env");s=open(p).read();open(p,"w").write(re.sub(r"(?m)^DEEPGRAM_API_KEY=.*$",lambda m:"DEEPGRAM_API_KEY="+os.environ["K"],s))' && unset k; echo
```

The key travels only through an environment variable, never as a command
argument, so it doesn't show up in the process list either. The file keeps its
0600 mode.

### Transcription and sensitive clients

Speech-to-text runs on **ElevenLabs** by default, for files and live
(the user's choice, 2026-12-03). Deepgram, OpenAI and local stay selectable
with `TULSA_STT_PROVIDER` and `TULSA_LIVE_STT_PROVIDER`.

- **EU and retention.** ElevenLabs' EU data residency
  (`ELEVENLABS_BASE_URL=https://api.eu.residency.elevenlabs.io`) and zero
  retention (`ELEVENLABS_ZERO_RETENTION=1`) are **Enterprise-only**. Without
  Enterprise, audio is processed and kept under ElevenLabs' default terms,
  outside Tulsa's control.
- **NDA or sensitive clients: stay local.** Either create their meetings with
  cloud processing **off** (the privacy gate then refuses every cloud
  provider), or set `TULSA_STT_PROVIDER=local` with the sherpa-onnx models
  (see [STT.md](STT.md#local-sherpa-onnx-no-cloud)). Local transcription takes
  about 30 minutes per hour of meeting with Whisper small on tulsa.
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
| `TULSA_MCP_TOKEN` | A gateway such as MCP gateway | MCP read tools only. Never write tools, never `ask_meetings` (no cloud calls) |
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
MagicDNS names (`server`, `*.ts.net`).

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

Every limit is off (0) by default. Choose limits based on your server's capacity. Example:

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
for a gateway such as MCP gateway, see [MCP.md](MCP.md):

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

Local agents on server use the stdio transport instead, started by the agent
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
journalctl --user -u tulsa.service -f
curl -s http://$(tailscale ip -4):8787/health    # {"ok":true}
```

On server itself, `server` resolves to 127.0.1.1, where Tulsa doesn't listen:
use the tailnet IP, as above. From the laptop, `http://tulsa:8787` works
through MagicDNS.

Logs carry ids, counts and statuses only, never transcript text or keys.

## 4. Connect the laptop

On the laptop, install the Orca plugin and enter the URL
(`http://tulsa:8787`) and the token. See
[plugin/README.md](../plugin/README.md). Capture always runs on the laptop,
never on tulsa.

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

Meeting content stays on tulsa: never put it on shared storage or in a repo.
