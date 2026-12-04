import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import type { TranscriptSegment } from '../domain/types.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import type { Secret } from '../util/secret.ts'
import { clip, wavChunks, type ChannelPick } from './chunks.ts'
import { MIC_LABEL, SttError, type SttInput, type SttProvider, type SttResult } from './provider.ts'

/**
 * Speech-to-text on OpenAI's /v1/audio/transcriptions with speaker labels.
 *
 * What OpenAI offers today (docs read 2026-12-03):
 * - Speaker labels only with `gpt-4o-transcribe-diarize` (`response_format=diarized_json`). It is
 *   deprecated and shuts down on 2027-02-26. The recommended `gpt-transcribe` has no speaker labels.
 * - 25 MB per upload. Stored WAVs are cut into mono 16 kHz chunks of 10 minutes (about 19 MB).
 *   Labels restart in every request, so from the second chunk on, the speakers found in the first
 *   are passed as known speakers (up to 4, 2 to 10 s each), which keeps S1, S2... stable across
 *   chunks for up to 4 people.
 * - Segment timestamps only: no word timestamps on the diarize model.
 *
 * Layouts: `mic-system` sends the two channels separately (mic = M1, everyone, system = S1...);
 * `room` and `mixed` send the mixed-down audio, all diarized.
 */
export const OPENAI_DIARIZE_MODEL = 'gpt-4o-transcribe-diarize'
const MAX_UPLOAD = 25 * 1024 * 1024
const CHUNK_SEC = 600

interface DiarizedSegment {
  speaker?: string
  start?: number
  end?: number
  text?: string
}

export interface OpenAISttOptions {
  apiKey: Secret
  model?: string
  baseUrl?: string
  fetchImpl?: typeof fetch
  /** Seconds per uploaded chunk (tests). */
  chunkSec?: number
}

export class OpenAISttProvider implements SttProvider {
  readonly name: string
  readonly location = 'cloud:openai' as const
  readonly #o: OpenAISttOptions

  constructor(opts: OpenAISttOptions) {
    this.#o = opts
    this.name = `openai:${opts.model ?? OPENAI_DIARIZE_MODEL}`
  }

  async transcribe(auth: Authorization, input: SttInput): Promise<SttResult> {
    requireStep(auth, 'stt')
    if (extname(input.path).toLowerCase() !== '.wav') {
      // Not a WAV: Tulsa can't cut it without ffmpeg, so it goes as one upload.
      if ((await stat(input.path)).size > MAX_UPLOAD) {
        throw new SttError('This file is over OpenAI\'s 25 MB upload limit: upload a WAV (Tulsa cuts it), or use another speech-to-text provider')
      }
      const segments = await this.#request(await readFile(input.path), input.mimeType, 'upload')
      return { segments: relabel(segments, 0) }
    }
    if (input.layout === 'mic-system') {
      const mic = await this.#track(input.path, 0)
      const system = await this.#track(input.path, 1)
      const segments = [...mic.map((s) => ({ ...s, speaker: MIC_LABEL })), ...system].sort((a, b) => a.start - b.start)
      return { segments }
    }
    return { segments: await this.#track(input.path, 'mix') }
  }

  /** One channel (or the mix) in chunks, with stable speaker labels across chunks. */
  async #track(path: string, pick: ChannelPick): Promise<TranscriptSegment[]> {
    const out: TranscriptSegment[] = []
    const known: { name: string; ref: Buffer }[] = []
    for await (const chunk of wavChunks(path, pick, this.#o.chunkSec ?? CHUNK_SEC)) {
      const raw = await this.#request(chunk.wav, 'audio/wav', 'chunk.wav', known)
      const segments = relabel(raw, chunk.start, new Set(known.map((k) => k.name)), new Set(out.map((s) => s.speaker)))
      out.push(...segments)
      // References for the next chunks: the first 2-10 s stretch of each new speaker (max 4).
      for (const s of segments) {
        if (known.length >= 4 || known.some((k) => k.name === s.speaker)) continue
        const from = s.start - chunk.start
        const len = Math.min(10, s.end - s.start)
        if (len >= 2) known.push({ name: s.speaker, ref: clip(chunk.samples, from, from + len) })
      }
    }
    return out
  }

  async #request(audio: Buffer, mimeType: string, fileName: string, known: { name: string; ref: Buffer }[] = []): Promise<DiarizedSegment[]> {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), fileName)
    form.append('model', this.#o.model ?? OPENAI_DIARIZE_MODEL)
    form.append('response_format', 'diarized_json')
    form.append('chunking_strategy', 'auto')
    for (const k of known) {
      form.append('known_speaker_names[]', k.name)
      form.append('known_speaker_references[]', `data:audio/wav;base64,${k.ref.toString('base64')}`)
    }
    let res: Response
    try {
      res = await (this.#o.fetchImpl ?? fetch)(`${(this.#o.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '')}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.#o.apiKey.reveal()}` },
        body: form
      })
    } catch {
      throw new SttError('OpenAI transcription request failed')
    }
    if (!res.ok) {
      await res.body?.cancel()
      // Status only: the body can echo the request.
      throw new SttError(`OpenAI returned HTTP ${res.status}`, res.status)
    }
    const body = (await res.json()) as { segments?: DiarizedSegment[] }
    return body.segments ?? []
  }
}

/**
 * OpenAI labels speakers A, B... per request (or with the known names it was given). Tulsa's
 * labels are S1, S2...: known names pass through, new letters get the next number not `taken` by
 * an earlier chunk (a speaker beyond the 4 references may then get a second label).
 */
export function relabel(segments: DiarizedSegment[], offsetSec: number, known: Set<string> = new Set(), taken: Set<string> = new Set()): TranscriptSegment[] {
  const map = new Map<string, string>()
  const used = new Set([...known, ...taken])
  let next = 1
  const fresh = () => {
    while (used.has(`S${next}`)) next++
    used.add(`S${next}`)
    return `S${next}`
  }
  const out: TranscriptSegment[] = []
  for (const s of segments) {
    const text = (s.text ?? '').trim()
    if (!text) continue
    const raw = s.speaker ?? 'A'
    let label = known.has(raw) ? raw : map.get(raw)
    if (!label) {
      label = fresh()
      map.set(raw, label)
    }
    out.push({ speaker: label, start: (s.start ?? 0) + offsetSec, end: (s.end ?? s.start ?? 0) + offsetSec, text })
  }
  return out
}
