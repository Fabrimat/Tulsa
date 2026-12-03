# Tulsa server mode on server

`serve-server` runs the API, live audio and streamable HTTP MCP in one Node
process with one SQLite store. It keeps capture and display on the Orca
desktop or native mobile client. Tulsa continues to use the same storage,
meeting switches, processing ledger and adapters. See the [API](API.md).

## Memory on server

Synthetic five-second room session (alternating sine wave and silence),
16 kHz PCM at capture pace, sherpa-onnx Whisper Small, fake LLM. No production
state, credentials, or meeting data. Read process RSS from Linux
`/proc/<pid>/status`. Figures are snapshots in MiB, rounded. The local model
was in the API process on the baseline, so its worker thread cannot be
measured as a separate process.

| Phase | Baseline API | Baseline MCP | Server API + MCP | Server local STT child |
| --- | ---: | ---: | ---: | ---: |
| Idle after startup | 98 | 100 | 83 | 0 |
| During live capture | 693 | 100 | 100 | 481 |
| Immediately after stop | 905 | 100 | 100 | 857 |
| 17 seconds after stop | 905 | 100 | 85 | 0 |

Baseline was branch `feat/default-providers` at `15ebaf0`, using separate API
and HTTP MCP processes. The combined run includes a successful MCP tool list
before capture (93 MiB RSS after that request). The synthetic input exercises model inference and audio
persistence. An empty transcript is expected from this input.

Keep Node 24. Sharing the API and MCP saves the second process at rest,
while moving native inference out of the parent releases the large
post-meeting allocation. Node still has roughly an 83 MiB floor with the Tulsa
routes and store. A few tens of MiB is below the measured footprint of this
implementation. Changing runtimes would require porting the store, live
protocol and authorization paths to save part of that remaining fixed cost.
We use SQLite's existing WAL mode and default page cache. Upload bodies
already stream to disk. Server mode reads local batch STT in 60-second windows
by default. Local diarization resets its speaker labels between windows, so the same person
can have multiple labels across a long recording. The organizer's mic
retains its fixed label. Individual cloud providers may buffer recognition
input. Claude and the MCP HTTP SDK load on first use. Voice embeddings run
serially in a child per extraction with a 15-second deadline. The face
analyzer continues to run per job.

The unit uses a 96 MiB V8 old-generation limit and a 1,536 MiB cgroup
`MemoryMax` for the process and its children. The sum of observed RSS at
the most memory-intensive sampled point was about 957 MiB with Whisper Small.
RSS can count shared pages more than once, while cgroup accounting also
includes other memory such as file cache. Docker-managed face containers
have their own limit outside the unit cgroup. The sample did not exercise
long recordings, larger models, concurrent workloads, face tracking, voice
accuracy, or production cloud calls. A separate synthetic tone smoke test returned a
512-dimensional voice embedding from the disposable process.

Reproduce the server sample after `pnpm build` on Linux. Ports 18787 and
18788 are reserved for this local benchmark run.

```sh
mise exec -- node --max-old-space-size=96 scripts/server-bench.mjs server \
  ~/.cache/tulsa-models/sherpa-onnx-whisper-small
```

## Switch an existing installation

1. During a maintenance window, stop and disable the old `tulsa.service`
   and `tulsa-mcp.service` before updating the checkout or rebuilding its
   files. Stop any stdio clients before updating their shared executable.
   Build the new revision in the normal Tulsa checkout using
   `mise exec -- pnpm install --frozen-lockfile` and `mise exec -- pnpm build`.
2. Configure all four distinct role tokens described in [server](DEPLOYMENT.md)
   in the existing environment file. Keep the current data and memory roots.
   Without `TULSA_BIND`, server mode resolves the local address with
   `tailscale ip -4` and binds that address on port 8787. It fails to start if
   address discovery fails. An explicit `TULSA_BIND` can specify a tailnet or
   loopback address, with the latter for local testing or a local proxy.
3. Copy [tulsa-server.service](../packaging/systemd/tulsa-server.service) to
   `~/.config/systemd/user/`, then reload user units and enable and start
   `tulsa-server.service`. Run only one Tulsa service with
   access to the live media directory. Inspect `GET /health` and
   `systemctl --user show tulsa-server.service -p MemoryCurrent -p MemoryPeak`.
4. Keep the Orca plugin's API URL pointed to the tailnet port and configure
   its API and live role tokens. Use the same endpoint for mobile. If a
   gateway previously connected to port 8788, update it to use the server
   mode URL ending in `/mcp`, with the MCP role token. Existing stdio MCP
   commands remain available.

The unit defaults to one file STT job, one face job and one live session at
a time. Values in the environment file override the unit's defaults.
