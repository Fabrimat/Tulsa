import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { VoiceprintService } from '../src/biometrics/voiceprints.ts'
import { FakeVoiceEmbedder } from '../src/biometrics/voice-embedder.ts'
import { parseWav } from '../src/biometrics/wav.ts'
import { MemoryIndex } from '../src/live/memory-index.ts'
import { FakePillModel } from '../src/live/pill-model.ts'
import { FRAME_AUDIO, AUDIO_BYTES_PER_SEC, type ServerMessage } from '../src/live/protocol.ts'
import { LiveSessions, type LiveOptions } from '../src/live/session.ts'
import { WavWriter } from '../src/live/wav-writer.ts'
import { DeepgramStreaming, FakeStreamingStt, UtteranceBuilder, type LiveUtterance, type StreamingStt } from '../src/live/streaming-stt.ts'
import { authorize } from '../src/privacy/policy.ts'
import { Store } from '../src/store/store.ts'
import { DiskQuota } from '../src/util/limits.ts'
import { Secret } from '../src/util/secret.ts'
import { memoryStore } from './helpers.ts'

const TOKEN = 'L'.repeat(32)

describe('UtteranceBuilder', () => {
  it('joins final results until speech_final and splits the system channel by speaker', () => {
    const out: LiveUtterance[] = []
    const b = new UtteranceBuilder((u) => out.push(u))
    const words = (spk: number, ws: string[], t0: number) => ws.map((w, i) => ({ word: w, punctuated_word: w, start: t0 + i, end: t0 + i + 0.5, speaker: spk }))
    b.results({ type: 'Results', channel_index: [0, 2], is_final: true, channel: { alternatives: [{ transcript: 'hello all', words: words(0, ['hello', 'all'], 0) }] } })
    b.results({ type: 'Results', channel_index: [0, 2], is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'lets start', words: words(0, ['lets', 'start'], 2) }] } })
    b.results({ type: 'Results', channel_index: [1, 2], is_final: true, channel: { alternatives: [{ transcript: 'hi there yes', words: [...words(0, ['hi', 'there'], 5), ...words(1, ['yes'], 7)] }] } })
    b.utteranceEnd([1, 2])
    expect(out).toEqual([
      { speaker: 'M1', start: 0, end: 3.5, text: 'hello all lets start' },
      { speaker: 'S1', start: 5, end: 6.5, text: 'hi there' },
      { speaker: 'S2', start: 7, end: 7.5, text: 'yes' }
    ])
  })

  it('ignores interim results', () => {
    const out: LiveUtterance[] = []
    const b = new UtteranceBuilder((u) => out.push(u))
    b.results({ type: 'Results', channel_index: [0, 2], is_final: false, speech_final: false, channel: { alternatives: [{ transcript: 'hel' }] } })
    b.flushAll()
    expect(out).toEqual([])
  })
})

describe('DeepgramStreaming against a local fake Deepgram', () => {
  it('ends an overloaded provider socket before sending the over-limit frame', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    const received = vi.fn()
    wss.on('connection', (ws) => ws.on('message', received))
    await new Promise((resolve) => wss.once('listening', resolve))
    const port = (wss.address() as AddressInfo).port
    const stt = new DeepgramStreaming({ apiKey: new Secret('synthetic'), baseUrl: `ws://127.0.0.1:${port}` })
    const store = memoryStore()
    try {
      const meeting = store.createMeeting({ title: 'Queue', clientTag: 'internal', settings: { cloudProcessing: true } })
      const session = await stt.open(authorize({ meeting, step: 'stt', location: stt.location }), { onUtterance: vi.fn(), onError: vi.fn() })
      expect(() => session.send(Buffer.alloc(1024 * 1024 + 1))).toThrow(/transport unavailable/)
      await session.close()
      expect(received).not.toHaveBeenCalled()
    } finally {
      wss.close()
      store.close()
    }
  })

  it('sends auth header and live params, streams audio, maps results, closes cleanly', async () => {
    const wss = new WebSocketServer({ port: 0 })
    let headers: Record<string, string | string[] | undefined> = {}
    let url = ''
    let audio = 0
    let closeStream = false
    wss.on('connection', (ws, req) => {
      headers = req.headers
      url = req.url ?? ''
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          audio += (data as Buffer).length
          if (audio >= 3200) {
            ws.send(JSON.stringify({ type: 'Results', channel_index: [1, 2], is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'we agreed', words: [{ word: 'we', punctuated_word: 'We', start: 1, end: 1.2, speaker: 0 }, { word: 'agreed', punctuated_word: 'agreed.', start: 1.2, end: 1.6, speaker: 0 }] }] } }))
          }
        } else if (String(data).includes('CloseStream')) {
          closeStream = true
          ws.close()
        }
      })
    })
    await new Promise((r) => wss.once('listening', r))
    const port = (wss.address() as AddressInfo).port
    const dg = new DeepgramStreaming({ apiKey: new Secret('dg-live-key'), baseUrl: `ws://127.0.0.1:${port}` })
    const s = memoryStore()
    const m = s.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: true } })
    const got: LiveUtterance[] = []
    const session = await dg.open(authorize({ meeting: m, step: 'stt', location: 'cloud:deepgram' }), { onUtterance: (u) => got.push(u), onError: () => undefined })
    session.send(Buffer.alloc(3200))
    await new Promise((r) => setTimeout(r, 100))
    await session.close()
    wss.close()
    expect(headers.authorization).toBe('Token dg-live-key')
    for (const p of ['encoding=linear16', 'sample_rate=16000', 'channels=2', 'multichannel=true', 'diarize_model=latest', 'utterance_end_ms=1000']) expect(url).toContain(p)
    expect(url).not.toContain('diarize=true')
    expect(closeStream).toBe(true)
    expect(got).toEqual([{ speaker: 'S1', start: 1, end: 1.6, text: 'We agreed.' }])
  })
})

describe('LiveSessions over WebSocket', () => {
  let dir: string
  let store: Store
  let server: Server
  let base: string
  let live: LiveSessions

  function start(stt: StreamingStt, extra: Partial<LiveOptions> = {}) {
    live = new LiveSessions({ store, stt, pillModel: new FakePillModel({ latencyMs: 10 }), token: new Secret(TOKEN), ownerName: 'Sam Organizer', helloTimeoutMs: 300, engine: { minIntervalMs: 0 }, ...extra })
    server = createServer((_req, res) => res.writeHead(404).end())
    server.on('upgrade', (req, socket, head) => {
      if (!live.handleUpgrade(req, socket, head)) socket.destroy()
    })
    return new Promise<void>((r) =>
      server.listen(0, '127.0.0.1', () => {
        base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`
        r()
      })
    )
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tulsa-live-'))
    store = new Store({ dataDir: dir })
  })
  afterEach(async () => {
    await live?.close()
    await new Promise((r) => server?.close(r))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Connects, sends hello and collects messages until the socket closes. */
  function client(hello: object | null, opts: WebSocket.ClientOptions = {}) {
    const ws = new WebSocket(base, opts)
    const messages: ServerMessage[] = []
    let closeCode = 0
    const closed = new Promise<void>((r) =>
      ws.on('close', (code) => {
        closeCode = code
        r()
      })
    )
    ws.on('error', () => undefined)
    ws.on('message', (d) => messages.push(JSON.parse(String(d))))
    const opened = new Promise<void>((r, j) => {
      ws.once('open', () => {
        if (hello) ws.send(JSON.stringify(hello))
        r()
      })
      ws.once('unexpected-response', (_q, res) => j(new Error(`HTTP ${res.statusCode}`)))
    })
    return { ws, messages, closed, opened, code: () => closeCode }
  }

  const until = async (cond: () => boolean, ms = 3000) => {
    const t0 = Date.now()
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout')
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  it('pushes STT durations to authorized observers and rejects observer control messages', async () => {
    await start(new FakeStreamingStt([{ afterBytes: 1, speaker: 'S1', start: 0.2, end: 0.95, text: 'Synthetic decision.' }]))
    const m = store.createMeeting({ title: 'Synthetic laptop session', clientTag: 'internal', settings: { cloudProcessing: false } })
    const recorder = client({ type: 'hello', token: TOKEN, meetingId: m.id, layout: 'mic-system' })
    await recorder.opened
    await until(() => recorder.messages.some((x) => x.type === 'ready'))
    const invalid = client({ type: 'observe', token: 'X'.repeat(32), meetingId: m.id })
    await invalid.closed
    expect(invalid.code()).toBe(4003)
    const observer = client({ type: 'observe', token: TOKEN, meetingId: m.id })
    await observer.opened
    await until(() => observer.messages.some((x) => x.type === 'room-state'))
    expect(observer.messages[0]).toMatchObject({ type: 'room-state', meetingId: m.id, layout: 'mic-system' })
    recorder.ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(6400)]))
    await until(() => observer.messages.some((x) => x.type === 'utterance'))
    expect(observer.messages.find((x) => x.type === 'utterance')).toMatchObject({ speaker: 'S1', durationMs: 750 })
    expect(recorder.messages.find((x) => x.type === 'utterance')).toMatchObject({ durationMs: 750 })
    observer.ws.send(JSON.stringify({ type: 'stop' }))
    await observer.closed
    expect(observer.code()).toBe(4001)
    expect(live.isLive(m.id)).toBe(true)
    recorder.ws.send(JSON.stringify({ type: 'stop' }))
    await recorder.closed
  })

  it('signals a persistence failure and releases the session for retry', async () => {
    await start(new FakeStreamingStt([{ afterBytes: 4, speaker: 'S1', start: 0, end: 1, text: 'Synthetic turn.' }]))
    const meeting = store.createMeeting({ title: 'Synthetic retry', clientTag: 'internal', settings: { cloudProcessing: false } })
    const save = vi.spyOn(store, 'saveTranscript').mockImplementationOnce(() => { throw new Error('Synthetic write failure') })
    const recorder = client({ type: 'hello', token: TOKEN, meetingId: meeting.id })
    await until(() => recorder.messages.some((message) => message.type === 'ready'))
    recorder.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
    await until(() => recorder.messages.some((message) => message.type === 'utterance'))
    recorder.ws.send(JSON.stringify({ type: 'stop' }))
    await recorder.closed
    expect(recorder.code()).toBe(1011)
    expect(recorder.messages.at(-1)).toEqual({ type: 'error', message: 'could not finalize the live session' })
    expect(store.getMeeting(meeting.id)?.status).toBe(meeting.status)
    expect(live.isLive(meeting.id)).toBe(false)
    save.mockRestore()
  })

  it('reports WAV finalization failure instead of acknowledging a completed recording', async () => {
    await start(new FakeStreamingStt([{ afterBytes: 4, speaker: 'S1', start: 0, end: 1, text: 'Synthetic turn.' }]))
    const meeting = store.createMeeting({ title: 'Synthetic WAV failure', clientTag: 'internal', settings: { cloudProcessing: false } })
    const close = WavWriter.prototype.close
    const writer = vi.spyOn(WavWriter.prototype, 'close').mockImplementationOnce(async function (this: WavWriter) {
      await close.call(this)
      throw new Error('Synthetic close failure')
    })
    try {
      const recorder = client({ type: 'hello', token: TOKEN, meetingId: meeting.id })
      await until(() => recorder.messages.some((message) => message.type === 'ready'))
      recorder.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
      await until(() => recorder.messages.some((message) => message.type === 'utterance'))
      recorder.ws.send(JSON.stringify({ type: 'stop' }))
      await recorder.closed
      expect(recorder.code()).toBe(1011)
      expect(recorder.messages.at(-1)).toEqual({ type: 'error', message: 'could not finalize the live session' })
      expect(store.getTranscript(meeting.id)).toBeUndefined()
    } finally {
      writer.mockRestore()
    }
  })

  it('disconnects a recorder when the next event exceeds its outbound buffer', async () => {
    await start(new FakeStreamingStt([{ afterBytes: 4, speaker: 'S1', start: 0, end: 1, text: 'a'.repeat(256 * 1024) }]))
    const m = store.createMeeting({ title: 'Backpressure', clientTag: 'internal', settings: { cloudProcessing: false } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await until(() => c.messages.some((x) => x.type === 'ready'))
    c.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
    await c.closed
    expect(c.code()).toBe(1006)
    expect(c.messages.map((msg) => msg.type)).toEqual(['ready'])
  })

  it('saves final provider utterances emitted by close before sending ended', async () => {
    await start({
      name: 'synthetic', location: 'local',
      async open(_auth, handlers) {
        return {
          send() {},
          async close() {
            await Promise.resolve()
            handlers.onUtterance({ speaker: 'S1', start: 0, end: 1, text: 'Final synthetic utterance.' })
          }
        }
      }
    })
    const m = store.createMeeting({ title: 'Drain', clientTag: 'internal', settings: { cloudProcessing: false } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await until(() => c.messages.some((x) => x.type === 'ready'))
    c.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
    c.ws.send(JSON.stringify({ type: 'stop' }))
    await c.closed
    expect(c.messages.slice(-2).map((x) => x.type)).toEqual(['utterance', 'ended'])
    expect(store.getTranscript(m.id)?.segments[0]?.text).toBe('Final synthetic utterance.')
  })

  it('refuses the provider open after a switch change during session setup', async () => {
    const m = store.createMeeting({ title: 'Startup', clientTag: 'internal', settings: { cloudProcessing: true } })
    const open = vi.fn(new FakeStreamingStt().open)
    await start({ name: 'synthetic', location: 'cloud:deepgram', open }, { memoryRoot: dir })
    const load = vi.spyOn(MemoryIndex, 'load').mockImplementationOnce(async () => {
      store.updateSettings(m.id, { cloudProcessing: false })
      return MemoryIndex.empty()
    })
    try {
      const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
      await c.closed
      expect(c.code()).toBe(4005)
      expect(open).not.toHaveBeenCalled()
    } finally { load.mockRestore() }
  })

  it('blocks the next audio frame and skips provider flush immediately after revocation', async () => {
    const send = vi.fn()
    const close = vi.fn(async () => undefined)
    await start({
      name: 'synthetic', location: 'cloud:deepgram',
      async open() { return { send, close } }
    }, { policyCheckMs: 60_000 })
    const m = store.createMeeting({ title: 'Revoke', clientTag: 'internal', settings: { cloudProcessing: true } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await until(() => c.messages.some((x) => x.type === 'ready'))
    store.updateSettings(m.id, { cloudProcessing: false })
    c.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
    await c.closed
    expect(send).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledWith(false)
    expect(c.code()).toBe(4005)
  })

  it('aborts queued cloud audio while a biometric job is still blocked', async () => {
    let release = () => {}
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const voiceprints = new VoiceprintService({ store, embedder: new FakeVoiceEmbedder() })
    const match = vi.spyOn(voiceprints, 'matchLive').mockImplementation(async () => {
      await blocked
      return { tried: [], matches: [] }
    })
    let revoked = false
    const delivered = vi.fn()
    const close = vi.fn(async (flush = true) => { revoked = !flush })
    await start({
      name: 'synthetic', location: 'cloud:openai',
      async open(_auth, handlers) {
        return {
          send() {
            handlers.onUtterance({ speaker: 'S1', start: 0, end: 1, text: 'Synthetic turn.' })
            void blocked.then(() => { if (!revoked) delivered() })
          },
          close
        }
      }
    }, { voiceprints, identifyEveryMs: 10, policyCheckMs: 60_000 })
    const m = store.createMeeting({ title: 'Revoke', clientTag: 'internal', settings: { cloudProcessing: true, voiceprints: true } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    try {
      await until(() => c.messages.some((x) => x.type === 'ready'))
      c.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
      await until(() => match.mock.calls.length > 0)
      store.updateSettings(m.id, { cloudProcessing: false })
      c.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
      await until(() => revoked, 1000)
      expect(live.isLive(m.id)).toBe(true)
    } finally { release() }
    await c.closed
    expect(close).toHaveBeenCalledExactlyOnceWith(false)
    expect(delivered).not.toHaveBeenCalled()
  })

  it('checks a coalesced pill trigger when it reaches the model', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const decide = vi.fn(async () => {
      await gate
      return { decision: { show: false }, latencyMs: 0 }
    })
    const stt = new FakeStreamingStt([1, 2].map((n) => ({
      afterBytes: n, speaker: 'S1', start: n, end: n + 1, text: 'We agreed to test this.'
    })))
    await start(stt, { pillModel: { name: 'synthetic', location: 'cloud:openai', decide }, policyCheckMs: 60_000 })
    const m = store.createMeeting({ title: 'Queue', clientTag: 'internal', settings: { cloudProcessing: true } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await until(() => c.messages.some((x) => x.type === 'ready'))
    c.ws.send(Buffer.from([FRAME_AUDIO, 0, 0, 0, 0]))
    await until(() => decide.mock.calls.length === 1)
    store.updateSettings(m.id, { cloudProcessing: false })
    release()
    await c.closed
    expect(c.code()).toBe(4005)
    expect(decide).toHaveBeenCalledTimes(1)
  })

  it('streams audio, shows pills, and ends as a Mode A meeting (WAV + transcript)', async () => {
    const chunk = 6400 // 0.1 s of stereo 16 kHz PCM
    await start(
      new FakeStreamingStt([
        { afterBytes: chunk * 2, speaker: 'M1', start: 0, end: 1, text: 'Good morning, quick sync.' },
        { afterBytes: chunk * 4, speaker: 'S1', start: 1, end: 3, text: 'We agreed to freeze on Friday.' }
      ])
    )
    const m = store.createMeeting({ title: 'Live sync', clientTag: 'internal', settings: { cloudProcessing: false } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await c.opened
    await until(() => c.messages.some((x) => x.type === 'ready'))
    for (let i = 0; i < 5; i++) c.ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(chunk, i)]))
    await until(() => c.messages.some((x) => x.type === 'pill'))
    const pill = c.messages.find((x) => x.type === 'pill') as Extract<ServerMessage, { type: 'pill' }>
    expect(pill.pill.kind).toBe('decision')
    c.ws.send(JSON.stringify({ type: 'feedback', pillId: pill.pill.id, useful: true }))
    c.ws.send(JSON.stringify({ type: 'stop' }))
    await c.closed
    expect(c.messages.find((x) => x.type === 'ended')).toMatchObject({ segments: 2, pills: 1 })

    const t = store.getTranscript(m.id)
    expect(t?.layout).toBe('mic-system')
    expect(t?.speakerNames).toEqual({ M1: 'Sam Organizer' })
    expect(store.getMeeting(m.id)?.status).toBe('transcribed')
    const wavFile = readdirSync(join(dir, 'media', m.id)).find((f) => f.endsWith('.wav'))!
    const wav = parseWav(readFileSync(join(dir, 'media', m.id, wavFile)))
    expect(wav.channels).toHaveLength(2)
    expect(wav.channels[0]!.length).toBe((chunk * 5) / 4)
    expect(store.listLivePills(m.id)).toMatchObject([{ kind: 'decision', useful: true }])
    expect(store.listProcessing(m.id).map((e) => e.step)).toEqual(['stt', 'live-pills'])
  })

  it('refuses browsers, bad tokens, missing hello and a second session', async () => {
    await start(new FakeStreamingStt())
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const browser = client(null, { headers: { origin: 'https://evil.example' } })
    await expect(browser.opened).rejects.toThrow(/403/)

    const bad = client({ type: 'hello', token: 'x'.repeat(32), meetingId: m.id })
    await bad.closed
    expect(bad.code()).toBe(4003)

    const silent = client(null)
    await silent.closed
    expect(silent.code()).toBe(4001)

    const first = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await until(() => first.messages.some((x) => x.type === 'ready'))
    const second = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await second.closed
    expect(second.code()).toBe(4009)
    first.ws.close()
    await first.closed
  })

  it('admits only allowlisted browser origins', async () => {
    await start(new FakeStreamingStt(), { allowedOrigins: ['https://tulsa-host.example-tailnet.ts.net'] })
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    for (const origin of ['https://evil.example', 'null', 'https://tulsa-host.example-tailnet.ts.net:443', 'http://tulsa-host.example-tailnet.ts.net']) {
      await expect(client(null, { headers: { origin } }).opened, origin).rejects.toThrow(/403/)
    }
    const browser = client({ type: 'hello', token: TOKEN, meetingId: m.id }, { headers: { origin: 'https://tulsa-host.example-tailnet.ts.net' } })
    await until(() => browser.messages.some((x) => x.type === 'ready'))
    const native = client({ type: 'observe', token: TOKEN, meetingId: m.id })
    await native.opened
  })

  it('throttles repeated wrong hellos from one address (F16)', async () => {
    const { AuthThrottle } = await import('../src/util/throttle.ts')
    await start(new FakeStreamingStt(), { throttle: new AuthThrottle({ maxFailures: 2 }) })
    const m = store.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    for (let i = 0; i < 2; i++) {
      const bad = client({ type: 'hello', token: 'w'.repeat(32), meetingId: m.id })
      await bad.closed
      expect(bad.code()).toBe(4003)
    }
    const blocked = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await expect(blocked.opened).rejects.toThrow(/429/)
  })

  it('a socket opened before the block cannot keep guessing, and pending sockets per address are capped (F16)', async () => {
    const { AuthThrottle } = await import('../src/util/throttle.ts')
    await start(new FakeStreamingStt(), { throttle: new AuthThrottle({ maxFailures: 1 }), helloTimeoutMs: 2000 })
    const m = store.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    // Opened while the address is still fine, hello sent later.
    const early = client(null)
    await early.opened
    const bad = client({ type: 'hello', token: 'w'.repeat(32), meetingId: m.id })
    await bad.closed
    early.ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId: m.id }))
    await early.closed
    expect(early.code()).toBe(4029)
    await live.close()
    await new Promise((r) => server.close(r))
    // Cap: the 11th silent socket from one address is refused.
    await start(new FakeStreamingStt(), { helloTimeoutMs: 2000 })
    const silent = Array.from({ length: 10 }, () => client(null))
    await Promise.all(silent.map((c) => c.opened))
    await expect(client(null).opened).rejects.toThrow(/429/)
    for (const c of silent) c.ws.close()
    await Promise.all(silent.map((c) => c.closed))
  })

  it('refuses sessions over the limit or the disk quota (both off by default)', async () => {
    await start(new FakeStreamingStt(), { maxSessions: 1, quota: new DiskQuota({ mediaDir: store.mediaDir, totalBytes: 10 }) })
    const a = store.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    const b = store.createMeeting({ title: 'b', clientTag: 'internal', settings: { cloudProcessing: false } })
    const first = client({ type: 'hello', token: TOKEN, meetingId: a.id })
    await until(() => first.messages.some((x) => x.type === 'ready'))
    const second = client({ type: 'hello', token: TOKEN, meetingId: b.id })
    await second.closed
    expect(second.code()).toBe(4029)
    expect(second.messages).toContainEqual({ type: 'error', message: 'too many live sessions (limit 1)' })
    first.ws.close()
    await first.closed
    await until(() => !live.isLive(a.id))
    // The quota is used up: no new session.
    mkdirSync(join(store.mediaDir, b.id), { recursive: true })
    writeFileSync(join(store.mediaDir, b.id, 'old.wav'), Buffer.alloc(20))
    const third = client({ type: 'hello', token: TOKEN, meetingId: b.id })
    await third.closed
    expect(third.messages).toContainEqual({ type: 'error', message: 'disk quota for meeting media is used up' })
  })

  it('refuses a cloud speech-to-text when the meeting has cloud processing off', async () => {
    const cloud: StreamingStt = { name: 'c', location: 'cloud:deepgram', open: async () => ({ send: () => undefined, close: async () => undefined }) }
    await start(cloud)
    const m = store.createMeeting({ title: 'x', clientTag: 'acme', settings: { cloudProcessing: false } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await c.closed
    expect(c.code()).toBe(4005)
    expect(c.messages.find((x) => x.type === 'error')).toMatchObject({ message: expect.stringContaining('cloud processing is off') })
    expect(store.listProcessing(m.id)).toEqual([])
  })

  it('closes when audio outruns real time', async () => {
    await start(new FakeStreamingStt())
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const c = client({ type: 'hello', token: TOKEN, meetingId: m.id })
    await until(() => c.messages.some((x) => x.type === 'ready'))
    const frame = Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(60_000)])
    for (let i = 0; i < Math.ceil((12 * AUDIO_BYTES_PER_SEC) / 60_000); i++) c.ws.send(frame)
    await c.closed
    expect(c.code()).toBe(4029)
  })
})


describe('LiveSessions robustness', () => {
  it('a client that disconnects during start leaves nothing running and nothing recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tulsa-live-race-'))
    const store = new Store({ dataDir: dir })
    let closedStt = 0
    let release!: () => void
    const slow: StreamingStt = {
      name: 'slow',
      location: 'local',
      open: async () => {
        await new Promise<void>((r) => (release = r))
        return { send: () => undefined, close: async () => void closedStt++ }
      }
    }
    const live = new LiveSessions({ store, stt: slow, pillModel: new FakePillModel(), token: new Secret(TOKEN) })
    const server = createServer()
    server.on('upgrade', (req, socket, head) => {
      if (!live.handleUpgrade(req, socket, head)) socket.destroy()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`)
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId: m.id }))
    await new Promise((r) => setTimeout(r, 50))
    ws.terminate()
    await new Promise((r) => setTimeout(r, 50))
    release()
    await new Promise((r) => setTimeout(r, 100))
    expect(closedStt).toBe(1)
    expect(live.activeMeetings).toEqual([])
    expect(store.listProcessing(m.id)).toEqual([])
    await live.close()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('a malformed frame does not crash the server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tulsa-live-bad-'))
    const store = new Store({ dataDir: dir })
    const live = new LiveSessions({ store, stt: new FakeStreamingStt(), pillModel: new FakePillModel(), token: new Secret(TOKEN) })
    const server = createServer()
    server.on('upgrade', (req, socket, head) => {
      if (!live.handleUpgrade(req, socket, head)) socket.destroy()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    const { connect } = await import('node:net')
    const sock = connect(port, '127.0.0.1')
    await new Promise((r) => sock.once('connect', r))
    sock.write('GET /live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
    await new Promise((r) => setTimeout(r, 50))
    sock.write(Buffer.from([0x8f, 0x80, 0, 0, 0, 0])) // invalid opcode, masked
    await new Promise((r) => setTimeout(r, 100))
    sock.destroy()
    // Still serving: a fresh client gets refused for a bad token, not a dead server.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`)
    ws.on('error', () => undefined)
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: 'y'.repeat(32), meetingId: '00000000-0000-4000-8000-000000000000' }))
    const code = await new Promise<number>((r) => ws.once('close', (c) => r(c)))
    expect(code).toBe(4003)
    await live.close()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('LiveSessions continuity', () => {
  let dir: string
  let store: Store
  let server: Server
  let live: LiveSessions
  let url: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tulsa-live-cont-'))
    store = new Store({ dataDir: dir })
    live = new LiveSessions({
      store,
      stt: new FakeStreamingStt([{ afterBytes: 6400, speaker: 'S1', start: 0, end: 1, text: 'Something said.' }]),
      pillModel: new FakePillModel(),
      token: new Secret(TOKEN)
    })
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

  async function run(meetingId: string, audioBytes: number) {
    const ws = new WebSocket(url)
    const msgs: ServerMessage[] = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId }))
    const t0 = Date.now()
    while (!msgs.some((m) => m.type === 'ready' || m.type === 'error') && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10))
    if (msgs.some((m) => m.type === 'ready')) {
      if (audioBytes) ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(audioBytes, 3)]))
      await new Promise((r) => setTimeout(r, 50))
      ws.send(JSON.stringify({ type: 'stop' }))
    }
    return { msgs, code: await closed }
  }

  it('a reconnect continues the same WAV and transcript instead of replacing them', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    await run(m.id, 32000) // 0.5 s
    await run(m.id, 32000) // 0.5 s more
    const t = store.getTranscript(m.id)!
    expect(t.audioFile).toBe('live.wav')
    expect(t.segments).toHaveLength(2)
    expect(t.segments[1]!.start).toBeCloseTo(0.5, 2) // offset by the first session's audio
    const wav = parseWav(readFileSync(join(dir, 'media', m.id, 'live.wav')))
    expect(wav.channels[0]!.length).toBe(16000) // 1 s in one file
  })

  it('leaves no empty WAV behind and refuses meetings already transcribed from an upload', async () => {
    const silent = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    await run(silent.id, 0)
    expect(readdirSync(join(dir, 'media', silent.id))).toEqual([])
    const uploaded = store.createMeeting({ title: 'y', clientTag: 'internal', settings: { cloudProcessing: false } })
    store.saveTranscript({ meetingId: uploaded.id, segments: [], speakerNames: {}, producedBy: 'import:vtt', createdAt: 'now' })
    const r = await run(uploaded.id, 0)
    expect(r.code).toBe(4005)
    expect(r.msgs.find((x) => x.type === 'error')).toMatchObject({ message: expect.stringContaining('use a new meeting') })
  })
})

describe('DeepgramStreaming language', () => {
  it('sends the configured language (streaming has no detection)', () => {
    expect(new DeepgramStreaming({ apiKey: new Secret('k'), language: 'multi' }).url()).toContain('language=multi')
    expect(new DeepgramStreaming({ apiKey: new Secret('k'), language: 'it' }).url()).toContain('language=it')
  })
})

describe('LiveSessions end and status', () => {
  let dir: string
  let store: Store
  let server: Server
  let live: LiveSessions
  let url: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tulsa-live-end-'))
    store = new Store({ dataDir: dir })
    live = new LiveSessions({ store, stt: new FakeStreamingStt([{ afterBytes: 6400, speaker: 'S1', start: 0, end: 1, text: 'Hello.' }]), pillModel: new FakePillModel(), token: new Secret(TOKEN) })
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

  async function session(meetingId: string, audio: number) {
    const ws = new WebSocket(url)
    const msgs: ServerMessage[] = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId }))
    while (!msgs.some((m) => m.type === 'ready')) await new Promise((r) => setTimeout(r, 10))
    if (audio) ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(audio)]))
    return { ws, msgs }
  }

  it('a reconnect that adds no speech keeps the meeting status', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const a = await session(m.id, 6400)
    a.ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => a.ws.once('close', r))
    store.setMeetingStatus(m.id, 'reported')
    const b = await session(m.id, 0)
    expect(store.getMeeting(m.id)?.status).toBe('ingesting')
    b.ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => b.ws.once('close', r))
    expect(store.getMeeting(m.id)?.status).toBe('reported')
  })

  it('stop then close finalize once: an immediate reconnect sees the saved transcript', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const a = await session(m.id, 6400)
    await new Promise((r) => setTimeout(r, 30))
    a.ws.send(JSON.stringify({ type: 'stop' }))
    a.ws.close()
    await new Promise((r) => a.ws.once('close', r))
    await new Promise((r) => setTimeout(r, 30))
    expect(live.isLive(m.id)).toBe(false)
    expect(store.getTranscript(m.id)?.segments).toHaveLength(1)
  })
})
