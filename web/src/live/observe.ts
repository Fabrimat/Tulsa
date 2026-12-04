// Read-only room observer over /live. The token goes in the first frame, never in the URL.
import { classifyClose, closeMessage, isAuthError, observeMessage, parseServerMessage, type CloseKind, type LiveServerMessage } from './messages.ts'
import { browserSocket, OPEN, type SocketFactory, type SocketLike } from './socket.ts'

export type ObserveState =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  | { kind: 'open' }
  | { kind: 'reconnecting'; attempt: number; max: number }
  /** Recording finished on the server. */
  | { kind: 'ended' }
  /** Gave up or must not retry. `retry()` starts over (the manual retry button). */
  | { kind: 'failed'; reason: CloseKind; message: string }

export interface ObserveOptions {
  url: string
  meetingId: string
  /** Read on every connect so a changed token is picked up, and never kept elsewhere. */
  getToken: () => string
  onMessage: (message: LiveServerMessage) => void
  onState: (state: ObserveState) => void
  createSocket?: SocketFactory
  /** Delay before each automatic retry; its length is the retry limit. */
  backoffMs?: readonly number[]
  openTimeoutMs?: number
}

export class ObserveClient {
  readonly #o: ObserveOptions
  #ws: SocketLike | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #attempt = 0
  #stopped = true
  #ended = false
  #authError = false

  constructor(options: ObserveOptions) {
    this.#o = options
  }

  /** Opens the observer. Call again (or retry()) after a failure. */
  start(): void {
    // A second start() must not leave the first socket (or a pending retry) running.
    this.#detach()
    this.#stopped = false
    this.#attempt = 0
    this.#connect()
  }

  retry(): void {
    this.start()
  }

  /** The user left (or recording took over): no further connects, no reconnect. */
  stop(): void {
    this.#stopped = true
    this.#detach()
  }

  #detach(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const ws = this.#ws
    this.#ws = undefined
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      try {
        ws.close(1000)
      } catch { /* already closed */ }
    }
  }

  #connect(): void {
    clearTimeout(this.#timer)
    this.#ended = false
    this.#authError = false
    this.#o.onState(this.#attempt === 0 ? { kind: 'connecting' } : { kind: 'reconnecting', attempt: this.#attempt, max: (this.#o.backoffMs ?? DEFAULT_BACKOFF).length })
    let ws: SocketLike
    try {
      ws = (this.#o.createSocket ?? browserSocket)(this.#o.url)
    } catch {
      this.#o.onState({ kind: 'failed', reason: 'dropped', message: closeMessage('dropped') })
      return
    }
    this.#ws = ws
    ws.binaryType = 'arraybuffer'
    const openTimer = setTimeout(() => ws.close(), this.#o.openTimeoutMs ?? 10_000)
    ws.onopen = () => {
      clearTimeout(openTimer)
      ws.send(JSON.stringify(observeMessage(this.#o.meetingId, this.#o.getToken())))
    }
    ws.onmessage = (ev) => {
      const message = parseServerMessage(ev.data)
      if (!message || ws !== this.#ws) return
      if (message.type === 'room-state') {
        this.#attempt = 0
        this.#o.onState({ kind: 'open' })
      }
      if (message.type === 'ended' || message.type === 'room-ended') this.#ended = true
      if (message.type === 'error' && isAuthError(message.message)) this.#authError = true
      this.#o.onMessage(message)
    }
    ws.onerror = () => undefined
    ws.onclose = (ev) => {
      clearTimeout(openTimer)
      if (ws !== this.#ws || this.#stopped) return
      this.#ws = undefined
      this.#closed(ev.code, ev.reason)
    }
  }

  #closed(code: number, reason: string): void {
    if (this.#ended) {
      this.#o.onState({ kind: 'ended' })
      return
    }
    const kind = this.#authError ? 'auth' : classifyClose(code, reason)
    if (kind !== 'dropped') {
      // Auth failures are throttled per address, so they are never retried automatically.
      this.#o.onState({ kind: 'failed', reason: kind, message: closeMessage(kind, reason) })
      return
    }
    const backoff = this.#o.backoffMs ?? DEFAULT_BACKOFF
    const delay = backoff[this.#attempt]
    if (delay === undefined) {
      this.#o.onState({ kind: 'failed', reason: 'dropped', message: closeMessage('dropped') })
      return
    }
    this.#attempt++
    this.#o.onState({ kind: 'reconnecting', attempt: this.#attempt, max: backoff.length })
    this.#timer = setTimeout(() => {
      if (!this.#stopped) this.#connect()
    }, delay)
  }

  get open(): boolean {
    return this.#ws?.readyState === OPEN
  }
}

const DEFAULT_BACKOFF: readonly number[] = [1000, 2500, 5000]
