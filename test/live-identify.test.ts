import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { toBytes } from '../src/biometrics/embedding.ts'
import type { FaceAnalyzer } from '../src/biometrics/face-analyzer.ts'
import { FaceService } from '../src/biometrics/faces.ts'
import { FakeVoiceEmbedder } from '../src/biometrics/voice-embedder.ts'
import { VoiceprintService } from '../src/biometrics/voiceprints.ts'
import { FakePillModel } from '../src/live/pill-model.ts'
import { FRAME_AUDIO, FRAME_FACE } from '../src/live/protocol.ts'
import { LiveSessions } from '../src/live/session.ts'
import { FakeStreamingStt } from '../src/live/streaming-stt.ts'
import { requireStep } from '../src/privacy/policy.ts'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'
import { Store } from '../src/store/store.ts'
import { Secret } from '../src/util/secret.ts'

const TOKEN = 'I'.repeat(32)
const RATE = 16000

/** Interleaved stereo PCM: silence on the mic, a synthetic "voice" tone on the system channel. */
function stereoTone(freq: number, seconds: number): Buffer {
  const frames = seconds * RATE
  const b = Buffer.alloc(frames * 4)
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * freq * i) / RATE)), i * 4 + 2)
  return b
}

let dir: string
let store: Store
let server: Server
let live: LiveSessions
let url: string
const embedder = new FakeVoiceEmbedder()
let faceCalls = 0
let faceDirs: string[] = []
const ADA_FACE = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0])
const faceStub: FaceAnalyzer = {
  model: 'stub-face@1',
  analyze: async (auth, input) => {
    requireStep(auth, 'face-track')
    faceCalls++
    faceDirs.push(input.path)
    // Like the real analyzer, times come from the frame names (frame-<ms>.jpg).
    const ms = readdirSync(input.path).map((f) => Number(/^frame-(\d+)\.jpg$/.exec(f)?.[1])).filter((n) => Number.isFinite(n))
    if (ms.length === 0) return []
    const start = Math.min(...ms) / 1000
    return [{ track: 'F1', start, end: start + 5, embedding: ADA_FACE }]
  }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-live-id-'))
  store = new Store({ dataDir: dir, cipher: new TemplateCipher(randomBytes(32)) })
  faceCalls = 0
  faceDirs = []
  live = new LiveSessions({
    store,
    stt: new FakeStreamingStt([{ afterBytes: 64000 * 5, speaker: 'S1', start: 0, end: 5, text: 'Remote person talking for a while.' }]),
    pillModel: new FakePillModel(),
    voiceprints: new VoiceprintService({ store, embedder, threshold: 0.9 }),
    faces: new FaceService({ store, analyzer: faceStub, threshold: 0.9 }),
    identifyEveryMs: 100,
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

async function connect(meetingId: string) {
  const ws = new WebSocket(url)
  const msgs: { type: string; names?: Record<string, string>; onCamera?: string[] }[] = []
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
  await new Promise((r) => ws.once('open', r))
  ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId }))
  await until(() => msgs.some((m) => m.type === 'ready'))
  return { ws, msgs }
}

async function until(cond: () => boolean, ms = 3000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

function sendAudio(ws: WebSocket, pcm: Buffer) {
  for (let i = 0; i < pcm.length; i += 32000) ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), pcm.subarray(i, i + 32000)]))
}

describe('live identification', () => {
  it('names a speaker by voice during the session (notified people only)', async () => {
    const ada = store.createPerson('Ada Example')
    // Ada's voice template, as if enrolled earlier: the embedding of her synthetic 800 Hz tone.
    const tone = new Float32Array(5 * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 800 * i) / RATE))
    store.saveTemplate({ personId: ada.id, kind: 'voiceprint', model: embedder.model, data: toBytes(await embedder.embed(tone, RATE)) })

    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    store.recordNotified(m.id, ada.id, 'email')
    const { ws, msgs } = await connect(m.id)
    sendAudio(ws, stereoTone(800, 5))
    await until(() => msgs.some((x) => x.type === 'names' && x.names?.S1 === 'Ada Example'))
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
    expect(store.getTranscript(m.id)?.speakerNames.S1).toBe('Ada Example')
    expect(store.listProcessing(m.id).map((e) => e.step)).toContain('voiceprint-match')
  })

  it('does not name anyone who is not notified', async () => {
    const ada = store.createPerson('Ada Example')
    const tone = new Float32Array(5 * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 800 * i) / RATE))
    store.saveTemplate({ personId: ada.id, kind: 'voiceprint', model: embedder.model, data: toBytes(await embedder.embed(tone, RATE)) })
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    const bob = store.createPerson('Bob Example')
    store.recordNotified(m.id, bob.id, 'email')
    const { ws, msgs } = await connect(m.id)
    sendAudio(ws, stereoTone(800, 5))
    await new Promise((r) => setTimeout(r, 500))
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
    expect(msgs.some((x) => x.type === 'names')).toBe(false)
    expect(store.getTranscript(m.id)?.speakerNames.S1).toBeUndefined()
  })

  it('sees an eligible person on camera from face frames, then deletes the frames', async () => {
    const ada = store.createPerson('Ada Example')
    store.saveTemplate({ personId: ada.id, kind: 'face', model: faceStub.model, data: toBytes(ADA_FACE) })
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking: true } })
    store.recordNotified(m.id, ada.id, 'email')
    const { ws, msgs } = await connect(m.id)
    ws.send(Buffer.concat([Buffer.from([FRAME_FACE, 0xff, 0xd8, 0xff]), Buffer.from('frame')]))
    await until(() => msgs.some((x) => x.type === 'names' && (x.onCamera ?? []).includes('Ada Example')))
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
    expect(store.listFaceAppearances(m.id)).toHaveLength(1)
    expect(faceDirs.every((d) => !existsSync(d))).toBe(true)
    expect(readdirSync(join(dir, 'media', m.id)).filter((f) => f.startsWith('live-frames') || f.startsWith('live-batch'))).toEqual([])
  })

  it('serializes the live face batch with a switch-off on another connection', async () => {
    const ada = store.createPerson('Ada Example')
    store.saveTemplate({ personId: ada.id, kind: 'face', model: faceStub.model, data: toBytes(ADA_FACE) })
    const m = store.createMeeting({ title: 'Face', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking: true } })
    store.recordNotified(m.id, ada.id, 'email')
    const { ws, msgs } = await connect(m.id)
    const other = new Store({ dataDir: dir })
    other.db.exec('PRAGMA busy_timeout = 0')
    // Attempt the switch-off after eligibility was computed, immediately before the INSERT.
    let lockError: unknown
    const add = store.addFaceAppearances.bind(store)
    const insert = vi.spyOn(store, 'addFaceAppearances').mockImplementationOnce((id, rows) => {
      try { other.updateSettings(id, { faceTracking: false }) } catch (err) { lockError = err }
      add(id, rows)
    })
    try {
      ws.send(Buffer.concat([Buffer.from([FRAME_FACE, 0xff, 0xd8, 0xff]), Buffer.from('frame')]))
      await until(() => msgs.some((x) => x.onCamera?.includes('Ada Example')))
      expect(insert).toHaveBeenCalledOnce()
      expect(lockError).toMatchObject({ errcode: 5 }) // SQLITE_BUSY
      expect(other.listFaceAppearances(m.id)).toHaveLength(1)
      other.updateSettings(m.id, { faceTracking: false })
      expect(other.listFaceAppearances(m.id)).toEqual([])
    } finally {
      insert.mockRestore()
      other.close()
      ws.close()
      await new Promise((r) => ws.once('close', r))
    }
  })

  it('ignores face frames when face tracking is off', async () => {
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false } })
    const { ws } = await connect(m.id)
    ws.send(Buffer.concat([Buffer.from([FRAME_FACE, 0xff, 0xd8, 0xff]), Buffer.from('frame')]))
    await new Promise((r) => setTimeout(r, 300))
    ws.close()
    await new Promise((r) => ws.once('close', r))
    expect(faceCalls).toBe(0)
  })
})

describe('live identification follows privacy changes', () => {
  it('holds the writer lock from the reconnect transcript read through finalization', async () => {
    const ada = store.createPerson('Ada Example')
    const m = store.createMeeting({ title: 'Reconnect', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    store.recordNotified(m.id, ada.id, 'email')
    store.saveTranscript({
      meetingId: m.id, segments: [{ speaker: 'S2', start: 0, end: 1, text: 'Earlier turn.' }],
      speakerNames: { S2: ada.displayName }, voiceMatches: { S2: ada.id }, audioFile: 'live.wav', producedBy: 'stt:fake', createdAt: 'now'
    })
    const { ws, msgs } = await connect(m.id)
    sendAudio(ws, stereoTone(800, 5))
    await until(() => msgs.some((x) => x.type === 'utterance'))
    const other = new Store({ dataDir: dir })
    other.db.exec('PRAGMA busy_timeout = 0')
    const withdraw = () => other.recordConsent(m.id, ada.id, 'withdrawn')
    let lockError: unknown
    const read = store.getTranscript.bind(store)
    const transcript = vi.spyOn(store, 'getTranscript').mockImplementationOnce((id) => {
      const current = read(id)
      try { withdraw() } catch (err) { lockError = err }
      return current
    })
    try {
      ws.send(JSON.stringify({ type: 'stop' }))
      await new Promise((r) => ws.once('close', r))
      expect(transcript).toHaveBeenCalled()
      expect(lockError).toMatchObject({ errcode: 5 })
      expect(other.getTranscript(m.id)?.speakerNames.S2).toBe(ada.displayName)
      withdraw()
      const saved = other.getTranscript(m.id)
      expect(saved?.segments).toHaveLength(2)
      expect(saved?.speakerNames.S2).toBeUndefined()
      expect(saved?.voiceMatches?.S2).toBeUndefined()
    } finally {
      transcript.mockRestore()
      other.close()
    }
  })

  it('an opt-out during the session removes the voice name from the saved transcript', async () => {
    const ada = store.createPerson('Ada Example')
    const tone = new Float32Array(5 * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 800 * i) / RATE))
    store.saveTemplate({ personId: ada.id, kind: 'voiceprint', model: embedder.model, data: toBytes(await embedder.embed(tone, RATE)) })
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    store.recordNotified(m.id, ada.id, 'email')
    const { ws, msgs } = await connect(m.id)
    sendAudio(ws, stereoTone(800, 5))
    await until(() => msgs.some((x) => x.type === 'names' && x.names?.S1 === 'Ada Example'))
    store.recordConsent(m.id, ada.id, 'withdrawn')
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
    expect(store.getTranscript(m.id)?.speakerNames.S1).toBeUndefined()
  })
})

describe('face frames follow the switch', () => {
  it('turning face tracking off deletes pending frames and stops keeping new ones', async () => {
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking: true } })
    const ada = store.createPerson('Ada Example')
    store.recordNotified(m.id, ada.id, 'email')
    await live.close()
    live = new LiveSessions({ store, stt: new FakeStreamingStt(), pillModel: new FakePillModel(), faces: new FaceService({ store, analyzer: faceStub }), identifyEveryMs: 60_000, token: new Secret(TOKEN) })
    const { ws } = await connect(m.id)
    ws.send(Buffer.concat([Buffer.from([FRAME_FACE, 0xff, 0xd8, 0xff]), Buffer.from('frame')]))
    await new Promise((r) => setTimeout(r, 100))
    const framesDir = () => readdirSync(join(dir, 'media', m.id)).filter((f) => f.startsWith('live-frames'))
    expect(framesDir()).toHaveLength(1)
    store.updateSettings(m.id, { faceTracking: false })
    ws.send(Buffer.concat([Buffer.from([FRAME_FACE, 0xff, 0xd8, 0xff]), Buffer.from('frame2')]))
    await new Promise((r) => setTimeout(r, 100))
    expect(framesDir()).toEqual([])
    ws.close()
    await new Promise((r) => ws.once('close', r))
    expect(faceCalls).toBe(0)
  })
})

describe('live time base after a reconnect', () => {
  it('face appearances are on the meeting time base, with track labels unique per batch', async () => {
    const ada = store.createPerson('Ada Example')
    store.saveTemplate({ personId: ada.id, kind: 'face', model: faceStub.model, data: toBytes(ADA_FACE) })
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking: true } })
    store.recordNotified(m.id, ada.id, 'email')
    // First session: 5 s of audio, then a dropped connection.
    const first = await connect(m.id)
    sendAudio(first.ws, stereoTone(800, 5))
    first.ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => first.ws.once('close', r))
    expect(store.getTranscript(m.id)?.audioFile).toBe('live.wav')
    // Reconnect: a face frame right away is 5 s into the meeting, not 0 s.
    const second = await connect(m.id)
    second.ws.send(Buffer.concat([Buffer.from([FRAME_FACE, 0xff, 0xd8, 0xff]), Buffer.from('frame')]))
    await until(() => second.msgs.some((x) => x.type === 'names' && (x.onCamera ?? []).includes('Ada Example')))
    second.ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => second.ws.once('close', r))
    const [a] = store.listFaceAppearances(m.id)
    expect(a?.start).toBeGreaterThanOrEqual(5)
    expect(a?.start).toBeLessThan(7)
    expect(a?.track).toMatch(/^F1@\d+s$/)
  })
})

describe('voice retries', () => {
  it('a label with too little speech is not given up on', async () => {
    const ada = store.createPerson('Ada Example')
    const tone = new Float32Array(5 * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 800 * i) / RATE))
    store.saveTemplate({ personId: ada.id, kind: 'voiceprint', model: embedder.model, data: toBytes(await embedder.embed(tone, RATE)) })
    const m = store.createMeeting({ title: 'Live', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    store.recordNotified(m.id, ada.id, 'email')
    await live.close()
    live = new LiveSessions({
      store,
      stt: new FakeStreamingStt([
        { afterBytes: 64000, speaker: 'S1', start: 0, end: 1, text: 'Hi.' },
        { afterBytes: 64000 * 5, speaker: 'S1', start: 1, end: 5, text: 'Now a longer stretch of speech.' }
      ]),
      pillModel: new FakePillModel(),
      voiceprints: new VoiceprintService({ store, embedder, threshold: 0.9 }),
      identifyEveryMs: 50,
      token: new Secret(TOKEN)
    })
    const { ws, msgs } = await connect(m.id)
    const pcm = stereoTone(800, 5)
    sendAudio(ws, pcm.subarray(0, 64000))
    // Many identification runs while S1 has only 1 s of speech (below the 3 s minimum).
    await new Promise((r) => setTimeout(r, 500))
    sendAudio(ws, pcm.subarray(64000))
    await until(() => msgs.some((x) => x.type === 'names' && x.names?.S1 === 'Ada Example'))
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
  })
})
