import { describe, expect, it } from 'vitest'
import { commitmentUpdates, keyTerms } from '../src/report/commitments.ts'
import type { Store } from '../src/store/store.ts'
import { memoryStore } from './helpers.ts'

function later(store: Store, clientTag: string, lines: [string, string][], occurredAt = '2026-11-20T09:00:00.000Z') {
  const m = store.createMeeting({ title: 'Follow-up', clientTag, occurredAt, settings: { cloudProcessing: false } })
  store.saveTranscript({
    meetingId: m.id,
    segments: lines.map(([speaker, text], i) => ({ speaker, start: i * 10, end: i * 10 + 9, text })),
    speakerNames: { S1: 'Alex Sample' },
    producedBy: 'import:txt',
    createdAt: 'now'
  })
  return m
}

describe('keyTerms', () => {
  it('keeps content words, folded so plurals and accents match', () => {
    expect(keyTerms('Send the mockups to the client')).toEqual(['mocku', 'clien'])
    expect(keyTerms('Inviare la proposta entro venerdì')).toEqual(['invia', 'propo', 'vener'])
  })
})

describe('commitmentUpdates', () => {
  it('flags open items as maybe done, slipping or mentioned, with the line as evidence', () => {
    const store = memoryStore()
    const kickoff = store.createMeeting({ title: 'Kickoff', clientTag: 'acme-synthetic', occurredAt: '2026-11-01T09:00:00.000Z', settings: { cloudProcessing: false } })
    const mockups = store.addActionItem({ meetingId: kickoff.id, text: 'Send the mockups to the client', owner: 'Alex Sample' })
    const budget = store.addActionItem({ meetingId: kickoff.id, text: 'Prepare the budget proposal' })
    const hosting = store.addActionItem({ meetingId: kickoff.id, text: 'Compare hosting providers' })
    const quiet = store.addActionItem({ meetingId: kickoff.id, text: 'Book the venue' })
    const closed = store.addActionItem({ meetingId: kickoff.id, text: 'Review the contract draft' })
    store.setActionItemStatus(closed.id, 'rejected')
    const m = later(store, 'acme-synthetic', [
      ['S1', 'Quick round of updates.'],
      ['S1', 'The mockups went to the client on Tuesday, that one is done.'],
      ['S2', 'The budget proposal is not ready yet, we pushed it to next week.'],
      ['S2', 'About hosting, we started to compare providers.'],
      ['S2', 'The contract draft is fine.']
    ])
    const u = commitmentUpdates(store, m.id)
    const by = Object.fromEntries(u.map((x) => [x.actionItemId, x]))
    expect(by[mockups.id]).toMatchObject({ signal: 'maybe-done', owner: 'Alex Sample', from: { title: 'Kickoff', date: '2026-11-01' }, evidence: { at: 10, speaker: 'Alex Sample' } })
    expect(by[budget.id]?.signal).toBe('slipping')
    expect(by[hosting.id]?.signal).toBe('mentioned')
    expect(by[quiet.id]).toBeUndefined()
    expect(by[closed.id]).toBeUndefined() // rejected items are not open
    expect(u.map((x) => x.signal)).toEqual(['maybe-done', 'slipping', 'mentioned'])
    // Proposals only: nothing changed.
    expect(store.listActionItems({ meetingId: kickoff.id }).map((a) => a.status).sort()).toEqual(['proposed', 'proposed', 'proposed', 'proposed', 'rejected'])
  })

  it('works in Italian and Dutch', () => {
    const store = memoryStore()
    const k = store.createMeeting({ title: 'Avvio', clientTag: 'internal', occurredAt: '2026-11-01T09:00:00.000Z', settings: { cloudProcessing: false } })
    const it1 = store.addActionItem({ meetingId: k.id, text: 'Inviare la proposta commerciale' })
    const nl = store.addActionItem({ meetingId: k.id, text: 'Offerte versturen naar leverancier' })
    const m = later(store, 'internal', [
      ['S1', 'La proposta commerciale non è ancora pronta, la inviamo lunedì.'],
      ['S2', 'De offerte naar de leverancier is verstuurd.']
    ])
    const by = Object.fromEntries(commitmentUpdates(store, m.id).map((x) => [x.actionItemId, x.signal]))
    expect(by[it1.id]).toBe('slipping')
    expect(by[nl.id]).toBe('maybe-done')
  })

  it('only looks at earlier meetings of the same client', () => {
    const store = memoryStore()
    const other = store.createMeeting({ title: 'Other', clientTag: 'other-client', occurredAt: '2026-11-01T09:00:00.000Z', settings: { cloudProcessing: false } })
    store.addActionItem({ meetingId: other.id, text: 'Send the mockups to the client' })
    const future = store.createMeeting({ title: 'Future', clientTag: 'acme-synthetic', occurredAt: '2026-12-30T09:00:00.000Z', settings: { cloudProcessing: false } })
    store.addActionItem({ meetingId: future.id, text: 'Send the mockups to the client' })
    const m = later(store, 'acme-synthetic', [['S1', 'The mockups for the client are done.']])
    expect(commitmentUpdates(store, m.id)).toEqual([])
    expect(commitmentUpdates(store, 'no-such-meeting')).toEqual([])
  })
})
