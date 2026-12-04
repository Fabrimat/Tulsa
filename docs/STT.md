# Speech-to-text providers

Tulsa transcribes **files** (uploads, laptop recordings) and **live audio**
(Mode B) through one adapter:
- `SttProvider` (`src/stt/`) for files;
- `StreamingStt` (`src/live/`) for live audio.

The provider is chosen with `TULSA_STT_PROVIDER` (files) and
`TULSA_LIVE_STT_PROVIDER` (live; unset means the same as files). The default
is **ElevenLabs**, for files and live (the user's choice, 2026-12-03).
Deepgram, OpenAI and local stay selectable.

**Sensitive or NDA clients stay local:** ElevenLabs' EU residency and zero
retention are Enterprise-only. Create those meetings with cloud processing
off, or use `TULSA_STT_PROVIDER=local` (see [DEPLOYMENT.md](DEPLOYMENT.md)).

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

## Local (sherpa-onnx, no cloud)

`TULSA_STT_PROVIDER=local` (and/or `TULSA_LIVE_STT_PROVIDER=local`): nothing
leaves the server. The ledger says `local`, so meetings with **cloud processing
off** can be transcribed too. Until now they could only import a transcript.

**What it uses.** sherpa-onnx, already in Tulsa for voiceprints (Apache-2.0).
- **Files:**
  1. Speaker diarization: pyannote segmentation 3.0 (MIT, © CNRS) plus a
     speaker-embedding model (by default the voiceprint one,
     3D-Speaker ERes2Net).
  2. Whisper on each speaker turn, in pieces of 28 s or less (Whisper reads
     30 s at a time).
- **Live:** an energy VAD cuts turns, and Whisper transcribes each turn when
  it ends. There is no live diarization: laptop gives M1 and S1, room gives S1.
- **Local process:** file and live processing share a child process on demand.
  It runs diarization and Whisper off the service's main thread. The process
  exits after 15 seconds without inference, releasing the native model memory.
  A failed operation is reported to its caller, and later requests can start a
  fresh process.
- **Server mode:** local batch STT uses 60-second windows by default
  (`TULSA_LOCAL_STT_WINDOW_SEC`). Each window gets new diarized labels.
  The legacy CLI and service default to whole-track diarization; explicitly
  setting the window to 0 selects that behavior and uses more memory.

**Why not Ollama or an "OpenAI-compatible local endpoint".**
- Ollama's API docs list no transcription endpoint (read 2026-12-03). Its only
  official speech model (`lfm3-audio`) has no documented transcription API.
- whisper.cpp's server uses its own `/inference` API, not OpenAI's.
- So a single "OpenAI-compatible local URL" setting wouldn't cover them today.
  sherpa-onnx needs no new service.

**Local CPU benchmark** (4 threads). The audio is a 165 s synthetic meeting made of two
public-domain LibriVox voices in Italian (Pirandello, "Candelora",
Public Domain Mark 1.0), alternating every 20 s.

| Whisper model | Disk | Files: real-time factor (with diarization) | 1 h meeting takes | Live: one 5 s turn | Italian quality (by eye) |
| --- | --- | --- | --- | --- | --- |
| tiny | 245 MB | 0.22 | ~13 min | 0.3 s | Poor ("LibreVolks", "domino pubblico") |
| small | 1.3 GB | 0.51 | ~31 min | 1.7 s | Good |
| turbo (large-v3-turbo) | 990 MB | 0.75 | ~45 min | 2.9 s | Good |

- **Diarization, at threshold 0.9:** 2 speakers found out of 2, and 99.7% of
  speech time attributed correctly. At 0.5 it found 6 speakers. This is an
  easy case: two distinct voices, no overlap, studio audio. Real rooms are
  harder.
- **Live:** feasible with **small** for one speaker at a time (1.7 s per 5 s
  turn). Turbo falls behind when both channels talk. Tiny is fast but poor in
  Italian.

**Not done: running the engine on the laptop**, in the plugin worker. Orca
plugins have no install step for native addons like sherpa-onnx-node, so the
plugin can't load it today. That needs Orca-side support, or a small
companion process on the laptop, and is left for a later decision.

Models are downloaded from the sherpa-onnx GitHub releases (`asr-models`,
`speaker-segmentation-models`, `speaker-recongition-models`). The release
archives' SHA-256 values as downloaded on 2026-12-03:

```
c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1  sherpa-onnx-whisper-tiny.tar.bz2
486a46afbb7ba798507190ffe02fea2dd726049af212e774537efac6afb210a6  sherpa-onnx-whisper-small.tar.bz2
b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22  sherpa-onnx-whisper-turbo.tar.bz2
24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488  sherpa-onnx-pyannote-segmentation-3-0.tar.bz2
f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498  3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx
```

Licences:
- Whisper weights: MIT (OpenAI).
- pyannote segmentation 3.0: MIT (the LICENSE file in the archive).
- sherpa-onnx: Apache-2.0.
- The 3D-Speaker model's licence was not checked here; check it before
  relying on it.

The bench: `node scripts/local-stt-bench.ts <whisper-dir> <file.wav> [segmentation embedding] --threads 4 --language it --threshold 0.9`.

## Comparison for Tulsa

Prices and facts come from each provider's pages, read 2026-12-03. "Unknown"
means the docs I read don't say.

| | Deepgram (nova-3) | ElevenLabs (Scribe v3) | OpenAI | Local (sherpa-onnx Whisper small) |
| --- | --- | --- | --- | --- |
| Files: diarization | Yes, max speakers unknown | Yes, up to 32 | Yes, 4 anchored speakers across chunks; model **deprecated 2027-02-26** | Yes (pyannote), unknown on real rooms |
| Live: diarization | Yes | Yes (v3 Live) | **No** | **No** |
| Live latency | "sub-300 ms" | "~150 ms" (v2 Realtime) | Unknown; Tulsa commits after 0.7 s of silence | 1.7 s per 5 s turn on the server |
| Word timestamps | Yes | Yes | No (segments) | No (turns) |
| Italian / English / Dutch | Yes, also mixed (`multi`) | Yes, "Excellent" band | Yes (no per-language data) | Yes; quality by model size |
| Two-channel laptop recordings | Native multichannel (billed per channel) | Two requests (Tulsa splits) | Two requests (Tulsa splits) | Two tracks (Tulsa splits) |
| Price, files | ~$0.31/h (multilingual) | $0.20/h | $0.36/h | $0 (CPU time on the server) |
| Price, live | ~$0.47/h (multilingual + diarization) | $0.22/h | $1.02/h | $0 |
| EU | EU endpoint, any plan, same price | EU residency: Enterprise only | Not covered here | Never leaves the server |
| Retention | None with `mip_opt_out` (Tulsa sends it) | Zero retention: Enterprise only; default period unknown | OpenAI's API policy | None |

### Recommendation (the user chose ElevenLabs as the default on 2026-12-03)

- **Uploaded files and room mic:** **ElevenLabs** if his plan's retention and
  region are acceptable for client meetings: it is the cheapest cloud option,
  sends a whole file in one request, and diarizes up to 32 speakers.
  Otherwise **Deepgram (EU endpoint)** for the strongest privacy terms on a
  normal plan. **Local** for meetings with cloud processing off, or when
  nothing may leave the server (about 30 minutes per hour of meeting with small).
- **Laptop recordings (two channels):** any of them. The channel split
  already separates "me" from "them". ElevenLabs or Deepgram for diarizing the
  others.
- **Live:** **Deepgram** or **ElevenLabs** (both diarize live, sub-second).
  Not OpenAI live (no speakers, highest price). Local live only for small
  meetings with cloud off.
- **OpenAI only:** possible (`TULSA_STT_PROVIDER=openai`), but diarization
  rests on a model that shuts down on 2027-02-26.
