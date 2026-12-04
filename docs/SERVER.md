# Tulsa server mode

The Rust listener keeps the HTTP API, WebSocket admission and routing, role
authentication, SQLite access, and stateless MCP transport available on one
Tailscale address. The [client contract](API.md), including the audio framing,
room observers, the `/live` Origin rule and the admin approve and reject
endpoints, is also implemented by the Node `serve-server` command. Only the
Rust listener serves the browser client under `/app/`.

## Runtime split

- **Rust** handles health and RSS, the role-token and throttling boundary,
  native meeting lists, creation, partial settings updates and approval and
  rejection transactions, and the static browser client. It reserves live rooms and excludes deletion until the live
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

## Browser client

The listener serves a browser client from `TULSA_WEB_DIR` (default
`web/dist`, relative to the working directory) under `/app/`. At startup it
scans that directory once: only regular files directly inside it (no
subfolders, no symlinks) named like `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`, with
an html, js, css, webmanifest, json, svg, png, ico or txt extension and at
most 4 MiB each. Requests look names up in that list and never build a path
from the URL. Each request reads the file again and refuses it if it has
since become a symlink or grown past 4 MiB. A missing directory logs one
line and `/app/` returns 404. Rebuild the client, then restart the listener
to pick up added or renamed files.

The `/app` routes run before authentication, so they never count toward
throttling. Every response carries a strict Content-Security-Policy
(`'self'` only, no inline scripts or styles), `nosniff`, `no-referrer`,
`DENY` framing, same-origin opener and resource policies, a Permissions-Policy
that allows only the microphone, and `Cache-Control: no-cache`. There are no
CORS headers: the client must be served from the same origin as the API.

| Variable | Default | Effect |
| --- | --- | --- |
| `TULSA_WEB_DIR` | `web/dist` | Flat directory served under `/app/`. |
| `TULSA_APP_ORIGINS` | empty | Comma-separated browser origins allowed to open `/live`, such as `https://tulsa-host.example-tailnet.ts.net`. Each is `https://host[:port]` (`http` only for `127.0.0.1`, `localhost` or `[::1]`), with no path, query or user info. Startup fails on a malformed entry. Empty: browsers are refused on `/live` as before. Each https origin is also added to the page CSP as `wss://host` for Safari. |
| `TULSA_TRUST_PROXY` | `0` | `1`: for connections from a loopback peer only, throttle on the rightmost `X-Forwarded-For` address instead of the peer. |
| `TULSA_BIND` | Tailscale IPv4, port 8787 | One or more comma-separated `host:port` entries, each loopback or a Tailscale address, such as `100.64.0.10:8787,127.0.0.1:8787`. The listener serves all of them and stops them together. |

Browsers allow microphone capture, service workers and installation only in
a secure context, so the client needs HTTPS. One way is Tailscale Serve,
which terminates HTTPS with the tailnet's certificate and proxies to a local
port. Its reference says "only `http://127.0.0.1` is supported for proxies"
([tailscale serve](https://tailscale.com/kb/1242/tailscale-serve)), so add a
loopback entry to `TULSA_BIND`, keep the tailnet entry for native clients,
and set `TULSA_APP_ORIGINS` to the HTTPS origin the browser shows. Serve's
documentation lists the identity headers it adds (`Tailscale-User-Login`,
`Tailscale-User-Name`, `Tailscale-User-Profile-Pic`) but does not say whether
it sets `X-Forwarded-For`, which `Host` it forwards or whether it proxies
WebSocket upgrades. Verify those on your setup before relying on them.
Tulsa does not check `Host`. Without `TULSA_TRUST_PROXY=1`, every proxied
browser shares the `127.0.0.1` throttle entry; turn it on only when the
loopback proxy appends `X-Forwarded-For`, since any local process can send
that header.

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

### Browser client RSS

Main-process `rssBytes` from `GET /health`, release builds, loopback bind,
throwaway data directory and synthetic tokens, with a 311 KB synthetic
`TULSA_WEB_DIR` of 8 files. The median of five launches each, measured two
seconds after startup and again after fetching `/app/` and each of the 8
files 50 times (450 requests). For `main`, which has no `/app` routes, the
same 450 requests were unauthenticated and refused.

| Build | Idle after startup (KiB) | After 450 requests (KiB) |
| --- | ---: | ---: |
| `main` (d9287c1) | 6,968 | 6,980 |
| Browser client branch | 7,288 | 7,544 |

The idle difference is about 0.3 MiB. Files are read per request and not
kept in memory. The increase after the fetches is allocator retention from
transient buffers.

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
   explicit bind can select a Tailscale IP, loopback for a local proxy or
   testing, or a comma-separated list of both. MCP HTTP uses `/mcp` and the MCP token. Existing stdio MCP
   commands remain available.

For rollback, stop the Rust unit before starting the Node unit that
implements the same client contract against the same SQLite file. The Node
unit takes a single `TULSA_BIND` address and ignores `TULSA_WEB_DIR` and
`TULSA_TRUST_PROXY`: the browser client, the address list and proxy-aware
throttling are Rust-only.
