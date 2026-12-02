import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LiveCapture, LiveConnection, liveUrl, type LiveServerMessage } from '../plugin/src/live-client.ts'
import { buildLiveFfmpegArgs, defaultDevices } from '../plugin/src/recorder.ts'
import { FakePillModel } from '../src/live/pill-model.ts'
import { LiveSessions } from '../src/live/session.ts'
import { FakeStreamingStt } from '../src/live/streaming-stt.ts'
import { Store } from '../src/store/store.ts'
import { Secret } from '../src/util/secret.ts'

const TOKEN = 'P'.repeat(32)
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-ffmpeg-pcm.mjs')

let dir: string
let store: Store
let server: Server
let live: LiveSessions
let url: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-plugin-live-'))
  store = new Store({ dataDir: dir })
  live = new LiveSessions({
    store,
    stt: new FakeStreamingStt([{ afterBytes: 6400 * 5, speaker: 'S1', start: 0, end: 2, text: 'We agreed to ship the beta on Monday.' }]),
    pillModel: new FakePillModel({ latencyMs: 10 }),
    token: new Secret(TOKEN),
    engine: { minIntervalMs: 0 }
  })
  server = createServer()
  server.on('upgrade', (req, socket, head) => {
    if (!live.handleUpgrade(req, socket, head)) socket.destroy()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  await live.close()
  await new Promise((r) => server.close(r))
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('plugin live client against the real /live server', () => {
  it('derives the WebSocket URL without leaking anything into it', () => {
    expect(liveUrl('https://tulsa.example:8787/?x=1')).toBe('wss://tulsa.example:8787/live')
    expect(liveUrl('http://tulsa:8787')).toBe('ws://tulsa:8787/live')
    expect(() => liveUrl('file:///etc')).toThrow()
  })

  it('captures with ffmpeg, streams PCM, receives a pill and ends as a transcript', async () => {
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false } })
    const messages: LiveServerMessage[] = []
    let closed = false
    const conn = await LiveConnection.connect({
      url,
      token: TOKEN,
      meetingId: m.id,
      handlers: { onMessage: (x) => messages.push(x), onClose: () => (closed = true) }
    })
    let seenArgs: string[] = []
    const capture = new LiveCapture((_cmd, args) => {
      seenArgs = args
      return spawn(process.execPath, [FAKE], { stdio: ['pipe', 'pipe', 'pipe'] })
    })
    await capture.start({ ffmpeg: 'ffmpeg', args: buildLiveFfmpegArgs('win32', defaultDevices('win32')), connection: conn })
    expect(seenArgs.slice(-5)).toEqual(['-f', 's16le', '-flush_packets', '1', 'pipe:1'])
    const t0 = Date.now()
    while (!messages.some((x) => x.type === 'pill') && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20))
    const pill = messages.find((x) => x.type === 'pill') as Extract<LiveServerMessage, { type: 'pill' }>
    expect(pill.pill.kind).toBe('decision')
    conn.send({ type: 'dismiss', pillId: pill.pill.id })
    await capture.stop()
    await conn.stop()
    expect(closed).toBe(true)
    expect(messages.find((x) => x.type === 'ended')).toMatchObject({ segments: 1, pills: 1 })
    expect(store.getTranscript(m.id)?.layout).toBe('mic-system')
    expect(store.listLivePills(m.id)[0]?.dismissed).toBe(true)
  })

  it('reports a wrong token clearly', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    await expect(
      LiveConnection.connect({ url, token: 'w'.repeat(32), meetingId: m.id, handlers: { onMessage: () => undefined, onClose: () => undefined } })
    ).rejects.toThrow(/unauthorized/)
  })

  it('builds live ffmpeg args that write raw PCM to stdout', () => {
    const args = buildLiveFfmpegArgs('linux', defaultDevices('linux'))
    expect(args.at(-1)).toBe('pipe:1')
    expect(args).not.toContain('-y')
  })
})
