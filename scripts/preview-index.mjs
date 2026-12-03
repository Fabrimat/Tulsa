import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { createPreview } from './preview-panel.mjs'

const root = process.cwd()
const output = resolve(process.argv[2] ?? '.bench/ui-index')
await mkdir(output, { recursive: true })

const settings = { cloudProcessing: true, voiceprints: true, faceTracking: false }
const rows = [
  { id: 'm1', title: 'Studio planning', clientTag: 'demo-studio', occurredAt: '2026-12-03T08:30:00Z', status: 'transcribed', settings },
  { id: 'm2', title: 'Prototype walkthrough', clientTag: 'demo-lab', occurredAt: '2026-12-02T10:00:00Z', status: 'reported', settings: { ...settings, cloudProcessing: false } },
  { id: 'm3', title: 'January logistics', clientTag: 'demo-studio', occurredAt: '2026-12-01T10:00:00Z', status: 'created', settings }
]
const people = [
  { id: 'p1', displayName: 'Mina Chen', biometricOptOut: false, templates: [] },
  { id: 'p2', displayName: 'Jonah Reed', biometricOptOut: false, templates: [] },
  { id: 'p3', displayName: 'Avery Ford', biometricOptOut: true, templates: [{ id: 't1', kind: 'face' }] }
]
const notices = [{ personId: 'p1', notifiedAt: '2026-12-03T08:29:00Z', biometricConsent: 'given' }]
const connected = { url: 'https://tulsa.example', hasToken: true, reachable: true }
const requests = {
  'tulsa.status': connected,
  'recording.status': { recording: false },
  'privacy.status': { revision: 'synthetic-initial' },
  'live.status': { live: false, pills: [], lines: [] },
  'meetings.list': { meetings: rows },
  'meeting.get': () => ({
    meeting: rows[0], notices, actionItems: [], processing: [], report: null,
    transcript: {
      producedBy: 'local',
      segments: [
        { speaker: 'S1', start: 0, end: 4, text: 'The synthetic meeting starts here.' },
        { speaker: 'S2', start: 5, end: 9, text: 'The synthetic meeting continues.' }
      ],
      speakerNames: { S1: 'Mina Chen', S2: 'Avery Ford' }
    }
  }),
  'people.list': { people }
}

async function capture(name, preview) {
  for (const theme of ['light', 'dark']) {
    await writeFile(resolve(output, name + '-' + theme + '.html'), preview.html(theme))
  }
}

const index = await createPreview(root, requests)
await capture('meetings', index)
await index.press('Providers')
await capture('providers', index)
await index.press('Meetings')
await index.press('New meeting')
await capture('create', index)
await index.change('Title', 'Synthetic draft')
await index.change('Cloud processing (required)', 'yes')
await index.change('Screen understanding during live sessions (cloud)', true)
await index.change('Cloud processing (required)', 'no')
assert.match(index.html('light'), /<input type="checkbox" role="switch" disabled>Screen understanding/)
await index.press('Cancel')
await index.press('Studio planning')
await index.press('Consent')
await capture('consent', index)
assert.doesNotMatch(index.html('light'), /Avery Ford \(S2\)|S2: Avery Ford/)
await index.press('Record withdrawal')
await capture('consent-confirmation', index)

await capture('setup', await createPreview(root, {
  ...requests, 'tulsa.status': { url: '', hasToken: false, reachable: false }
}))
const empty = await createPreview(root, { ...requests, 'meetings.list': { meetings: [] } })
assert.match(empty.html('light'), /No meetings yet/)
await capture('empty', empty)

const loading = await createPreview(root, { ...requests, 'meetings.list': () => new Promise(() => {}) })
assert.match(loading.html('light'), /Connecting to Tulsa/)
assert.doesNotMatch(loading.html('light'), /No meetings yet/)
await capture('loading', loading)

let attempts = 0
const retry = await createPreview(root, {
  ...requests,
  'meetings.list': () => {
    attempts += 1
    if (attempts === 1) throw new Error('The example service timed out.')
    return { meetings: rows }
  }
})
assert.doesNotMatch(retry.html('light'), /No meetings yet/)
assert.match(retry.html('light'), /The example service timed out/)
await capture('failure', retry)
await retry.press('Retry meetings')
assert.match(retry.html('light'), /Studio planning/)

await capture('offline', await createPreview(root, {
  ...requests,
  'tulsa.status': { ...connected, reachable: false, error: 'The example service is offline.' }
}))

let saves = 0
const setupRetry = await createPreview(root, {
  ...requests,
  'tulsa.status': { url: '', hasToken: false, reachable: false },
  'tulsa.configure': (input) => {
    saves += 1
    assert.deepEqual(input, { url: 'https://tulsa.example', token: 'synthetic-preview-token' })
    if (saves === 1) throw new Error('The example service rejected the token.')
    return connected
  }
})
await setupRetry.change('Service URL', 'https://tulsa.example')
await setupRetry.change('API token', 'synthetic-preview-token')
await setupRetry.press('Save and connect')
assert.match(setupRetry.html('light'), /The example service rejected the token/)
await setupRetry.press('Save and connect')
assert.match(setupRetry.html('light'), /Studio planning/)

let created = 0
const createRetry = await createPreview(root, {
  ...requests,
  'meeting.create': (input) => {
    created += 1
    assert.equal(input.title, 'Synthetic meeting')
    assert.equal(input.settings.cloudProcessing, false)
    return { meeting: { ...rows[0], ...input } }
  },
  'meeting.get': () => { throw new Error('The example meeting could not be opened.') }
})
await createRetry.press('New meeting')
await createRetry.change('Title', 'Synthetic meeting')
await createRetry.change('Cloud processing (required)', 'no')
await createRetry.press('Create meeting')
assert.match(createRetry.html('light'), /The example meeting could not be opened/)
assert.match(createRetry.html('light'), /Synthetic meeting/)
assert.equal(created, 1)

let refreshes = 0
const emptyRetry = await createPreview(root, {
  ...requests,
  'meetings.list': () => {
    refreshes += 1
    if (refreshes === 2) throw new Error('Temporary list failure.')
    return { meetings: [] }
  }
})
assert.match(emptyRetry.html('light'), /No meetings yet/)
await emptyRetry.press('Refresh')
assert.match(emptyRetry.html('light'), /Temporary list failure/)
assert.match(emptyRetry.html('light'), /Retry meetings/)
assert.doesNotMatch(emptyRetry.html('light'), /No meetings yet|Retry connection/)
await emptyRetry.press('Retry meetings')
assert.match(emptyRetry.html('light'), /No meetings yet/)

const legacyReport = { summary: 'Synthetic hidden summary', decisions: [] }
const legacyActions = [{ text: 'Synthetic hidden task', status: 'proposed' }]
const legacyDetail = await createPreview(root, {
  ...requests,
  'meeting.get': () => ({
    ...requests['meeting.get'](),
    report: legacyReport,
    actionItems: legacyActions,
    brief: {
      recentMeetings: [],
      openActionItems: [{ text: 'Synthetic hidden history', status: 'proposed' }],
      recentDecisions: []
    },
    transcript: {
      producedBy: 'local',
      segments: [{ speaker: 'S2', start: 5, end: 9, text: 'Synthetic hidden utterance' }]
    },
    participation: {
      durationSeconds: 100,
      speakers: [
        { speaker: 'S1', name: 'Mina Chen', share: 0.6, turns: 7, longestTurnSeconds: 12, questions: 3, interruptions: 2 },
        { speaker: 'S2', share: 0.4, turns: 4, longestTurnSeconds: 22, questions: 1, interruptions: 0 }
      ]
    }
  })
})
await legacyDetail.press('Studio planning')
assert.match(legacyDetail.html('light'), /Some speaker information is hidden/)
assert.doesNotMatch(legacyDetail.html('light'), /40%|longest 22 s|Synthetic hidden|Show transcript|Rewrite report/)

const restrictedDetail = await createPreview(root, {
  ...requests,
  'meeting.get': () => ({
    ...requests['meeting.get'](),
    speakerExposureRestricted: true,
    report: legacyReport,
    actionItems: legacyActions,
    transcript: {
      producedBy: 'local',
      segments: [{ speaker: 'S1', start: 0, end: 5, text: 'Synthetic verified utterance' }]
    }
  })
})
await restrictedDetail.press('Studio planning')
await restrictedDetail.press('Show transcript')
assert.match(restrictedDetail.html('light'), /Synthetic verified utterance/)
assert.doesNotMatch(restrictedDetail.html('light'), /Synthetic hidden|Rewrite report/)

let exclusionRecorded = false
const failedExclusionRefresh = await createPreview(root, {
  ...requests,
  'meeting.get': () => ({ ...requests['meeting.get'](), speakerExposureRestricted: false, report: legacyReport, actionItems: legacyActions }),
  'people.list': () => {
    if (exclusionRecorded) throw new Error('Synthetic roster refresh failure')
    return { people: people.filter((person) => !person.biometricOptOut) }
  },
  'notice.record': () => {
    exclusionRecorded = true
    return { ok: true }
  }
})
await failedExclusionRefresh.press('Studio planning')
assert.match(failedExclusionRefresh.html('light'), /Synthetic hidden summary/)
await failedExclusionRefresh.press('Consent')
await failedExclusionRefresh.press('Record withdrawal')
await failedExclusionRefresh.press('Confirm exclusion')
assert.match(failedExclusionRefresh.html('light'), /Meeting details unavailable/)
assert.doesNotMatch(failedExclusionRefresh.html('light'), /Synthetic hidden|Show transcript|Rewrite report/)


// Two mounts share the worker event bus but keep independent selected meetings.
const revision = 'synthetic-privacy-revision'
const privateRequest = Promise.withResolvers()
let excludeAcrossPanels = false
let failSecondRefresh = true
let secondReads = 0
const mounts = []
const shared = {
  ...requests,
  'people.list': () => ({ people: [{ ...people[0], biometricOptOut: excludeAcrossPanels }] }),
  'meeting.get': ({ id }) => {
    const initial = {
      ...requests['meeting.get'](),
      meeting: rows.find((row) => row.id === id),
      report: { summary: `Synthetic pre-withdrawal report for ${id}`, decisions: [] },
      actionItems: [{ text: 'Synthetic pre-withdrawal action', status: 'proposed' }]
    }
    if (id === rows[1].id && ++secondReads === 2) return privateRequest.promise.then(() => initial)
    if (id === rows[1].id && excludeAcrossPanels && failSecondRefresh) throw new Error('Second panel refresh failed')
    return excludeAcrossPanels
      ? { ...initial, speakerExposureRestricted: true, report: null, actionItems: [], transcript: null }
      : initial
  },
  'notice.record': async () => {
    excludeAcrossPanels = true
    await Promise.all(mounts.map((panel) => panel.emit('privacy.changed', { revision })))
    return { ok: true, privacyRevision: revision }
  }
}
mounts.push(await createPreview(root, shared), await createPreview(root, shared))
const [firstMount, secondMount] = mounts
await firstMount.press(rows[0].title)
await secondMount.press(rows[1].title)
assert.match(firstMount.html('light'), new RegExp(`Synthetic pre-withdrawal report for ${rows[0].id}`))
assert.match(secondMount.html('dark'), new RegExp(`Synthetic pre-withdrawal report for ${rows[1].id}`))
await secondMount.press('Action items')
const staleRead = secondMount.press('Refresh approvals')
await firstMount.press('Consent')
await firstMount.press('Record withdrawal')
await firstMount.press('Confirm exclusion')
await firstMount.press('Overview')
assert.doesNotMatch(firstMount.html('light'), /Synthetic pre-withdrawal/)
assert.match(secondMount.html('dark'), /Meeting details unavailable/)
privateRequest.resolve()
await staleRead
assert.match(secondMount.html('dark'), /Meeting details unavailable/)
assert.doesNotMatch(secondMount.html('dark'), /Synthetic pre-withdrawal/)
failSecondRefresh = false
await secondMount.press('Retry details')
assert.match(secondMount.html('dark'), /Action items are unavailable/)
assert.doesNotMatch(secondMount.html('dark'), /Synthetic pre-withdrawal/)


// The open intent survives a stale initial response and a failed safe reread.
const staleOpen = Promise.withResolvers()
let openingReads = 0
const deferredOpen = await createPreview(root, {
  ...requests,
  'meeting.get': () => {
    const read = ++openingReads
    if (read === 1) return staleOpen.promise.then(requests['meeting.get'])
    if (read === 2) throw new Error('Current detail could not load')
    return { ...requests['meeting.get'](), speakerExposureRestricted: true, transcript: null }
  }
})
const openPending = deferredOpen.press(rows[0].title)
await deferredOpen.emit('privacy.changed', { revision: 'synthetic-open-revision' })
assert.match(deferredOpen.html('light'), /Meeting details unavailable/)
staleOpen.resolve()
await openPending
assert.match(deferredOpen.html('light'), /Meeting details unavailable/)
assert.doesNotMatch(deferredOpen.html('light'), /Show transcript|Synthetic meeting starts/)
await deferredOpen.press('Retry details')
assert.match(deferredOpen.html('light'), /Some speaker information is hidden/)
assert.ok(deferredOpen.html('light').includes('<h2>Studio planning</h2>'))

// An active recording can stop even while all sensitive details are hidden.
let recordingStopped = false
let recordingReads = 0
const recordingPanel = await createPreview(root, {
  ...requests,
  'recording.status': () => ({ recording: !recordingStopped, meetingId: rows[0].id, mode: 'laptop' }),
  'meeting.get': () => {
    if (++recordingReads > 1) throw new Error('Current recording detail could not load')
    return requests['meeting.get']()
  },
  'recording.stop': () => {
    recordingStopped = true
    return { segments: 2, bytes: 42, producedBy: 'synthetic' }
  }
})
await recordingPanel.press(rows[0].title)
await recordingPanel.emit('privacy.changed', { revision: 'synthetic-recording-revision' })
assert.match(recordingPanel.html('dark'), /Meeting details unavailable/)
await recordingPanel.press('Stop and upload')
assert.equal(recordingStopped, true)
assert.match(recordingPanel.html('dark'), /Recording uploaded/)
assert.doesNotMatch(recordingPanel.html('dark'), /Stop and upload|Show transcript/)

// No worker posts reach this mount. Only changed or recovered leases reload content.
let revisionAtWorker = 'initial-worker'
let heartbeat = 'available'
let privateReads = 0
const delayedCheck = Promise.withResolvers()
const isolated = await createPreview(root, {
  ...requests,
  'people.list': { people: [] },
  'privacy.status': () => {
    if (heartbeat === 'unavailable') throw new Error('Worker offline')
    if (heartbeat === 'delayed') return delayedCheck.promise
    return { revision: revisionAtWorker }
  },
  'meeting.get': () => {
    privateReads++
    return { ...requests['meeting.get'](), report: { summary: revisionAtWorker, decisions: [] } }
  }
})
await isolated.press(rows[0].title)
await isolated.tick(5000)
assert.equal(privateReads, 1)
revisionAtWorker = 'after-dropped-withdrawal'
await isolated.tick(5000)
assert.doesNotMatch(isolated.html('dark'), /initial-worker/)
assert.match(isolated.html('dark'), /after-dropped-withdrawal/)
revisionAtWorker = 'restarted-worker'
await isolated.tick(5000)
assert.match(isolated.html('dark'), /restarted-worker/)
heartbeat = 'delayed'
await isolated.tick(5000)
heartbeat = 'unavailable'
await isolated.tick(5000)
delayedCheck.resolve({ revision: revisionAtWorker })
await isolated.tick(5000)
assert.match(isolated.html('dark'), /Meeting details unavailable/)
await isolated.press('Retry details')
assert.doesNotMatch(isolated.html('dark'), /restarted-worker/)
heartbeat = 'available'
await isolated.tick(5000)
assert.match(isolated.html('dark'), /restarted-worker/)
assert.equal(privateReads, 4)
