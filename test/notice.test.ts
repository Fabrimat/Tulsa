import { describe, expect, it } from 'vitest'
import { buildParticipantNotice } from '../src/privacy/notice.ts'
import type { Meeting } from '../src/domain/types.ts'

const base: Meeting = {
  id: 'm1',
  title: 'Weekly sync',
  clientTag: 'internal',
  occurredAt: '2026-11-30T09:00:00.000Z',
  createdAt: '2026-11-29T09:00:00.000Z',
  status: 'created',
  settings: { cloudProcessing: false, voiceprints: false, faceTracking: false, screenCapture: false }
}
const opts = { organizer: 'Sam Organizer', contact: 'privacy@example.com' }

describe('buildParticipantNotice', () => {
  it('says nothing leaves the machine when cloud processing is off', () => {
    const text = buildParticipantNotice(base, opts)
    expect(text).toContain('Nothing is sent to cloud services')
    expect(text).not.toMatch(/biometric/)
    expect(text).toContain('privacy@example.com')
  })

  it('names cloud processors and biometric processing when enabled', () => {
    const text = buildParticipantNotice(
      { ...base, settings: { cloudProcessing: true, voiceprints: true, faceTracking: true, screenCapture: true } },
      { ...opts, cloudProcessors: ['Deepgram (EU)', 'Anthropic Claude'], retention: '90 days' }
    )
    expect(text).toContain('Deepgram (EU) and Anthropic Claude')
    expect(text).toContain('Voice identification')
    expect(text).toContain('Face identification')
    expect(text).toContain('Retention: 90 days')
    expect(text).toContain('If you object to voice or face identification')
  })
})
