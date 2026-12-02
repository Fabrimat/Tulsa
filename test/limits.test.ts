import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config/config.ts'
import { IngestService } from '../src/ingest/service.ts'
import { Store } from '../src/store/store.ts'
import { FakeSttProvider } from '../src/stt/fake.ts'
import { DiskQuota, dirBytes, limitStt, QuotaExceededError, Semaphore } from '../src/util/limits.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-limits-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('limits config', () => {
  it('defaults to no limits (today behaviour), and reads the keys', () => {
    expect(loadConfig({}).limits).toEqual({ maxUploadBytes: 2 * 1024 ** 3, meetingMediaBytes: 0, totalMediaBytes: 0, sttJobs: 0, faceJobs: 0, liveSessions: 0 })
    const c = loadConfig({ TULSA_QUOTA_MEETING_BYTES: '1000', TULSA_QUOTA_TOTAL_BYTES: '5000', TULSA_MAX_STT_JOBS: '2', TULSA_MAX_FACE_JOBS: '1', TULSA_MAX_LIVE_SESSIONS: '3' })
    expect(c.limits).toMatchObject({ meetingMediaBytes: 1000, totalMediaBytes: 5000, sttJobs: 2, faceJobs: 1, liveSessions: 3 })
    expect(() => loadConfig({ TULSA_MAX_STT_JOBS: '-1' })).toThrow()
  })
})

describe('Semaphore', () => {
  it('runs at most max jobs at once, in order', async () => {
    const s = new Semaphore(2)
    let now = 0
    let peak = 0
    const order: number[] = []
    const job = (i: number) => () =>
      new Promise<number>((r) => {
        now++
        peak = Math.max(peak, now)
        setTimeout(() => {
          now--
          order.push(i)
          r(i)
        }, 10)
      })
    expect(await Promise.all([1, 2, 3, 4, 5].map((i) => s.run(job(i))))).toEqual([1, 2, 3, 4, 5])
    expect(peak).toBe(2)
    expect(s.running).toBe(0)
    expect(order.slice(0, 2).sort()).toEqual([1, 2])
  })

  it('frees the slot when a job fails, and 0 means no limit', async () => {
    const s = new Semaphore(1)
    await expect(s.run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(await s.run(async () => 'ok')).toBe('ok')
    const stt = new FakeSttProvider()
    expect(limitStt(stt, new Semaphore(0))).toBe(stt)
  })
})

describe('DiskQuota', () => {
  it('counts bytes per meeting and in total', () => {
    mkdirSync(join(dir, 'm1', 'sub'), { recursive: true })
    writeFileSync(join(dir, 'm1', 'a.wav'), Buffer.alloc(300))
    writeFileSync(join(dir, 'm1', 'sub', 'b'), Buffer.alloc(100))
    mkdirSync(join(dir, 'm2'))
    writeFileSync(join(dir, 'm2', 'c'), Buffer.alloc(500))
    expect(dirBytes(dir)).toBe(900)
    expect(new DiskQuota({ mediaDir: dir }).remaining('m1')).toBe(Infinity)
    expect(new DiskQuota({ mediaDir: dir, meetingBytes: 1000 }).remaining('m1')).toBe(600)
    expect(new DiskQuota({ mediaDir: dir, meetingBytes: 1000, totalBytes: 1000 }).remaining('m1')).toBe(100)
    expect(() => new DiskQuota({ mediaDir: dir, totalBytes: 900 }).check('m1')).toThrow(QuotaExceededError)
  })

  it('uploads stop at the quota and leave no partial file', async () => {
    const store = new Store({ dataDir: dir })
    const m = store.createMeeting({ title: 'q', clientTag: 'internal', settings: { cloudProcessing: false } })
    const quota = new DiskQuota({ mediaDir: store.mediaDir, meetingBytes: 1000 })
    const ingest = new IngestService({ store, stt: new FakeSttProvider(), quota })
    await ingest.saveUpload(m.id, 'small.wav', Readable.from([Buffer.alloc(600)]))
    await expect(ingest.saveUpload(m.id, 'big.wav', Readable.from([Buffer.alloc(600)]))).rejects.toThrow(/quota/)
    expect(readdirSync(join(store.mediaDir, m.id))).toEqual(['small.wav'])
    await ingest.saveUpload(m.id, 'fits.wav', Readable.from([Buffer.alloc(400)]))
    await expect(ingest.saveUpload(m.id, 'none.wav', Readable.from([Buffer.alloc(1)]))).rejects.toBeInstanceOf(QuotaExceededError)
    store.close()
  })
})
