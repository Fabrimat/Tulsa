import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LiveSessions } from '../src/live/session.ts'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'
import { Store } from '../src/store/store.ts'

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-cleanup-'))
  store = new Store({ dataDir: dir, cipher: new TemplateCipher(randomBytes(32)) })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A meeting where voice identification named S2 as Ada and face tracking linked her too. */
function identified() {
  const ada = store.createPerson('Ada Example')
  const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true, faceTracking: true, screenCapture: true } })
  store.saveTranscript({
    meetingId: m.id,
    segments: [{ speaker: 'S2', start: 0, end: 1, text: 'hi' }],
    speakerNames: { M1: 'Sam Organizer', S2: 'Ada Example' },
    voiceMatches: { S2: ada.id },
    producedBy: 'stt:fake',
    createdAt: 'now'
  })
  store.addParticipant({ meetingId: m.id, personId: ada.id, name: 'Ada Example', source: 'voiceprint' })
  store.addParticipant({ meetingId: m.id, name: 'Blake Example', source: 'transcript' })
  store.saveScreenDescription(m.id, 1000, 'Slide: roadmap')
  return { ada, m }
}

describe('biometric identity is forgotten with the opt-out or the switch', () => {
  it('an opt-out removes voice-derived names and biometric participant links, keeps the rest', () => {
    const { ada, m } = identified()
    store.recordConsent(m.id, ada.id, 'withdrawn')
    const t = store.getTranscript(m.id)!
    expect(t.speakerNames).toEqual({ M1: 'Sam Organizer' })
    expect(t.voiceMatches).toEqual({})
    expect(store.listParticipants(m.id).map((p) => p.name)).toEqual(['Blake Example'])
  })

  it('turning voiceprints off strips voice names in that meeting', () => {
    const { m } = identified()
    store.updateSettings(m.id, { voiceprints: false })
    expect(store.getTranscript(m.id)!.speakerNames.S2).toBeUndefined()
  })

  it('deleting voice templates strips the names that came from them', () => {
    const { ada, m } = identified()
    store.deleteTemplatesOf(ada.id, 'voiceprint')
    expect(store.getTranscript(m.id)!.speakerNames.S2).toBeUndefined()
  })

  it('turning screen capture off deletes its screen descriptions', () => {
    const { m } = identified()
    store.updateSettings(m.id, { screenCapture: false })
    expect(store.listScreenDescriptions(m.id)).toEqual([])
  })
})

describe('orphan live frames', () => {
  it('are swept at startup', async () => {
    const media = join(dir, 'media')
    mkdirSync(join(media, 'm1', 'live-frames-abc'), { recursive: true })
    writeFileSync(join(media, 'm1', 'live-frames-abc', 'frame-1.jpg'), 'x')
    mkdirSync(join(media, 'm1', 'live-batch-def'), { recursive: true })
    writeFileSync(join(media, 'm1', 'live.wav'), 'keep')
    expect(await LiveSessions.sweepOrphanFrames(media)).toBe(2)
    expect(existsSync(join(media, 'm1', 'live-frames-abc'))).toBe(false)
    expect(existsSync(join(media, 'm1', 'live.wav'))).toBe(true)
  })
})

describe('names removed by an opt-out never come back', () => {
  it('an opt-out during a reconnected live session does not restore the old voice name', async () => {
    const { createServer } = await import('node:http')
    const WebSocket = (await import('ws')).default
    const { FakeStreamingStt } = await import('../src/live/streaming-stt.ts')
    const { FakePillModel } = await import('../src/live/pill-model.ts')
    const { Secret } = await import('../src/util/secret.ts')
    const { FRAME_AUDIO } = await import('../src/live/protocol.ts')
    const TOKEN = 'R'.repeat(32)
    const { ada, m } = identified()
    // The earlier transcript came from a live session (so a reconnect continues it).
    const t = store.getTranscript(m.id)!
    store.saveTranscript({ ...t, audioFile: 'live.wav', layout: 'mic-system' })
    store.recordNotified(m.id, ada.id, 'email')
    const live = new LiveSessions({ store, stt: new FakeStreamingStt([{ afterBytes: 6400, speaker: 'S3', start: 0, end: 1, text: 'more' }]), pillModel: new FakePillModel(), token: new Secret(TOKEN) })
    const server = createServer()
    server.on('upgrade', (req, socket, head) => {
      if (!live.handleUpgrade(req, socket, head)) socket.destroy()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/live`)
    const msgs: { type: string }[] = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, meetingId: m.id }))
    while (!msgs.some((x) => x.type === 'ready')) await new Promise((r) => setTimeout(r, 10))
    // The opt-out lands while the session runs, after it loaded the earlier transcript.
    store.recordConsent(m.id, ada.id, 'withdrawn')
    ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), Buffer.alloc(6400)]))
    await new Promise((r) => setTimeout(r, 50))
    ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise((r) => ws.once('close', r))
    await live.close()
    await new Promise((r) => server.close(r))
    const after = store.getTranscript(m.id)!
    expect(after.speakerNames.S2).toBeUndefined()
    expect(after.voiceMatches?.S2).toBeUndefined()
    expect(after.segments).toHaveLength(2)
  })
})
