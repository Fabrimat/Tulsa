import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { PillEngine } from '../src/live/engine.ts'
import { FakePillModel } from '../src/live/pill-model.ts'
import { FRAME_AUDIO, FRAME_SCREEN } from '../src/live/protocol.ts'
import { FakeScreenDescriber, isJpeg } from '../src/live/screen-describer.ts'
import { LiveSessions } from '../src/live/session.ts'
import { FakeStreamingStt } from '../src/live/streaming-stt.ts'
import { buildParticipantNotice } from '../src/privacy/notice.ts'
import { authorize } from '../src/privacy/policy.ts'
import { Store } from '../src/store/store.ts'
import { Secret } from '../src/util/secret.ts'

const TOKEN = 'S'.repeat(32)
const jpeg = (text: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(text)])

let dir: string
let store: Store
let server: Server
let live: LiveSessions
let describer: FakeScreenDescriber
let url: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-screen-'))
  store = new Store({ dataDir: dir })
  describer = new FakeScreenDescriber()
  live = new LiveSessions({ store, stt: new FakeStreamingStt(), pillModel: new FakePillModel(), screen: describer, token: new Secret(TOKEN) })
  server = createServer()
  server.on('upgrade', (req, socket, head) => {
    if (!live.handleUpgrade(req, socket, head)) socket.destroy()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`
})
afterEach(async () => {
  await live.close()
  await new Promise((r) => server.close(r))
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

async function session(meetingId: string) {
  const ws = new WebSocket(url)
  const msgs: { type: string; message?: string }[] = []
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
  await new Promise((r) => ws.once('open', r))
  ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId }))
  const t0 = Date.now()
  while (!msgs.some((m) => m.type === 'ready')) {
    if (Date.now() - t0 > 2000) throw new Error('no ready')
    await new Promise((r) => setTimeout(r, 10))
  }
  return { ws, msgs }
}

const settle = () => new Promise((r) => setTimeout(r, 100))

describe('screen understanding', () => {
  it('describes a changed screen, keeps only the text, at most every 5 s', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false, screenCapture: true } })
    const { ws } = await session(m.id)
    ws.send(Buffer.concat([Buffer.from([FRAME_SCREEN]), jpeg('Slide: Q3 roadmap, launch on 3 December')]))
    await settle()
    ws.send(Buffer.concat([Buffer.from([FRAME_SCREEN]), jpeg('Slide 2 too soon')]))
    ws.send(Buffer.concat([Buffer.from([FRAME_SCREEN]), Buffer.from('not a jpeg')]))
    ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(3200)]))
    await settle()
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
    expect(describer.calls).toBe(1)
    expect(store.listScreenDescriptions(m.id)).toEqual([{ at: expect.any(Number), text: 'Slide: Q3 roadmap, launch on 3 December' }])
    expect(store.listProcessing(m.id).map((e) => e.step)).toContain('screen-describe')
  })

  it('ignores screenshots when the meeting switch is off', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const { ws } = await session(m.id)
    ws.send(Buffer.concat([Buffer.from([FRAME_SCREEN]), jpeg('Secret slide')]))
    await settle()
    ws.close()
    await new Promise((r) => ws.once('close', r))
    expect(describer.calls).toBe(0)
    expect(store.listScreenDescriptions(m.id)).toEqual([])
  })

  it('needs both switches for a cloud describer, and says so in the notice', () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: true, screenCapture: false } })
    expect(() => authorize({ meeting: m, step: 'screen-describe', location: 'cloud:anthropic' })).toThrow(/screen capture is off/)
    const on = store.updateSettings(m.id, { screenCapture: true })
    expect(authorize({ meeting: on, step: 'screen-describe', location: 'cloud:anthropic' }).step).toBe('screen-describe')
    const off = store.updateSettings(m.id, { cloudProcessing: false })
    expect(() => authorize({ meeting: off, step: 'screen-describe', location: 'cloud:anthropic' })).toThrow(/cloud processing is off/)
    const text = buildParticipantNotice(on, { organizer: 'Sam', contact: 'x@example.com' })
    expect(text).toContain('Screen capture')
    expect(text).toContain('live assistant')
  })

  it('recognizes JPEGs', () => {
    expect(isJpeg(jpeg('xx'))).toBe(true)
    expect(isJpeg(Buffer.from('GIF89a'))).toBe(false)
  })
})

describe('switch changes during a live session', () => {
  it.each(['screenCapture', 'cloudProcessing'] as const)('discards a delayed result after another connection disables %s', async (setting) => {
    let finish!: (text: string) => void
    const describe = vi.fn(() => new Promise<string>((resolve) => { finish = resolve }))
    await live.close()
    live = new LiveSessions({
      store, stt: new FakeStreamingStt(), pillModel: new FakePillModel(), token: new Secret(TOKEN),
      screen: { name: 'synthetic', location: 'cloud:openai', describe }
    })
    const m = store.createMeeting({ title: 'Screen', clientTag: 'internal', settings: { cloudProcessing: true, screenCapture: true } })
    const { ws } = await session(m.id)
    const other = new Store({ dataDir: dir })
    const push = vi.spyOn(PillEngine.prototype, 'push')
    try {
      ws.send(Buffer.concat([Buffer.from([FRAME_SCREEN]), jpeg('synthetic frame')]))
      await vi.waitFor(() => expect(describe).toHaveBeenCalledOnce())
      other.updateSettings(m.id, { [setting]: false })
      finish('Synthetic slide')
      // The provider resolution and its continuation run before the next socket event.
      ws.send(JSON.stringify({ type: 'stop' }))
      await new Promise((r) => ws.once('close', r))
      expect(other.listScreenDescriptions(m.id)).toEqual([])
      expect(push).not.toHaveBeenCalled()
      const screen = other.listProcessing(m.id).filter((event) => event.step === 'screen-describe')
      expect(screen).toHaveLength(1)
      expect(screen[0]).toMatchObject({ location: 'cloud:openai', detail: 'screen description requested (synthetic), image not kept' })
    } finally {
      push.mockRestore()
      other.close()
    }
  })

  it('holds the writer lock between screen authorization and insert', async () => {
    const m = store.createMeeting({ title: 'Screen', clientTag: 'internal', settings: { cloudProcessing: false, screenCapture: true } })
    const { ws } = await session(m.id)
    const other = new Store({ dataDir: dir })
    other.db.exec('PRAGMA busy_timeout = 0')
    const save = store.saveScreenDescription.bind(store)
    let lockError: unknown
    const insert = vi.spyOn(store, 'saveScreenDescription').mockImplementationOnce((id, at, text) => {
      try { other.updateSettings(id, { screenCapture: false }) } catch (err) { lockError = err }
      save(id, at, text)
    })
    try {
      ws.send(Buffer.concat([Buffer.from([FRAME_SCREEN]), jpeg('Synthetic slide')]))
      await vi.waitFor(() => expect(insert).toHaveBeenCalledOnce())
      expect(lockError).toMatchObject({ errcode: 5 }) // SQLITE_BUSY
      expect(other.listScreenDescriptions(m.id)).toHaveLength(1)
      other.updateSettings(m.id, { screenCapture: false })
      expect(other.listScreenDescriptions(m.id)).toEqual([])
    } finally {
      insert.mockRestore()
      other.close()
      ws.close()
      await new Promise((r) => ws.once('close', r))
    }
  })

  it('turning screen capture off stops descriptions at once', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false, screenCapture: true } })
    const { ws, msgs } = await session(m.id)
    store.updateSettings(m.id, { screenCapture: false })
    ws.send(Buffer.concat([Buffer.from([FRAME_SCREEN]), jpeg('Slide after switch-off')]))
    await settle()
    expect(describer.calls).toBe(0)
    expect(msgs.some((x) => x.type === 'status' && /turned off/.test(x.message ?? ''))).toBe(true)
    ws.close()
    await new Promise((r) => ws.once('close', r))
  })
})

describe('cloud switch turned off during a live session', () => {
  it('ends the session', async () => {
    await live.close()
    live = new LiveSessions({
      store,
      stt: { name: 'c', location: 'cloud:deepgram', open: async () => ({ send: () => undefined, close: async () => undefined }) },
      pillModel: new FakePillModel(),
      token: new Secret(TOKEN),
      policyCheckMs: 50
    })
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: true } })
    const { ws } = await session(m.id)
    const code = new Promise<number>((r) => ws.once('close', (c) => r(c)))
    store.updateSettings(m.id, { cloudProcessing: false })
    expect(await code).toBe(4005)
  })
})
