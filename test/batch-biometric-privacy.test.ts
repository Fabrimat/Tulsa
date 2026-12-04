import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FaceService } from '../src/biometrics/faces.ts'
import { VoiceprintService } from '../src/biometrics/voiceprints.ts'
import { encodeWav } from '../src/biometrics/wav.ts'
import { requireStep } from '../src/privacy/policy.ts'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'
import { Store } from '../src/store/store.ts'

let dir: string
let store: Store
let external: Store

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-batch-privacy-'))
  store = new Store({ dataDir: dir, cipher: new TemplateCipher(randomBytes(32)) })
  external = new Store({ dataDir: dir })
  external.db.exec('PRAGMA busy_timeout = 0')
})

afterEach(() => {
  external.close()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe.each(['face', 'voiceprint'] as const)('batch %s privacy', (kind) => {
  function fixture(beforeResult: () => void) {
    const m = store.createMeeting({ title: 'Synthetic', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking: true, voiceprints: true } })
    const person = store.createPerson('Ada Example')
    // After Ada withdraws there is still an eligible participant, so checking the switch alone is insufficient.
    for (const p of [person, store.createPerson('Bob Example')]) store.recordNotified(m.id, p.id, 'email')
    const media = join(store.mediaDir, m.id)
    mkdirSync(media, { recursive: true })
    writeFileSync(join(media, 'meeting.mp4'), 'synthetic video')
    writeFileSync(join(media, 'meeting.wav'), encodeWav({ sampleRate: 16_000, channels: [new Float32Array(48_000)] }))
    store.saveTranscript({
      meetingId: m.id, segments: [{ speaker: 'S1', start: 0, end: 3, text: 'Synthetic turn.' }],
      speakerNames: { M1: 'Organizer' }, producedBy: 'stt:synthetic', createdAt: 'now'
    })
    const embedding = Float32Array.of(1, 0)
    const model = 'synthetic'
    const face = new FaceService({
      store,
      analyzer: {
        model,
        async analyze(auth) {
          requireStep(auth, 'face-track')
          beforeResult()
          return [{ track: 'F1', start: 0, end: 3, embedding }]
        }
      }
    })
    const voice = new VoiceprintService({
      store,
      embedder: {
        model,
        async embed() {
          beforeResult()
          return embedding
        }
      }
    })
    return {
      id: m.id,
      personId: person.id,
      seed: () => store.saveTemplate({ kind, model, personId: person.id, data: Buffer.from(embedding.buffer) }),
      enroll: () => kind === 'face' ? face.enroll(m.id, 'F1', person.id) : voice.enroll(m.id, 'S1', person.id),
      identify: async () => kind === 'face' ? (await face.identify(m.id)).appearances : (await voice.identify(m.id)).matches
    }
  }

  describe.each(['withdrawal', 'switch-off'] as const)('after %s from another connection', (change) => {
    function revoke(id: string, personId: string) {
      if (change === 'withdrawal') external.recordConsent(id, personId, 'withdrawn')
      else external.updateSettings(id, kind === 'face' ? { faceTracking: false } : { voiceprints: false })
    }

    it('filters the provider result and persists no identity', async () => {
      const job = fixture(() => revoke(job.id, job.personId))
      job.seed()
      expect(await job.identify()).toEqual([])
      expect(external.listParticipants(job.id)).toEqual([])
      expect(external.getTranscript(job.id)?.speakerNames).toEqual({ M1: 'Organizer' })
      expect(external.getTranscript(job.id)?.voiceMatches).toBeUndefined()
      // The listing API hides opted-out people. Check the underlying rows as well.
      expect(external.db.prepare('SELECT COUNT(*) AS n FROM face_appearances WHERE meeting_id = ?').get(job.id)?.n).toBe(0)
    })

    it('refuses enrollment after the provider runs', async () => {
      const job = fixture(() => revoke(job.id, job.personId))
      await expect(job.enroll()).rejects.toThrow(/not eligible|is off|are off/)
      expect(external.listTemplates(job.personId)).toEqual([])
      expect(external.listProcessing(job.id)).toEqual([])
    })
  })

  it.each(['enroll', 'identify'] as const)('holds the writer lock during final %s authorization and persistence', async (operation) => {
    const reads: boolean[] = []
    const job = fixture(() => {
      // Only probe reads made after the fake provider has produced its result.
      const list = store.listNotices.bind(store)
      vi.spyOn(store, 'listNotices').mockImplementation((id) => {
        reads.push(writerLocked())
        return list(id)
      })
    })
    function writerLocked() {
      try {
        external.db.exec('BEGIN IMMEDIATE')
        external.db.exec('ROLLBACK')
        return false
      } catch (err) {
        expect(err).toMatchObject({ errcode: 5 }) // SQLITE_BUSY
        return true
      }
    }
    if (operation === 'identify') job.seed()
    const writes: boolean[] = []
    const link = store.addParticipant.bind(store)
    const template = store.saveTemplate.bind(store)
    vi.spyOn(store, 'addParticipant').mockImplementation((p) => {
      writes.push(writerLocked())
      return link(p)
    })
    vi.spyOn(store, 'saveTemplate').mockImplementation((input) => {
      writes.push(writerLocked())
      return template(input)
    })
    await job[operation]()
    expect(reads.at(-1)).toBe(true)
    expect(writes).toEqual([true])
    expect(writerLocked()).toBe(false)
  })
})
