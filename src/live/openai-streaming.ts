import WebSocket from 'ws'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { resample } from '../stt/chunks.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import type { Secret } from '../util/secret.ts'
import type { LiveLayout, LiveUtterance, StreamingSession, StreamingStt } from './streaming-stt.ts'

/**
 * Live transcription on OpenAI's Realtime API (docs read 2026-12-03):
 * wss://api.openai.com/v1/realtime?intent=transcription, `session.update` with a transcription
 * session, PCM 16-bit mono at 24 kHz in base64 `input_audio_buffer.append` events.
 *
 * Limits that matter for Tulsa:
 * - No speaker labels in Realtime ("isn't supported in Realtime transcription sessions"). With the
 *   laptop layout, Tulsa opens one session per channel, so the organizer (M1) and the others (S1)
 *   stay apart; the others are not told apart from each other live. In room mode everyone is S1
 *   live (the batch transcript of the WAV can be redone with diarization after the meeting).
 * - `gpt-live-transcribe` has no server VAD (`turn_detection: null`): Tulsa commits turns itself,
 *   on 0.7 s of silence after speech, or every 15 s of continuous speech.
 */
export const OPENAI_LIVE_MODEL = 'gpt-live-transcribe'
const IN_RATE = 16000
const OUT_RATE = 24000
/** Mean absolute amplitude (0..1) above which a 20 ms frame counts as speech. */
const SPEECH_LEVEL = 0.01
const SILENCE_COMMIT_SEC = 0.7
const MAX_TURN_SEC = 15
const MIN_TURN_SEC = 0.3

export interface OpenAIStreamingOptions {
  apiKey: Secret
  model?: string
  /** "multi" (no hint) or a language code, e.g. "it". */
  language?: string
  url?: string
}

/** Turn state of one channel: where the current turn started and how long it has been quiet. */
class Turn {
  speaking = false
  start = 0
  lastSpeech = 0
  /** Seconds of audio sent so far on this channel. */
  t = 0

  /** Feeds mono 16 kHz samples; returns the [start, end] of a turn to commit, if one just ended. */
  feed(samples: Float32Array): [number, number] | null {
    const frame = 320 // 20 ms
    let ended: [number, number] | null = null
    for (let i = 0; i < samples.length; i += frame) {
      const end = Math.min(samples.length, i + frame)
      let sum = 0
      for (let j = i; j < end; j++) sum += Math.abs(samples[j] ?? 0)
      const loud = sum / Math.max(1, end - i) > SPEECH_LEVEL
      const now = this.t + end / IN_RATE
      if (loud) {
        if (!this.speaking) {
          this.speaking = true
          this.start = this.t + i / IN_RATE
        }
        this.lastSpeech = now
      }
      if (this.speaking && (now - this.lastSpeech >= SILENCE_COMMIT_SEC || now - this.start >= MAX_TURN_SEC)) {
        if (this.lastSpeech - this.start >= MIN_TURN_SEC) ended = [this.start, this.lastSpeech]
        this.speaking = false
      }
    }
    this.t += samples.length / IN_RATE
    return ended
  }
}

export class OpenAIStreaming implements StreamingStt {
  readonly name: string
  readonly location = 'cloud:openai' as const
  readonly #o: OpenAIStreamingOptions

  constructor(opts: OpenAIStreamingOptions) {
    this.#o = opts
    this.name = `openai-live:${opts.model ?? OPENAI_LIVE_MODEL}`
  }

  async open(
    auth: Authorization,
    handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void },
    opts: { layout?: LiveLayout } = {}
  ): Promise<StreamingSession> {
    requireStep(auth, 'stt')
    const layout = opts.layout ?? 'mic-system'
    // Laptop: mic (M1) and system audio (S1) in separate sessions. Room: one session, S1.
    const channels = layout === 'room' ? [{ label: 'S1' }] : [{ label: MIC_LABEL }, { label: 'S1' }]
    const sessions = await Promise.all(channels.map((c) => this.#channel(c.label, handlers)))
    return {
      send(pcm) {
        const n = channels.length
        const frames = Math.floor(pcm.length / (2 * n))
        for (let c = 0; c < n; c++) {
          const mono = new Float32Array(frames)
          for (let i = 0; i < frames; i++) mono[i] = pcm.readInt16LE((i * n + c) * 2) / 32768
          sessions[c]?.send(mono)
        }
      },
      async close() {
        await Promise.all(sessions.map((s) => s.close()))
      }
    }
  }

  async #channel(label: string, handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void }) {
    const ws = new WebSocket(this.#o.url ?? 'wss://api.openai.com/v1/realtime?intent=transcription', {
      headers: { Authorization: `Bearer ${this.#o.apiKey.reveal()}` }
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('unexpected-response', (_req, res) => reject(new Error(`OpenAI live refused: HTTP ${res.statusCode}`)))
      ws.once('error', () => reject(new Error('OpenAI live connection failed')))
    })
    ws.on('error', () => handlers.onError(new Error('OpenAI live connection error')))
    const language = this.#o.language && this.#o.language !== 'multi' ? { languages: [this.#o.language] } : {}
    ws.send(
      JSON.stringify({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: { input: { format: { type: 'audio/pcm', rate: OUT_RATE }, transcription: { model: this.#o.model ?? OPENAI_LIVE_MODEL, ...language }, turn_detection: null } }
        }
      })
    )
    const turn = new Turn()
    // Committed turns in order; each `committed` event takes the oldest pending range.
    const pending: [number, number][] = []
    const ranges = new Map<string, [number, number]>()
    const done = new Set<string>()
    ws.on('message', (data) => {
      let msg: { type?: string; item_id?: string; transcript?: string }
      try {
        msg = JSON.parse(String(data))
      } catch {
        return
      }
      if (msg.type === 'input_audio_buffer.committed' && msg.item_id) {
        const r = pending.shift()
        if (r) ranges.set(msg.item_id, r)
      } else if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.item_id && !done.has(msg.item_id)) {
        done.add(msg.item_id)
        const r = ranges.get(msg.item_id)
        ranges.delete(msg.item_id)
        const text = (msg.transcript ?? '').trim()
        if (r && text) handlers.onUtterance({ speaker: label, start: r[0], end: r[1], text })
      } else if (msg.type === 'error' || msg.type === 'conversation.item.input_audio_transcription.failed') {
        handlers.onError(new Error('OpenAI live transcription error'))
      }
    })
    const commit = (r: [number, number]) => {
      pending.push(r)
      ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
    }
    const closed = new Promise<void>((r) => ws.once('close', () => r()))
    return {
      send(mono: Float32Array) {
        if (ws.readyState !== WebSocket.OPEN) return
        const up = resample(mono, IN_RATE, OUT_RATE)
        const b = Buffer.alloc(up.length * 2)
        for (let i = 0; i < up.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((up[i] ?? 0) * 32767))), i * 2)
        ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b.toString('base64') }))
        const ended = turn.feed(mono)
        if (ended) commit(ended)
      },
      async close() {
        if (ws.readyState !== WebSocket.OPEN) return
        if (turn.speaking && turn.lastSpeech - turn.start >= MIN_TURN_SEC) commit([turn.start, turn.lastSpeech])
        // Give the last transcription a moment, then close.
        await new Promise((r) => setTimeout(r, pending.length ? 1500 : 0))
        ws.close()
        await closed
      }
    }
  }
}
