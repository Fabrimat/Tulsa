import { describe, expect, it } from 'vitest'
import { BRIEF_LIMITS, meetingBrief } from '../src/report/brief.ts'
import { memoryStore } from './helpers.ts'

describe('meetingBrief', () => {
  it('lists open items and recent decisions of the client, newest first', () => {
    const store = memoryStore()
    const old = store.createMeeting({ title: 'Kickoff', clientTag: 'Acme Synthetic', projectTag: 'Portal', occurredAt: '2026-11-01T09:00:00.000Z', settings: { cloudProcessing: false } })
    const recent = store.createMeeting({ title: 'Review', clientTag: 'acme-synthetic', occurredAt: '2026-11-20T09:00:00.000Z', settings: { cloudProcessing: false } })
    store.saveReport({ meetingId: old.id, summary: 's', decisions: [{ text: 'Use the blue theme.' }], producedBy: 'fake', createdAt: 'now' })
    store.saveReport({ meetingId: recent.id, summary: 's', decisions: [{ text: 'Ship the beta on Monday.' }], producedBy: 'fake', createdAt: 'now' })
    const open = store.addActionItem({ meetingId: old.id, text: 'Send the mockups', owner: 'Alex Sample', due: 'Friday' })
    const approved = store.addActionItem({ meetingId: recent.id, text: 'Book the demo' })
    store.setActionItemStatus(approved.id, 'approved')
    const done = store.addActionItem({ meetingId: recent.id, text: 'Already done' })
    store.setActionItemStatus(done.id, 'approved')
    store.setActionItemStatus(done.id, 'delivered')
    const rejected = store.addActionItem({ meetingId: recent.id, text: 'Not wanted' })
    store.setActionItemStatus(rejected.id, 'rejected')

    const b = meetingBrief(store, { clientTag: 'ACME synthetic' })
    expect(b.clientTag).toBe('acme-synthetic')
    expect(b.recentMeetings.map((m) => [m.title, m.date])).toEqual([
      ['Review', '2026-11-20'],
      ['Kickoff', '2026-11-01']
    ])
    expect(b.openActionItems.map((a) => [a.text, a.status])).toEqual([
      ['Book the demo', 'approved'],
      ['Send the mockups', 'proposed']
    ])
    expect(b.openActionItems[1]).toMatchObject({ id: open.id, owner: 'Alex Sample', due: 'Friday', meetingTitle: 'Kickoff' })
    expect(b.recentDecisions.map((d) => d.text)).toEqual(['Ship the beta on Monday.', 'Use the blue theme.'])
    // Project filter.
    expect(meetingBrief(store, { clientTag: 'acme-synthetic', projectTag: 'portal' }).recentMeetings.map((m) => m.title)).toEqual(['Kickoff'])
    // The meeting being prepared is left out.
    expect(meetingBrief(store, { clientTag: 'acme-synthetic', excludeMeetingId: recent.id }).recentMeetings.map((m) => m.title)).toEqual(['Kickoff'])
    // Another client sees none of it.
    expect(meetingBrief(store, { clientTag: 'other' })).toEqual({ clientTag: 'other', recentMeetings: [], openActionItems: [], recentDecisions: [] })
  })

  it('caps every list', () => {
    const store = memoryStore()
    for (let i = 0; i < 8; i++) {
      const m = store.createMeeting({ title: `M${i}`, clientTag: 'internal', occurredAt: `2026-10-${String(i + 1).padStart(2, '0')}T09:00:00.000Z`, settings: { cloudProcessing: false } })
      store.saveReport({ meetingId: m.id, summary: 's', decisions: [1, 2, 3, 4].map((n) => ({ text: `D${i}.${n}` })), producedBy: 'fake', createdAt: 'now' })
      for (let j = 0; j < 4; j++) store.addActionItem({ meetingId: m.id, text: `A${i}.${j}` })
    }
    const b = meetingBrief(store, { clientTag: 'internal' })
    expect(b.recentMeetings).toHaveLength(BRIEF_LIMITS.meetings)
    expect(b.openActionItems).toHaveLength(BRIEF_LIMITS.actionItems)
    expect(b.recentDecisions).toHaveLength(BRIEF_LIMITS.decisions)
    expect(b.recentDecisions[0]?.text).toBe('D7.1')
  })
})
