import type { SocketFactory, SocketLike } from '../../src/live/socket.ts'

export class FakeSocket implements SocketLike {
  binaryType = 'blob'
  readyState = 0
  bufferedAmount = 0
  sent: (string | ArrayBufferLike | ArrayBufferView)[] = []
  closed: { code?: number; reason?: string } | undefined
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null

  constructor(readonly url: string) {}

  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason }
    this.readyState = 3
  }

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) })
  }

  /** The server closes the socket. */
  serverClose(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  get texts(): unknown[] {
    return this.sent.filter((s): s is string => typeof s === 'string').map((s) => JSON.parse(s))
  }

  get frames(): Uint8Array[] {
    return this.sent.filter((s): s is Uint8Array => s instanceof Uint8Array)
  }
}

export function fakeFactory(): { create: SocketFactory; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = []
  return {
    sockets,
    create: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    }
  }
}

export const MEETING = '3f2b8c1e-5d4a-4e6b-9a7c-1b2d3e4f5a6b'
export const TOKEN = 'synthetic-live-token-0123456789'
