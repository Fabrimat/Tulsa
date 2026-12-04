import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { BudgetExceededError } from '../src/llm/openai.ts'
import type { PillModel } from '../src/live/pill-model.ts'
import { FRAME_AUDIO } from '../src/live/protocol.ts'
import { LiveSessions } from '../src/live/session.ts'
import { FakeStreamingStt } from '../src/live/streaming-stt.ts'
import { WavWriter } from '../src/live/wav-writer.ts'
import { Store } from '../src/store/store.ts'
import { Secret } from '../src/util/secret.ts'

const TOKEN = 'N'.repeat(32)
let dir: string
let store: Store
let server: Server
let live: LiveSessions
let url: string
const unhandled = vi.fn()

beforeEach(async () => {
  process.on('unhandledRejection', unhandled)
  unhandled.mockClear()
  dir = mkdtempSync(join(tmpdir(), 'tulsa-nocrash-'))
  store = new Store({ dataDir: dir })
  const broke: PillModel = {
    name: 'spent',
    location: 'local',
    decide: async () => {
      throw new BudgetExceededError(5, 5)
    }
  }
  live = new LiveSessions({
    store,
    stt: new FakeStreamingStt([
      { afterBytes: 6400, speaker: 'S1', start: 0, end: 1, text: 'We agreed to ship on Monday.' },
      { afterBytes: 12800, speaker: 'S1', start: 1, end: 2, text: 'We agreed on the budget too.' }
    ]),
    pillModel: broke,
    token: new Secret(TOKEN),
    engine: { minIntervalMs: 0 }
  })
  server = createServer()
  server.on('upgrade', (req, socket, head) => {
    if (!live.handleUpgrade(req, socket, head)) socket.destroy()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`
})
afterEach(async () => {
  process.off('unhandledRejection', unhandled)
  await live.close()
  await new Promise((r) => server.close(r))
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('live sessions never take the process down', () => {
  it('a spent pill budget pauses pills; the transcript is still saved', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const ws = new WebSocket(url)
    const msgs: { type: string; message?: string }[] = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId: m.id }))
    while (!msgs.some((x) => x.type === 'ready')) await new Promise((r) => setTimeout(r, 10))
    ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(12800)]))
    while (!msgs.some((x) => x.type === 'status' && /budget/.test(x.message ?? ''))) await new Promise((r) => setTimeout(r, 10))
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
    expect(unhandled).not.toHaveBeenCalled()
    expect(store.getTranscript(m.id)?.segments).toHaveLength(2)
  })

  it('ends safely before processing another frame for a deleted meeting', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const okModel: PillModel = { name: 'ok', location: 'local', decide: async () => ({ decision: { show: true, kind: 'decision', text: 'Ship on Monday', why: 'w', sources: [] }, latencyMs: 5 }) }
    await live.close()
    live = new LiveSessions({ store, stt: new FakeStreamingStt([{ afterBytes: 6400, speaker: 'S1', start: 0, end: 1, text: 'We agreed to ship on Monday.' }]), pillModel: okModel, token: new Secret(TOKEN), engine: { minIntervalMs: 0 } })
    const ws = new WebSocket(url)
    const msgs: { type: string }[] = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId: m.id }))
    while (!msgs.some((x) => x.type === 'ready')) await new Promise((r) => setTimeout(r, 10))
    store.deleteMeeting(m.id)
    ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(6400)]))
    const code = await new Promise<number>((resolve) => ws.once('close', resolve))
    expect(code).toBe(4005)
    expect(msgs.map((m) => m.type)).toEqual(['ready', 'error'])
    expect(unhandled).not.toHaveBeenCalled()
  })
})

describe('WavWriter write errors', () => {
  it('bounds queued bytes and writes before admitting a frame and drains admitted PCM', async () => {
    const path = join(dir, 'bounded.wav')
    const writer = new WavWriter(path, 16000, 2)
    await writer.open()
    expect(() => writer.write(Buffer.alloc(1024 * 1024 + 1))).toThrow(/queue full/)
    for (let i = 0; i < 256; i++) writer.write(Buffer.alloc(4))
    expect(() => writer.write(Buffer.alloc(4))).toThrow(/queue full/)
    await writer.close()
    expect(readFileSync(path).readUInt32LE(40)).toBe(1024)
  })

  it('records the error, keeps going, and still finalizes the header', async () => {
    const p = join(dir, 'w.wav')
    const w = new WavWriter(p, 16000, 2)
    await w.open()
    w.write(Buffer.alloc(3200))
    await w.close()
    expect(readFileSync(p).readUInt32LE(40)).toBe(3200)
    expect(w.error).toBeNull()
    expect(unhandled).not.toHaveBeenCalled()
  })
})
