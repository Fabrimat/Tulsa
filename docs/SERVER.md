# Tulsa server mode

The Rust listener keeps the HTTP API, WebSocket admission and routing, role
authentication, SQLite access, and stateless MCP transport available on one
Tailscale address. The [client contract](API.md), including the audio framing,
room observers and admin approval endpoint, is also implemented by the Node
`serve-server` command.

## Runtime split

- **Rust** handles health and RSS, the role-token and throttling boundary,
  native meeting lists, creation, partial settings updates and approval
  transactions. It reserves live rooms and excludes deletion until the live
  worker drains. It handles MCP lifecycle requests directly.
- **Node request worker** runs over a private Unix socket for work that needs
  Tulsa's existing domain logic, including detailed meeting views, media
  upload and processing, privacy cleanup, report generation, and MCP tool
  requests. The parent streams uploads and responses. One request worker has
  the general processing slot at a time, including cancellation cleanup.
  Settings cleanup and consent changes have a separate, bounded slot so a
  stalled upload does not delay a revocation.
- **Node live worker** runs for an active recorder, including finalization.
  It keeps the existing credentialed provider connections, policy checks,
  WAV writing, transcript handling, and pill model. The Rust listener gates
  client connections and observes the worker's events over its private socket.
- **Native inference and faces** keep their existing process boundaries. Local
  STT uses a sherpa-onnx child, voice embeddings run serially in short-lived
  children, and the face analyzer uses its per-job Docker container. The
  parent listener has no resident speech or model runtime.

SQLite uses the existing file, tables, WAL and foreign keys. A one-shot
TypeScript initializer applies the existing migrations before Rust listens.
There is no store import or conversion. The Rust approval updates only the
proposed item in the requested meeting, clears any approval reference and
uses the existing note renderer in a separate worker. It never delivers the
item outside Tulsa.

The live and request workers are intentionally durable only for their own
jobs. Keeping provider and privacy logic in the established code avoids
independent policy, ledger and report implementations on the two paths. Local
batch STT still defaults to 60-second windows in server mode, with independent
diarized labels across windows.

## Memory benchmark

The benchmark streams five seconds of synthetic room PCM at capture pace,
uses local Whisper Small and the fake pill model, and runs an MCP tools/list
request before capture. It samples Linux process RSS, walking the entire active
process tree. Shared pages may appear in more than one process's RSS. These
are snapshots with a short input, rather than a bound on peak memory.

| Phase | Node listener (MiB) | Node STT child (MiB) | Rust listener (MiB) | Rust's Node worker (MiB) | Rust's STT child (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Idle after startup | 83 | 0 | 7 | 0 | 0 |
| During live capture | 101 | 729 | 8 | 86 | 844 |
| Immediately after stop | 101 | 870 | 7 | 0 | 0 |
| 17 seconds after stop | 85 | 0 | 7 | 0 | 0 |

The Rust run observed 92 MiB in the transient MCP tool-list worker and 83 MiB
in the fake report worker. One second after the report, only the roughly
7 MiB Rust listener remained. During capture, observed total RSS was about
830 MiB for Node and 938 MiB for Rust, with differences in when Whisper
allocated its working memory. Keeping a separate live Node process costs
additional RSS while the meeting is active and releases it on finalization.
A repeat measured 902 MiB during capture and 8 MiB after 17 seconds, with no
surviving children. Immediately after the public `ended` event, a sample can
still include a worker that is exiting.

The unit uses `MemoryMax=2304M` for the listener and its children. The limit
leaves room for an active live model and an independent request worker.
Docker-managed face containers have their own limits outside this cgroup.
The benchmark does not establish a cgroup memory peak or cover concurrent
native inference, other model sizes, real devices, or production cloud calls.

Run the shared contract and benchmark from the repository root. The contract
seeds an existing SQLite file with the Node CLI and uses synthetic data and a
loopback STT double for both server implementations.

```sh
mise exec -- pnpm build
cargo build --manifest-path server-rust/Cargo.toml --release --locked
mise exec -- node scripts/server-contract.mjs node dist/cli/main.js serve-server
mise exec -- node scripts/server-contract.mjs server-rust/target/release/tulsa-server
mise exec -- node scripts/server-bench.mjs rust ~/.cache/tulsa-models/sherpa-onnx-whisper-small
```

## Switch an existing installation

1. During a maintenance window, stop the old `tulsa-server.service` or the
   separate `tulsa.service` and `tulsa-mcp.service`. Stop any stdio clients
   using the same build before replacing it. Back up the current Tulsa data
   directory using the existing [backup procedure](DEPLOYMENT.md).
2. In the normal Tulsa checkout, install the pinned Node dependencies, run
   `mise exec -- pnpm build`, and build the release binary with the Cargo
   command above. Keep the existing data and memory roots and the four
   distinct role tokens described in [the deployment guide](DEPLOYMENT.md#tokens). The Rust listener
   runs Node 24 from PATH supplied by mise. `TULSA_NODE` can select an
   explicit Node binary.
3. Disable the old units and copy
   [tulsa-server-rust.service](../packaging/systemd/tulsa-server-rust.service) to
   `~/.config/systemd/user/`. Set `WorkingDirectory` to your checkout path if
   it differs from `~/tulsa`. Reload user units, then enable and start
   `tulsa-server-rust.service`. Run only one Tulsa listener against the
   live media directory. Inspect `GET /health` for main-process RSS and
   `systemctl --user show tulsa-server-rust.service -p MemoryCurrent -p MemoryPeak`
   for unit memory.
4. Keep clients on the same Tailscale address and role tokens. Without
   `TULSA_BIND`, startup resolves `tailscale ip -4` and uses port 8787. An
   explicit bind can select a Tailscale IP or loopback for a local proxy or
   testing. MCP HTTP uses `/mcp` and the MCP token. Existing stdio MCP
   commands remain available.

For rollback, stop the Rust unit before starting the Node unit that
implements the same client contract against the same SQLite file.
