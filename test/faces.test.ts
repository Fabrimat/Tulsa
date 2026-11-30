import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeFaceAnalyzer } from '../src/biometrics/face-analyzer.ts'
import { FaceService } from '../src/biometrics/faces.ts'
import { ProcessingNotAllowedError } from '../src/privacy/policy.ts'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'
import { Store } from '../src/store/store.ts'

let dir: string
let store: Store
let analyzer: FakeFaceAnalyzer
let svc: FaceService
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-faces-'))
  store = new Store({ dataDir: dir, cipher: new TemplateCipher(randomBytes(32)) })
  analyzer = new FakeFaceAnalyzer()
  svc = new FaceService({ store, analyzer, threshold: 0.9 })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Synthetic face tracks: unit-ish vectors, never real faces. */
const ADA = [1, 0, 0, 0]
const BOB = [0, 1, 0, 0]
const STRANGER = [0, 0, 1, 0]

function meeting(tracks: { track: string; start: number; end: number; embedding: number[] }[], faceTracking = true) {
  const m = store.createMeeting({ title: 'Video call', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking } })
  mkdirSync(join(store.mediaDir, m.id), { recursive: true })
  writeFileSync(join(store.mediaDir, m.id, 'call.mp4'), JSON.stringify({ tracks }))
  return m
}

describe('FaceService', () => {
  it('enrolls from one meeting and finds the person on camera in another', async () => {
    const ada = store.createPerson('Ada Example')
    const m1 = meeting([
      { track: 'F1', start: 0, end: 30, embedding: ADA },
      { track: 'F2', start: 5, end: 25, embedding: STRANGER }
    ])
    store.recordNotified(m1.id, ada.id, 'email')
    const t = await svc.enroll(m1.id, 'F1', ada.id)
    expect(t).toMatchObject({ kind: 'face', model: 'fake-face@1' })

    const m2 = meeting([
      { track: 'F1', start: 0, end: 10, embedding: STRANGER },
      { track: 'F2', start: 12, end: 40, embedding: [0.98, 0.05, 0, 0] }
    ])
    store.recordNotified(m2.id, ada.id, 'email')
    const r = await svc.identify(m2.id)
    expect(r.appearances.map((a) => [a.track, a.name, a.start, a.end])).toEqual([['F2', 'Ada Example', 12, 40]])
    expect(r.unidentified).toEqual([{ track: 'F1', start: 0, end: 10 }])
    expect(store.listFaceAppearances(m2.id)).toHaveLength(1)
    expect(store.listParticipants(m2.id).map((p) => p.personId)).toEqual([ada.id])
    expect(store.listProcessing(m2.id).at(-1)).toMatchObject({ step: 'face-track', location: 'local', detail: expect.stringContaining('1/2') })
  })

  it('only matches people eligible for this meeting', async () => {
    const ada = store.createPerson('Ada Example')
    const bob = store.createPerson('Bob Example')
    const m1 = meeting([
      { track: 'F1', start: 0, end: 5, embedding: ADA },
      { track: 'F2', start: 0, end: 5, embedding: BOB }
    ])
    store.recordNotified(m1.id, ada.id, 'email')
    store.recordNotified(m1.id, bob.id, 'email')
    await svc.enroll(m1.id, 'F1', ada.id)
    await svc.enroll(m1.id, 'F2', bob.id)

    const m2 = meeting([
      { track: 'F1', start: 0, end: 5, embedding: ADA },
      { track: 'F2', start: 0, end: 5, embedding: BOB }
    ])
    store.recordNotified(m2.id, ada.id, 'email') // Bob not notified here
    expect((await svc.identify(m2.id)).appearances.map((a) => a.name)).toEqual(['Ada Example'])

    store.recordConsent(m2.id, ada.id, 'refused') // and now nobody is eligible
    await expect(svc.identify(m2.id)).rejects.toBeInstanceOf(ProcessingNotAllowedError)
  })

  it('refuses when the switch is off, the person is not eligible, or there is no video', async () => {
    const ada = store.createPerson('Ada Example')
    const bob = store.createPerson('Bob Example')
    const off = meeting([{ track: 'F1', start: 0, end: 5, embedding: ADA }], false)
    store.recordNotified(off.id, ada.id, 'email')
    await expect(svc.enroll(off.id, 'F1', ada.id)).rejects.toThrow(/face tracking is off/)

    const m = meeting([{ track: 'F1', start: 0, end: 5, embedding: ADA }])
    store.recordNotified(m.id, bob.id, 'email')
    await expect(svc.enroll(m.id, 'F1', ada.id)).rejects.toMatchObject({ status: 403 })
    await expect(svc.enroll(m.id, 'F9', bob.id)).rejects.toThrow(/Unknown face track/)

    const noVideo = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking: true } })
    store.recordNotified(noVideo.id, bob.id, 'email')
    await expect(svc.identify(noVideo.id)).rejects.toMatchObject({ status: 409 })
  })

  it('re-running identification replaces earlier appearances', async () => {
    const ada = store.createPerson('Ada Example')
    const m = meeting([{ track: 'F1', start: 0, end: 5, embedding: ADA }])
    store.recordNotified(m.id, ada.id, 'email')
    await svc.enroll(m.id, 'F1', ada.id)
    await svc.identify(m.id)
    await svc.identify(m.id)
    expect(store.listFaceAppearances(m.id)).toHaveLength(1)
    store.deleteMeeting(m.id)
    expect(store.listFaceAppearances(m.id)).toEqual([])
  })
})

describe('face appearances follow privacy changes', () => {
  async function seeded() {
    const ada = store.createPerson('Ada Example')
    const m = meeting([{ track: 'F1', start: 0, end: 5, embedding: ADA }])
    store.recordNotified(m.id, ada.id, 'email')
    await svc.enroll(m.id, 'F1', ada.id)
    await svc.identify(m.id)
    expect(store.listFaceAppearances(m.id)).toHaveLength(1)
    return { ada, m }
  }

  it('are purged when the person opts out', async () => {
    const { ada, m } = await seeded()
    store.recordConsent(m.id, ada.id, 'withdrawn')
    expect(store.listFaceAppearances(m.id)).toEqual([])
    store.liftBiometricOptOut(ada.id)
    expect(store.listFaceAppearances(m.id)).toEqual([]) // deleted, not just hidden
  })

  it('are purged with the face templates and when the switch goes off', async () => {
    const a = await seeded()
    store.deleteTemplatesOf(a.ada.id, 'face')
    expect(store.listFaceAppearances(a.m.id)).toEqual([])
    const b = await seeded()
    store.updateSettings(b.m.id, { faceTracking: false })
    expect(store.listFaceAppearances(b.m.id)).toEqual([])
  })
})
