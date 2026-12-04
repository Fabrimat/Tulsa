// Recorder side of /live: hello, wait for ready, stream 100 ms frames, stop and wait for room-ended.
import { classifyClose, closeMessage, helloMessage, isAuthError, parseServerMessage, type CloseKind, type LiveServerMessage } from './messages.ts'
import { FRAME_BYTES } from './pcm.ts'
import { browserSocket, OPEN, type SocketFactory, type SocketLike } from './socket.ts'

/** Above this many queued bytes (about 4 s of audio) new frames are dropped, never queued. */
export const HIGH_WATER_BYTES = 256 * 1024
/** Below this the warning clears and streaming resumes. */
export const LOW_WATER_BYTES = 64 * 1024

/** The server allows up to 15 s for the live worker to spawn before it answers `ready`. */
export const READY_TIMEOUT_MS = 20_000

export class RecorderError extends Error {
  readonly kind: CloseKind
  constructor(kind: CloseKind, message: string) {
    super(message)
    this.name = 'RecorderError'
    this.kind = kind
  }
}

export interface RecorderOptions {
  url: string
  meetingId: string
  /** Used once for the hello frame; not stored. */
  token: string
  onMessage: (message: LiveServerMessage) => void
  /** A warning to show (backpressure), or null to clear it. */
  onWarning: (warning: string | null) => void
  /** The server or network ended the session without us asking. */
  onClosed: (reason: CloseKind, message: string) => void
  createSocket?: SocketFactory
  readyTimeoutMs?: number
  stopTimeoutMs?: number
  highWaterBytes?: number
  lowWaterBytes?: number
}

export class LiveRecorder {
  readonly #o: RecorderOptions
  #ws: SocketLike | undefined
  #ready = false
  #stopping = false
  #done = false
  #paused = false
  #authError = false
  #roomEnded: (() => void) | undefined
  sent = 0
  dropped = 0

  constructor(options: RecorderOptions) {
    this.#o = options
  }

  get ready(): boolean {
    return this.#ready && !this.#done
  }

  /** Resolves on `ready`; rejects with a RecorderError (and leaves the socket closed). */
  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (error: RecorderError) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.#teardown()
        reject(error)
      }
      let ws: SocketLike
      try {
        ws = (this.#o.createSocket ?? browserSocket)(this.#o.url)
      } catch {
        reject(new RecorderError('dropped', closeMessage('dropped')))
        return
      }
      this.#ws = ws
      ws.binaryType = 'arraybuffer'
      const timer = setTimeout(() => fail(new RecorderError('dropped', 'The server did not answer in time.')), this.#o.readyTimeoutMs ?? READY_TIMEOUT_MS)
      ws.onopen = () => ws.send(JSON.stringify(helloMessage(this.#o.meetingId, this.#o.token)))
      ws.onmessage = (ev) => {
        const message = parseServerMessage(ev.data)
        if (!message) return
        if (message.type === 'ready' && !settled) {
          settled = true
          this.#ready = true
          clearTimeout(timer)
          resolve()
        }
        if (message.type === 'error' && isAuthError(message.message)) this.#authError = true
        if (message.type === 'room-ended' || message.type === 'ended') this.#roomEnded?.()
        this.#o.onMessage(message)
      }
      ws.onerror = () => undefined
      ws.onclose = (ev) => {
        const kind = this.#authError ? 'auth' : classifyClose(ev.code, ev.reason)
        const message = closeMessage(kind, ev.reason)
        if (!settled) return fail(new RecorderError(kind, message))
        const expected = this.#stopping || this.#done
        this.#teardown()
        this.#roomEnded?.()
        if (!expected) this.#o.onClosed(kind, message)
      }
    })
  }

  /**
   * Sends one audio frame (0x01 + stereo s16le) at capture pace. When the socket is backed up the
   * frame is dropped and a warning is shown instead of queueing, so memory stays bounded.
   */
  pushFrame(frame: Uint8Array): boolean {
    const ws = this.#ws
    if (!ws || !this.ready || this.#stopping || ws.readyState !== OPEN || frame.length !== FRAME_BYTES) return false
    const high = this.#o.highWaterBytes ?? HIGH_WATER_BYTES
    const low = this.#o.lowWaterBytes ?? LOW_WATER_BYTES
    const queued = ws.bufferedAmount
    if (this.#paused ? queued > low : queued > high) {
      if (!this.#paused) {
        this.#paused = true
        this.#o.onWarning('The connection is too slow. Audio is being skipped until it catches up.')
      }
      this.dropped++
      return false
    }
    if (this.#paused) {
      this.#paused = false
      this.#o.onWarning(null)
    }
    ws.send(frame)
    this.sent++
    return true
  }

  /** Sends `stop`, waits for `room-ended` (or the close), then closes. Never rejects. */
  async stop(): Promise<void> {
    const ws = this.#ws
    if (!ws || this.#done || this.#stopping) return
    this.#stopping = true
    const ended = new Promise<void>((resolve) => {
      this.#roomEnded = resolve
    })
    if (ws.readyState === OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'stop' }))
      } catch {
        this.#roomEnded?.()
      }
    } else {
      this.#roomEnded?.()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([ended, new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#o.stopTimeoutMs ?? 15_000)
    })])
    clearTimeout(timer)
    this.#teardown()
  }

  /** Drops the socket without a graceful stop (the server finalizes on disconnect). */
  abort(): void {
    this.#stopping = true
    this.#teardown()
  }

  #teardown(): void {
    this.#done = true
    this.#ready = false
    const ws = this.#ws
    this.#ws = undefined
    if (!ws) return
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
    try {
      ws.close(1000)
    } catch { /* already closed */ }
  }
}
