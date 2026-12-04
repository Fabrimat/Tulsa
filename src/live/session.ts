import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket, type RawData } from 'ws'
import type { Id, Meeting, MeetingStatus, TranscriptSegment } from '../domain/types.ts'
import { authorize, ProcessingNotAllowedError, type Authorization } from '../privacy/policy.ts'
import type { Store } from '../store/store.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import { nowIso } from '../util/ids.ts'
import { log } from '../util/log.ts'
import { originAllowed } from '../config/origins.ts'
import type { Secret } from '../util/secret.ts'
import { PillEngine } from './engine.ts'
import { MemoryIndex } from './memory-index.ts'
import type { PillModel } from './pill-model.ts'
import { isJpeg, type ScreenDescriber } from './screen-describer.ts'
import type { VoiceprintService } from '../biometrics/voiceprints.ts'
import type { FaceService } from '../biometrics/faces.ts'
import {
  AUDIO_BYTES_PER_SEC,
  ClientMessage,
  FRAME_AUDIO,
  FRAME_SCREEN,
  FRAME_FACE,
  LIVE_CHANNELS,
  LIVE_SAMPLE_RATE,
  type ServerMessage
} from './protocol.ts'
import { RoomRoster, type RoomMatch } from './room-roster.ts'
import { firstChannel, type LiveLayout, type LiveUtterance, type StreamingSession, type StreamingStt } from './streaming-stt.ts'
import type { LiveEvent, Pill } from './types.ts'
import { sendBounded } from './socket-buffer.ts'
import { WavWriter } from './wav-writer.ts'
import type { DiskQuota } from '../util/limits.ts'
import { AuthThrottle } from '../util/throttle.ts'

export interface LiveOptions {
  store: Store
  stt: StreamingStt
  pillModel: PillModel
  /** Describes screenshots when the meeting allows screen capture. */
  screen?: ScreenDescriber
  /** Live speaker names from voice (meeting switch, notified and not opted out only). */
  voiceprints?: VoiceprintService
  /** Live "on camera" from face frames (meeting switch, notified and not opted out only). */
  faces?: FaceService
  /** How often live identification runs. Default 60 s. */
  identifyEveryMs?: number
  /** TULSA_LIVE_TOKEN (or the legacy single token). */
  token: Secret
  /** Brute-force throttle for hellos (F16); a default one is created when omitted. */
  throttle?: AuthThrottle
  memoryRoot?: string
  ownerName?: string
  /** Default 4 hours. */
  maxDurationMs?: number
  /** How often the meeting switches are re-checked during a session. Default 5 s. */
  policyCheckMs?: number
  /** First message must arrive within this. Default 5 s. */
  helloTimeoutMs?: number
  engine?: { budgetMs?: number; minIntervalMs?: number; maxPerHour?: number }
  /** At most this many live sessions at once (0 or unset: no limit). */
  maxSessions?: number
  /** Browser origins allowed to upgrade (TULSA_APP_ORIGINS). Unset or empty: browsers are refused. */
  allowedOrigins?: readonly string[]
  /** Disk quota for meeting media: a session doesn't start when it is used up (checked at start only). */
  quota?: DiskQuota
}

const MAX_FRAME = 64 * 1024
/** Sockets one address may have open before sending the hello (F16). */
const MAX_PENDING_PER_ADDRESS = 10
const MAX_OBSERVERS = 8
const MAX_CLIENT_BUFFER = 256 * 1024
/** Screenshots are bigger than audio frames. */
const MAX_SCREEN_FRAME = 1024 * 1024
/** At most one screen description per this interval. */
const SCREEN_MIN_INTERVAL_MS = 5000
/** The meeting's live audio file (continued on reconnect). */
const LIVE_WAV = 'live.wav'
const digest = (s: string) => createHash('sha256').update(s).digest()

/**
 * Live sessions over WebSocket (`/live`). Hardened by default: no browser origins unless allowlisted, the token in
 * the first message (never the URL), one session per meeting, frame size, audio rate and duration
 * caps. A session ends as a normal Mode A meeting: WAV + transcript (layout mic-system).
 */
export class LiveSessions {
  readonly #o: LiveOptions
  readonly #wss: WebSocketServer
  readonly #active = new Map<Id, LiveSession>()
  readonly #throttle: AuthThrottle
  readonly #unsubscribeOptOut: () => void
  /** Sockets per address still waiting for their hello. */
  readonly #pending = new Map<string, number>()

  constructor(opts: LiveOptions) {
    this.#o = opts
    this.#throttle = opts.throttle ?? new AuthThrottle()
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SCREEN_FRAME + 1 })
    this.#unsubscribeOptOut = opts.store.onBiometricOptOut(() => {
      for (const session of this.#active.values()) session.refreshParticipantPrivacy()
    })
  }

  get activeMeetings(): Id[] {
    return [...this.#active.keys()]
  }

  /**
   * Deletes face frames left behind by a crash (live-frames-*, live-batch-* under each meeting).
   * Call once at startup, before any session runs.
   */
  static async sweepOrphanFrames(mediaDir: string): Promise<number> {
    let removed = 0
    for (const meeting of await readdir(mediaDir).catch(() => [] as string[])) {
      for (const f of await readdir(join(mediaDir, meeting)).catch(() => [] as string[])) {
        if (f.startsWith('live-frames-') || f.startsWith('live-batch-')) {
          await rm(join(mediaDir, meeting, f), { recursive: true, force: true })
          removed++
        }
      }
    }
    return removed
  }

  isLive(meetingId: Id): boolean {
    return this.#active.has(meetingId)
  }

  /** Wire to `server.on('upgrade', ...)`. Returns false when the path is not /live. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/live') return false
    if (url.search !== '' || !originAllowed(req, this.#o.allowedOrigins ?? [])) {
      // Browsers always send Origin: only allowlisted app origins pass. Nothing legitimate
      // puts data in the query.
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return true
    }
    const from = req.socket.remoteAddress ?? 'unknown'
    if (this.#throttle.blocked(from)) {
      // F16: too many failed hellos from this address.
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      return true
    }
    // At most a few sockets per address may wait for their hello: otherwise many could be
    // opened before the block kicks in, each getting one more guess.
    if ((this.#pending.get(from) ?? 0) >= MAX_PENDING_PER_ADDRESS) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
      return true
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws, from))
    return true
  }

  #accept(ws: WebSocket, from: string): void {
    // A socket error (malformed frame, oversize payload, reset) must never crash the server.
    ws.on('error', (err) => {
      log('warn', 'live.socket_error', { error: err.name })
      ws.terminate()
    })
    const send = (m: ServerMessage) => sendBounded(ws, JSON.stringify(m), MAX_CLIENT_BUFFER)
    const fail = (message: string, code = 4000) => {
      send({ type: 'error', message })
      ws.close(code, message.slice(0, 120))
    }
    this.#pending.set(from, (this.#pending.get(from) ?? 0) + 1)
    let counted = true
    const settle = () => {
      if (!counted) return
      counted = false
      const n = (this.#pending.get(from) ?? 1) - 1
      if (n > 0) this.#pending.set(from, n)
      else this.#pending.delete(from)
    }
    ws.once('close', settle)
    const timer = setTimeout(() => fail('hello expected', 4001), this.#o.helloTimeoutMs ?? 5000)
    ws.once('message', (data, isBinary) => {
      clearTimeout(timer)
      settle()
      // Re-checked here: the address may have been blocked after this socket opened.
      if (this.#throttle.blocked(from)) return fail('too many failed attempts', 4029)
      if (isBinary) return fail('hello expected', 4001)
      let msg: ClientMessage
      try {
        msg = ClientMessage.parse(JSON.parse(String(data)))
      } catch {
        return fail('invalid hello', 4001)
      }
      if (msg.type !== 'hello' && msg.type !== 'observe') return fail('hello expected', 4001)
      if (!timingSafeEqual(digest(msg.token), digest(this.#o.token.reveal()))) {
        this.#throttle.failure(from)
        return fail('unauthorized', 4003)
      }
      this.#throttle.success(from)
      const meeting = this.#o.store.getMeeting(msg.meetingId)
      if (!meeting) return fail('meeting not found', 4004)
      const active = this.#active.get(meeting.id)
      if (msg.type === 'observe') {
        if (!active?.observingAvailable) return fail('no active room', 4004)
        if (!active.observe(ws)) return fail('too many room observers', 4029)
        return
      }
      if (active) return fail('a live session is already running for this meeting', 4009)
      const max = this.#o.maxSessions ?? 0
      if (max > 0 && this.#active.size >= max) return fail(`too many live sessions (limit ${max})`, 4029)
      if (this.#o.quota?.enabled && this.#o.quota.remaining(meeting.id) <= 0) return fail('disk quota for meeting media is used up', 4029)
      const publish = (message: ServerMessage) => {
        send(message)
        session.sendToObservers(message)
      }
      const release = () => {
        session.closeObservers()
        this.#active.delete(meeting.id)
      }
      const session = new LiveSession(this.#o, meeting, ws, publish, release, msg.layout ?? 'mic-system', msg.roomRoster === true)
      this.#active.set(meeting.id, session)
      session.starting = session
        .start()
        .catch((err: unknown) => {
          const message = err instanceof ProcessingNotAllowedError ? err.message : 'could not start the live session'
          log('warn', 'live.start_failed', { meetingId: meeting.id, error: (err as Error).name })
          fail(message, 4005)
        })
        .finally(() => undefined)
      ws.on('close', () => void session.end())
    })
  }

  /** Ends every session (WAV and transcript written) before the store may be closed. */
  async close(): Promise<void> {
    this.#unsubscribeOptOut()
    await Promise.all([...this.#active.values()].map((s) => s.end()))
    for (const ws of this.#wss.clients) ws.close(1001, 'server shutting down')
    this.#wss.close()
  }
}

class LiveSession {
  readonly #observers = new Set<WebSocket>()
  #stt: StreamingSession | null = null
  #abortedStt: Promise<void> | null = null
  #wav: WavWriter | null = null
  #engine: PillEngine | null = null
  #startedAt = 0
  #started = false
  #ending: Promise<void> | null = null
  /** Status before the session, restored when it adds nothing (reconnect, failed start). */
  #statusBefore: MeetingStatus | null = null
  #pillsPaused = false
  #laptopPillsBlocked = false
  /** Set by LiveSessions: end() waits for start() to settle before it cleans up. */
  starting: Promise<void> = Promise.resolve()
  #ended = false
  #privacyCheckFailed = false
  readonly #segments: TranscriptSegment[] = []
  readonly #pills: Pill[] = []
  #audioBytes = 0
  #screenAuth: Authorization | null = null
  #screenBusy = false
  #screenLastAt = -Infinity
  /** Live voice matches: label -> person. Re-checked against current eligibility before every use. */
  readonly #voice = new Map<string, RoomMatch>()
  /** People seen on camera: personId -> name. Filtered by current eligibility on every use. */
  readonly #onCamera = new Map<Id, string>()
  #frameWrites: Promise<unknown> = Promise.resolve()
  #identifyTimer: NodeJS.Timeout | null = null
  #identifyBusy = false
  #voiceRuns = 0
  readonly #voiceTries = new Map<string, number>()
  #faceRuns = 0
  #framesDir: string | null = null
  #lastFaceFrameAt = -Infinity
  /** Seconds of audio from earlier sessions of this meeting (reconnects). */
  #offset = 0
  #durationTimer: NodeJS.Timeout | null = null
  #policyTimer: NodeJS.Timeout | null = null

  readonly o: LiveOptions
  readonly meeting: Meeting
  readonly ws: WebSocket
  readonly send: (m: ServerMessage) => void
  readonly #release: () => void
  /** mic-system: laptop (mic, system audio). room: one room microphone, everyone diarized. */
  readonly layout: LiveLayout
  readonly #roomRoster?: RoomRoster
  readonly #publishRoomRoster: boolean
  readonly #roomSegments: TranscriptSegment[] = []
  #sentRoomRoster?: string

  get observingAvailable(): boolean {
    return this.#started && !this.#ended
  }

  observe(ws: WebSocket): boolean {
    if (!this.observingAvailable || this.#observers.size >= MAX_OBSERVERS) return false
    if (!this.#recheck()) return false
    const laptopPaused = this.layout === 'mic-system' && !this.#allowsPills()
    const state: ServerMessage = {
      type: 'room-state',
      meetingId: this.meeting.id,
      startedAt: this.#startedAt,
      layout: this.layout,
      names: this.#roomRoster || laptopPaused ? {} : this.#voiceNames(),
      onCamera: this.#roomRoster || laptopPaused ? [] : this.#onCameraNames()
    }
    this.#observers.add(ws)
    ws.once('close', () => this.#observers.delete(ws))
    ws.once('message', () => ws.close(4001, 'observer is read-only'))
    sendBounded(ws, JSON.stringify(state), MAX_CLIENT_BUFFER)
    if (laptopPaused) sendBounded(ws, JSON.stringify({ type: 'pills-paused' }), MAX_CLIENT_BUFFER)
    const voices = this.#roomVoices()
    if (voices) sendBounded(ws, JSON.stringify({ type: 'room-roster', voices }), MAX_CLIENT_BUFFER)
    return true
  }

  closeObservers(): void {
    for (const ws of this.#observers) ws.close(1000, 'room ended')
  }

  sendToObservers(message: ServerMessage): void {
    for (const ws of this.#observers) {
      sendBounded(ws, JSON.stringify(message), MAX_CLIENT_BUFFER)
    }
  }

  constructor(o: LiveOptions, meeting: Meeting, ws: WebSocket, send: (m: ServerMessage) => void, release: () => void, layout: LiveLayout = 'mic-system', publishRoomRoster = false) {
    this.o = o
    this.meeting = meeting
    this.ws = ws
    this.send = send
    this.#release = release
    this.layout = layout
    this.#publishRoomRoster = publishRoomRoster
    if (layout === 'room') this.#roomRoster = new RoomRoster()
  }

  async start(): Promise<void> {
    const { store, stt, pillModel } = this.o
    const m = this.meeting
    // Every live step is authorized up front; the ledger gets one row per step per session.
    this.#authorizeProviders()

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
    // A reconnect continues the same WAV, so it must keep the same layout (and channel count).
    if (previous && (previous.layout ?? 'mic-system') !== this.layout) {
      throw new ProcessingNotAllowedError(m.id, 'stt', `this meeting was recorded live as ${previous.layout ?? 'mic-system'}; reconnect with the same audio mode`)
    }
    // Room: only the room microphone is kept (mono). Laptop: mic and system audio (stereo).
    this.#wav = new WavWriter(join(dir, LIVE_WAV), LIVE_SAMPLE_RATE, this.layout === 'room' ? 1 : LIVE_CHANNELS)
    await this.#wav.open()
    this.#offset = this.#wav.existingSeconds

    if (!this.#roomRoster && this.#allowsPills()) await this.#startPillEngine()
    this.#startedAt = Date.now()
    if (this.#ended) throw new Error('closed during start')
    this.#stt = await stt.open(
      this.#authorizeProviders(),
      {
        onUtterance: (u) => this.#utterance(u),
        onError: () => this.send({ type: 'status', message: 'speech-to-text reported an error' })
      },
      { layout: this.layout }
    )
    if (this.#ended) throw new Error('closed during start')
    this.#authorizeProviders()
    store.recordProcessing({ meetingId: m.id, step: 'stt', location: stt.location, detail: `${stt.name}, live session` })
    this.#statusBefore = store.getMeeting(m.id)?.status ?? null
    store.setMeetingStatus(m.id, 'ingesting')
    if (m.settings.faceTracking && this.o.faces) {
      this.#framesDir = await mkdtemp(join(dir, 'live-frames-'))
    }
    if ((m.settings.voiceprints && this.o.voiceprints) || this.#framesDir) {
      this.#identifyTimer = setInterval(
        () =>
          void this.#identify().catch((err: unknown) =>
            log('warn', 'live.identify_failed', { meetingId: m.id, error: (err as Error).name })
          ),
        this.o.identifyEveryMs ?? 60_000
      )
    }
    // Switches can change during the session: if cloud processing is turned off, stop at once.
    this.#policyTimer = setInterval(() => {
      if (this.#refreshPrivacyProjection()) this.#recheck()
    }, this.o.policyCheckMs ?? 5000)
    this.#durationTimer = setTimeout(() => this.ws.close(4008, 'maximum duration reached'), this.o.maxDurationMs ?? 4 * 3_600_000)
    this.ws.on('message', (data, isBinary) => this.#message(data, isBinary))
    if (this.#ended) throw new Error('closed during start')
    this.#authorizeProviders()
    const pillPrivacy = this.layout === 'mic-system' ? (this.#allowsPills() ? 'allowed' : 'paused') : undefined
    this.#started = true
    this.send({ type: 'ready', meetingId: m.id, startedAt: this.#startedAt, pillPrivacy })
    if (this.#roomRoster) this.#announceRoom()
    log('info', 'live.started', { meetingId: m.id, stt: stt.name, model: pillModel.name })
  }

  async #startPillEngine(): Promise<void> {
    const { store, pillModel } = this.o
    const m = this.meeting
    const memory = this.o.memoryRoot ? await MemoryIndex.load(this.o.memoryRoot, m.clientTag, { excludeMeetingId: m.id }) : MemoryIndex.empty()
    if (!this.#allowsPills()) return
    const names = store.getTranscript(m.id)?.speakerNames ?? {}
    this.#engine = new PillEngine({
      model: pillModel,
      memory,
      header: `Meeting: ${m.title}. Client: ${m.clientTag}.${m.projectTag ? ` Project: ${m.projectTag}.` : ''} ${this.layout === 'room' ? 'Audio: one room microphone, speakers S1, S2... by diarization.' : `Organizer (M1): ${this.o.ownerName ?? 'the organizer'}.`} Known names: ${Object.entries(names).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}.`,
      ...this.o.engine,
      canDispatch: () => this.#recheck() && this.#allowsPills(),
      onPill: (p) => {
        if (this.#ended || !this.#allowsPills()) return
        this.#pills.push(p)
        try {
          // Stored on the meeting's time base: after a reconnect, earlier audio comes first.
          store.saveLivePill(m.id, { ...p, at: p.at + this.#offset * 1000 })
        } catch (err) {
          // e.g. the meeting was deleted mid-session: the pill is still shown, not stored.
          log('warn', 'live.pill_not_saved', { meetingId: m.id, error: (err as Error).name })
        }
        this.send({ type: 'pill', pill: p })
      }
    })
  }

  refreshParticipantPrivacy(): void {
    this.#pauseLaptopPills()
    this.#refreshPrivacyProjection()
  }

  #refreshPrivacyProjection(): boolean {
    if (this.#privacyCheckFailed) return false
    if (!this.#started) return true
    try {
      if (this.#roomRoster) this.#announceRoom()
      else this.#allowsPills()
      return true
    } catch (err) {
      this.#privacyCheckFailed = true
      log('warn', 'live.privacy_check_failed', { meetingId: this.meeting.id, error: (err as Error).name })
      if (this.#roomRoster) this.send({ type: 'room-roster', voices: [] })
      else this.#pauseLaptopPills()
      this.#abortStt()
      this.send({ type: 'error', message: 'could not verify live participant privacy' })
      this.ws.close(4005, 'privacy check failed')
      this.closeObservers()
      return false
    }
  }

  #pauseLaptopPills(): void {
    if (this.layout !== 'mic-system' || this.#laptopPillsBlocked) return
    this.#laptopPillsBlocked = true
    this.#engine?.stop()
    this.#pills.length = 0
    if (this.#started) this.send({ type: 'pills-paused' })
  }

  #allowsPills(): boolean {
    if (this.layout !== 'mic-system') return true
    if (this.#laptopPillsBlocked) return false
    const store = this.o.store
    if (store.biometricOptOuts().length || store.listNotices(this.meeting.id).some(
      ({ biometricConsent }) => biometricConsent === 'refused' || biometricConsent === 'withdrawn'
    )) this.#pauseLaptopPills()
    return !this.#laptopPillsBlocked
  }

  #message(data: RawData, isBinary: boolean): void {
    if (this.#ended) return
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
    if (isBinary) {
      if (buf.length === 0) return
      if (buf[0] === FRAME_SCREEN) return this.#screen(buf.subarray(1))
      if (buf[0] === FRAME_FACE) return this.#faceFrame(buf.subarray(1))
      if (buf.length > MAX_FRAME) return void this.ws.close(4013, 'frame too large')
      if (buf[0] !== FRAME_AUDIO) return
      if (!this.#recheck()) return
      const pcm = buf.subarray(1)
      this.#audioBytes += pcm.length
      // Audio may not outrun real time by much (2x plus a 10 s allowance).
      const elapsed = (Date.now() - this.#startedAt) / 1000
      if (this.#audioBytes > (elapsed * 2 + 10) * AUDIO_BYTES_PER_SEC) return void this.ws.close(4029, 'audio faster than real time')
      // Room: channel 0 is the room microphone; the laptop's second channel is silence.
      const audio = this.layout === 'room' ? firstChannel(pcm) : pcm
      if (audio.length === 0) return
      try {
        this.#wav?.write(audio)
        this.#stt?.send(audio)
      } catch {
        this.send({ type: 'error', message: 'audio sink unavailable or overloaded' })
        void this.end().finally(() => this.ws.close(4029, 'audio sink unavailable'))
      }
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
    else if (msg.type === 'room-privacy-sync') this.#announceRoom(msg.revision)
    else if (this.#roomRoster && this.#publishRoomRoster && (msg.type === 'room-rename' || msg.type === 'room-merge')) {
      const matches = this.#voiceMatches()
      const updated = msg.type === 'room-rename'
        ? this.#roomRoster.rename(msg.label, msg.name, matches)
        : this.#roomRoster.merge(msg.from, msg.into, matches)
      if (!updated) this.send({ type: 'status', message: 'Room speaker correction is unavailable for those voices.' })
      this.#announceRoom()
    }
  }

  #authorizeScreen(describer: ScreenDescriber): Authorization | null {
    const current = this.o.store.getMeeting(this.meeting.id)
    if (!current) return null
    try {
      return authorize({ meeting: current, step: 'screen-describe', location: describer.location })
    } catch (err) {
      if (!(err instanceof ProcessingNotAllowedError)) throw err
      return null
    }
  }

  /** A changed-screen JPEG: described (cloud) at most every 5 s, one at a time; never stored. */
  #screen(jpeg: Buffer): void {
    const describer = this.o.screen
    if (!describer || !this.#screenAuth || !isJpeg(jpeg)) return
    const at = Date.now() - this.#startedAt
    if (this.#screenBusy || at - this.#screenLastAt < SCREEN_MIN_INTERVAL_MS) return
    let auth: Authorization | null
    try {
      auth = this.o.store.withWriteTransaction(() => {
        const allowed = this.#authorizeScreen(describer)
        if (allowed) {
          this.o.store.recordProcessing({
            meetingId: this.meeting.id, step: 'screen-describe', location: describer.location,
            detail: `screen description requested (${describer.name}), image not kept`
          })
        }
        return allowed
      })
    } catch (err) {
      log('warn', 'live.screen_start_failed', { meetingId: this.meeting.id, error: (err as Error).name })
      return
    }
    if (!auth) {
      this.#screenAuth = null
      this.send({ type: 'status', message: 'screen capture was turned off for this meeting' })
      return
    }
    this.#screenBusy = true
    this.#screenLastAt = at
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15_000)
    describer
      .describe(auth, Buffer.from(jpeg), ctrl.signal)
      .then((text) => {
        if (!text || this.#ended) return
        const saved = this.o.store.withWriteTransaction(() => {
          if (!this.#authorizeScreen(describer)) return false
          this.o.store.saveScreenDescription(this.meeting.id, at + this.#offset * 1000, text)
          return true
        })
        if (!saved) return
        this.#pushEvent({ type: 'screen', at: Date.now() - this.#startedAt, description: text })
      })
      .catch(() => this.send({ type: 'status', message: 'a screen description failed' }))
      .finally(() => {
        clearTimeout(timer)
        this.#screenBusy = false
      })
  }

  /** A meeting-window frame for faces: kept in a private temp folder until the next batch, then deleted. */
  #faceFrame(jpeg: Buffer): void {
    if (!this.#framesDir || !isJpeg(jpeg) || jpeg.length > MAX_SCREEN_FRAME) return
    // Re-check before keeping any frame: face tracking may have been turned off.
    const current = this.o.store.getMeeting(this.meeting.id)
    if (!current?.settings.faceTracking) {
      void this.#dropFaceFrames()
      return
    }
    const at = Date.now() - this.#startedAt
    if (at - this.#lastFaceFrameAt < 5000) return
    this.#lastFaceFrameAt = at
    const dir = this.#framesDir
    this.#frameWrites = this.#frameWrites.then(() => writeFile(join(dir, `frame-${Math.round(at + this.#offset * 1000)}.jpg`), jpeg, { mode: 0o600 }).catch(() => undefined))
  }

  /** Face tracking was turned off: delete pending frames now and stop accepting new ones. */
  async #dropFaceFrames(): Promise<void> {
    const dir = this.#framesDir
    if (!dir) return
    this.#framesDir = null
    this.#onCamera.clear()
    await this.#frameWrites
    await rm(dir, { recursive: true, force: true }).catch((err: unknown) => log('warn', 'live.frames_cleanup_failed', { error: (err as Error).name }))
  }

  /**
   * Periodic, best-effort identification. Never blocks pills: names arrive when they arrive.
   * Each run re-checks the switches and eligibility (authorize inside the services).
   */
  async #identify(): Promise<void> {
    if (this.#identifyBusy || this.#ended) return
    this.#identifyBusy = true
    const m = this.o.store.getMeeting(this.meeting.id) ?? this.meeting
    try {
      if (m.settings.voiceprints && this.o.voiceprints && this.#wav) {
        // Labels still unnamed, each tried at most 3 times (people without a template never match).
        const segments = this.#roomRoster ? this.#roomSegments : this.#segments
        const unnamed = [...new Set(segments.map((s) => s.speaker))]
          .filter((l) => (!this.#roomRoster || this.#roomRoster.canIdentify(l)) && !this.#voice.has(l) && (this.#voiceTries.get(l) ?? 0) < 3)
        let matches: Awaited<ReturnType<VoiceprintService['matchLive']>>['matches'] = []
        let tried: string[] = []
        let ran = false
        if (unnamed.length > 0) {
          try {
            ;({ matches, tried } = await this.o.voiceprints.matchLive(m, segments, this.#wav.path, unnamed, this.layout))
            ran = true
          } catch {
            // Not allowed right now (switch, eligibility) or audio not ready: nothing ran.
          }
        }
        // A run counts (for the ledger) only when some speech was actually embedded.
        if (ran && tried.length > 0) this.#voiceRuns++
        // Only labels with enough speech to embed count as a try; the others wait for more speech.
        for (const l of tried) this.#voiceTries.set(l, (this.#voiceTries.get(l) ?? 0) + 1)
        for (const x of matches) this.#voice.set(x.label, { personId: x.personId, name: x.name, score: x.score })
        if (matches.length) this.#announce()
      }
      const framesDir = this.#framesDir
      if (m.settings.faceTracking && this.o.faces && framesDir) {
        const files = (await readdir(framesDir).catch(() => [] as string[])).filter((f) => f.endsWith('.jpg'))
        if (files.length > 0) {
          const batch = await mkdtemp(join(framesDir, '..', 'live-batch-'))
          for (const f of files) await rename(join(framesDir, f), join(batch, f)).catch(() => undefined)
          try {
            let found: Awaited<ReturnType<FaceService['matchLive']>> = []
            try {
              found = await this.o.faces.matchLive(m, batch)
              this.#faceRuns++
            } catch {
              // Not allowed right now: nothing ran, and the batch is deleted below anyway.
            }
            // The analysis took time: only write people still eligible right now.
            if (!found.length) return
            const seen = this.o.store.withWriteTransaction(() => {
              const eligible = new Set(this.#eligible('face-track'))
              // Track labels restart at F1 in every batch: tag each with its start time to keep them apart.
              const rows = found.filter((s) => eligible.has(s.personId)).map((s) => ({ ...s, track: `${s.track}@${Math.round(s.start)}s` }))
              if (rows.length) this.o.store.addFaceAppearances(m.id, rows)
              return rows
            })
            if (seen.length) {
              for (const s of seen) this.#onCamera.set(s.personId, s.name)
              this.#announce()
            }
          } finally {
            // Frames are biometric source data: gone as soon as the batch is analyzed.
            await rm(batch, { recursive: true, force: true })
          }
        }
      }
    } finally {
      this.#identifyBusy = false
    }
  }

  /** People eligible for a biometric step right now (switch on, notified, not opted out); [] otherwise. */
  #eligible(step: 'voiceprint-match' | 'face-track'): Id[] {
    const current = this.o.store.getMeeting(this.meeting.id)
    if (!current) return []
    try {
      return [
        ...authorize({
          meeting: current,
          step,
          location: 'local',
          notices: this.o.store.listNotices(current.id),
          optedOut: this.o.store.biometricOptOuts()
        }).eligiblePersonIds
      ]
    } catch {
      return []
    }
  }

  /** Voice matches that still hold: a switch-off or an opt-out removes them at once. */
  #voiceMatches(): Map<string, RoomMatch> {
    if (this.#voice.size === 0) return new Map()
    const eligible = new Set(this.#eligible('voiceprint-match'))
    return new Map([...this.#voice].filter(([speaker, v]) => eligible.has(v.personId) &&
      (!this.#roomRoster || this.#roomRoster.canIdentify(speaker))))
  }

  #voiceNames(): Record<string, string> {
    return Object.fromEntries([...this.#voiceMatches()].map(([label, v]) => [label, v.name]))
  }

  #onCameraNames(): string[] {
    if (this.#onCamera.size === 0) return []
    const eligible = new Set(this.#eligible('face-track'))
    return [...this.#onCamera].filter(([id]) => eligible.has(id)).map(([, name]) => name)
  }

  #announce(): void {
    if (this.#roomRoster) {
      this.#announceRoom()
      return
    }
    if (this.#allowsPills()) this.send({ type: 'names', names: this.#voiceNames(), onCamera: this.#onCameraNames() })
  }

  #roomVoices() {
    if (!this.#roomRoster || !this.#publishRoomRoster || this.#privacyCheckFailed) return
    const store = this.o.store
    const out = new Set(store.biometricOptOuts())
    const notices = store.listNotices(this.meeting.id)
    for (const notice of notices) {
      if (notice.biometricConsent === 'refused' || notice.biometricConsent === 'withdrawn') out.add(notice.personId)
    }
    const matches = this.#voiceMatches()
    // Excerpts need a known, eligible audience as well as an attributed segment.
    const matchedPeople = new Set([...matches.values()].map((match) => match.personId))
    const allowExcerpts = notices.every((notice) => matchedPeople.has(notice.personId)) &&
      store.listParticipants(this.meeting.id).every((participant) => participant.personId && matchedPeople.has(participant.personId))
    return this.#roomRoster.snapshot(matches, this.#voice, out, allowExcerpts)
  }

  #announceRoom(privacyRevision?: string): void {
    const voices = this.#roomVoices()
    if (!voices) return
    const snapshot = JSON.stringify(voices)
    if (snapshot === this.#sentRoomRoster && privacyRevision === undefined) return
    this.#sentRoomRoster = snapshot
    this.send({ type: 'room-roster', voices, privacyRevision })
  }

  #authorizeProviders(): Authorization {
    const meeting = this.o.store.getMeeting(this.meeting.id)
    if (!meeting) throw new Error('meeting deleted')
    if (!this.#roomRoster && this.#allowsPills()) authorize({ meeting, step: 'live-pills', location: this.o.pillModel.location })
    return authorize({ meeting, step: 'stt', location: this.o.stt.location })
  }

  #abortStt(): void {
    // close(false) terminates cloud sockets synchronously, discarding queued audio.
    const stt = this.#stt
    if (!stt) return
    this.#stt = null
    this.#abortedStt = stt.close(false).catch(() => undefined)
  }

  #recheck(): boolean {
    if (this.#privacyCheckFailed || this.#abortedStt) return false
    try {
      this.#authorizeProviders()
      return !this.#ended
    } catch {
      this.#abortStt()
      if (this.#ended) return false
      this.send({ type: 'error', message: 'the meeting settings no longer allow the live session' })
      void this.end().finally(() => this.ws.close(4005, 'settings changed'))
      return false
    }
  }

  /**
   * Feeds the pill engine without ever leaving a rejection unhandled. A spent model budget pauses
   * pills for this session (the transcript keeps going); any other error is logged by name only.
   */
  #pushEvent(e: LiveEvent): void {
    if (this.#ended || !this.#engine || this.#pillsPaused || !this.#allowsPills()) return
    this.#engine.push(e).catch((err: unknown) => {
      if ((err as Error).name === 'BudgetExceededError') {
        this.#pillsPaused = true
        this.send({ type: 'status', message: 'the pill model budget is spent: pills are paused, the transcript continues' })
      } else {
        log('warn', 'live.pill_failed', { meetingId: this.meeting.id, error: (err as Error).name })
      }
    })
  }

  #utterance(u: LiveUtterance): void {
    if (!this.#started || !this.#stt) return
    const segment = { speaker: u.speaker, start: u.start + this.#offset, end: u.end + this.#offset, text: u.text }
    this.#segments.push(segment)
    if (this.#roomRoster) {
      if (this.#roomRoster.receive(u)) this.#roomSegments.push(segment)
      if (!this.#ended) this.#announceRoom()
      return
    }
    if (!this.#allowsPills()) return
    const names = { ...(this.o.store.getTranscript(this.meeting.id)?.speakerNames ?? {}), ...this.#voiceNames() }
    const name = u.speaker === MIC_LABEL && this.layout === 'mic-system' ? (this.o.ownerName ?? names[MIC_LABEL]) : names[u.speaker]
    const at = Date.now() - this.#startedAt
    this.send({ type: 'utterance', at, durationMs: Math.max(0, Math.round((u.end - u.start) * 1000)), speaker: u.speaker, name, text: u.text })
    this.#pushEvent({ type: 'utterance', at, speaker: u.speaker, name, text: u.text })
  }

  /**
   * Finalizes: WAV header, last results, transcript and ledger. Single-flight: every caller (stop,
   * socket close, shutdown) awaits the same finalization, so nobody sees a half-written meeting.
   */
  end(): Promise<void> {
    this.#ending ??= this.#finish()
      .catch((err: unknown) => {
        log('warn', 'live.finish_failed', { meetingId: this.meeting.id, error: (err as Error).name })
        this.send({ type: 'error', message: 'could not finalize the live session' })
        this.ws.close(1011, 'live finalization failed')
        try {
          this.#restoreStatus()
        } catch (restoreError) {
          log('warn', 'live.status_restore_failed', { meetingId: this.meeting.id, error: (restoreError as Error).name })
        }
      })
      .finally(() => {
        if (this.#policyTimer) clearInterval(this.#policyTimer)
        this.#release()
      })
    return this.#ending
  }

  #restoreStatus(): void {
    const store = this.o.store
    if (this.#statusBefore && store.getMeeting(this.meeting.id)?.status === 'ingesting') {
      store.setMeetingStatus(this.meeting.id, this.#statusBefore)
    }
  }

  async #finish(): Promise<void> {
    this.#ended = true
    // A close during start must not race the resources start is still opening.
    await this.starting.catch(() => undefined)
    if (this.#durationTimer) clearTimeout(this.#durationTimer)
    if (this.#identifyTimer) clearInterval(this.#identifyTimer)
    if (!this.#started) this.#abortStt()
    else this.#recheck()
    // Start the provider close before waiting for biometric work. Keep policy polling until
    // normal drain finishes so revocation can interrupt a pending final transcript.
    await (this.#abortedStt ?? this.#stt?.close(true).catch(() => undefined))
    const started = this.#started
    this.#stt = null
    while (this.#identifyBusy) await new Promise((r) => setTimeout(r, 20))
    await this.#dropFaceFrames()
    if (!started) {
      this.#restoreStatus()
      await this.#wav?.close().catch(() => undefined)
      if (this.#wav && this.#wav.bytes === 0) await rm(this.#wav.path, { force: true }).catch(() => undefined)
      return
    }
    const { store } = this.o
    const m = this.meeting
    await this.#wav?.close()
    if (!store.getMeeting(m.id)) return // deleted during the session: nothing to attach to
    if (this.#wav && this.#wav.bytes === 0) await rm(this.#wav.path, { force: true }).catch(() => undefined)
    if (this.#segments.length > 0) {
      store.withWriteTransaction(() => {
        // Merge with the current transcript so a reconnect preserves concurrent identity cleanup.
        const stored = store.getTranscript(m.id)
        const segments = [...(stored?.segments ?? []), ...this.#segments].sort((a, b) => a.start - b.start)
        const eligible = new Set(this.#eligible('voiceprint-match'))
        // A provider can reuse room speaker labels on reconnect. A shared label no longer
        // identifies a single verified voice across these two sessions.
        const currentLabels = new Set(this.#segments.map(({ speaker }) => speaker))
        const reusedRoomLabels = this.#roomRoster
          ? new Set(stored?.segments.map(({ speaker }) => speaker).filter((label) => currentLabels.has(label)))
          : new Set<string>()
        const currentVoice = [...this.#voiceMatches()].filter(([label]) => !reusedRoomLabels.has(label))
        const previousVoice = new Map(Object.entries(stored?.voiceMatches ?? {}))
        const earlierVoice = new Map([...previousVoice].filter(([label, personId]) => !reusedRoomLabels.has(label) && eligible.has(personId)))
        const earlierNames = Object.fromEntries(
          Object.entries(stored?.speakerNames ?? {}).filter(([label]) =>
            !reusedRoomLabels.has(label) && (!previousVoice.has(label) || earlierVoice.has(label))
          )
        )
        store.saveTranscript({
          meetingId: m.id,
          segments,
          speakerNames: {
            ...earlierNames,
            ...(this.o.ownerName && this.layout === 'mic-system' ? { [MIC_LABEL]: this.o.ownerName } : {}),
            ...Object.fromEntries(currentVoice.map(([label, match]) => [label, match.name]))
          },
          // Provenance, so an opt-out or switch-off can remove these names later.
          voiceMatches: { ...Object.fromEntries(earlierVoice), ...Object.fromEntries(currentVoice.map(([l, v]) => [l, v.personId])) },
          producedBy: `stt:${this.o.stt.name}`,
          layout: this.layout,
          audioFile: LIVE_WAV,
          createdAt: nowIso()
        })
        store.setMeetingStatus(m.id, 'transcribed')
      })
    } else this.#restoreStatus()
    if (this.#engine) {
      store.recordProcessing({
        meetingId: m.id,
        step: 'live-pills',
        location: this.o.pillModel.location,
        detail: `${this.#pills.length} pill(s), ${this.#engine.stats.modelCalls} model call(s), ${this.#engine.stats.dropped.late} late`
      })
    }
    if (this.#voiceRuns > 0) {
      store.recordProcessing({ meetingId: m.id, step: 'voiceprint-match', location: 'local', detail: `live: ${Object.keys(this.#voiceNames()).length} speaker(s) identified in ${this.#voiceRuns} run(s)` })
    }
    if (this.#faceRuns > 0) {
      store.recordProcessing({ meetingId: m.id, step: 'face-track', location: 'local', detail: `live: ${this.#faceRuns} batch(es) analyzed, frames deleted` })
    }
    const seconds = Math.round(this.#audioBytes / AUDIO_BYTES_PER_SEC)
    this.send(this.#roomRoster ? { type: 'room-ended' } : { type: 'ended', segments: this.#segments.length, pills: this.#pills.length, seconds })
    log('info', 'live.ended', { meetingId: m.id, segments: this.#segments.length, pills: this.#pills.length, seconds })
  }
}
