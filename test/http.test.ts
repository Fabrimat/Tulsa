import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHttpServer } from '../src/http/server.ts'
import { IngestService } from '../src/ingest/service.ts'
import { ReportService } from '../src/report/service.ts'
import { FakeLlmProvider } from '../src/report/fake.ts'
import { Store } from '../src/store/store.ts'
import { FakeSttProvider } from '../src/stt/fake.ts'
import { Secret } from '../src/util/secret.ts'

const TOKEN = 't'.repeat(32)
const ADMIN = 'a'.repeat(32)
let dir: string
let store: Store
let server: Server
let base: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-http-'))
  store = new Store({ dataDir: dir })
  const ingest = new IngestService({ store, stt: new FakeSttProvider() })
  const report = new ReportService({ store, llm: new FakeLlmProvider(), memoryRoot: dir })
  server = createHttpServer({ store, ingest, report, token: new Secret(TOKEN), adminToken: new Secret(ADMIN), humanApprovals: true })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  await new Promise((r) => server.close(r))
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const auth = { authorization: `Bearer ${TOKEN}` }
const json = { ...auth, 'content-type': 'application/json' }

describe('HTTP API', () => {
  it('serves health without auth and rejects other calls without the token', async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200)
    expect((await fetch(`${base}/meetings`)).status).toBe(401)
    expect((await fetch(`${base}/meetings`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
  })

  it('approves a proposed item only with the admin token and matching meeting', async () => {
    const make = () => store.createMeeting({ title: 'Synthetic', clientTag: 'internal', settings: { cloudProcessing: false } })
    const meeting = make()
    const other = make()
    const item = store.addActionItem({ meetingId: meeting.id, text: 'Review synthetic notes' })
    const { approvalRef } = store.issueApprovalRef(item.id, 'sample-item')
    const approve = (meetingId: string, token: string) => fetch(
      `${base}/meetings/${meetingId}/action-items/${item.id}/approve`,
      { method: 'POST', headers: { authorization: `Bearer ${token}` } }
    )
    expect((await approve(meeting.id, TOKEN)).status).toBe(403)
    expect((await approve(other.id, ADMIN)).status).toBe(404)
    const result = await approve(meeting.id, ADMIN)
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ actionItem: { id: item.id, status: 'approved' } })
    expect((await approve(meeting.id, ADMIN)).status).toBe(409)
    expect(store.db.prepare('SELECT approval_ref_hash FROM action_items WHERE id = ?').get(item.id))
      .toMatchObject({ approval_ref_hash: null })
    expect(() => store.decideActionItem(item.id, 'rejected', approvalRef)).toThrow()
  })

  it('rejects a proposed item exactly like approval', async () => {
    const make = () => store.createMeeting({ title: 'Synthetic', clientTag: 'internal', settings: { cloudProcessing: false } })
    const meeting = make()
    const other = make()
    const item = store.addActionItem({ meetingId: meeting.id, text: 'Review synthetic rejection' })
    const { approvalRef } = store.issueApprovalRef(item.id, 'sample-item')
    const reject = (meetingId: string, token: string) => fetch(
      `${base}/meetings/${meetingId}/action-items/${item.id}/reject`,
      { method: 'POST', headers: { authorization: `Bearer ${token}` } }
    )
    expect((await reject(meeting.id, TOKEN)).status).toBe(403)
    expect((await reject(other.id, ADMIN)).status).toBe(404)
    const result = await reject(meeting.id, ADMIN)
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ actionItem: { id: item.id, status: 'rejected' } })
    expect((await reject(meeting.id, ADMIN)).status).toBe(409)
    expect(store.db.prepare('SELECT approval_ref_hash FROM action_items WHERE id = ?').get(item.id))
      .toMatchObject({ approval_ref_hash: null })
    expect(() => store.decideActionItem(item.id, 'approved', approvalRef)).toThrow()
  })

  it('blocks approvals under participant exclusions and withholds an item if consent changes after approval', async () => {
    const meeting = store.createMeeting({ title: 'Synthetic', clientTag: 'internal', settings: { cloudProcessing: false } })
    const person = store.createPerson('Synthetic participant')
    const item = store.addActionItem({ meetingId: meeting.id, text: 'Review private synthetic notes' })
    const approve = () => fetch(`${base}/meetings/${meeting.id}/action-items/${item.id}/approve`, {
      method: 'POST', headers: { authorization: `Bearer ${ADMIN}` }
    })

    store.recordConsent(meeting.id, person.id, 'refused')
    expect((await approve()).status).toBe(409)
    expect(store.listActionItems({ meetingId: meeting.id })[0]?.status).toBe('proposed')
    store.recordConsent(meeting.id, person.id, 'given')

    const writeMemoryNote = vi.spyOn(ReportService.prototype, 'writeMemoryNote').mockImplementationOnce(async () => {
      expect(store.listActionItems({ meetingId: meeting.id })[0]?.status).toBe('approved')
      store.recordConsent(meeting.id, person.id, 'withdrawn')
      return undefined
    })
    try {
      const result = await approve()
      expect(result.status).toBe(409)
      expect(await result.json()).toEqual({
        error: 'Decision recorded. Action item output unavailable while Tulsa cannot verify participant exclusions.'
      })
      expect(store.listActionItems({ meetingId: meeting.id })[0]?.status).toBe('approved')
    } finally {
      writeMemoryNote.mockRestore()
    }
  })

  it('creates a meeting, uploads a transcript and reads it back', async () => {
    const created = await fetch(`${base}/meetings`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ title: 'Synthetic sync', clientTag: 'internal', settings: { cloudProcessing: false } })
    })
    expect(created.status).toBe(201)
    const { meeting } = (await created.json()) as { meeting: { id: string } }

    const up = await fetch(`${base}/meetings/${meeting.id}/upload?filename=teams.vtt`, {
      method: 'POST',
      headers: auth,
      body: readFileSync(join(import.meta.dirname, 'fixtures', 'teams.vtt'))
    })
    expect(up.status).toBe(201)
    expect(await up.json()).toMatchObject({ producedBy: 'import:vtt', segments: 3, speakers: 2 })

    const got = (await (await fetch(`${base}/meetings/${meeting.id}`, { headers: auth })).json()) as {
      transcript: { segments: unknown[] }
      processing: { step: string; location: string }[]
    }
    expect(got.transcript.segments).toHaveLength(3)
    expect(got.processing).toMatchObject([{ step: 'import', location: 'local' }])

    const list = (await (await fetch(`${base}/meetings?client=internal`, { headers: auth })).json()) as { meetings: unknown[] }
    expect(list.meetings).toHaveLength(1)
  })

  it('validates the list limit (400, never 500)', async () => {
    for (let i = 0; i < 3; i++) store.createMeeting({ title: `M${i}`, clientTag: 'internal', settings: { cloudProcessing: false } })
    for (const bad of ['abc', '0', '-1', '2.5', '501', 'Infinity']) {
      const r = await fetch(`${base}/meetings?limit=${bad}`, { headers: auth })
      expect(r.status, bad).toBe(400)
      expect(((await r.json()) as { error: string }).error).toMatch(/limit/)
    }
    const ok = (await (await fetch(`${base}/meetings?limit=2`, { headers: auth })).json()) as { meetings: unknown[] }
    expect(ok.meetings).toHaveLength(2)
    expect((await fetch(`${base}/meetings?limit=`, { headers: auth })).status).toBe(200)
  })

  it('includes participation computed from the transcript', async () => {
    const m = store.createMeeting({ title: 'Synthetic', clientTag: 'internal', settings: { cloudProcessing: false } })
    const none = (await (await fetch(`${base}/meetings/${m.id}`, { headers: auth })).json()) as { participation: unknown; brief: { recentMeetings: unknown[] } | null }
    expect(none.participation).toBeNull()
    // No transcript yet: the brief is there instead (nothing earlier with this client).
    expect(none.brief?.recentMeetings).toEqual([])
    store.saveTranscript({
      meetingId: m.id,
      segments: [
        { speaker: 'S1', start: 0, end: 30, text: 'Synthetic opening.' },
        { speaker: 'S2', start: 30, end: 40, text: 'A question?' }
      ],
      speakerNames: { S1: 'Alex Sample' },
      producedBy: 'import:txt',
      createdAt: new Date().toISOString()
    })
    const d = (await (await fetch(`${base}/meetings/${m.id}`, { headers: auth })).json()) as { participation: { speakers: { name?: string; share: number; questions: number }[] } }
    expect((d as unknown as { brief: unknown }).brief).toBeNull()
    expect(d.participation.speakers.map((s) => [s.name, s.share, s.questions])).toEqual([
      ['Alex Sample', 0.75, 0],
      [undefined, 0.25, 1]
    ])
  })

  it('rejects stale consent after another meeting records an opt-out', async () => {
    const person = store.createPerson('Synthetic person')
    const first = store.createMeeting({ title: 'First', clientTag: 'internal', settings: { cloudProcessing: false } })
    const second = store.createMeeting({ title: 'Second', clientTag: 'internal', settings: { cloudProcessing: false } })
    const consent = (id: string, value: string) => fetch(`${base}/meetings/${id}/notices`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ personId: person.id, notified: false, consent: value })
    })
    expect((await consent(first.id, 'given')).status).toBe(200)
    expect((await consent(second.id, 'withdrawn')).status).toBe(200)
    expect((await consent(first.id, 'given')).status).toBe(409)
    expect((await consent(second.id, 'unknown')).status).toBe(409)
    expect(store.biometricOptOuts()).toContain(person.id)
    expect(store.getNotice(second.id, person.id)?.biometricConsent).toBe('withdrawn')
    store.liftBiometricOptOut(person.id)
    expect((await consent(first.id, 'given')).status).toBe(200)
  })

  it('withholds unlinked and excluded voices after a cross-meeting opt-out and recomputes participation', async () => {
    const retained = store.createPerson('Verified voice')
    const excluded = store.createPerson('Excluded voice')
    const recorded = store.createMeeting({ title: 'Recorded', clientTag: 'internal', settings: { cloudProcessing: false } })
    const later = store.createMeeting({ title: 'Later', clientTag: 'internal', settings: { cloudProcessing: false } })
    const get = async () => {
      const result = await fetch(`${base}/meetings/${recorded.id}`, { headers: auth })
      expect(result.status).toBe(200)
      return result.json() as Promise<Record<string, unknown>>
    }
    const transcript = {
      meetingId: recorded.id,
      segments: [
        { speaker: 'S1', start: 0, end: 5, text: 'Verified contribution.' },
        { speaker: 'S2', start: 2, end: 12, text: 'Excluded contribution.' },
        { speaker: 'S3', start: 12, end: 42, text: 'Unlinked contribution.' }
      ],
      speakerNames: { S1: 'Verified voice', S2: 'Excluded voice', S3: 'Manual label' },
      voiceMatches: { S1: retained.id, S2: excluded.id },
      producedBy: 'stt:local',
      createdAt: new Date().toISOString()
    }
    store.saveTranscript(transcript)
    store.saveReport({
      meetingId: recorded.id,
      summary: 'Excluded contribution from the saved report.',
      decisions: [],
      producedBy: 'fake',
      createdAt: transcript.createdAt
    })
    store.addActionItem({ meetingId: recorded.id, text: 'Excluded contribution from the saved action.' })
    const unrestricted = await get()
    expect(unrestricted.participation).toMatchObject({ talkSeconds: 45 })
    expect(unrestricted).toMatchObject({
      speakerExposureRestricted: false,
      report: { summary: 'Excluded contribution from the saved report.' },
      actionItems: [{ text: 'Excluded contribution from the saved action.' }]
    })
    store.recordConsent(later.id, excluded.id, 'refused')
    expect(store.getTranscript(recorded.id)?.voiceMatches).toEqual({ S1: retained.id })
    const detail = await get()
    expect(detail).toMatchObject({
      speakerExposureRestricted: true,
      transcript: { segments: [transcript.segments[0]], speakerNames: { S1: 'Verified voice' } },
      participation: { durationSeconds: 5, talkSeconds: 5, speakers: [{ speaker: 'S1', share: 1, interruptions: 0 }] },
      commitments: [],
      report: null,
      actionItems: []
    })
    expect(JSON.stringify(detail)).not.toMatch(/Excluded contribution|Unlinked contribution|Manual label/)
    const named = await fetch(`${base}/meetings/${recorded.id}/speakers`, {
      method: 'PUT', headers: json, body: JSON.stringify({ S1: 'Renamed verified voice' })
    })
    expect(named.status).toBe(200)
    const namedDetail: unknown = await named.json()
    expect(namedDetail).toMatchObject({
      transcript: { segments: [transcript.segments[0]], speakerNames: { S1: 'Renamed verified voice' } }
    })
    expect(JSON.stringify(namedDetail)).not.toMatch(/Excluded contribution|Unlinked contribution|Manual label/)
    expect(store.getTranscript(recorded.id)?.segments).toHaveLength(3)

    store.saveTranscript({ ...transcript, voiceMatches: {} })
    expect(await get()).toMatchObject({ speakerExposureRestricted: true, participation: null, transcript: { segments: [], speakerNames: {} } })
    expect(store.getTranscript(recorded.id)?.segments).toHaveLength(3)

    // The remaining transcript can be fully verified while saved results still quote
    // the previous transcript. Redacting only when a segment is filtered leaks those results.
    store.saveTranscript({ ...transcript, segments: [transcript.segments[0]!], voiceMatches: { S1: retained.id } })
    expect(await get()).toMatchObject({
      speakerExposureRestricted: true,
      transcript: { segments: [transcript.segments[0]], speakerNames: { S1: 'Verified voice' } },
      report: null,
      actionItems: []
    })
    const rewrite = await fetch(`${base}/meetings/${recorded.id}/report`, { method: 'POST', headers: auth })
    expect(rewrite.status).toBe(409)
    expect(store.getReport(recorded.id)?.summary).toBe('Excluded contribution from the saved report.')
    expect(store.listActionItems({ meetingId: recorded.id })).toHaveLength(1)

    const upcoming = store.createMeeting({ title: 'Upcoming', clientTag: 'internal', settings: { cloudProcessing: false } })
    const upcomingDetail = await fetch(`${base}/meetings/${upcoming.id}`, { headers: auth })
    expect(await upcomingDetail.json()).toMatchObject({ speakerExposureRestricted: true, brief: null })
  })

  it('requires an explicit cloud choice', async () => {
    const res = await fetch(`${base}/meetings`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ title: 'x', clientTag: 'internal', settings: {} })
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('settings.cloudProcessing')
  })

  it('updates settings and deletes meetings', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const patched = await fetch(`${base}/meetings/${m.id}/settings`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ faceTracking: true })
    })
    expect(((await patched.json()) as { meeting: { settings: { faceTracking: boolean } } }).meeting.settings.faceTracking).toBe(true)
    expect((await fetch(`${base}/meetings/${m.id}`, { method: 'DELETE', headers: auth })).status).toBe(403)
    expect((await fetch(`${base}/meetings/${m.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })).status).toBe(200)
    expect((await fetch(`${base}/meetings/${m.id}`, { headers: auth })).status).toBe(404)
  })

  it('returns 409 when a cloud provider is refused by the meeting switch', async () => {
    // FakeSttProvider is local, so swap in a cloud-located one.
    await new Promise((r) => server.close(r))
    const cloud = new FakeSttProvider()
    const ingest = new IngestService({
      store,
      stt: { name: 'c', location: 'cloud:x', transcribe: (a, i) => cloud.transcribe(a, i) }
    })
    const report = new ReportService({ store, llm: new FakeLlmProvider(), memoryRoot: dir })
    server = createHttpServer({ store, ingest, report, token: new Secret(TOKEN), adminToken: new Secret(ADMIN), humanApprovals: true })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const m = store.createMeeting({ title: 'x', clientTag: 'acme', settings: { cloudProcessing: false } })
    const res = await fetch(`${base}/meetings/${m.id}/upload?filename=a.wav`, { method: 'POST', headers: auth, body: Buffer.alloc(16) })
    expect(res.status).toBe(409)
    expect(cloud.calls).toHaveLength(0)
  })
})

describe('HTTP hardening', () => {
  it('refuses to start without a token', () => {
    const ingest = new IngestService({ store, stt: new FakeSttProvider() })
    expect(() => createHttpServer({ store, ingest, token: undefined as unknown as Secret })).toThrow(/TULSA_API_TOKEN/)
  })

  it('requires a JSON content type on JSON endpoints', async () => {
    const res = await fetch(`${base}/meetings`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/plain' },
      body: JSON.stringify({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    })
    expect(res.status).toBe(415)
  })
})

describe('HTTP upload layout', () => {
  it('accepts layout=mic-system and rejects unknown layouts', async () => {
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const bad = await fetch(`${base}/meetings/${m.id}/upload?filename=a.wav&layout=weird`, { method: 'POST', headers: auth, body: Buffer.alloc(16) })
    expect(bad.status).toBe(400)
    const ok = await fetch(`${base}/meetings/${m.id}/upload?filename=a.wav&layout=mic-system`, { method: 'POST', headers: auth, body: Buffer.alloc(16) })
    expect(ok.status).toBe(201)
    const room = await fetch(`${base}/meetings/${m.id}/upload?filename=b.wav&layout=room`, { method: 'POST', headers: auth, body: Buffer.alloc(16) })
    expect(room.status).toBe(201)
    expect(store.getTranscript(m.id)?.layout).toBe('room')
  })
})

describe('HTTP delete during a live session', () => {
  it('is refused with 409', async () => {
    await new Promise((r) => server.close(r))
    const ingest = new IngestService({ store, stt: new FakeSttProvider() })
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    server = createHttpServer({ store, ingest, token: new Secret(TOKEN), isLive: (id) => id === m.id })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    expect((await fetch(`${base}/meetings/${m.id}`, { method: 'DELETE', headers: auth })).status).toBe(409)
    expect(store.getMeeting(m.id)).toBeDefined()
  })
})

describe('HTTP roles and throttling (F8, F16)', () => {
  it('deleting a meeting needs the admin token when one is set; failures get throttled', async () => {
    const { AuthThrottle } = await import('../src/util/throttle.ts')
    const ADMIN = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7'
    const s2 = createHttpServer({ store, ingest: new IngestService({ store, stt: new FakeSttProvider() }), token: new Secret(TOKEN), adminToken: new Secret(ADMIN), throttle: new AuthThrottle({ maxFailures: 3 }) })
    await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r))
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const asApi = await fetch(`${b2}/meetings/${m.id}`, { method: 'DELETE', headers: auth })
    expect(asApi.status).toBe(403)
    expect(store.getMeeting(m.id)).toBeDefined()
    expect((await fetch(`${b2}/meetings`, { headers: { authorization: `Bearer ${ADMIN}` } })).status).toBe(200)
    expect((await fetch(`${b2}/meetings/${m.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })).status).toBe(200)
    for (let i = 0; i < 3; i++) expect((await fetch(`${b2}/meetings`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
    // Blocked now, even with the right token.
    expect((await fetch(`${b2}/meetings`, { headers: auth })).status).toBe(429)
    expect((await fetch(`${b2}/meetings`)).status).toBe(429)
    await new Promise((r) => s2.close(r))
  })

  it('does not count requests without a credential as failed attempts', async () => {
    const { AuthThrottle } = await import('../src/util/throttle.ts')
    const s2 = createHttpServer({ store, ingest: new IngestService({ store, stt: new FakeSttProvider() }), token: new Secret(TOKEN), throttle: new AuthThrottle({ maxFailures: 3 }) })
    await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r))
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`
    for (let i = 0; i < 10; i++) {
      expect((await fetch(`${b2}/meetings`)).status).toBe(401)
      expect((await fetch(`${b2}/meetings`, { headers: { authorization: 'Bearer ' } })).status).toBe(401)
      expect((await fetch(`${b2}/meetings`, { method: 'OPTIONS' })).status).toBe(401)
    }
    expect((await fetch(`${b2}/meetings`, { headers: auth })).status).toBe(200)
    await new Promise((r) => s2.close(r))
  })
})
