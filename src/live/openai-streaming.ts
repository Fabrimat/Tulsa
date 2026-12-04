import WebSocket from 'ws'
import { closeAfterFinal, sendSttAudio } from './socket-buffer.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { resample } from '../stt/chunks.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import type { Secret } from '../util/secret.ts'
import type { LiveLayout, LiveUtterance, StreamingSession, StreamingStt } from './streaming-stt.ts'
import { MIN_TURN_SEC, Turn } from './turns.ts'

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
export interface OpenAIStreamingOptions {
  apiKey: Secret
  model?: string
  /** "multi" (no hint) or a language code, e.g. "it". */
  language?: string
  url?: string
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
      async close(flush = true) {
        await Promise.all(sessions.map((s) => s.close(flush)))
      }
    }
  }

  async #channel(label: string, handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void }) {
    const ws = new WebSocket(this.#o.url ?? 'wss://api.openai.com/v1/realtime?intent=transcription', {
      maxPayload: 1024 * 1024,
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

    let drained: (() => void) | undefined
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
      } else if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.item_id) {
        const r = ranges.get(msg.item_id)
        ranges.delete(msg.item_id)
        const text = (msg.transcript ?? '').trim()
        if (r && text) handlers.onUtterance({ speaker: label, start: r[0], end: r[1], text })
      } else if (msg.type === 'error' || msg.type === 'conversation.item.input_audio_transcription.failed') {
        if (msg.item_id) ranges.delete(msg.item_id)
        handlers.onError(new Error('OpenAI live transcription error'))
      }
      if (!pending.length && !ranges.size) drained?.()
    })
    const commit = (r: [number, number]) => {
      if (pending.length + ranges.size >= 32) {
        ws.terminate()
        throw new Error('too many outstanding transcription turns')
      }
      pending.push(r)
      ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }))
    }
    const closed = new Promise<void>((r) => ws.once('close', () => r()))
    return {
      send(mono: Float32Array) {
        const up = resample(mono, IN_RATE, OUT_RATE)
        const b = Buffer.alloc(up.length * 2)
        for (let i = 0; i < up.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((up[i] ?? 0) * 32767))), i * 2)
        sendSttAudio(ws, JSON.stringify({ type: 'input_audio_buffer.append', audio: b.toString('base64') }))
        const ended = turn.feed(mono)
        if (ended) commit(ended)
      },
      async close(flush: boolean) {
        if (!flush || ws.readyState !== WebSocket.OPEN) {
          ws.terminate()
          await closed
          return
        }
        if (turn.speaking && turn.lastSpeech - turn.start >= MIN_TURN_SEC) commit([turn.start, turn.lastSpeech])
        const final = new Promise<void>((resolve) => {
          if (pending.length || ranges.size) drained = resolve
          else resolve()
        })
        await closeAfterFinal(ws, final, closed)
      }
    }
  }
}
