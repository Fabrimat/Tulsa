import WebSocket from 'ws'
import { sendBounded, sendSttAudio } from './socket-buffer.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import type { Secret } from '../util/secret.ts'
import type { ProcessingLocation } from '../domain/types.ts'

/** A finished utterance from one channel (and, on the system channel, one speaker). */
export interface LiveUtterance {
  speaker: string
  /** Seconds from the start of the audio stream. */
  start: number
  end: number
  text: string
  /** The provider supplied an explicit diarized label for this room utterance. */
  speakerAttributed?: true
}

export interface StreamingSession {
  /**
   * Raw PCM s16le, 16 kHz: 2 channels interleaved (mic, system) with the `mic-system` layout,
   * 1 channel (the room microphone) with `room`.
   */
  send(pcm: Buffer): void
  /** By default flushes and waits for final results. Pass false when processing is revoked. */
  close(flush?: boolean): Promise<void>
}

export interface StreamingStt {
  readonly name: string
  readonly location: ProcessingLocation
  open(
    auth: Authorization,
    handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void },
    opts?: { layout?: LiveLayout }
  ): Promise<StreamingSession>
}

export type LiveLayout = 'mic-system' | 'room'

/** Channel 0 of interleaved 16-bit stereo PCM, as mono: the room microphone. */
export function firstChannel(stereo: Buffer): Buffer {
  const frames = Math.floor(stereo.length / 4)
  const out = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i++) out.writeInt16LE(stereo.readInt16LE(i * 4), i * 2)
  return out
}

interface DgWord {
  word?: string
  punctuated_word?: string
  start?: number
  end?: number
  speaker?: number
}
interface DgResults {
  type: 'Results'
  channel_index?: number[]
  is_final?: boolean
  speech_final?: boolean
  start?: number
  duration?: number
  channel?: { alternatives?: { transcript?: string; words?: DgWord[] }[] }
}

/** Accumulates final results per channel and speaker until Deepgram marks the end of speech. */
export class UtteranceBuilder {
  readonly #open = new Map<number, { words: DgWord[]; text: string[] }>()

  readonly emit: (u: LiveUtterance) => void
  /** Room: channel 0 carries everyone, so it is split by speaker too (no "M1 = me"). */
  readonly room: boolean

  constructor(emit: (u: LiveUtterance) => void, opts: { room?: boolean } = {}) {
    this.emit = emit
    this.room = opts.room ?? false
  }

  results(msg: DgResults): void {
    const ch = msg.channel_index?.[0] ?? 0
    if (msg.is_final) {
      const alt = msg.channel?.alternatives?.[0]
      const text = (alt?.transcript ?? '').trim()
      if (text && (ch === 0 || ch === 1)) {
        const cur = this.#open.get(ch) ?? { words: [], text: [] }
        for (const word of alt?.words ?? []) cur.words.push(word)
        cur.text.push(text)
        this.#open.set(ch, cur)
        if (cur.words.length >= 1024 || cur.text.length >= 64) this.flush(ch)
      }
    }
    if (msg.speech_final) this.flush(ch)
  }

  utteranceEnd(channels: number[]): void {
    for (const ch of channels.length ? [channels[0] ?? 0] : [...this.#open.keys()]) this.flush(ch)
  }

  flush(ch: number): void {
    const cur = this.#open.get(ch)
    this.#open.delete(ch)
    if (!cur || cur.text.length === 0) return
    const words = cur.words
    // The system channel (or the room channel) can carry several people: split where the
    // diarized speaker changes.
    const organizer = ch === 0 && !this.room
    if (organizer || words.length === 0) {
      this.emit({
        speaker: organizer ? MIC_LABEL : `S${(words[0]?.speaker ?? 0) + 1}`,
        start: words[0]?.start ?? 0,
        end: words.at(-1)?.end ?? 0,
        text: cur.text.join(' ')
      })
      return
    }
    let run: DgWord[] = []
    const out = () => {
      if (run.length === 0) return
      this.emit({
        speaker: `S${(run[0]?.speaker ?? 0) + 1}`,
        start: run[0]?.start ?? 0,
        end: run.at(-1)?.end ?? 0,
        text: run.map((w) => w.punctuated_word ?? w.word ?? '').join(' ').trim(),
        ...(this.room && run.every((w) => Number.isInteger(w.speaker) && Number.isFinite(w.start) && Number.isFinite(w.end))
          ? { speakerAttributed: true as const } : {})
      })
      run = []
    }
    for (const w of words) {
      if (run.length && run[0]?.speaker !== w.speaker) out()
      run.push(w)
    }
    out()
  }

  flushAll(): void {
    for (const ch of [...this.#open.keys()]) this.flush(ch)
  }
}

export interface DeepgramStreamingOptions {
  apiKey: Secret
  /** wss://api.deepgram.com, or wss://api.eu.deepgram.com to stay in the EU (from DEEPGRAM_BASE_URL). */
  baseUrl?: string
  model?: string
  /**
   * Streaming has no language detection: Deepgram defaults to English. "multi" (nova-3) handles
   * meetings that mix languages (Italian and English included); a fixed code is more accurate.
   */
  language?: string
}

/**
 * Deepgram live transcription: two channels (mic, system), per-channel results, diarization on
 * the system channel. Sends KeepAlive while no audio flows (Deepgram closes after 10 s idle).
 */
export class DeepgramStreaming implements StreamingStt {
  readonly name = 'deepgram-live'
  readonly location: 'cloud:deepgram' | 'cloud:deepgram-eu'
  readonly #o: DeepgramStreamingOptions

  constructor(opts: DeepgramStreamingOptions) {
    this.#o = opts
    this.location = new URL(opts.baseUrl ?? 'wss://api.deepgram.com').host.includes('.eu.') ? 'cloud:deepgram-eu' : 'cloud:deepgram'
  }

  url(layout: LiveLayout = 'mic-system'): string {
    const u = new URL('/v1/listen', this.#o.baseUrl ?? 'wss://api.deepgram.com')
    const p = u.searchParams
    p.set('model', this.#o.model ?? 'nova-3')
    if (this.#o.language) p.set('language', this.#o.language)
    p.set('encoding', 'linear16')
    p.set('sample_rate', '16000')
    // Room: one channel (the server sends only the room microphone), diarized; no "M1".
    if (layout === 'room') p.set('channels', '1')
    else {
      p.set('channels', '2')
      p.set('multichannel', 'true')
    }
    p.set('diarize_model', 'latest')
    // No retention for model improvement (Deepgram's default is to keep audio and transcripts).
    p.set('mip_opt_out', 'true')
    p.set('smart_format', 'true')
    p.set('interim_results', 'true')
    p.set('endpointing', '300')
    p.set('utterance_end_ms', '1000')
    return u.toString()
  }

  async open(
    auth: Authorization,
    handlers: { onUtterance: (u: LiveUtterance) => void; onError: (err: Error) => void },
    opts: { layout?: LiveLayout } = {}
  ): Promise<StreamingSession> {
    requireStep(auth, 'stt')
    const layout = opts.layout ?? 'mic-system'
    const ws = new WebSocket(this.url(layout), { maxPayload: 1024 * 1024, headers: { Authorization: `Token ${this.#o.apiKey.reveal()}` } })
    const builder = new UtteranceBuilder(handlers.onUtterance, { room: layout === 'room' })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('unexpected-response', (_req, res) => reject(new Error(`Deepgram live refused: HTTP ${res.statusCode}`)))
      ws.once('error', () => reject(new Error('Deepgram live connection failed')))
    })
    // Errors after open are reported, never thrown at the process.
    ws.on('error', () => handlers.onError(new Error('Deepgram live connection error')))
    let lastAudio = Date.now()
    const keepAlive = setInterval(() => {
      if (Date.now() - lastAudio > 3000 && ws.readyState === WebSocket.OPEN) sendBounded(ws, JSON.stringify({ type: 'KeepAlive' }), 1024 * 1024)
    }, 4000)
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
    ws.on('message', (data, isBinary) => {
      if (isBinary) return
      let msg: { type?: string; channel?: number[]; description?: string }
      try {
        msg = JSON.parse(String(data))
      } catch {
        return
      }
      if (msg.type === 'Results') builder.results(msg as DgResults)
      else if (msg.type === 'UtteranceEnd') builder.utteranceEnd(msg.channel ?? [])
      else if (msg.type === 'Error') handlers.onError(new Error('Deepgram live error'))
    })
    ws.on('close', () => {
      clearInterval(keepAlive)
      builder.flushAll()
    })
    return {
      send(pcm) {
        lastAudio = Date.now()
        sendSttAudio(ws, pcm)
      },
      async close(flush = true) {
        if (!flush) ws.terminate()
        else sendBounded(ws, JSON.stringify({ type: 'CloseStream' }), 1024 * 1024)
        const timer = setTimeout(() => ws.terminate(), 5000)
        await closed
        clearTimeout(timer)
      }
    }
  }
}

/** Test/demo streaming STT: turns scripted lines into utterances as audio arrives. */
export class FakeStreamingStt implements StreamingStt {
  readonly name = 'fake-live'
  readonly location = 'local' as const
  bytes = 0

  readonly script: (LiveUtterance & { afterBytes: number })[]

  constructor(script: (LiveUtterance & { afterBytes: number })[] = []) {
    this.script = script
  }

  /** The layout the last session was opened with (tests). */
  lastLayout: LiveLayout | undefined

  async open(auth: Authorization, handlers: { onUtterance: (u: LiveUtterance) => void }, opts: { layout?: LiveLayout } = {}): Promise<StreamingSession> {
    this.lastLayout = opts.layout ?? 'mic-system'
    requireStep(auth, 'stt')
    const pending = [...this.script]
    return {
      send: (pcm) => {
        this.bytes += pcm.length
        let next = pending[0]
        while (next && next.afterBytes <= this.bytes) {
          pending.shift()
          handlers.onUtterance({ speaker: next.speaker, start: next.start, end: next.end, text: next.text,
            ...(next.speakerAttributed ? { speakerAttributed: next.speakerAttributed } : {}) })
          next = pending[0]
        }
      },
      close: async () => undefined
    }
  }
}
