import { describe, expect, it } from 'vitest'
import { authorize, ProcessingNotAllowedError, requireStep } from '../src/privacy/policy.ts'
import { memoryStore } from './helpers.ts'

describe('authorize', () => {
  it('refuses cloud steps when cloud processing is off', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'Sync', clientTag: 'internal', settings: { cloudProcessing: false } })
    expect(() => authorize({ meeting: m, step: 'stt', location: 'cloud:deepgram' })).toThrow(
      ProcessingNotAllowedError
    )
    expect(() => authorize({ meeting: m, step: 'llm-report', location: 'cloud:anthropic' })).toThrow(
      /cloud processing is off/
    )
  })

  it('allows local steps when cloud processing is off', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'Sync', clientTag: 'internal', settings: { cloudProcessing: false } })
    const a = authorize({ meeting: m, step: 'import', location: 'local' })
    expect(a.meetingId).toBe(m.id)
    expect(a.step).toBe('import')
  })

  it('allows cloud steps when the user turned cloud processing on', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'Sync', clientTag: 'acme', settings: { cloudProcessing: true } })
    expect(authorize({ meeting: m, step: 'stt', location: 'cloud:deepgram' }).location).toBe('cloud:deepgram')
  })

  it('refuses biometric steps when the toggle is off, even for notified people', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'Sync', clientTag: 'internal', settings: { cloudProcessing: false } })
    const p = s.createPerson('Ada Example')
    s.recordNotified(m.id, p.id, 'email')
    expect(() =>
      authorize({ meeting: m, step: 'voiceprint-match', location: 'local', notices: s.listNotices(m.id) })
    ).toThrow(/voiceprints are off/)
    expect(() =>
      authorize({ meeting: m, step: 'face-track', location: 'local', notices: s.listNotices(m.id) })
    ).toThrow(/face tracking is off/)
  })

  it('allows notified people with unknown or given consent, excludes refused and withdrawn', () => {
    const s = memoryStore()
    const m = s.createMeeting({
      title: 'Sync',
      clientTag: 'internal',
      settings: { cloudProcessing: false, voiceprints: true }
    })
    const unknown = s.createPerson('Ada Example')
    const given = s.createPerson('Bob Example')
    const refused = s.createPerson('Cy Example')
    const withdrawn = s.createPerson('Dee Example')
    const notNotified = s.createPerson('Eli Example')
    for (const p of [unknown, given, refused, withdrawn]) s.recordNotified(m.id, p.id, 'email')
    s.recordConsent(m.id, given.id, 'given')
    s.recordConsent(m.id, refused.id, 'refused')
    s.recordConsent(m.id, withdrawn.id, 'given')
    s.recordConsent(m.id, withdrawn.id, 'withdrawn')
    s.recordConsent(m.id, notNotified.id, 'given')

    const a = authorize({
      meeting: m,
      step: 'voiceprint-match',
      location: 'local',
      notices: s.listNotices(m.id),
      optedOut: s.biometricOptOuts()
    })
    expect([...a.eligiblePersonIds].sort()).toEqual([unknown.id, given.id].sort())
  })

  it('an opt-out in another meeting follows the person', () => {
    const s = memoryStore()
    const settings = { cloudProcessing: false, voiceprints: true }
    const m1 = s.createMeeting({ title: 'One', clientTag: 'internal', settings })
    const m2 = s.createMeeting({ title: 'Two', clientTag: 'internal', settings })
    const p = s.createPerson('Ada Example')
    const q = s.createPerson('Bob Example')
    s.recordConsent(m1.id, p.id, 'refused')
    s.recordNotified(m2.id, p.id, 'email')
    s.recordNotified(m2.id, q.id, 'email')
    const a = authorize({
      meeting: m2,
      step: 'voiceprint-match',
      location: 'local',
      notices: s.listNotices(m2.id),
      optedOut: s.biometricOptOuts()
    })
    expect(a.eligiblePersonIds).toEqual([q.id])
  })

  it('refuses biometric steps when nobody was notified', () => {
    const s = memoryStore()
    const m = s.createMeeting({
      title: 'Sync',
      clientTag: 'internal',
      settings: { cloudProcessing: false, faceTracking: true }
    })
    expect(() => authorize({ meeting: m, step: 'face-track', location: 'local', notices: [], optedOut: [] })).toThrow(
      /no participant is eligible/
    )
  })

  it('fails closed when the opt-out list is missing', () => {
    const s = memoryStore()
    const m = s.createMeeting({
      title: 'Sync',
      clientTag: 'internal',
      settings: { cloudProcessing: false, voiceprints: true }
    })
    const p = s.createPerson('Ada Example')
    s.recordNotified(m.id, p.id, 'email')
    expect(() =>
      authorize({ meeting: m, step: 'voiceprint-match', location: 'local', notices: s.listNotices(m.id) })
    ).toThrow(/opt-out list was not provided/)
  })

  it('an opt-out survives deleting the meeting it was recorded in; explicit re-consent lifts it', () => {
    const s = memoryStore()
    const settings = { cloudProcessing: false, voiceprints: true }
    const m1 = s.createMeeting({ title: 'One', clientTag: 'internal', settings })
    const p = s.createPerson('Ada Example')
    s.recordConsent(m1.id, p.id, 'withdrawn')
    s.deleteMeeting(m1.id)
    expect(s.biometricOptOuts()).toEqual([p.id])
    const m2 = s.createMeeting({ title: 'Two', clientTag: 'internal', settings })
    s.recordNotified(m2.id, p.id, 'email')
    expect(() =>
      authorize({ meeting: m2, step: 'voiceprint-match', location: 'local', notices: s.listNotices(m2.id), optedOut: s.biometricOptOuts() })
    ).toThrow(/no participant is eligible/)
    s.recordConsent(m2.id, p.id, 'given')
    expect(s.biometricOptOuts()).toEqual([])
  })

  it('requireStep rejects an authorization for another step', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'Sync', clientTag: 'internal', settings: { cloudProcessing: true } })
    const a = authorize({ meeting: m, step: 'stt', location: 'cloud:deepgram' })
    expect(() => requireStep(a, 'llm-report')).toThrow()
    expect(() => requireStep(a, 'stt')).not.toThrow()
  })
})
