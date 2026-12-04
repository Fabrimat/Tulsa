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

`web/build.mjs` bundles `app.js`, `sw.js` and, once the live room lands,
`pcm-worklet.js`; generates `--orbit-*` theme variables from
`plugin/src/score.ts` into `app.css`; and copies `web/public/` (page,
manifest, icons). The icons come from `node web/scripts/make-icons.mjs` and
are committed.

## Enable it on the server

| Variable | Purpose |
| --- | --- |
| `TULSA_WEB_DIR` | Directory with the built app. Defaults to `web/dist`. |
| `TULSA_APP_ORIGINS` | Extra browser origins allowed to use the API and `/live`, for example the HTTPS origin of a proxy. |
| `TULSA_TRUST_PROXY` | Set to `1` behind a local reverse proxy so the real client address is used for the failed-login throttle. |

Then open `/app/` on the server address.

## HTTPS

Browsers only install a PWA and register its service worker from a secure
origin (HTTPS, or `localhost`). Two options, with placeholders:

- **Tailscale Serve.** Bind the server to its Tailscale address and to
  loopback (a multi-address `TULSA_BIND`), set `TULSA_TRUST_PROXY=1`, and
  proxy HTTPS to the loopback listener:

  ```sh
  tailscale serve --bg --https=443 http://127.0.0.1:8787
  ```

  The app is then at `https://tulsa-host.example-tailnet.ts.net/app/`. Add that
  origin to `TULSA_APP_ORIGINS`. The tailnet address `100.64.0.10:8787` keeps
  working for plugin and mobile clients.
- **Any reverse proxy with TLS**, forwarding to the server and passing
  WebSocket upgrades for `/live`. Use your own host name,
  for example `https://tulsa.example.org/app/`.

## Install on Windows (Edge or Chrome)

Open the HTTPS URL, sign in, then use the install icon in the address bar, or
the browser menu: Apps > Install this site as an app (Edge) or Cast, save and
share > Install page as app (Chrome). The app opens in its own window, scoped
to `/app/`.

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
mise exec -- pnpm build:web
huginn-browser run npx playwright test -c web/e2e/playwright.config.ts
```

The Playwright smoke test serves `web/dist` with a strict CSP, mocks the API
with synthetic data, asserts zero CSP violations and console errors, and
writes light and dark screenshots to `.bench/web-screens/`. On other machines
run `npx playwright install chromium` first, then the same `playwright test`
command.
