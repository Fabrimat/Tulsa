import { extname } from 'node:path'
import { wavInfo } from '../biometrics/wav.ts'
import type { TranscriptSegment } from '../domain/types.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { CHUNK_RATE, wavChunks, type ChannelPick } from './chunks.ts'
import { MIC_LABEL, SttError, type SttInput, type SttProvider, type SttResult } from './provider.ts'

/**
 * Local speech-to-text: nothing leaves the host, so it also works for meetings with cloud
 * processing off (location `local`). The engine (sherpa-onnx in a child process, see
 * local-engine.ts) does two things:
 * 1. speaker diarization (pyannote segmentation 3.0 + a speaker-embedding model), which gives
 *    speaker turns;
 * 2. Whisper on each turn, in pieces of at most 28 s (Whisper reads 30 s at a time).
 * Without a diarization model, an energy VAD cuts the audio into turns, all one speaker.
 */
export interface LocalEngine {
  readonly model: string
  /** Speaker turns over mono 16 kHz samples; null when no diarization model is configured. */
  diarize(samples: Float32Array): Promise<{ start: number; end: number; speaker: number }[] | null>
  /** Text of at most 28 s of mono 16 kHz samples. */
  recognize(samples: Float32Array): Promise<string>
}

const MAX_PIECE_SEC = 28
/** Longest track decoded in one go (memory: 4 bytes per sample, about 230 MB per hour). */
const MAX_TRACK_SEC = 4 * 3600

export class LocalSttProvider implements SttProvider {
  readonly name: string
  readonly location = 'local' as const
  readonly #engine: LocalEngine

  readonly #windowSec: number

  constructor(engine: LocalEngine, windowSec = 0) {
    this.#windowSec = windowSec
    this.#engine = engine
    this.name = `local:${engine.model}`
  }

  async transcribe(auth: Authorization, input: SttInput): Promise<SttResult> {
    requireStep(auth, 'stt')
    if (extname(input.path).toLowerCase() !== '.wav') {
      // Decoding mp3/m4a/video needs ffmpeg, which server's host doesn't have.
      throw new SttError('Local speech-to-text reads WAV files only: record with the Tulsa plugin, or convert the file to WAV first')
    }
    if (input.layout === 'mic-system') {
      const mic = await this.#track(input.path, 0, false)
      const system = await this.#track(input.path, 1, true)
      return { segments: [...mic.map((s) => ({ ...s, speaker: MIC_LABEL })), ...system].sort((a, b) => a.start - b.start) }
    }
    return { segments: await this.#track(input.path, 'mix', true) }
  }

  async #track(path: string, pick: ChannelPick, diarize: boolean): Promise<TranscriptSegment[]> {
    if (this.#windowSec > 0) {
      if ((await wavInfo(path)).durationSec > MAX_TRACK_SEC) throw new SttError('Recording too long for local speech-to-text (over 4 hours per channel)')
      const out: TranscriptSegment[] = []
      let nextLabel = 1
      for await (const chunk of wavChunks(path, pick, this.#windowSec)) {
        const batch = await this.#recognize(chunk.samples, diarize, chunk.start, () => `S${nextLabel++}`)
        out.push(...batch)
      }
      return out
    }
    const parts: Float32Array[] = []
    let total = 0
    for await (const c of wavChunks(path, pick, 600)) {
      parts.push(c.samples)
      total += c.samples.length
      if (total > MAX_TRACK_SEC * CHUNK_RATE) throw new SttError('Recording too long for local speech-to-text (over 4 hours per channel)')
    }
    const samples = new Float32Array(total)
    let at = 0
    for (const p of parts) {
      samples.set(p, at)
      at += p.length
    }
    let nextLabel = 1
    return this.#recognize(samples, diarize, 0, () => `S${nextLabel++}`)
  }

  async #recognize(samples: Float32Array, diarize: boolean, offset: number, newLabel: () => string): Promise<TranscriptSegment[]> {
    const diarized = diarize ? await this.#engine.diarize(samples) : null
    const turns = diarized ?? speechTurns(samples)
    const labels = new Map<number, string>()
    const out: TranscriptSegment[] = []
    for (const t of mergeTurns(turns)) {
      let label = labels.get(t.speaker)
      if (!label) {
        label = diarized ? newLabel() : 'S1'
        labels.set(t.speaker, label)
      }
      for (let s = t.start; s < t.end; s += MAX_PIECE_SEC) {
        const e = Math.min(t.end, s + MAX_PIECE_SEC)
        const text = (await this.#engine.recognize(samples.subarray(Math.floor(s * CHUNK_RATE), Math.floor(e * CHUNK_RATE)))).trim()
        if (text) out.push({ speaker: label, start: round(s + offset), end: round(e + offset), text })
      }
    }
    return out
  }
}

const round = (n: number) => Math.round(n * 100) / 100

/** Same speaker with a gap under 0.5 s: one turn (fewer, longer Whisper calls read better). */
export function mergeTurns(turns: { start: number; end: number; speaker: number }[]): { start: number; end: number; speaker: number }[] {
  const out: { start: number; end: number; speaker: number }[] = []
  for (const t of [...turns].sort((a, b) => a.start - b.start)) {
    const prev = out[out.length - 1]
    if (prev && prev.speaker === t.speaker && t.start - prev.end < 0.5) prev.end = Math.max(prev.end, t.end)
    else out.push({ ...t })
  }
  return out
}

/**
 * Energy VAD for tracks without diarization: speech runs separated by 0.7 s of quiet (20 ms
 * frames), with 0.2 s of padding. Speaker 0 throughout.
 */
export function speechTurns(samples: Float32Array, rate = CHUNK_RATE, level = 0.01): { start: number; end: number; speaker: number }[] {
  const frame = Math.floor(rate / 50)
  const out: { start: number; end: number; speaker: number }[] = []
  let start = -1
  let last = -1
  for (let i = 0; i < samples.length; i += frame) {
    let sum = 0
    const end = Math.min(samples.length, i + frame)
    for (let j = i; j < end; j++) sum += Math.abs(samples[j] ?? 0)
    const t = i / rate
    if (sum / Math.max(1, end - i) > level) {
      if (start < 0) start = t
      last = end / rate
    } else if (start >= 0 && t - last >= 0.7) {
      out.push({ start: Math.max(0, start - 0.2), end: Math.min(samples.length / rate, last + 0.2), speaker: 0 })
      start = -1
    }
  }
  if (start >= 0) out.push({ start: Math.max(0, start - 0.2), end: Math.min(samples.length / rate, last + 0.2), speaker: 0 })
  return out
}
