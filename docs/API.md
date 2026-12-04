# Tulsa client API

Server mode serves the HTTP API, WebSocket and MCP from one address. Use the
server's Tailscale IPv4 on port 8787 or the URL configured by the operator.
Keep tokens in client secure storage. Provision the admin token only to
clients operated by the person authorized to make approval decisions. Send REST and MCP tokens in the
`Authorization: Bearer <token>` header and the live token in the first
WebSocket message. The API and live role tokens both apply across all meetings.

| Token | Access |
| --- | --- |
| `TULSA_API_TOKEN` | Meeting reads, creation, settings, uploads and reports |
| `TULSA_LIVE_TOKEN` | Live capture and read-only room observation |
| `TULSA_MCP_TOKEN` | Read-only, local MCP tools |
| `TULSA_ADMIN_TOKEN` | Meeting deletion, explicit action item approval and full MCP access |

## Meeting lifecycle

Send JSON with `Content-Type: application/json`.

| Request | Result |
| --- | --- |
| `GET /health` | `{ "ok": true, "rssBytes": 95825920 }` in server mode, without authentication. RSS is for the main process. |
| `GET /meetings?limit=50&client=internal` | `{ "meetings": [...] }`. The client filter is optional. |
| `POST /meetings` | HTTP 201 and `{ "meeting": { "id": "...", ... } }`. Example body below. |
| `GET /meetings/{id}` | Meeting, transcript, report, action items, processing ledger, notices and derived meeting context. |
| `PATCH /meetings/{id}/settings` | Applies the provided boolean settings and returns the updated meeting. |
| `POST /meetings/{id}/upload?filename=recording.wav&layout=room` | Stream the raw file body. Returns transcription metadata after processing. Layout may be `room`, `mic-system` or `mixed` (default). |
| `POST /meetings/{id}/report` | Generates the report using the configured provider and meeting switches. |

```json
{
  "title": "Synthetic room meeting",
  "clientTag": "internal",
  "settings": { "cloudProcessing": false }
}
```

REST errors use `{ "error": "..." }`. A missing or invalid token yields 401.
Repeated wrong tokens from one address are throttled with 429. A request
with no credential (no `Authorization` header, an empty bearer token or a
CORS preflight) is refused with 401 but is not counted as a failed attempt.
A blocked address gets 429 either way.

## Human action item decisions

After the person confirms or dismisses the proposed action item in the
client, send `POST /meetings/{id}/action-items/{itemId}/approve` or
`POST /meetings/{id}/action-items/{itemId}/reject` with the admin bearer
token and no request body. These server-mode endpoints return HTTP 200 and
`{ "actionItem": {...} }` with status `approved` or `rejected`. They only
accept a proposed item belonging to that meeting. A wrong meeting or item
returns 404, a repeated or opposite decision on a decided item returns 409
and the API role gets 403. An exclusion blocks the decision with 409. If an
exclusion takes effect during the note refresh, the 409 response confirms
that the decision was recorded and omits the item. The decision updates the
item in Tulsa, invalidates any outstanding MCP approval reference and
updates the local note when available.
It does not deliver the item or write to external systems.

## Live capture

1. Open a WebSocket with no query string. Native clients connect to
   `ws://<tailnet-ip>:8787/live` and omit `Origin`. Browsers connect to
   `wss://<https-host>/live` through the HTTPS proxy that serves the page,
   such as `wss://tulsa-host.example-tailnet.ts.net/live`. A browser always
   sends `Origin`, so the upgrade is accepted only when that single `Origin`
   exactly equals an origin the operator listed in `TULSA_APP_ORIGINS` (see
   [server mode](SERVER.md#browser-client)). Any other `Origin`, `null` or a
   repeated `Origin` header gets 403. The token still goes in the first
   message, never the URL.
2. Within five seconds send a text frame such as
   `{"type":"hello","meetingId":"<uuid>","token":"<live-token>","layout":"room","roomRoster":true}`.
   A room recorder sets `roomRoster` to enable filtered roster events for
   capture and observation. Use `mic-system` for laptop mic plus system audio. Wait for
   `{"type":"ready","meetingId":"<uuid>","startedAt":<epoch-ms>}`.
3. Send binary frames with prefix byte `0x01` followed by interleaved stereo
   signed 16-bit little-endian PCM at 16 kHz. In `room`, place mono audio in
   channel 0 and silence in channel 1. A 100 ms frame contains 6,400 payload
   bytes. Send at capture pace and respect transport backpressure.
4. Send `{"type":"stop"}` and wait for `room-ended` in room mode or `ended`
   in laptop mode before closing. A disconnect
   also finalizes the recording. Reconnect with the same meeting ID and layout
   to continue after finalization. A meeting accepts one recorder at a time.

## Live room display

A separate native client can subscribe to an active meeting on the same socket
path. Its first text frame is
`{"type":"observe","meetingId":"<uuid>","token":"<live-token>"}`. The first
reply is `room-state` with `meetingId`, `startedAt`, `layout`, `names` (speaker
labels to identified names) and `onCamera` (eligible names). These identity
fields are empty in room mode. When the recorder enables `roomRoster`, the
observer receives the current filtered snapshot immediately after
`room-state`. Replace the previous roster on each snapshot since a
participant policy change can remove names, attribution and excerpts.
Laptop observers receive new events as they occur. Clear displayed pills,
utterances and identities on `pills-paused`.
The server closes observers when recording ends. Observer sockets send no
further application messages. A meeting supports eight concurrent observers.

| Event | Layout | Fields |
| --- | --- | --- |
| `utterance` | Laptop | `at` (milliseconds since this live connection started), `durationMs` (duration from the speech provider timestamps), `speaker`, optional `name`, `text` |
| `pill` | Laptop | `pill` object with `id`, `at`, `kind`, `text` and supporting context |
| `names` | Laptop | `names`, `onCamera` |
| `pills-paused` | Laptop | No payload |
| `room-roster` | Room with roster enabled | `voices`, a complete snapshot of matched, unverified and excluded voices |
| `status`, `error` | Both | `message` |
| `ended` | Laptop | `segments`, `pills`, `seconds` |
| `room-ended` | Room | No payload |

## Browser client

The Rust listener serves the browser client as static files under `/app/`
(`/app` redirects there). These routes need no token and never count toward
throttling. Unknown names return a plain 404. The page talks to the same
REST, `/live` and `/mcp` endpoints as native clients. The Node `serve-server`
implements the same API and `/live` rules but does not serve `/app/`.

See [live protocol types](../src/live/protocol.ts) and
[Mode B](MODE-B.md) for the Orca-specific capture options. MCP uses stateless
streamable HTTP at `POST /mcp`. See [MCP](MCP.md) for tools and permissions.
