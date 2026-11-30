import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Store } from '../src/store/store.ts'
import { memoryStore } from './helpers.ts'

describe('Store meetings', () => {
  it('requires an explicit cloud processing choice and defaults biometrics off', () => {
    const s = memoryStore()
    expect(() =>
      s.createMeeting({ title: 'x', clientTag: 'internal', settings: {} as { cloudProcessing: boolean } })
    ).toThrow(/cloudProcessing/)
    const m = s.createMeeting({ title: 'x', clientTag: 'Acme Corp', settings: { cloudProcessing: true } })
    expect(m.clientTag).toBe('acme-corp')
    expect(m.settings).toEqual({ cloudProcessing: true, voiceprints: false, faceTracking: false, screenCapture: false })
    expect(s.getMeeting(m.id)).toEqual(m)
  })

  it('lists by client and updates settings', () => {
    const s = memoryStore()
    s.createMeeting({ title: 'a', clientTag: 'acme', settings: { cloudProcessing: true }, occurredAt: '2026-01-01T00:00:00Z' })
    const b = s.createMeeting({ title: 'b', clientTag: 'internal', settings: { cloudProcessing: false } })
    expect(s.listMeetings({ clientTag: 'internal' }).map((m) => m.id)).toEqual([b.id])
    expect(s.listMeetings()).toHaveLength(2)
    const updated = s.updateSettings(b.id, { voiceprints: true })
    expect(updated.settings.voiceprints).toBe(true)
    expect(s.getMeeting(b.id)?.settings.voiceprints).toBe(true)
  })

  it('deleting a meeting removes transcript, report, items and ledger', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    s.saveTranscript({ meetingId: m.id, segments: [], speakerNames: {}, producedBy: 'import:vtt', createdAt: 'now' })
    s.saveReport({ meetingId: m.id, summary: 's', decisions: [], producedBy: 'fake', createdAt: 'now' })
    s.addActionItem({ meetingId: m.id, text: 'do it' })
    s.recordProcessing({ meetingId: m.id, step: 'import', location: 'local' })
    s.deleteMeeting(m.id)
    expect(s.getTranscript(m.id)).toBeUndefined()
    expect(s.getReport(m.id)).toBeUndefined()
    expect(s.listActionItems({ meetingId: m.id })).toEqual([])
    expect(s.listProcessing(m.id)).toEqual([])
  })

  it('persists across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tulsa-store-'))
    try {
      const a = new Store({ dataDir: dir })
      const m = a.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
      a.close()
      const b = new Store({ dataDir: dir })
      expect(b.getMeeting(m.id)?.title).toBe('a')
      b.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Store notices', () => {
  it('keeps notification and consent in one record per person', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    const p = s.createPerson('Ada Example')
    s.recordNotified(m.id, p.id, 'email')
    const n = s.recordConsent(m.id, p.id, 'given', 'replied by mail')
    expect(n.channel).toBe('email')
    expect(n.notifiedAt).toBeDefined()
    expect(n.biometricConsent).toBe('given')
    expect(n.note).toBe('replied by mail')
    expect(s.listNotices(m.id)).toHaveLength(1)
  })
})

describe('Store biometric templates', () => {
  it('stores encrypted, lists metadata only, and deletes', () => {
    const s = memoryStore()
    const p = s.createPerson('Ada Example')
    const data = Buffer.from('fake-embedding-bytes')
    const t = s.saveTemplate({ personId: p.id, kind: 'voiceprint', model: 'fake@1', data })
    const raw = s.db.prepare('SELECT ciphertext FROM biometric_templates WHERE id = ?').get(t.id) as {
      ciphertext: Uint8Array
    }
    expect(Buffer.from(raw.ciphertext).includes(data)).toBe(false)
    expect(s.listTemplates(p.id)).toEqual([t])
    expect(JSON.stringify(s.listTemplates())).not.toContain('ciphertext')
    expect(s.loadTemplateData(t.id).equals(data)).toBe(true)
    expect(s.deleteTemplate(t.id)).toBe(true)
    expect(s.listTemplates(p.id)).toEqual([])
  })

  it('deleting a person deletes their templates and notices', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    const p = s.createPerson('Ada Example')
    s.saveTemplate({ personId: p.id, kind: 'face', model: 'fake@1', data: Buffer.from('x') })
    s.recordConsent(m.id, p.id, 'given')
    s.deletePerson(p.id)
    expect(s.listTemplates()).toEqual([])
    expect(s.listNotices(m.id)).toEqual([])
  })

  it('refuses to create templates for people who refused or withdrew', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    const p = s.createPerson('Ada Example')
    const data = { personId: p.id, kind: 'voiceprint' as const, model: 'fake@1', data: Buffer.from('x') }
    s.recordConsent(m.id, p.id, 'given')
    expect(s.saveTemplate(data).personId).toBe(p.id)
    s.recordConsent(m.id, p.id, 'withdrawn')
    expect(s.biometricOptOuts()).toEqual([p.id])
    expect(() => s.saveTemplate(data)).toThrow(/refused or withdrew/)
  })

  it('refuses templates without a configured key', () => {
    const s = memoryStore(false)
    const p = s.createPerson('Ada Example')
    expect(() => s.saveTemplate({ personId: p.id, kind: 'voiceprint', model: 'fake@1', data: Buffer.from('x') })).toThrow(
      /TULSA_TEMPLATE_KEY/
    )
  })
})

describe('Store action items', () => {
  it('only delivers approved items', () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'a', clientTag: 'internal', settings: { cloudProcessing: false } })
    const item = s.addActionItem({ meetingId: m.id, text: 'Send the deck', owner: 'Ada' })
    expect(item.status).toBe('proposed')
    expect(() => s.setActionItemStatus(item.id, 'delivered')).toThrow(/approved/)
    s.setActionItemStatus(item.id, 'approved', 'orca-bot-item:7')
    const done = s.setActionItemStatus(item.id, 'delivered')
    expect(done.status).toBe('delivered')
    expect(done.proposalRef).toBe('orca-bot-item:7')
    expect(s.listActionItems({ status: 'delivered' })).toHaveLength(1)
  })
})
