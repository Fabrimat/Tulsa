import WebSocket from 'ws'
import { closeAfterFinal, sendSttAudio } from './socket-buffer.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { elevenLabsLocation, speakerLabel, wordsToSegments, type ScribeWord } from '../stt/elevenlabs.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import type { Secret } from '../util/secret.ts'
import type { LiveLayout, LiveUtterance, StreamingSession, StreamingStt } from './streaming-stt.ts'

/**
 * Live transcription on ElevenLabs Scribe Realtime (docs read 2026-12-03):
 * wss://api.elevenlabs.io/v1/speech-to-text/realtime, header `xi-api-key`, mono PCM 16 kHz in
 * base64 `input_audio_chunk` messages, VAD commits on the server (`commit_strategy=vad`), word
 * timestamps (`include_timestamps=true`). Live diarization (`diarize=true`) only on
 * `scribe_v3_live`.
 *
 * Laptop layout: one session per channel, the mic without diarization (M1), the system audio
 * diarized (S1, S2...). Room: one diarized session.
 */
export const ELEVENLABS_LIVE_MODEL = 'scribe_v3_live'

export interface ElevenLabsStreamingOptions {
  apiKey: Secret
  model?: string
  /** https://api.elevenlabs.io or the EU residency host (Enterprise). */
  baseUrl?: string
  language?: string
  zeroRetention?: boolean
}

export class ElevenLabsStreaming implements StreamingStt {
  readonly name: string
  readonly location: 'cloud:elevenlabs' | 'cloud:elevenlabs-eu'
  readonly #o: ElevenLabsStreamingOptions

  constructor(opts: ElevenLabsStreamingOptions) {
    this.#o = opts
    this.name = `elevenlabs-live:${opts.model ?? ELEVENLABS_LIVE_MODEL}`
    this.location = elevenLabsLocation(opts.baseUrl)
  }

  url(diarize: boolean): string {
    const u = new URL('/v1/speech-to-text/realtime', (this.#o.baseUrl ?? 'https://api.elevenlabs.io').replace(/^http/, 'ws'))
    const p = u.searchParams
    p.set('model_id', this.#o.model ?? ELEVENLABS_LIVE_MODEL)
    p.set('audio_format', 'pcm_16000')
    p.set('commit_strategy', 'vad')
    p.set('include_timestamps', 'true')
    p.set('diarize', diarize ? 'true' : 'false')
    if (this.#o.language && this.#o.language !== 'multi') p.set('language_code', this.#o.language)
    if (this.#o.zeroRetention) p.set('enable_logging', 'false')
    return u.toString()
  }

  async open(
    auth: Authorization,
    handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void },
    opts: { layout?: LiveLayout } = {}
  ): Promise<StreamingSession> {
    requireStep(auth, 'stt')
    const room = (opts.layout ?? 'mic-system') === 'room'
    const channels = room ? [{ diarize: true, label: (id?: string | null) => speakerLabel(id) }] : [{ diarize: false, label: () => MIC_LABEL }, { diarize: true, label: (id?: string | null) => speakerLabel(id) }]
    const sessions = await Promise.all(channels.map((c) => this.#channel(c.diarize, c.label, handlers, room)))
    return {
      send(pcm) {
        const n = channels.length
        if (n === 1) return sessions[0]?.send(pcm)
        const frames = Math.floor(pcm.length / 4)
        const mic = Buffer.alloc(frames * 2)
        const system = Buffer.alloc(frames * 2)
        for (let i = 0; i < frames; i++) {
          mic.writeInt16LE(pcm.readInt16LE(i * 4), i * 2)
          system.writeInt16LE(pcm.readInt16LE(i * 4 + 2), i * 2)
        }
        sessions[0]?.send(mic)
        sessions[1]?.send(system)
      },
      async close(flush = true) {
        await Promise.all(sessions.map((s) => s.close(flush)))
      }
    }
  }

  async #channel(diarize: boolean, label: (id?: string | null) => string, handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void }, room: boolean) {
    const ws = new WebSocket(this.url(diarize), { maxPayload: 1024 * 1024, headers: { 'xi-api-key': this.#o.apiKey.reveal() } })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('unexpected-response', (_req, res) => reject(new Error(`ElevenLabs live refused: HTTP ${res.statusCode}`)))
      ws.once('error', () => reject(new Error('ElevenLabs live connection failed')))
    })
    ws.on('error', () => handlers.onError(new Error('ElevenLabs live connection error')))
    let samplesSent = 0
    let lastTimestamp = 0
    let finalTimestamps: (() => void) | undefined
    ws.on('message', (data) => {
      let msg: { message_type?: string; words?: ScribeWord[] }
      try {
        msg = JSON.parse(String(data))
      } catch {
        return
      }
      if (msg.message_type === 'committed_transcript_with_timestamps') {
        const words = msg.words ?? []
        for (const word of words) lastTimestamp = Math.max(lastTimestamp, word.end ?? 0)
        const attributed = room && words.every((word) => word.type === 'spacing' || word.type === 'audio_event' ||
          (/^speaker_\d+$/.test(word.speaker_id ?? '') && Number.isFinite(word.start) && Number.isFinite(word.end)))
        for (const s of wordsToSegments(words, label)) handlers.onUtterance(attributed ? { ...s, speakerAttributed: true } : s)
        if (lastTimestamp >= samplesSent / 16000) finalTimestamps?.()
      } else if (msg.message_type && /error|exceeded|rate_limited|overflow|exhausted/.test(msg.message_type)) {
        // The type only: error messages may quote audio-derived text.
        handlers.onError(new Error(`ElevenLabs live: ${msg.message_type}`))
      }
    })
    const closed = new Promise<void>((r) => ws.once('close', () => r()))
    return {
      send(mono: Buffer) {
        sendSttAudio(ws, JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: mono.toString('base64'), commit: false, sample_rate: 16000 }))
        samplesSent += mono.length / 2
      },
      async close(flush: boolean) {
        if (!flush || ws.readyState !== WebSocket.OPEN) {
          ws.terminate()
          await closed
          return
        }
        // A VAD result in flight can arrive after our manual commit. Its timestamps
        // prove completion only if they cover the end of the audio we actually sent.
        // Trailing silence and untimed replies use the bounded drain window.
        const final = new Promise<void>((resolve) => {
          if (lastTimestamp >= samplesSent / 16000) resolve()
          else finalTimestamps = resolve
        })
        if (samplesSent) ws.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: '', commit: true, sample_rate: 16000 }))
        await closeAfterFinal(ws, final, closed)
      }
    }
  }
}
