import { requireStep, type Authorization } from '../privacy/policy.ts'
import type { LocalEngine } from '../stt/local.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import type { LiveLayout, LiveUtterance, StreamingSession, StreamingStt } from './streaming-stt.ts'
import { MIN_TURN_SEC, Turn } from './turns.ts'

/**
 * Live transcription on the host itself (location `local`): an energy VAD cuts turns, and the
 * local Whisper engine transcribes each turn when it ends. Nothing leaves the host.
 *
 * Measured on server (example benchmark), per 5 s turn: Whisper tiny 0.3 s, small
 * 1.7 s, turbo 2.9 s. Small keeps up with one speaker at a time; turbo falls behind when both
 * channels talk. No live diarization: laptop layout gives M1 (mic) and S1 (system audio), room
 * gives S1. The meeting's WAV can be re-transcribed with diarization afterwards.
 */
const RATE = 16000

export class LocalStreaming implements StreamingStt {
  readonly name: string
  readonly location = 'local' as const
  readonly #engine: LocalEngine

  constructor(engine: LocalEngine) {
    this.#engine = engine
    this.name = `local-live:${engine.model}`
  }

  async open(
    auth: Authorization,
    handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void },
    opts: { layout?: LiveLayout } = {}
  ): Promise<StreamingSession> {
    requireStep(auth, 'stt')
    const labels = (opts.layout ?? 'mic-system') === 'room' ? ['S1'] : [MIC_LABEL, 'S1']
    const channels = labels.map((label) => new Channel(label, this.#engine, handlers))
    return {
      send(pcm) {
        const n = channels.length
        const frames = Math.floor(pcm.length / (2 * n))
        channels.forEach((c, ch) => {
          const mono = new Float32Array(frames)
          for (let i = 0; i < frames; i++) mono[i] = pcm.readInt16LE((i * n + ch) * 2) / 32768
          c.feed(mono)
        })
      },
      async close(flush = true) {
        await Promise.all(channels.map((c) => c.close(flush)))
      }
    }
  }
}

/** One channel: keeps the audio of the current turn, transcribes it when the turn ends. */
class Channel {
  readonly #turn = new Turn()
  /** Audio kept since `#bufStart` seconds (trimmed while nobody speaks). */
  #buf: Float32Array[] = []
  #bufLen = 0
  #bufStart = 0
  /** Turns are transcribed one after another, in order. */
  #queuedTurns = 0
  #queue: Promise<void> = Promise.resolve()
  readonly label: string
  readonly engine: LocalEngine
  readonly handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void }

  constructor(label: string, engine: LocalEngine, handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void }) {
    this.label = label
    this.engine = engine
    this.handlers = handlers
  }

  feed(mono: Float32Array): void {
    if (!mono.length) return
    if (this.#buf.length >= 4096) throw new Error('too many buffered audio fragments')
    this.#buf.push(mono)
    this.#bufLen += mono.length
    const ended = this.#turn.feed(mono)
    if (ended) this.#transcribe(ended)
    else if (!this.#turn.speaking && this.#bufLen > 2 * RATE) this.#trim(this.#turn.t - 0.5)
  }

  /** Drops audio before `t` seconds. */
  #trim(t: number): void {
    const all = this.#all()
    const from = Math.max(0, Math.floor((t - this.#bufStart) * RATE))
    this.#buf = [all.slice(from)]
    this.#bufLen = all.length - from
    this.#bufStart += from / RATE
  }

  #all(): Float32Array {
    if (this.#buf.length === 1 && this.#buf[0]) return this.#buf[0]
    const out = new Float32Array(this.#bufLen)
    let at = 0
    for (const b of this.#buf) {
      out.set(b, at)
      at += b.length
    }
    this.#buf = [out]
    return out
  }

  #transcribe([start, end]: [number, number]): void {
    if (this.#queuedTurns >= 4) throw new Error('local transcription queue full')
    const all = this.#all()
    const a = Math.max(0, Math.floor((start - 0.2 - this.#bufStart) * RATE))
    const b = Math.min(all.length, Math.ceil((end + 0.2 - this.#bufStart) * RATE))
    const samples = all.slice(a, b)
    this.#trim(end)
    this.#queuedTurns++
    this.#queue = this.#queue.then(async () => {
      try {
        const text = (await this.engine.recognize(samples)).trim()
        if (text) this.handlers.onUtterance({ speaker: this.label, start, end, text })
      } catch {
        this.handlers.onError(new Error('local live transcription failed'))
      } finally {
        this.#queuedTurns--
      }
    })
  }

  async close(flush: boolean): Promise<void> {
    await this.#queue
    if (flush && this.#turn.speaking && this.#turn.lastSpeech - this.#turn.start >= MIN_TURN_SEC) this.#transcribe([this.#turn.start, this.#turn.lastSpeech])
    await this.#queue
  }
}
