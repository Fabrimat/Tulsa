# Tulsa plugin for Orca

A thin Orca plugin on top of the Tulsa service. It gives you:

- a **Tulsa meetings** sidebar panel, where you can:
  - list meetings;
  - create one, choosing cloud processing explicitly and the voice and face
    switches;
  - upload a recording or transcript from this computer;
  - write the report;
  - see the summary, decisions and action items, and **what was processed and
    where**;
- a **Tulsa: Status** palette command.

Panels have no network access, so all calls to Tulsa go through the plugin's
worker. The worker runs on the computer with Orca's desktop app (your laptop),
reads the file you pick and streams it to Tulsa on tulsa. Recording from the
laptop is a later slice.

Action items aren't approved here. Each one becomes an item of the Orca
`your-bot` bot, and you answer there (see `../docs/MCP.md`).

## What it asks for

`orca plugin inspect ./plugin --json`:

- `trusted-worker`: its own Node.js worker, which calls the Tulsa API;
- `settings:own`: the Tulsa URL;
- `secrets:own`: the Tulsa API token, kept in Orca's encrypted secrets file. It
  never appears in settings or logs.

## Set up

1. On server, run the Tulsa API on the tailnet address with a token. Put both
   values in `~/.config/tulsa/env`:
   - `TULSA_BIND=<tailnet-host>:8787`
   - `TULSA_API_TOKEN=<openssl rand -hex 32>`

   Then start it with
   `node --env-file ~/.config/tulsa/env dist/cli/main.js serve`.
2. On the laptop, install the plugin from this folder:
   `orca plugin install ./plugin`. Orca shows what it asks for; approve it if
   it matches the list above.
3. Open the **Tulsa meetings** panel and enter the URL
   (`http://tulsa:8787`) and the token.

## Develop

No build step: Orca transpiles `src/*.ts(x)` when it loads them.

- `src/client.ts` is the HTTP client, with no Orca imports. The main repo's
  test suite (`test/plugin-client.test.ts`) runs it against the real Tulsa
  HTTP API with fake providers. It runs in CI.
- On a machine with the Orca desktop app:
  - `orca plugin types ./plugin` writes `.orca/types`;
  - `npx tsc -p plugin` type-checks the panel and worker;
  - `orca plugin dev watch ./plugin --check --shot ./plugin/.orca/shots` reloads
    on save and takes screenshots.
- `orca plugin validate ./plugin --json` checks the manifest.

The headless Orca server on server doesn't ship the plugin typings and test
runtime. So `orca plugin types`, `test` and `check` only run on the desktop
app.
