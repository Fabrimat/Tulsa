# Tulsa screen inventory

Baseline: `feat/stt-local` (PR 49). The panel requests data from the worker. The worker owns connections, files and credentials.

| Surface | Existing experience | Design priority |
| --- | --- | --- |
| Panel and meeting index | Title, client, date, lifecycle and cloud permission share a description. Refresh and connection compete with creation. | Give each meeting a readable title and a secondary metadata line. Keep connection trouble visible. |
| Create | Title and client precede a mandatory cloud decision and three switches. | Keep cloud permission explicit. Make the choices understandable before submission. |
| Import and record | A typed file path, a recorder and two audio modes live inside meeting detail. | Identify source, destination and active capture. Retain recovery information after failed upload. |
| Meeting detail | One column holds setup, people, participation, history and results. | Put the current meeting and the next available task first. |
| Transcript and report | Report and participation summarize conversation. | Distinguish source speech, inferred decisions and outstanding work. |
| Approval | Proposed items sit below the report. | Show decision state next to the item. Keep human approval explicit. |
| Live panel and bar | Short pills compete with transcript lines. The bar has one line of host-owned space. | Prioritize the latest signal and make dismissal independent of stopping capture. |
| Room | A source picker selects one microphone. There is no roster or per-voice interaction. | Keep the current speaker visible while the roster stays in stable order. Show uncertainty and overlap explicitly. |
| Connection and providers | URL and secrets are editable. STT and per-function language models are configured on the service. | Explain where each choice applies and keep credentials masked. |
| Consent and exclusion | Switches, notified people, opt-outs, biometric enrollment and the processing ledger use separate cards. | Make permission visible at capture and identification. Suppress every excluded voice's content and metrics. |
| Empty, loading and failure | A global spinner or error can appear alongside an empty list. | Reserve emptiness for successful reads. Keep retry and unsaved input near the failed operation. |

## Headless preview

Run `node scripts/preview-index.mjs` after installing the repo dependencies to generate the light and dark index fixtures in `.bench/ui-index`. The preview evaluates the real panel and sends synthetic responses in place of worker requests. It maps Orca components to static HTML using Orbit tokens, so the browser preview reflects Tulsa's content and structure. The primary Tulsa meetings panel renders Orbit in an isolated frame. The native fallback uses Orca's own theme and controls.

For another screen, import `createPreview` from `scripts/preview-panel.mjs`, pass your worktree root and a map of request names to fixtures or handlers, and call `preview.press(label)` and `preview.change(label, value)` to set the state. Write `preview.html('light')` and `preview.html('dark')` to HTML files for capture.
