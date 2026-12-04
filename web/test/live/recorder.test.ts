import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FRAME_BYTES, buildFrame, FRAME_SAMPLES } from '../../src/live/pcm.ts'
import { HIGH_WATER_BYTES, LOW_WATER_BYTES, LiveRecorder, READY_TIMEOUT_MS, RecorderError } from '../../src/live/recorder.ts'
import { fakeFactory, MEETING, TOKEN } from './fake-socket.ts'

const URL = 'ws://100.64.0.10:8787/live'
const frame = buildFrame(new Int16Array(FRAME_SAMPLES))

function setup() {
  const f = fakeFactory()
  const warnings: (string | null)[] = []
  const closed: string[] = []
  const messages: string[] = []
  const recorder = new LiveRecorder({
    url: URL, meetingId: MEETING, token: TOKEN, createSocket: f.create,
    onMessage: (m) => messages.push(m.type), onWarning: (w) => warnings.push(w), onClosed: (k) => closed.push(k)
  })
  return { f, recorder, warnings, closed, messages }
}

async function ready(s: ReturnType<typeof setup>) {
  const p = s.recorder.connect()
  const ws = s.f.sockets[0]
  ws?.open()
  ws?.receive({ type: 'ready', meetingId: MEETING, startedAt: 1 })
  await p
  return ws
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('LiveRecorder', () => {
  it('sends hello with the room layout and no token in the URL, then resolves on ready', async () => {
    const s = setup()
    const ws = await ready(s)
    expect(ws?.url).toBe(URL)
    expect(ws?.texts[0]).toEqual({ type: 'hello', meetingId: MEETING, token: TOKEN, layout: 'room', roomRoster: true })
    expect(s.recorder.ready).toBe(true)
  })

  it('rejects when ready does not arrive within the timeout', async () => {
    const s = setup()
    const p = s.recorder.connect()
    const assertion = expect(p).rejects.toBeInstanceOf(RecorderError)
    s.f.sockets[0]?.open()
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 1)
    expect(s.f.sockets[0]?.closed).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await assertion
    expect(s.f.sockets[0]?.closed).toBeDefined()
  })

  it('waits 20 s for ready (the server allows 15 s for the live worker to spawn)', () => {
    expect(READY_TIMEOUT_MS).toBe(20_000)
  })

  it('maps rejection codes: auth, busy and limit', async () => {
    for (const [code, reason, kind] of [[4003, 'unauthorized', 'auth'], [4009, 'a live session is already running for this meeting', 'busy'], [4029, 'too many live sessions (limit 1)', 'limit']] as const) {
      const s = setup()
      const p = s.recorder.connect()
      s.f.sockets[0]?.open()
      s.f.sockets[0]?.serverClose(code, reason)
      await expect(p).rejects.toMatchObject({ kind })
    }
  })

  it('streams frames of 6401 bytes starting with 0x01 only after ready', async () => {
    const s = setup()
    void s.recorder.connect().catch(() => undefined)
    expect(s.recorder.pushFrame(frame)).toBe(false)
    const ws = s.f.sockets[0]
    ws?.open()
    ws?.receive({ type: 'ready', meetingId: MEETING, startedAt: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(s.recorder.pushFrame(frame)).toBe(true)
    expect(ws?.frames).toHaveLength(1)
    expect(ws?.frames[0]?.length).toBe(FRAME_BYTES)
    expect(ws?.frames[0]?.[0]).toBe(0x01)
    expect(s.recorder.pushFrame(new Uint8Array(10))).toBe(false)
  })

  it('drops frames above the high-water mark with a warning, and recovers below the low one', async () => {
    const s = setup()
    const ws = await ready(s)
    if (!ws) throw new Error('no socket')
    ws.bufferedAmount = HIGH_WATER_BYTES + 1
    expect(s.recorder.pushFrame(frame)).toBe(false)
    expect(s.recorder.pushFrame(frame)).toBe(false)
    expect(s.recorder.dropped).toBe(2)
    expect(ws.frames).toHaveLength(0)
    expect(s.warnings.filter(Boolean)).toHaveLength(1)
    ws.bufferedAmount = LOW_WATER_BYTES + 1
    expect(s.recorder.pushFrame(frame)).toBe(false)
    ws.bufferedAmount = LOW_WATER_BYTES - 1
    expect(s.recorder.pushFrame(frame)).toBe(true)
    expect(s.warnings.at(-1)).toBeNull()
  })

  it('memory stays bounded: a stalled socket never accumulates frames', async () => {
    const s = setup()
    const ws = await ready(s)
    if (!ws) throw new Error('no socket')
    ws.bufferedAmount = 10 * HIGH_WATER_BYTES
    for (let i = 0; i < 1000; i++) s.recorder.pushFrame(frame)
    expect(ws.sent.filter((x) => x instanceof Uint8Array)).toHaveLength(0)
  })

  it('stop sends {type:stop}, waits for room-ended, then closes', async () => {
    const s = setup()
    const ws = await ready(s)
    let done = false
    const stopped = s.recorder.stop().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(100)
    expect(ws?.texts.at(-1)).toEqual({ type: 'stop' })
    expect(done).toBe(false)
    expect(ws?.closed).toBeUndefined()
    ws?.receive({ type: 'room-ended' })
    await stopped
    expect(ws?.closed).toBeDefined()
    expect(s.closed).toEqual([])
    expect(s.messages).toContain('room-ended')
  })

  it('stop gives up waiting after its timeout', async () => {
    const s = setup()
    const ws = await ready(s)
    const stopped = s.recorder.stop()
    await vi.advanceTimersByTimeAsync(15_000)
    await stopped
    expect(ws?.closed).toBeDefined()
  })

  it('reports a server close the user did not ask for', async () => {
    const s = setup()
    const ws = await ready(s)
    ws?.serverClose(4008, 'maximum duration reached')
    expect(s.closed).toEqual(['max-duration'])
    expect(s.recorder.pushFrame(frame)).toBe(false)
  })
})
