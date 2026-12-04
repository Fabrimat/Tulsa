# Tulsa web app

A browser client for the meetings API, served by the Tulsa server under `/app/`
and installable as a PWA (Edge, Chrome, including Windows on ARM). It covers
sign in, the meetings list, creating a meeting, uploading a recording or
transcript, meeting detail with the report, participation, the processing
ledger, and approving or rejecting proposed action items, plus the entry to
the live room. It speaks the same [client API](API.md) as the Orca plugin.

Browser recording captures **only the microphone** of the device running the
browser. Capturing system audio (laptop mic plus system sound) stays in the
Orca plugin.

## Build

Sources live in `web/src/` and are built flat into `web/dist/` (the server
serves a single flat directory):

```sh
mise exec -- pnpm install
mise exec -- pnpm build:web   # also part of `pnpm build`
```

`web/build.mjs` bundles `app.js`, `sw.js` and
`pcm-worklet.js` (the microphone AudioWorklet); concatenates `live/room.css`; generates `--orbit-*` theme variables from
`plugin/src/score.ts` into `app.css`; and copies `web/public/` (page,
manifest, icons). The icons come from `node web/scripts/make-icons.mjs` and
are committed.

## Enable it on the server

Only the Rust listener serves the client (the Node `serve-server` has the same
API but no `/app/`). It reads `TULSA_WEB_DIR` (default `web/dist`, relative to
its working directory) once at startup and serves the flat files under
`/app/` without a token and outside the failed-login throttle; `/app`
redirects there. Rebuild the app, then restart the listener to pick up
changes. Responses carry a strict CSP (`'self'` only, no inline scripts or
styles), a Permissions-Policy that allows only the microphone, and
`Cache-Control: no-cache`. There are no CORS headers, so the page must be
served from the same origin as the API. The details, limits and the full
variable list are in [server mode](SERVER.md#browser-client).

| Variable | Purpose |
| --- | --- |
| `TULSA_WEB_DIR` | Flat directory served under `/app/`. |
| `TULSA_APP_ORIGINS` | Comma-separated browser origins allowed to open `/live`, for example `https://tulsa-host.example-tailnet.ts.net`. The browser's `Origin` must equal one entry exactly or the upgrade gets 403. Without it the live room cannot connect. |
| `TULSA_TRUST_PROXY` | `1` makes the failed-login throttle use the rightmost `X-Forwarded-For` address, for connections from a loopback proxy only. |
| `TULSA_BIND` | One or more comma-separated `host:port` entries (loopback or Tailscale), for example `100.64.0.10:8787,127.0.0.1:8787`. |

## HTTPS

Microphone capture (`getUserMedia`), the service worker and installation need
a secure context: HTTPS, or `http://localhost` / `http://127.0.0.1` on the
same machine. Over plain `http://<tailnet-ip>:8787` the app loads and the
meetings screens work, but recording and installing do not. Two ways to get
HTTPS, with placeholders:

- **Tailscale Serve.** Serve proxies only to `http://127.0.0.1`, so bind the
  server to the tailnet address and to loopback, keep the tailnet entry for
  native clients, and list the HTTPS origin the browser shows:

  ```sh
  TULSA_BIND=100.64.0.10:8787,127.0.0.1:8787
  TULSA_APP_ORIGINS=https://tulsa-host.example-tailnet.ts.net
  TULSA_TRUST_PROXY=1   # only if the proxy appends X-Forwarded-For
  tailscale serve --bg --https=443 http://127.0.0.1:8787
  ```

  The app is then at `https://tulsa-host.example-tailnet.ts.net/app/`. Tailscale's
  documentation does not say whether Serve sets `X-Forwarded-For` or passes
  WebSocket upgrades: check that `/live` connects before relying on it.
  Without `TULSA_TRUST_PROXY=1` every proxied browser shares the `127.0.0.1`
  throttle entry.
- **Any reverse proxy with TLS**, forwarding to a loopback bind and passing
  WebSocket upgrades for `/live`, for example `https://tulsa.example.org/app/`.
  Put that origin in `TULSA_APP_ORIGINS`.

## Install on Windows (Edge or Chrome, including Windows on ARM)

Open the HTTPS URL in Edge or Chrome and sign in. In Edge use the install
icon in the address bar or Settings and more > Apps > Install this site as an
app. In Chrome use the install icon in the address bar or the menu >
Cast, save and share > Install page as app. The app opens in its own window
scoped to `/app/` and appears in the Start menu. Both browsers run natively on
Windows on ARM; nothing in the client is architecture specific. When the
browser asks for microphone access on first recording, allow it for the site.

## Live room and browser recording

Meeting detail opens the room (it needs a live token entered at sign in). The
room shows the privacy-filtered roster as Orbit tiles: talk share rings,
confidence, who is speaking, sorting, and a denser grid for large rooms.
**Record** captures the chosen microphone, streams 16 kHz audio to `/live` as
a room recording (mono in the left channel) and waits for the server's
`ready` before it shows Recording; **Stop** finalizes and waits for the end
event. Notes:

- **Browser recording captures only the microphone** of the device running the
  browser. System audio (the other side of a call) needs the Orca plugin.
- A meeting accepts one recorder at a time; other browsers observe.
- The WebSocket URL has no query string and the token goes in the first
  message, never the URL. The browser's `Origin` must be in
  `TULSA_APP_ORIGINS`.
- Approve and reject need the admin token (memory only) and call
  `POST /meetings/{id}/action-items/{itemId}/approve` or `/reject`; 403, 404
  and 409 are explained in the UI.
- `#/m/<id>/room/demo/<n>` shows a synthetic roster of `n` voices (no network,
  no recording), used for screenshots.

## Tokens and sign out

- Sign in takes the API token (checked with `GET /meetings?limit=1`), an
  optional live token (for the room and microphone) and an optional admin
  token.
- **Remember on this device** saves the API and live tokens in
  `localStorage`; otherwise they live in `sessionStorage` for the tab.
- The **admin token is never saved**. It stays in memory, is entered at sign
  in or through "Unlock approvals" on a meeting, and is gone after a reload
  or sign out. Approve and reject need it and ask for confirmation first.
- Tokens are sent only as `Authorization: Bearer` headers to same-origin
  URLs, with no cookies. They are never put in URLs, the hash, logs, IndexedDB,
  the Cache API or the service worker.
- **Sign out and forget tokens** clears memory and both storages, then
  reloads the page. Only the light or dark theme choice is kept.
- A rejected token (401) and a throttled one (429, "too many failed
  attempts") are shown separately and never retried automatically.

## Service worker

`sw.js` (scope `/app/`) precaches the built static files under a cache name
that includes a content hash, serves exactly those URLs cache-first, and
removes older caches when it activates. It does nothing for any other request:
`/meetings`, `/live`, `/health`, `/mcp` and every request with an
`Authorization` header go straight to the network and are never stored. Offline,
the shell loads and the data screens say so. A new build takes effect after the
next reload.

## Tests

```sh
mise exec -- pnpm check            # typecheck, lint and unit tests, including web/test
mise exec -- pnpm build            # also builds web/dist
pnpm test:e2e                      # mocked API, see below
```

Two Playwright suites (both need a Chromium Playwright can launch: `npx
playwright install chromium`, or a container image that ships one). Both
assert zero CSP violations and console errors and write light and dark
screenshots to `.bench/web-screens/`.

- `web/e2e/smoke.spec.ts` serves `web/dist` with a strict CSP and mocks the
  API with synthetic data (`pnpm test:e2e`).
- `web/e2e/real.spec.ts` runs against the real Rust release binary. Build it
  (`cargo build --release --locked --manifest-path server-rust/Cargo.toml`) and
  `pnpm build`, start `node web/e2e/real-server.mjs` (loopback, throwaway data
  directory, synthetic tokens from `web/e2e/real-env.json`, a loopback speech
  double like `scripts/server-contract.mjs`, seeded synthetic meetings), then
  run `npx playwright test -c web/e2e/playwright.real.config.ts`. It signs in,
  creates a meeting, approves and rejects seeded proposals, and records in the
  room with Chromium's fake microphone. Restart the server between runs: the
  seeded proposals are decided once.
