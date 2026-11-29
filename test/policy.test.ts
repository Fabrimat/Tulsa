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

  it('refuses biometric steps when the toggle is off, even with consent', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'Sync', clientTag: 'internal', settings: { cloudProcessing: false } })
    const p = s.createPerson('Ada Example')
    s.recordConsent(m.id, p.id, 'given')
    expect(() =>
      authorize({ meeting: m, step: 'voiceprint-match', location: 'local', notices: s.listNotices(m.id) })
    ).toThrow(/voiceprints are off/)
    expect(() =>
      authorize({ meeting: m, step: 'face-track', location: 'local', notices: s.listNotices(m.id) })
    ).toThrow(/face tracking is off/)
  })

  it('limits biometric steps to people with recorded consent', () => {
    const s = memoryStore()
    const m = s.createMeeting({
      title: 'Sync',
      clientTag: 'internal',
      settings: { cloudProcessing: false, voiceprints: true }
    })
    const yes = s.createPerson('Ada Example')
    const no = s.createPerson('Bob Example')
    const unknown = s.createPerson('Cy Example')
    s.recordConsent(m.id, yes.id, 'given')
    s.recordConsent(m.id, no.id, 'refused')
    s.recordNotified(m.id, unknown.id, 'email')

    const a = authorize({ meeting: m, step: 'voiceprint-match', location: 'local', notices: s.listNotices(m.id) })
    expect(a.consentedPersonIds).toEqual([yes.id])
  })

  it('refuses biometric steps when nobody consented', () => {
    const s = memoryStore()
    const m = s.createMeeting({
      title: 'Sync',
      clientTag: 'internal',
      settings: { cloudProcessing: false, faceTracking: true }
    })
    expect(() => authorize({ meeting: m, step: 'face-track', location: 'local', notices: [] })).toThrow(
      /no participant has recorded biometric consent/
    )
  })

  it('treats withdrawn consent as no consent', () => {
    const s = memoryStore()
    const m = s.createMeeting({
      title: 'Sync',
      clientTag: 'internal',
      settings: { cloudProcessing: false, voiceprints: true }
    })
    const p = s.createPerson('Ada Example')
    s.recordConsent(m.id, p.id, 'given')
    s.recordConsent(m.id, p.id, 'withdrawn')
    expect(() =>
      authorize({ meeting: m, step: 'voiceprint-match', location: 'local', notices: s.listNotices(m.id) })
    ).toThrow(ProcessingNotAllowedError)
  })

  it('requireStep rejects an authorization for another step', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'Sync', clientTag: 'internal', settings: { cloudProcessing: true } })
    const a = authorize({ meeting: m, step: 'stt', location: 'cloud:deepgram' })
    expect(() => requireStep(a, 'llm-report')).toThrow()
    expect(() => requireStep(a, 'stt')).not.toThrow()
  })
})
