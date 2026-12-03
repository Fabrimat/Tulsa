import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { RoomRoster } from '../src/live/room-roster.ts'
import { createPreview } from './preview-panel.mjs'

const output = resolve(process.argv[2] ?? '.bench/ui-live-room')
const meeting = {
  id: 'm1', title: 'Synthetic workshop', clientTag: 'demo', occurredAt: '2026-12-03T08:30:00Z',
  status: 'ingesting', settings: { cloudProcessing: false, voiceprints: true, faceTracking: false }
}
const person = { personId: 'p1', name: 'Mara Chen', score: 0.94 }
const person2 = { personId: 'p2', name: 'Jon Bell', score: 0.91 }
const roster = new RoomRoster()
roster.receive({ speaker: 'a', start: 0, end: 4, text: 'I can bring the printed route on Thursday.', speakerAttributed: true })
roster.receive({ speaker: 'b', start: 3, end: 6, text: 'Let’s reserve a table near the entrance.', speakerAttributed: true })
roster.receive({ speaker: 'a2', start: 7, end: 9, text: 'I’ll add the larger labels to the print set.', speakerAttributed: true })
const matches = new Map([['a', person], ['b', person2], ['a2', person]])
const fixture = {
  live: true, mode: 'room', startedAt: Date.parse('2026-12-03T08:30:00Z'),
  meetingId: meeting.id, pills: [], roomVoices: roster.snapshot(matches, matches, new Set(), true)
}
const preview = await createPreview(process.cwd(), {
  'tulsa.status': { url: 'https://tulsa.example', hasToken: true, reachable: true },
  'recording.status': { recording: false },
  'privacy.status': { revision: 'synthetic-initial' },
  'live.status': fixture,
  'meetings.list': { meetings: [meeting] },
  'meeting.get': { meeting, notices: [], participants: [], processing: [], transcript: null, report: null, actionItems: [] },
  'people.list': { people: [] },
  'live.room-correct': async ({ meetingId, startedAt, correction }) => {
    assert.equal(meetingId, meeting.id)
    assert.equal(startedAt, fixture.startedAt)
    assert.equal(roster.merge(correction.from, correction.into, matches), true)
    return { ok: true }
  }
})

async function capture(state) {
  for (const theme of ['light', 'dark']) {
    await writeFile(resolve(output, state + '-' + theme + '.html'), preview.html(theme))
  }
}

await mkdir(output, { recursive: true })
await preview.press(meeting.title)
await preview.press('Live now')
assert.match(preview.html('light'), /Voice similarity 0.94/)
assert.match(preview.html('light'), /I’ll add the larger labels/)
assert.match(preview.html('light'), /1 overlapping start/)
await capture('matched')
await preview.press('Merge Voice 1')
await preview.change('Merge into', 'Voice 3')
await capture('merge')
await preview.press('Merge voices')
await preview.emit('live.changed', { ...fixture, roomVoices: roster.snapshot(matches, matches, new Set(), true) })
assert.doesNotMatch(preview.html('light'), /Merge Voice 1/)

roster.receive({ speaker: 'c', start: 10, end: 12, text: 'Hidden fixture', speakerAttributed: true })
const eligible = new Map([['a', person], ['a2', person]])
await preview.emit('live.changed', { ...fixture, roomVoices: roster.snapshot(eligible, matches, new Set(['p2']), false) })
assert.match(preview.html('light'), /Excluded/)
assert.match(preview.html('light'), /Unverified/)
assert.doesNotMatch(preview.html('light'), /Jon Bell|Hidden fixture|I’ll add the larger labels|I can bring the printed route|reserve a table|overlapping start<\/span>/)
await capture('mixed')
