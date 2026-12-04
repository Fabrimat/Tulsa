// Laptop side of Mode B: streams mic + system audio to Tulsa's /live WebSocket and receives pills.
// No Orca imports, so the main repo's tests drive it against the real server.
import { spawn, type ChildProcess } from 'node:child_process'

/** Same as recorder.ts spawnFailure (kept local: this file loads without the others). */
function spawnFailure(err: Error): string {
  return (err as NodeJS.ErrnoException).code === 'ENOENT'
    ? 'ffmpeg was not found. Install it, or set the ffmpeg setting to the full path of ffmpeg (ffmpeg.exe on Windows)'
    : err.message
}

export const FRAME_AUDIO = 0x01
export const FRAME_SCREEN = 0x02
export const FRAME_FACE = 0x03
/** Biggest audio frame sent (the server accepts up to 64 KiB). */
const CHUNK = 32 * 1024

export interface LivePill {
  id: string
  kind: string
  text: string
  why: string
  sources: string[]
  at: number
  latencyMs: number
}

export type LiveRoomVoice =
  | { label: string; state: 'unverified' | 'excluded' }
  | {
    label: string; state: 'matched'; name: string; latest: boolean
    alias?: string
    matchScore?: number
    turns?: number
    share?: number
    overlappingStarts?: number
    excerpt?: string
    mergeTargets?: string[]
  }

export type LiveRoomCorrection =
  | { type: 'room-rename'; label: string; name: string }
  | { type: 'room-merge'; from: string; into: string }

export type LiveServerMessage =
  | { type: 'ready'; meetingId: string; startedAt: number; pillPrivacy?: 'allowed' | 'paused' }
  | { type: 'pills-paused' }
  | { type: 'pill'; pill: LivePill }
  | { type: 'utterance'; at: number; speaker: string; name?: string; text: string }
  | { type: 'room-roster'; voices: LiveRoomVoice[]; privacyRevision?: string }
  | { type: 'status'; message: string }
  | { type: 'error'; message: string }
  | { type: 'ended'; segments: number; pills: number; seconds: number }
  | { type: 'room-ended' }

export interface LiveHandlers {
  onMessage(m: LiveServerMessage): void
  onClose(code: number, reason: string): void
}

/** ws:// or wss:// /live from the Tulsa HTTP URL (http:// -> ws://, https:// -> wss://). */
export function liveUrl(tulsaUrl: string): string {
  const u = new URL(tulsaUrl)
  // The worker checks the URL with checkTulsaUrl (client.ts) first: plain ws only to loopback or Tailscale.
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Tulsa URL must be http(s)')
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  u.pathname = '/live'
  u.search = ''
  u.hash = ''
  return u.toString()
}

/** The worker needs Node's global WebSocket (Node 22+). Fail clearly instead of half-working. */
export function webSocketAvailable(): boolean {
  return typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function'
}

export class LiveConnection {
  readonly #ws: WebSocket
  #closed = false

  private constructor(ws: WebSocket) {
    this.#ws = ws
  }

  /** Connects and authenticates (token in the first message, never in the URL). Resolves on `ready`. */
  static async connect(opts: {
    url: string
    token: string
    meetingId: string
    handlers: LiveHandlers
    timeoutMs?: number
    /** room: one room microphone on channel 0 (channel 1 is silence). Default mic-system. */
    layout?: 'mic-system' | 'room'
  }): Promise<LiveConnection> {
    if (!webSocketAvailable()) throw new Error('This Orca runs plugin workers on a Node without WebSocket; update Orca')
    const ws = new WebSocket(liveUrl(opts.url))
    ws.binaryType = 'arraybuffer'
    const conn = new LiveConnection(ws)
    return new Promise((resolve, reject) => {
      let ready = false
      const timer = setTimeout(() => {
        reject(new Error('Tulsa did not answer in time'))
        ws.close()
      }, opts.timeoutMs ?? 10_000)
      ws.addEventListener('open', () => ws.send(JSON.stringify({
        type: 'hello', token: opts.token, meetingId: opts.meetingId,
        ...(opts.layout ? { layout: opts.layout } : {}),
        ...(opts.layout === 'room' ? { roomRoster: true } : {})
      })))
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return
        let msg: LiveServerMessage
        try {
          msg = JSON.parse(ev.data) as LiveServerMessage
        } catch {
          return
        }
        if (!ready && msg.type === 'ready') {
          ready = true
          clearTimeout(timer)
          resolve(conn)
        }
        if (!ready && msg.type === 'error') {
          clearTimeout(timer)
          reject(new Error(msg.message))
        }
        opts.handlers.onMessage(msg)
      })
      ws.addEventListener('close', (ev) => {
        conn.#closed = true
        clearTimeout(timer)
        if (!ready) reject(new Error(ev.reason || `Tulsa closed the connection (${ev.code})`))
        opts.handlers.onClose(ev.code, ev.reason)
      })
      ws.addEventListener('error', () => undefined)
    })
  }

  get closed(): boolean {
    return this.#closed
  }

  sendAudio(pcm: Uint8Array): void {
    if (this.#closed) return
    for (let i = 0; i < pcm.length; i += CHUNK) {
      const part = pcm.subarray(i, Math.min(pcm.length, i + CHUNK))
      const frame = new Uint8Array(part.length + 1)
      frame[0] = FRAME_AUDIO
      frame.set(part, 1)
      this.#ws.send(frame)
    }
  }

  /** A changed-screen JPEG (Tulsa describes it and keeps only the text). */
  sendScreen(jpeg: Uint8Array): void {
    if (this.#closed || jpeg.length > 1024 * 1024) return
    const frame = new Uint8Array(jpeg.length + 1)
    frame[0] = FRAME_SCREEN
    frame.set(jpeg, 1)
    this.#ws.send(frame)
  }

  /** A meeting-window frame for live face identification (Tulsa deletes it after analysis). */
  sendFace(jpeg: Uint8Array): void {
    if (this.#closed || jpeg.length > 1024 * 1024) return
    const frame = new Uint8Array(jpeg.length + 1)
    frame[0] = FRAME_FACE
    frame.set(jpeg, 1)
    this.#ws.send(frame)
  }

  send(message: { type: 'stop' } | { type: 'dismiss'; pillId: string } | { type: 'feedback'; pillId: string; useful: boolean } | LiveRoomCorrection | { type: 'room-privacy-sync'; revision: string }): void {
    if (!this.#closed) this.#ws.send(JSON.stringify(message))
  }

  /** Asks Tulsa to finish (it writes the transcript) and waits for the socket to close. */
  async stop(timeoutMs = 15_000): Promise<void> {
    if (this.#closed) return
    const closed = new Promise<void>((r) => this.#ws.addEventListener('close', () => r()))
    this.send({ type: 'stop' })
    const timer = setTimeout(() => this.#ws.close(), timeoutMs)
    await closed
    clearTimeout(timer)
  }
}

/** ffmpeg capturing mic + system audio as raw PCM, piped into a LiveConnection. */
export class LiveCapture {
  #child: ChildProcess | null = null
  #stderr = ''

  // Plain field, no parameter property: plugin files must survive type-stripping loaders.
  readonly spawner: (cmd: string, args: string[]) => ChildProcess

  constructor(spawner: (cmd: string, args: string[]) => ChildProcess = (cmd, args) => spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })) {
    this.spawner = spawner
  }

  get running(): boolean {
    return this.#child !== null
  }

  /**
   * `args` come from buildLiveFfmpegArgs() (recorder.ts): raw PCM on stdout. `onExit` reports
   * ffmpeg stopping on its own later (device unplugged, crash), never a stop() or abort().
   */
  async start(opts: { ffmpeg: string; args: string[]; connection: Pick<LiveConnection, 'sendAudio'>; onExit?: (message: string) => void }): Promise<void> {
    if (this.#child) throw new Error('Live capture is already running')
    const child = this.spawner(opts.ffmpeg, opts.args)
    this.#child = child
    this.#stderr = ''
    child.stderr?.on('data', (d: Buffer) => {
      this.#stderr = (this.#stderr + d.toString('utf8')).slice(-2000)
    })
    child.stdout?.on('data', (d: Buffer) => opts.connection.sendAudio(new Uint8Array(d.buffer, d.byteOffset, d.length)))
    const exited = new Promise<number | null>((r) => {
      child.once('exit', (c) => r(c))
      child.once('error', (err) => {
        this.#stderr = spawnFailure(err)
        r(-1)
      })
    })
    const early = await Promise.race([exited, new Promise<'running'>((r) => setTimeout(() => r('running'), 800))])
    if (early !== 'running') {
      this.#child = null
      throw new Error(`ffmpeg stopped right away${this.#stderr ? `: ${this.#stderr.trim().split('\n').pop()}` : ''}`)
    }
    void exited.then((code) => {
      if (this.#child !== child) return
      this.#child = null
      const last = this.#stderr.trim().split('\n').pop()
      opts.onExit?.(`audio capture stopped (exit ${code ?? 'signal'})${last ? `: ${last}` : ''}`)
    })
  }

  async stop(timeoutMs = 5000): Promise<void> {
    const child = this.#child
    if (!child) return
    // Cleared first, so the exit is not reported as unexpected.
    this.#child = null
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    child.stdin?.write('q')
    child.stdin?.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    await exited
    clearTimeout(timer)
  }

  abort(): void {
    const child = this.#child
    this.#child = null
    child?.kill('SIGKILL')
  }
}
