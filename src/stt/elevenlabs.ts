import { openAsBlob } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import type { TranscriptSegment } from '../domain/types.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import type { Secret } from '../util/secret.ts'
import { writeMonoWav } from './chunks.ts'
import { MIC_LABEL, SttError, type SttInput, type SttProvider, type SttResult } from './provider.ts'

/**
 * ElevenLabs Scribe speech-to-text for files (docs read 2026-12-03): POST /v1/speech-to-text,
 * header `xi-api-key`, multipart. `scribe_v3` with `diarize=true` (up to 32 speakers) and
 * `timestamps_granularity=word`; files up to 5 GB and 15 hours, so a recording goes whole (no
 * chunking, labels consistent over the meeting).
 *
 * Laptop recordings: the two channels go as two mono files, the mic without diarization (M1),
 * the system audio with it (S1, S2...). Scribe's own multichannel mode treats each channel as one
 * speaker, which would merge everyone on the system channel.
 *
 * Region and retention: `ELEVENLABS_BASE_URL=https://api.eu.residency.elevenlabs.io` for the EU
 * (an Enterprise feature at ElevenLabs), and `enable_logging=false` for zero retention (Enterprise
 * only). Without them, ElevenLabs' default retention applies.
 */
export const ELEVENLABS_STT_MODEL = 'scribe_v3'

export interface ScribeWord {
  text?: string
  start?: number | null
  end?: number | null
  type?: 'word' | 'spacing' | 'audio_event'
  speaker_id?: string | null
}

export interface ElevenLabsOptions {
  apiKey: Secret
  model?: string
  baseUrl?: string
  /** enable_logging=false (zero retention). ElevenLabs accepts it only for Enterprise accounts. */
  zeroRetention?: boolean
  /** ISO language code; unset: auto-detect (meetings mixing languages). */
  language?: string
  fetchImpl?: typeof fetch
}

export function elevenLabsLocation(baseUrl: string | undefined): 'cloud:elevenlabs' | 'cloud:elevenlabs-eu' {
  return (baseUrl ?? '').includes('.eu.residency.') ? 'cloud:elevenlabs-eu' : 'cloud:elevenlabs'
}

export class ElevenLabsSttProvider implements SttProvider {
  readonly name: string
  readonly location: 'cloud:elevenlabs' | 'cloud:elevenlabs-eu'
  readonly #o: ElevenLabsOptions

  constructor(opts: ElevenLabsOptions) {
    this.#o = opts
    this.name = `elevenlabs:${opts.model ?? ELEVENLABS_STT_MODEL}`
    this.location = elevenLabsLocation(opts.baseUrl)
  }

  async transcribe(auth: Authorization, input: SttInput): Promise<SttResult> {
    requireStep(auth, 'stt')
    if (input.layout !== 'mic-system' || extname(input.path).toLowerCase() !== '.wav') {
      const r = await this.#request(input.path, input.mimeType, true)
      return { segments: wordsToSegments(r.words, (id) => speakerLabel(id)), language: r.language }
    }
    // Laptop layout: mic and system audio as two mono files, in a private temp folder.
    const dir = await mkdtemp(join(tmpdir(), 'tulsa-scribe-'))
    try {
      const mic = join(dir, 'mic.wav')
      const sys = join(dir, 'system.wav')
      await writeMonoWav(input.path, 0, mic)
      await writeMonoWav(input.path, 1, sys)
      const [a, b] = await Promise.all([this.#request(mic, 'audio/wav', false), this.#request(sys, 'audio/wav', true)])
      const segments = [...wordsToSegments(a.words, () => MIC_LABEL), ...wordsToSegments(b.words, (id) => speakerLabel(id))].sort((x, y) => x.start - y.start)
      return { segments, language: b.language ?? a.language }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  async #request(path: string, mimeType: string, diarize: boolean): Promise<{ words: ScribeWord[]; language?: string }> {
    const form = new FormData()
    form.append('model_id', this.#o.model ?? ELEVENLABS_STT_MODEL)
    form.append('file', await openAsBlob(path, { type: mimeType }), extname(path) === '.wav' ? 'audio.wav' : `audio${extname(path)}`)
    form.append('diarize', diarize ? 'true' : 'false')
    form.append('timestamps_granularity', 'word')
    form.append('tag_audio_events', 'false')
    if (this.#o.language && this.#o.language !== 'multi') form.append('language_code', this.#o.language)
    const url = new URL('/v1/speech-to-text', this.#o.baseUrl ?? 'https://api.elevenlabs.io')
    if (this.#o.zeroRetention) url.searchParams.set('enable_logging', 'false')
    let res: Response
    try {
      res = await (this.#o.fetchImpl ?? fetch)(url, { method: 'POST', headers: { 'xi-api-key': this.#o.apiKey.reveal() }, body: form })
    } catch {
      throw new SttError('ElevenLabs transcription request failed')
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new SttError(`ElevenLabs returned HTTP ${res.status}`, res.status)
    }
    const body = (await res.json()) as { words?: ScribeWord[]; language_code?: string }
    return { words: body.words ?? [], language: body.language_code }
  }
}

/** "speaker_0" -> "S1". Missing ids (no diarization) are S1. */
export function speakerLabel(id: string | null | undefined): string {
  const n = Number(/(\d+)$/.exec(id ?? '')?.[1] ?? 0)
  return `S${n + 1}`
}

/**
 * Scribe returns words (and the spaces between them) with times and a speaker id. A segment is a
 * run of one speaker; a pause over 1.5 s also starts a new one, so segments stay sentence-sized.
 */
export function wordsToSegments(words: ScribeWord[], label: (speakerId: string | null | undefined) => string, offsetSec = 0): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  type Run = { speaker: string; start: number; end: number; text: string }
  let cur: Run | null = null
  const flush = (run: Run | null) => {
    if (run && run.text.trim()) out.push({ speaker: run.speaker, start: run.start + offsetSec, end: run.end + offsetSec, text: run.text.replace(/\s+/g, ' ').trim() })
  }
  for (const w of words) {
    if (w.type === 'audio_event') continue
    if (w.type === 'spacing') {
      if (cur) cur.text += w.text ?? ' '
      continue
    }
    const speaker = label(w.speaker_id)
    const prev: Run | null = cur
    const start: number = w.start ?? prev?.end ?? 0
    const end: number = w.end ?? start
    let run: Run
    if (!prev || prev.speaker !== speaker || start - prev.end > 1.5) {
      flush(prev)
      run = { speaker, start, end, text: '' }
    } else run = prev
    run.text += w.text ?? ''
    run.end = end
    cur = run
  }
  flush(cur)
  return out
}
