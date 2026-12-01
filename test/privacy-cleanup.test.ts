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
