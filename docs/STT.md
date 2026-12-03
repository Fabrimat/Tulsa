# Speech-to-text providers

Tulsa transcribes **files** (uploads, laptop recordings) and **live audio**
(Mode B) through one adapter:
- `SttProvider` (`src/stt/`) for files;
- `StreamingStt` (`src/live/`) for live audio.

The provider is chosen with `TULSA_STT_PROVIDER` (files) and
`TULSA_LIVE_STT_PROVIDER` (live; unset means the same as files). The default
stays **Deepgram**.

Every provider goes through `authorize()`, so a cloud provider is refused for
a meeting with cloud processing off. The ledger records where audio went.

## Why Deepgram was chosen

It was picked in November 2026 for these reasons:
- **One API for files and live**, with diarization in both.
- **Per-channel transcription** (`multichannel`), so the laptop layout keeps
  "you" (mic) apart from "them" (system audio) without biometrics.
- **Word timestamps.**
- **Italian, English and Dutch**, also mixed in one meeting (`language=multi`).
- **Streaming latency** documented under 300 ms.
- **An EU endpoint** for files and live, at the same price, documented as
  never leaving the EU.

What I didn't know then, and fixed on 2026-12-03: by default Deepgram
**keeps audio and transcripts for model improvement**. Tulsa now always sends
`mip_opt_out=true` ("zero data retention").

## OpenAI

| | Files | Live |
| --- | --- | --- |
| Model (default) | `gpt-4o-transcribe-diarize` (`TULSA_OPENAI_STT_MODEL`) | `gpt-live-transcribe` (`TULSA_OPENAI_LIVE_STT_MODEL`) |
| Speaker labels | Yes, `diarized_json`. Up to 4 known speakers per request | **No**: "isn't supported in Realtime transcription sessions" |
| Timestamps | Per segment only (no word timestamps) | Per committed turn (Tulsa measures them) |
| Limits | 25 MB per upload. Tulsa cuts WAVs into 10-minute mono chunks; other formats must be under 25 MB | No server VAD: Tulsa commits turns on 0.7 s of silence |
| Price (OpenAI pricing page, 2026-12-03) | $0.006/min ($0.36/h) | $0.017/min ($1.02/h) |
| Lifetime | **Deprecated, shuts down 2027-02-26.** The recommended `gpt-transcribe` has no speaker labels | Current |
| EU, retention | Not covered by Tulsa; OpenAI's API data policy applies | Same |

How Tulsa uses it:
- **Laptop layout:** the mic channel is transcribed as M1, the system channel
  is diarized. Live uses one session per channel, so you and "the others"
  stay apart; the others are not told apart from each other live.
- **Room layout:** everything is diarized for files. Live, everyone is S1. The
  meeting's WAV can be re-transcribed with speaker labels afterwards.
- **Stable labels across chunks:** from the second chunk on, the first 4
  speakers' clips go along as known speakers. A fifth speaker can get a second
  label after the first chunk.
- **Voiceprints** still name notified people who didn't opt out, from the
  stored WAV.

Bottom line: OpenAI makes Tulsa usable with only an OpenAI key, but live
speaker separation and the diarization model's future (deprecated) are real
limits.

## ElevenLabs Scribe

| | Files | Live |
| --- | --- | --- |
| Model (default) | `scribe_v3` (`TULSA_ELEVENLABS_STT_MODEL`) | `scribe_v3_live` (`TULSA_ELEVENLABS_LIVE_MODEL`) |
| Speaker labels | Yes, up to 32 speakers | Yes (`diarize=true`, only on `scribe_v3_live`) |
| Timestamps | Per word (or per character) | Per word (`include_timestamps`) |
| Limits | 5 GB, 15 h per file: a meeting goes whole, with consistent labels | Server VAD commits; mono PCM 16 kHz |
| Latency | | "~150 ms" median to a committed transcript (Scribe v2 Realtime, without network); no figure for v3 Live |
| Languages | 90+, with Italian, English and Dutch in the "Excellent (≤ 5% WER)" band (Scribe v2 table) | 90+ |
| Price (ElevenLabs API pricing, 2026-12-03) | $0.20/h | $0.22/h |
| EU, retention | EU residency (`api.eu.residency.elevenlabs.io`) and zero retention (`enable_logging=false`) are **Enterprise only**. Otherwise default retention applies; the page I read doesn't state for how long | Same |

How Tulsa uses it:
- **Laptop layout:** the two channels go as two mono files (or two live
  sessions). The mic is not diarized (M1), the system audio is (S1, S2...).
  Scribe's own multichannel mode would treat each channel as one speaker and
  bill each channel in full.
- **Room and uploads:** one diarized request (or session).
- Settings: `ELEVENLABS_API_KEY`, `ELEVENLABS_BASE_URL` (EU residency) and
  `ELEVENLABS_ZERO_RETENTION=1`, the last two only with an Enterprise account.
