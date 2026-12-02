import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { classifyUpload, IngestService, safeFileName, UploadError } from '../src/ingest/service.ts'
import { ProcessingNotAllowedError } from '../src/privacy/policy.ts'
import { Store } from '../src/store/store.ts'
import { FakeSttProvider } from '../src/stt/fake.ts'
import type { SttProvider } from '../src/stt/provider.ts'

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name))

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-ingest-'))
  store = new Store({ dataDir: dir })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A cloud-located fake, to exercise the cloud switch without network. */
function cloudFake(): SttProvider & { calls: unknown[] } {
  const inner = new FakeSttProvider()
  return { name: 'fake-cloud', location: 'cloud:fake', calls: inner.calls, transcribe: (a, i) => inner.transcribe(a, i) }
}

describe('IngestService', () => {
  it('imports a transcript locally even with cloud processing off', async () => {
    const ingest = new IngestService({ store, stt: cloudFake() })
    const m = store.createMeeting({ title: 'Plan', clientTag: 'internal', settings: { cloudProcessing: false } })
    const t = await ingest.ingestUpload(m.id, 'teams.vtt', Readable.from(fixture('teams.vtt')))
    expect(t.producedBy).toBe('import:vtt')
    expect(store.getMeeting(m.id)?.status).toBe('transcribed')
    expect(store.listParticipants(m.id).map((p) => p.name)).toEqual(['Alex Sample', 'Blake Example'])
    expect(store.listProcessing(m.id)).toMatchObject([{ step: 'import', location: 'local' }])
  })

  it('refuses cloud STT when cloud processing is off, and sends nothing', async () => {
    const stt = cloudFake()
    const ingest = new IngestService({ store, stt })
    const m = store.createMeeting({ title: 'Plan', clientTag: 'acme', settings: { cloudProcessing: false } })
    await expect(ingest.ingestUpload(m.id, 'call.m4a', Readable.from(Buffer.alloc(32)))).rejects.toBeInstanceOf(
      ProcessingNotAllowedError
    )
    expect(stt.calls).toHaveLength(0)
    expect(store.listProcessing(m.id)).toEqual([])
    expect(store.getTranscript(m.id)).toBeUndefined()
  })

  it('transcribes media with the provider and records where it ran', async () => {
    const stt = cloudFake()
    const ingest = new IngestService({ store, stt })
    const m = store.createMeeting({ title: 'Plan', clientTag: 'acme', settings: { cloudProcessing: true } })
    const t = await ingest.ingestUpload(m.id, '../../evil name.m4a', Readable.from(Buffer.alloc(32)))
    expect(t.producedBy).toBe('stt:fake-cloud')
    expect(t.segments).toHaveLength(3)
    expect(stt.calls).toHaveLength(1)
    expect(existsSync(join(dir, 'media', m.id, 'evil_name.m4a'))).toBe(true)
    expect(store.listProcessing(m.id)).toMatchObject([{ step: 'stt', location: 'cloud:fake' }])
  })

  it('enforces the upload size limit and cleans up', async () => {
    const ingest = new IngestService({ store, stt: new FakeSttProvider(), maxUploadBytes: 10 })
    const m = store.createMeeting({ title: 'Plan', clientTag: 'internal', settings: { cloudProcessing: false } })
    await expect(ingest.saveUpload(m.id, 'a.wav', Readable.from(Buffer.alloc(100)))).rejects.toMatchObject({ status: 413 })
    expect(existsSync(join(dir, 'media', m.id, 'a.wav'))).toBe(false)
  })

  it('names speakers and rejects unknown labels', async () => {
    const ingest = new IngestService({ store, stt: new FakeSttProvider() })
    const m = store.createMeeting({ title: 'Plan', clientTag: 'internal', settings: { cloudProcessing: false } })
    await ingest.ingestUpload(m.id, 'x.wav', Readable.from(Buffer.alloc(8)))
    const t = ingest.nameSpeakers(m.id, { S1: 'Alex Sample' })
    expect(t.speakerNames).toEqual({ S1: 'Alex Sample' })
    expect(() => ingest.nameSpeakers(m.id, { S9: 'Nobody' })).toThrow(UploadError)
  })

  it('deleting a meeting removes its media', async () => {
    const ingest = new IngestService({ store, stt: new FakeSttProvider() })
    const m = store.createMeeting({ title: 'Plan', clientTag: 'internal', settings: { cloudProcessing: false } })
    await ingest.ingestUpload(m.id, 'x.wav', Readable.from(Buffer.alloc(8)))
    await ingest.deleteMeeting(m.id)
    expect(existsSync(join(dir, 'media', m.id))).toBe(false)
    expect(store.getMeeting(m.id)).toBeUndefined()
  })

  it('rejects unknown file types and meetings', async () => {
    expect(() => classifyUpload('x.exe')).toThrow(/Unsupported/)
    const ingest = new IngestService({ store, stt: new FakeSttProvider() })
    await expect(ingest.ingestUpload('nope', 'a.vtt', Readable.from(Buffer.from('WEBVTT')))).rejects.toMatchObject({ status: 404 })
  })

  it('sanitises file names', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd')
    expect(safeFileName('C:\\x\\.hidden')).toBe('hidden')
    expect(safeFileName('weird name (1).mp3')).toBe('weird_name_1_.mp3')
  })
})

describe('IngestService with the laptop layout', () => {
  it('names the mic channel after the owner and records the layout', async () => {
    const stt = new FakeSttProvider()
    const ingest = new IngestService({ store, stt, ownerName: 'Sam Organizer' })
    const m = store.createMeeting({ title: 'Rec', clientTag: 'internal', settings: { cloudProcessing: false } })
    const t = await ingest.ingestUpload(m.id, 'meeting.wav', Readable.from(Buffer.alloc(64)), { layout: 'mic-system' })
    expect(stt.calls[0]?.layout).toBe('mic-system')
    expect(t.speakerNames).toEqual({ M1: 'Sam Organizer' })
    expect(t.segments.map((s) => s.speaker)).toEqual(['M1', 'S2', 'M1'])
    expect(store.listProcessing(m.id)[0]?.detail).toContain('mic-system')
  })
})

describe('atomic uploads', () => {
  it('a failed upload with the same name never deletes the earlier file', async () => {
    const ingest = new IngestService({ store, stt: new FakeSttProvider(), maxUploadBytes: 100 })
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const first = await ingest.saveUpload(m.id, 'call.wav', Readable.from(Buffer.alloc(50, 1)))
    await expect(ingest.saveUpload(m.id, 'call.wav', Readable.from(Buffer.alloc(500)))).rejects.toMatchObject({ status: 413 })
    expect(readFileSync(first)).toEqual(Buffer.alloc(50, 1))
    const { readdirSync } = await import('node:fs')
    expect(readdirSync(join(dir, 'media', m.id))).toEqual(['call.wav']) // no leftover .part file
  })

  it('a second upload with the same name gets a new name; live.wav is reserved', async () => {
    const ingest = new IngestService({ store, stt: new FakeSttProvider() })
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const a = await ingest.saveUpload(m.id, 'call.wav', Readable.from(Buffer.alloc(8)))
    const b = await ingest.saveUpload(m.id, 'call.wav', Readable.from(Buffer.alloc(8)))
    const c = await ingest.saveUpload(m.id, 'live.wav', Readable.from(Buffer.alloc(8)))
    expect([a, b, c].map((p) => p.split('/').pop())).toEqual(['call.wav', 'call-2.wav', 'live-2.wav'])
  })
})
