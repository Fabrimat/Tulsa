import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket, type RawData } from 'ws'
import type { Id, Meeting, Transcript, TranscriptSegment } from '../domain/types.ts'
import { authorize, ProcessingNotAllowedError, type Authorization } from '../privacy/policy.ts'
import type { Store } from '../store/store.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import { nowIso } from '../util/ids.ts'
import { log } from '../util/log.ts'
import type { Secret } from '../util/secret.ts'
import { PillEngine } from './engine.ts'
import { MemoryIndex } from './memory-index.ts'
import type { PillModel } from './pill-model.ts'
import { isJpeg, type ScreenDescriber } from './screen-describer.ts'
import {
  AUDIO_BYTES_PER_SEC,
  ClientMessage,
  FRAME_AUDIO,
  FRAME_SCREEN,
  LIVE_CHANNELS,
  LIVE_SAMPLE_RATE,
  type ServerMessage
} from './protocol.ts'
import type { LiveUtterance, StreamingSession, StreamingStt } from './streaming-stt.ts'
import type { Pill } from './types.ts'
import { WavWriter } from './wav-writer.ts'

export interface LiveOptions {
  store: Store
  stt: StreamingStt
  pillModel: PillModel
  /** Describes screenshots when the meeting allows screen capture. */
  screen?: ScreenDescriber
  token: Secret
  memoryRoot?: string
  ownerName?: string
  /** Default 4 hours. */
  maxDurationMs?: number
  /** How often the meeting switches are re-checked during a session. Default 5 s. */
  policyCheckMs?: number
  /** First message must arrive within this. Default 5 s. */
  helloTimeoutMs?: number
  engine?: { budgetMs?: number; minIntervalMs?: number; maxPerHour?: number }
}

const MAX_FRAME = 64 * 1024
/** Screenshots are bigger than audio frames. */
const MAX_SCREEN_FRAME = 1024 * 1024
/** At most one screen description per this interval. */
const SCREEN_MIN_INTERVAL_MS = 5000
/** The meeting's live audio file (continued on reconnect). */
const LIVE_WAV = 'live.wav'
const digest = (s: string) => createHash('sha256').update(s).digest()

/**
 * Live sessions over WebSocket (`/live`). Hardened by default: no browser origins, the token in
 * the first message (never the URL), one session per meeting, frame size, audio rate and duration
 * caps. A session ends as a normal Mode A meeting: WAV + transcript (layout mic-system).
 */
export class LiveSessions {
  readonly #o: LiveOptions
  readonly #wss: WebSocketServer
  readonly #active = new Map<Id, LiveSession>()
  readonly #ending = new Set<Promise<void>>()

  constructor(opts: LiveOptions) {
    this.#o = opts
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SCREEN_FRAME + 1 })
  }

  get activeMeetings(): Id[] {
    return [...this.#active.keys()]
  }

  /** Wire to `server.on('upgrade', ...)`. Returns false when the path is not /live. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/live') return false
    if (req.headers.origin !== undefined || url.search !== '') {
      // Browsers always send Origin; nothing legitimate puts data in the query.
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return true
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws))
    return true
  }

  #accept(ws: WebSocket): void {
    // A socket error (malformed frame, oversize payload, reset) must never crash the server.
    ws.on('error', (err) => {
      log('warn', 'live.socket_error', { error: err.name })
      ws.terminate()
    })
    const send = (m: ServerMessage) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m))
    const fail = (message: string, code = 4000) => {
      send({ type: 'error', message })
      ws.close(code, message.slice(0, 120))
    }
    const timer = setTimeout(() => fail('hello expected', 4001), this.#o.helloTimeoutMs ?? 5000)
    ws.once('message', (data, isBinary) => {
      clearTimeout(timer)
      if (isBinary) return fail('hello expected', 4001)
      let msg: ClientMessage
      try {
        msg = ClientMessage.parse(JSON.parse(String(data)))
      } catch {
        return fail('invalid hello', 4001)
      }
      if (msg.type !== 'hello') return fail('hello expected', 4001)
      if (!timingSafeEqual(digest(msg.token), digest(this.#o.token.reveal()))) return fail('unauthorized', 4003)
      const meeting = this.#o.store.getMeeting(msg.meetingId)
      if (!meeting) return fail('meeting not found', 4004)
      if (this.#active.has(meeting.id)) return fail('a live session is already running for this meeting', 4009)
      const session = new LiveSession(this.#o, meeting, ws, send)
      this.#active.set(meeting.id, session)
      session.starting = session
        .start()
        .catch((err: unknown) => {
          const message = err instanceof ProcessingNotAllowedError ? err.message : 'could not start the live session'
          log('warn', 'live.start_failed', { meetingId: meeting.id, error: (err as Error).name })
          fail(message, 4005)
        })
        .finally(() => undefined)
      ws.on('close', () => {
        const p = session.end().finally(() => {
          this.#active.delete(meeting.id)
          this.#ending.delete(p)
        })
        this.#ending.add(p)
      })
    })
  }

  /** Ends every session (WAV and transcript written) before the store may be closed. */
  async close(): Promise<void> {
    await Promise.all([...this.#active.values()].map((s) => s.end()))
    for (const ws of this.#wss.clients) ws.close(1001, 'server shutting down')
    await Promise.all([...this.#ending])
    this.#wss.close()
  }
}

class LiveSession {
  #stt: StreamingSession | null = null
  #wav: WavWriter | null = null
  #engine: PillEngine | null = null
  #startedAt = 0
  #started = false
  /** Set by LiveSessions: end() waits for start() to settle before it cleans up. */
  starting: Promise<void> = Promise.resolve()
  #ended = false
  readonly #segments: TranscriptSegment[] = []
  readonly #pills: Pill[] = []
  #audioBytes = 0
  #screenAuth: Authorization | null = null
  #screenBusy = false
  #screenLastAt = -Infinity
  #screenCount = 0
  /** Seconds of audio from earlier sessions of this meeting (reconnects). */
  #offset = 0
  #previous: Transcript | null = null
  #durationTimer: NodeJS.Timeout | null = null
  #policyTimer: NodeJS.Timeout | null = null

  readonly o: LiveOptions
  readonly meeting: Meeting
  readonly ws: WebSocket
  readonly send: (m: ServerMessage) => void

  constructor(o: LiveOptions, meeting: Meeting, ws: WebSocket, send: (m: ServerMessage) => void) {
    this.o = o
    this.meeting = meeting
    this.ws = ws
    this.send = send
  }

  async start(): Promise<void> {
    const { store, stt, pillModel } = this.o
    const m = this.meeting
    // Every live step is authorized up front; the ledger gets one row per step per session.
    const sttAuth = authorize({ meeting: m, step: 'stt', location: stt.location })
    authorize({ meeting: m, step: 'live-pills', location: pillModel.name.startsWith('claude') ? 'cloud:anthropic' : 'local' })

    if (this.o.screen && m.settings.screenCapture) {
      try {
        this.#screenAuth = authorize({ meeting: m, step: 'screen-describe', location: this.o.screen.location })
      } catch (err) {
        // Screen understanding is optional: the session runs without it.
        this.send({ type: 'status', message: (err as Error).message })
      }
    }

    const dir = join(store.mediaDir, m.id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    // One live WAV per meeting: a session that reconnects after a drop continues it.
    const previous = store.getTranscript(m.id)
    if (previous && previous.audioFile !== LIVE_WAV) {
      throw new ProcessingNotAllowedError(m.id, 'stt', 'this meeting already has a transcript from an upload or import; use a new meeting for live')
    }
    this.#previous = previous ?? null
    this.#wav = new WavWriter(join(dir, LIVE_WAV), LIVE_SAMPLE_RATE, LIVE_CHANNELS)
    await this.#wav.open()
    this.#offset = this.#wav.existingSeconds

    const memory = this.o.memoryRoot ? await MemoryIndex.load(this.o.memoryRoot, m.clientTag, { excludeMeetingId: m.id }) : MemoryIndex.empty()
    const names = store.getTranscript(m.id)?.speakerNames ?? {}
    this.#engine = new PillEngine({
      model: pillModel,
      memory,
      header: `Meeting: ${m.title}. Client: ${m.clientTag}.${m.projectTag ? ` Project: ${m.projectTag}.` : ''} Organizer (M1): ${this.o.ownerName ?? 'the organizer'}. Known names: ${Object.entries(names).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}.`,
      ...this.o.engine,
      onPill: (p) => {
        this.#pills.push(p)
        store.saveLivePill(m.id, p)
        this.send({ type: 'pill', pill: p })
      }
    })
    this.#startedAt = Date.now()
    if (this.#ended) throw new Error('closed during start')
    this.#stt = await stt.open(sttAuth, {
      onUtterance: (u) => this.#utterance(u),
      onError: () => this.send({ type: 'status', message: 'speech-to-text reported an error' })
    })
    if (this.#ended) throw new Error('closed during start')
    store.recordProcessing({ meetingId: m.id, step: 'stt', location: stt.location, detail: `${stt.name}, live session` })
    store.setMeetingStatus(m.id, 'ingesting')
    // Switches can change during the session: if cloud processing is turned off, stop at once.
    this.#policyTimer = setInterval(() => this.#recheck(), this.o.policyCheckMs ?? 5000)
    this.#durationTimer = setTimeout(() => this.ws.close(4008, 'maximum duration reached'), this.o.maxDurationMs ?? 4 * 3_600_000)
    this.ws.on('message', (data, isBinary) => this.#message(data, isBinary))
    if (this.#ended) throw new Error('closed during start')
    this.#started = true
    this.send({ type: 'ready', meetingId: m.id, startedAt: this.#startedAt })
    log('info', 'live.started', { meetingId: m.id, stt: stt.name, model: pillModel.name })
  }

  #message(data: RawData, isBinary: boolean): void {
    if (this.#ended) return
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
    if (isBinary) {
      if (buf.length === 0) return
      if (buf[0] === FRAME_SCREEN) return this.#screen(buf.subarray(1))
      if (buf.length > MAX_FRAME) return void this.ws.close(4013, 'frame too large')
      if (buf[0] !== FRAME_AUDIO) return // face frames arrive in a later slice
      const pcm = buf.subarray(1)
      this.#audioBytes += pcm.length
      // Audio may not outrun real time by much (2x plus a 10 s allowance).
      const elapsed = (Date.now() - this.#startedAt) / 1000
      if (this.#audioBytes > (elapsed * 2 + 10) * AUDIO_BYTES_PER_SEC) return void this.ws.close(4029, 'audio faster than real time')
      this.#wav?.write(pcm)
      this.#stt?.send(pcm)
      return
    }
    let msg: ClientMessage
    try {
      msg = ClientMessage.parse(JSON.parse(buf.toString('utf8')))
    } catch {
      return
    }
    if (msg.type === 'stop') void this.end().finally(() => this.ws.close(1000, 'stopped'))
    else if (msg.type === 'dismiss') {
      if (this.o.store.updateLivePill(this.meeting.id, msg.pillId, { dismissed: true })) this.#engine?.dismiss(msg.pillId, Date.now() - this.#startedAt)
    } else if (msg.type === 'feedback') this.o.store.updateLivePill(this.meeting.id, msg.pillId, { useful: msg.useful })
  }

  /** A changed-screen JPEG: described (cloud) at most every 5 s, one at a time; never stored. */
  #screen(jpeg: Buffer): void {
    const describer = this.o.screen
    if (!describer || !this.#screenAuth || !isJpeg(jpeg)) return
    // Re-check the switches for every frame: turning screen capture off takes effect at once.
    let auth: Authorization
    try {
      const current = this.o.store.getMeeting(this.meeting.id)
      if (!current) return
      auth = authorize({ meeting: current, step: 'screen-describe', location: describer.location })
    } catch {
      this.#screenAuth = null
      this.send({ type: 'status', message: 'screen capture was turned off for this meeting' })
      return
    }
    const at = Date.now() - this.#startedAt
    if (this.#screenBusy || at - this.#screenLastAt < SCREEN_MIN_INTERVAL_MS) return
    this.#screenBusy = true
    this.#screenLastAt = at
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15_000)
    describer
      .describe(auth, Buffer.from(jpeg), ctrl.signal)
      .then((text) => {
        if (!text || this.#ended) return
        this.#screenCount++
        this.o.store.saveScreenDescription(this.meeting.id, at, text)
        void this.#engine?.push({ type: 'screen', at: Date.now() - this.#startedAt, description: text })
      })
      .catch(() => this.send({ type: 'status', message: 'a screen description failed' }))
      .finally(() => {
        clearTimeout(timer)
        this.#screenBusy = false
      })
  }

  #recheck(): void {
    if (this.#ended) return
    const current = this.o.store.getMeeting(this.meeting.id)
    try {
      if (!current) throw new Error('meeting deleted')
      authorize({ meeting: current, step: 'stt', location: this.o.stt.location })
      authorize({ meeting: current, step: 'live-pills', location: this.o.pillModel.name.startsWith('claude') ? 'cloud:anthropic' : 'local' })
    } catch {
      this.send({ type: 'error', message: 'the meeting settings no longer allow the live session' })
      void this.end().finally(() => this.ws.close(4005, 'settings changed'))
    }
  }

  #utterance(u: LiveUtterance): void {
    if (this.#ended) return
    const names = this.o.store.getTranscript(this.meeting.id)?.speakerNames ?? {}
    const name = u.speaker === MIC_LABEL ? (this.o.ownerName ?? names[MIC_LABEL]) : names[u.speaker]
    this.#segments.push({ speaker: u.speaker, start: u.start + this.#offset, end: u.end + this.#offset, text: u.text })
    const at = Date.now() - this.#startedAt
    this.send({ type: 'utterance', at, speaker: u.speaker, name, text: u.text })
    void this.#engine?.push({ type: 'utterance', at, speaker: u.speaker, name, text: u.text })
  }

  /** Finalizes: WAV header, last results, transcript and ledger. Idempotent. */
  async end(): Promise<void> {
    if (this.#ended) return
    this.#ended = true
    // A close during start must not race the resources start is still opening.
    await this.starting.catch(() => undefined)
    if (this.#durationTimer) clearTimeout(this.#durationTimer)
    if (this.#policyTimer) clearInterval(this.#policyTimer)
    if (!this.#started) {
      // Refused or failed before any audio: nothing to finalize but the empty file.
      await this.#stt?.close().catch(() => undefined)
      await this.#wav?.close().catch(() => undefined)
      if (this.#wav && this.#wav.bytes === 0) await rm(this.#wav.path, { force: true }).catch(() => undefined)
      return
    }
    const { store } = this.o
    const m = this.meeting
    await this.#stt?.close().catch(() => undefined)
    await this.#wav?.close().catch(() => undefined)
    if (!store.getMeeting(m.id)) return // deleted during the session: nothing to attach to
    if (this.#wav && this.#wav.bytes === 0) await rm(this.#wav.path, { force: true }).catch(() => undefined)
    if (this.#segments.length > 0) {
      // A reconnect continues the meeting: earlier segments are kept, new ones follow them.
      const segments = [...(this.#previous?.segments ?? []), ...this.#segments].sort((a, b) => a.start - b.start)
      store.saveTranscript({
        meetingId: m.id,
        segments,
        speakerNames: { ...(this.#previous?.speakerNames ?? {}), ...(this.o.ownerName ? { [MIC_LABEL]: this.o.ownerName } : {}) },
        producedBy: `stt:${this.o.stt.name}`,
        layout: 'mic-system',
        audioFile: LIVE_WAV,
        createdAt: nowIso()
      })
      store.setMeetingStatus(m.id, 'transcribed')
    } else if (store.getMeeting(m.id)?.status === 'ingesting') store.setMeetingStatus(m.id, 'created')
    if (this.#engine) {
      store.recordProcessing({
        meetingId: m.id,
        step: 'live-pills',
        location: this.o.pillModel.name.startsWith('claude') ? 'cloud:anthropic' : 'local',
        detail: `${this.#pills.length} pill(s), ${this.#engine.stats.modelCalls} model call(s), ${this.#engine.stats.dropped.late} late`
      })
    }
    if (this.#screenCount > 0 && this.o.screen) {
      store.recordProcessing({ meetingId: m.id, step: 'screen-describe', location: this.o.screen.location, detail: `${this.#screenCount} screen(s) described (${this.o.screen.name}), images not kept` })
    }
    const seconds = Math.round(this.#audioBytes / AUDIO_BYTES_PER_SEC)
    this.send({ type: 'ended', segments: this.#segments.length, pills: this.#pills.length, seconds })
    log('info', 'live.ended', { meetingId: m.id, segments: this.#segments.length, pills: this.#pills.length, seconds })
  }
}
