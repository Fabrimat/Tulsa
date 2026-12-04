import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ObserveClient, type ObserveState } from '../../src/live/observe.ts'
import { fakeFactory, MEETING, TOKEN } from './fake-socket.ts'

const URL = 'wss://tulsa-host.example-tailnet.ts.net/live'

function setup(backoffMs: number[] = [1000, 2000]) {
  const f = fakeFactory()
  const states: ObserveState[] = []
  const messages: string[] = []
  const client = new ObserveClient({
    url: URL, meetingId: MEETING, getToken: () => TOKEN, createSocket: f.create, backoffMs,
    onMessage: (m) => messages.push(m.type), onState: (s) => states.push(s)
  })
  return { f, client, states, messages }
}

const roomState = { type: 'room-state', meetingId: MEETING, startedAt: 1, layout: 'room', names: {}, onCamera: [] }

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('ObserveClient', () => {
  it('opens a plain URL and sends the token only in the first frame', () => {
    const { f, client } = setup()
    client.start()
    const ws = f.sockets[0]
    expect(ws?.url).toBe(URL)
    expect(ws?.url).not.toContain(TOKEN)
    expect(ws?.url).not.toContain('?')
    ws?.open()
    expect(ws?.texts).toEqual([{ type: 'observe', meetingId: MEETING, token: TOKEN }])
  })

  it('reports open on room-state and forwards messages', () => {
    const { f, client, states, messages } = setup()
    client.start()
    f.sockets[0]?.open()
    f.sockets[0]?.receive(roomState)
    f.sockets[0]?.receive({ type: 'room-roster', voices: [] })
    expect(states.at(-1)).toEqual({ kind: 'open' })
    expect(messages).toEqual(['room-state', 'room-roster'])
  })

  it('does not reconnect after an authentication close', () => {
    const { f, client, states } = setup()
    client.start()
    f.sockets[0]?.open()
    f.sockets[0]?.receive({ type: 'error', message: 'unauthorized' })
    f.sockets[0]?.serverClose(4003, 'unauthorized')
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(1)
    expect(states.at(-1)).toMatchObject({ kind: 'failed', reason: 'auth' })
  })

  it('does not reconnect after the failed-attempts throttle (4029)', () => {
    const { f, client, states } = setup()
    client.start()
    f.sockets[0]?.open()
    f.sockets[0]?.serverClose(4029, 'too many failed attempts')
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(1)
    expect(states.at(-1)).toMatchObject({ kind: 'failed', reason: 'auth' })
  })

  it('treats a 401-like error frame as auth even on an odd close code', () => {
    const { f, client, states } = setup()
    client.start()
    f.sockets[0]?.open()
    f.sockets[0]?.receive({ type: 'error', message: 'HTTP 401' })
    f.sockets[0]?.serverClose(1006)
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(1)
    expect(states.at(-1)).toMatchObject({ kind: 'failed', reason: 'auth' })
  })

  it('does not reconnect when there is no active room, but offers a manual retry', () => {
    const { f, client, states } = setup()
    client.start()
    f.sockets[0]?.open()
    f.sockets[0]?.serverClose(4004, 'no active room')
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(1)
    expect(states.at(-1)).toMatchObject({ kind: 'failed', reason: 'no-room' })
    client.retry()
    expect(f.sockets).toHaveLength(2)
    f.sockets[1]?.open()
    expect(f.sockets[1]?.texts).toEqual([{ type: 'observe', meetingId: MEETING, token: TOKEN }])
  })

  it('reconnects with backoff after a network drop, then gives up', () => {
    const { f, client, states } = setup([1000, 2000])
    client.start()
    f.sockets[0]?.open()
    f.sockets[0]?.receive(roomState)
    f.sockets[0]?.serverClose(1006)
    expect(states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 1, max: 2 })
    vi.advanceTimersByTime(999)
    expect(f.sockets).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(f.sockets).toHaveLength(2)
    f.sockets[1]?.serverClose(1006)
    vi.advanceTimersByTime(2000)
    expect(f.sockets).toHaveLength(3)
    f.sockets[2]?.serverClose(1006)
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(3)
    expect(states.at(-1)).toMatchObject({ kind: 'failed', reason: 'dropped' })
  })

  it('resets the retry budget after a successful connection', () => {
    const { f, client } = setup([1000])
    client.start()
    f.sockets[0]?.serverClose(1006)
    vi.advanceTimersByTime(1000)
    f.sockets[1]?.open()
    f.sockets[1]?.receive(roomState)
    f.sockets[1]?.serverClose(1006)
    vi.advanceTimersByTime(1000)
    expect(f.sockets).toHaveLength(3)
  })

  it('stops for good when the recording ended', () => {
    const { f, client, states } = setup()
    client.start()
    f.sockets[0]?.open()
    f.sockets[0]?.receive({ type: 'room-ended' })
    f.sockets[0]?.serverClose(1005)
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(1)
    expect(states.at(-1)).toEqual({ kind: 'ended' })
  })

  it('never reconnects once the user left', () => {
    const { f, client } = setup()
    client.start()
    f.sockets[0]?.open()
    client.stop()
    expect(f.sockets[0]?.closed).toBeDefined()
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(1)
  })

  it('a second start() closes the first socket and cancels its pending retry', () => {
    const { f, client } = setup()
    client.start()
    f.sockets[0]?.open()
    client.start()
    expect(f.sockets[0]?.closed).toBeDefined()
    expect(f.sockets).toHaveLength(2)
    // The old socket's late events are ignored.
    f.sockets[0]?.serverClose(1006)
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(2)
  })

  it('a second start() while a retry is pending does not double-connect', () => {
    const { f, client } = setup()
    client.start()
    f.sockets[0]?.serverClose(1006)
    client.start()
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(2)
  })

  it('retry() after a failure opens a fresh socket with a fresh retry budget', () => {
    const { f, client, states } = setup([1000])
    client.start()
    f.sockets[0]?.serverClose(1006)
    vi.advanceTimersByTime(1000)
    f.sockets[1]?.serverClose(1006)
    expect(states.at(-1)).toMatchObject({ kind: 'failed' })
    client.retry()
    expect(f.sockets).toHaveLength(3)
    f.sockets[2]?.serverClose(1006)
    expect(states.at(-1)).toEqual({ kind: 'reconnecting', attempt: 1, max: 1 })
  })

  it('stop cancels a pending reconnect', () => {
    const { f, client } = setup()
    client.start()
    f.sockets[0]?.serverClose(1006)
    client.stop()
    vi.advanceTimersByTime(60_000)
    expect(f.sockets).toHaveLength(1)
  })
})
