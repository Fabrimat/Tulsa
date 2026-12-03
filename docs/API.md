# Tulsa client API

Server mode serves the HTTP API, WebSocket and MCP from one address. Use the
server's Tailscale IPv4 on port 8787 or the URL configured by the operator.
Keep tokens in client secure storage. Send REST and MCP tokens in the
`Authorization: Bearer <token>` header and the live token in the first
WebSocket message. The API and live role tokens both apply across all meetings.

| Token | Access |
| --- | --- |
| `TULSA_API_TOKEN` | Meeting reads, creation, settings, uploads and reports |
| `TULSA_LIVE_TOKEN` | Live capture and read-only room observation |
| `TULSA_MCP_TOKEN` | Read-only, local MCP tools |
| `TULSA_ADMIN_TOKEN` | Meeting deletion and full MCP access |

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
Repeated authentication failures are throttled with 429.

## Live capture

1. Open a native WebSocket to `ws://<tailnet-ip>:8787/live`. Use a URL with no
   query string and omit `Origin`.
2. Within five seconds send a text frame such as
   `{"type":"hello","meetingId":"<uuid>","token":"<live-token>","layout":"room"}`.
   Use `mic-system` for laptop mic plus system audio. Wait for
   `{"type":"ready","meetingId":"<uuid>","startedAt":<epoch-ms>}`.
3. Send binary frames with prefix byte `0x01` followed by interleaved stereo
   signed 16-bit little-endian PCM at 16 kHz. In `room`, place mono audio in
   channel 0 and silence in channel 1. A 100 ms frame contains 6,400 payload
   bytes. Send at capture pace and respect transport backpressure.
4. Send `{"type":"stop"}` and wait for `ended` before closing. A disconnect
   also finalizes the recording. Reconnect with the same meeting ID and layout
   to continue after finalization. A meeting accepts one recorder at a time.

## Live room display

A separate native client can subscribe to an active meeting on the same socket
path. Its first text frame is
`{"type":"observe","meetingId":"<uuid>","token":"<live-token>"}`. The first
reply is `room-state` with `meetingId`, `startedAt`, `layout`, `names` (speaker
labels to identified names) and `onCamera` (eligible names). After that, the
server pushes new events, with no replay of earlier utterances or pills.
The server closes observers when recording ends. Observer sockets send no
further application messages. A room supports eight concurrent observers.

| Event | Fields |
| --- | --- |
| `utterance` | `at` (milliseconds since this live connection started), `speaker`, optional `name`, `text` |
| `pill` | `pill` object with `id`, `at`, `kind`, `text` and supporting context |
| `names` | `names`, `onCamera` |
| `status`, `error` | `message` |
| `ended` | `segments`, `pills`, `seconds` |

See [live protocol types](../src/live/protocol.ts) and
[Mode B](MODE-B.md) for the Orca-specific capture options. MCP uses stateless
streamable HTTP at `POST /mcp`. See [MCP](MCP.md) for tools and permissions.
