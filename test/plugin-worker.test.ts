// The plugin worker, driven through a fake `orca` object against the real Tulsa HTTP API and /live.
// worker.ts only uses `orca/worker` for types, so it loads in plain Node; it is imported through a
// variable so the root typecheck doesn't need Orca's typings (only the desktop app ships them).
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type App } from '../src/app.ts'
import { loadConfig } from '../src/config/config.ts'
import { createHttpServer } from '../src/http/server.ts'
import { FakePillModel } from '../src/live/pill-model.ts'
import { LiveSessions } from '../src/live/session.ts'
import { FakeStreamingStt } from '../src/live/streaming-stt.ts'

const TOKEN = 'w'.repeat(32)
type Handler = (input: never) => Promise<unknown> | unknown

/** Just the parts of OrcaWorkerApi the worker uses, recording what it does. */
function fakeOrca() {
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, () => Promise<unknown>>()
  const settings = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  const posts: { topic: string; payload: Record<string, unknown> }[] = []
  const statusBar: Record<string, unknown>[] = []
  const orca = {
    panels: {
      handle: (name: string, fn: Handler) => void handlers.set(name, fn),
      post: (topic: string, payload: Record<string, unknown>) => void posts.push({ topic, payload })
    },
    commands: { register: (name: string, fn: () => Promise<unknown>) => void commands.set(name, fn) },
    settings: { get: async (k: string) => settings.get(k), set: async (k: string, v: unknown) => void settings.set(k, v) },
    secrets: { get: async (k: string) => secrets.get(k) ?? null, set: async (k: string, v: string) => void secrets.set(k, v) },
    host: {
      call: async (method: string, args: Record<string, unknown>) => {
        if (method === 'statusBar.update') statusBar.push(args)
      }
    },
    log: () => undefined
  }
  const call = async <T>(name: string, input: unknown = {}): Promise<T> => {
    const fn = handlers.get(name)
    if (!fn) throw new Error(`no handler ${name}`)
    return (await fn(input as never)) as T
  }
  return { orca, call, commands, settings, secrets, posts, statusBar }
}

let dir: string
let app: App
let server: Server
let live: LiveSessions
let url: string
let worker: {
  default: (orca: unknown) => void
  deactivate: () => void
  startCapture: (cap: unknown, opts: Record<string, unknown>) => Promise<'window' | 'region' | 'other'>
}
let o: ReturnType<typeof fakeOrca>
const pillModel = new FakePillModel()

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-plugin-worker-'))
  app = createApp(
    loadConfig({
      TULSA_DATA_DIR: join(dir, 'data'),
      TULSA_MEMORY_ROOT: join(dir, 'memory'),
      TULSA_STT_PROVIDER: 'fake',
      TULSA_LLM_PROVIDER: 'fake',
      TULSA_API_TOKEN: TOKEN
    })
  )
  live = new LiveSessions({
    store: app.store,
    stt: new FakeStreamingStt([{ afterBytes: 6400 * 5, speaker: 'S1', start: 0, end: 1, text: 'We decided to use the synthetic sample for the next review.' }]),
    pillModel,
    token: app.config.apiToken!
  })
  server = createHttpServer({ store: app.store, ingest: app.ingest, report: app.report, token: app.config.apiToken!, isLive: (id) => live.isLive(id) })
  server.on('upgrade', (req, socket, head) => {
    if (!live.handleUpgrade(req, socket, head)) socket.destroy()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const workerPath = '../plugin/src/worker.ts'
  worker = await import(workerPath)
  o = fakeOrca()
  worker.default(o.orca)
})
afterAll(async () => {
  worker.deactivate()
  await live.close()
  await new Promise((r) => server.close(r))
  app.close()
  rmSync(dir, { recursive: true, force: true })
})

/** An executable "ffmpeg" that runs one of the fixtures with this Node. */
function fakeFfmpeg(fixture: string): string {
  const path = join(dir, `ffmpeg-${fixture}`)
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, 'fixtures', fixture)}" "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

async function until(cond: () => boolean, ms = 5000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('plugin worker setup', () => {
  it('reports "not set up" until configured, then talks to Tulsa', async () => {
    expect(await o.call('tulsa.status')).toMatchObject({ hasToken: false, reachable: false })
    expect(await o.commands.get('tulsa.status')!()).toMatch(/not set up/)
    await expect(o.call('tulsa.configure', { url: 'ftp://x' })).rejects.toThrow(/http/)
    // F17: plain http only to loopback or Tailscale.
    await expect(o.call('tulsa.configure', { url: 'http://tulsa.example.com:8787' })).rejects.toMatchObject({ code: 'invalid' })
    await expect(o.call('meetings.list')).rejects.toMatchObject({ code: 'not_configured' })
    expect(await o.call('tulsa.configure', { url: `${url}/`, token: ` ${TOKEN} ` })).toMatchObject({ hasToken: true, reachable: true })
    // Stored without the trailing slash; the token goes to secrets, never settings.
    expect(o.settings.get('url')).toBe(url)
    expect([...o.settings.values()]).not.toContain(TOKEN)
    expect(o.secrets.get('apiToken')).toBe(TOKEN)
  })
})

describe('plugin worker', () => {
  beforeAll(async () => {
    await o.call('tulsa.configure', { url, token: TOKEN })
  })

  it('creates a meeting and lists it, notifying the panel', async () => {
    const { meeting } = await o.call<{ meeting: { id: string } }>('meeting.create', {
      title: 'Synthetic worker run',
      clientTag: 'internal',
      settings: { cloudProcessing: false }
    })
    const { meetings } = await o.call<{ meetings: { id: string }[] }>('meetings.list')
    expect(meetings.map((m) => m.id)).toContain(meeting.id)
    expect(o.posts).toContainEqual({ topic: 'meetings.changed', payload: { id: meeting.id } })
    expect(await o.commands.get('tulsa.status')!()).toMatch(/1 meeting\(s\)/)
  })

  it('maps a wrong token to "unauthorized"', async () => {
    await o.call('tulsa.configure', { token: 'x'.repeat(32) })
    await expect(o.call('meetings.list')).rejects.toMatchObject({ code: 'unauthorized' })
    await o.call('tulsa.configure', { token: TOKEN })
  })

  it.skipIf(process.platform === 'win32')('retries a saved room recording with its original layout', async () => {
    const meeting = app.store.createMeeting({ title: 'Synthetic room recovery', clientTag: 'internal', settings: { cloudProcessing: false } })
    o.settings.set('ffmpegPath', fakeFfmpeg('fake-ffmpeg.mjs'))
    await o.call('recording.start', { meetingId: meeting.id, mode: 'room' })
    o.secrets.set('apiToken', 'x'.repeat(32))
    try {
      await expect(o.call('recording.stop')).rejects.toMatchObject({ code: 'upload_failed' })
    } finally {
      o.secrets.set('apiToken', TOKEN)
    }
    expect(await o.call('recording.status')).toMatchObject({
      recording: false,
      recoveries: [{ meetingId: meeting.id, path: expect.stringMatching(/meeting\.wav$/) }]
    })
    await o.call('recording.retry', { meetingId: meeting.id })
    expect(app.store.getTranscript(meeting.id)?.layout).toBe('room')
    expect(await o.call('recording.status')).toEqual({ recording: false })
  })

  it.skipIf(process.platform === 'win32')('ends the live session and says why when audio capture dies', async () => {
    const m = app.store.createMeeting({ title: 'Live worker', clientTag: 'internal', settings: { cloudProcessing: false } })
    o.settings.set('ffmpegPath', fakeFfmpeg('fake-ffmpeg-dies.mjs'))
    const started = await o.call<{ live: boolean }>('live.start', { meetingId: m.id })
    expect(started.live).toBe(true)
    expect(o.statusBar.at(-1)?.tooltip).toMatch(/^Live listening: microphone and system audio\./)
    const liveStates = () => o.posts.filter((p) => p.topic === 'live.changed').map((p) => p.payload)
    const ended = () => liveStates().slice(liveStates().findIndex((s) => s.live === true)).some((s) => s.live === false)
    await until(ended)
    const notes = liveStates().map((s) => String(s.note ?? ''))
    expect(notes.some((n) => /audio capture stopped \(exit 1\): Audio device lost/.test(n))).toBe(true)
    expect(await o.call('live.status')).toMatchObject({ live: false })
    // Tulsa wrote what it heard before the capture died.
    await until(() => app.store.getTranscript(m.id) !== null && !live.isLive(m.id))
    expect(app.store.getTranscript(m.id)?.segments).toHaveLength(1)
    expect(o.statusBar.at(-1)).toMatchObject({ text: 'Tulsa' })
  })

  it.skipIf(process.platform === 'win32')('dismisses the live suggestion without stopping laptop capture or reporting a failure on normal stop', async () => {
    const m = app.store.createMeeting({ title: 'Live worker 2', clientTag: 'internal', settings: { cloudProcessing: false } })
    o.settings.set('ffmpegPath', fakeFfmpeg('fake-ffmpeg-pcm.mjs'))
    const before = o.posts.length
    const started = await o.call('live.start', { meetingId: m.id, mode: 'laptop' })
    expect(started).toMatchObject({ live: true, mode: 'laptop' })
    expect(o.statusBar.at(-1)?.tooltip).toMatch(/^Live listening: microphone and system audio\./)
    await expect(o.call('live.start', { meetingId: m.id })).rejects.toMatchObject({ code: 'busy' })
    await expect(o.call('recording.start', { meetingId: m.id })).rejects.toMatchObject({ code: 'busy' })
    await until(() => String(o.statusBar.at(-1)?.text).startsWith('Tulsa live: Decision:'))
    expect(String(o.statusBar.at(-1)?.text).length).toBeLessThanOrEqual(64)
    expect(o.statusBar.at(-1)?.tooltip).toBe('Live listening: microphone and system audio.')
    const { pills: [pill] } = await o.call<{ pills: { id: string }[] }>('live.status')
    expect(await o.call('live.feedback', { pillId: pill!.id, useful: true }))
      .toMatchObject({ live: true, pills: [{ useful: true }] })
    expect(await o.call('live.dismiss', { pillId: pill!.id }))
      .toMatchObject({ live: true, pills: [{ dismissed: true }] })
    expect(o.statusBar.at(-1)).toMatchObject({ text: 'Tulsa: live' })
    await o.call('live.stop')
    await until(() => !live.isLive(m.id))
    await new Promise((r) => setTimeout(r, 100))
    const notes = o.posts.slice(before).filter((p) => p.topic === 'live.changed').map((p) => String(p.payload.note ?? ''))
    expect(notes.some((n) => /capture stopped/.test(n))).toBe(false)
    expect(o.posts.slice(before).filter((p) => p.topic === 'live.changed').some((p) => 'lines' in p.payload)).toBe(false)
    expect(app.store.getTranscript(m.id)?.segments).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')('shows anonymous room voices while keeping the transcript and suggestions out of Orca', async () => {
    const meeting = app.store.createMeeting({ title: 'Room worker', clientTag: 'internal', settings: { cloudProcessing: false } })
    o.settings.set('ffmpegPath', fakeFfmpeg('fake-ffmpeg-pcm.mjs'))
    const before = o.posts.length
    const started = await o.call('live.start', { meetingId: meeting.id, mode: 'room' })
    expect(started).toMatchObject({ live: true, mode: 'room' })
    await until(() => Boolean(o.posts.slice(before).find((post) => post.topic === 'live.changed' && Array.isArray(post.payload.roomVoices) && post.payload.roomVoices.length)))
    expect(await o.call('live.status')).toMatchObject({
      live: true, mode: 'room', pills: [],
      roomVoices: [{ label: 'Voice 1', state: 'unverified' }]
    })
    expect(o.statusBar.at(-1)).toMatchObject({ text: 'Tulsa: live', tooltip: 'Live listening: room microphone.' })
    expect(await o.call('live.stop')).toMatchObject({ live: false, pills: [] })
    expect(await o.call('live.status')).not.toHaveProperty('roomVoices', expect.anything())
    expect(app.store.getTranscript(meeting.id)?.segments).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32').each(['laptop', 'room'])('discards buffered %s output after a withdrawal during startup', async (mode) => {
    const settings = { cloudProcessing: false }
    const meeting = app.store.createMeeting({ title: 'Synthetic deferred start', clientTag: 'internal', settings })
    const other = app.store.createMeeting({ title: 'Synthetic deferred withdrawal', clientTag: 'internal', settings })
    const person = app.store.createPerson('Synthetic deferred participant')
    let releaseStartup = () => {}
    let reachedStartupGate = () => {}
    const gate = new Promise<void>((resolve) => { releaseStartup = resolve })
    const waiting = new Promise<void>((resolve) => { reachedStartupGate = resolve })
    const get = o.orca.settings.get
    o.settings.set('ffmpegPath', fakeFfmpeg('fake-ffmpeg-pcm.mjs'))
    o.orca.settings.get = async (key) => {
      if (key === 'ffmpegPath') {
        reachedStartupGate()
        await gate
      }
      return get(key)
    }
    const start = o.call('live.start', { meetingId: meeting.id, mode })
    try {
      await waiting
      expect(await o.call('live.status')).toMatchObject({ live: false })
      expect(live.isLive(meeting.id)).toBe(true)
      await o.call('notice.record', { meetingId: other.id, personId: person.id, consent: 'withdrawn' })
      const before = o.posts.length
      releaseStartup()
      await start
      const firstLive = o.posts.slice(before).find((post) => post.topic === 'live.changed' && post.payload.live)
      expect(firstLive?.payload).toMatchObject({ mode, pills: [] })
      expect(firstLive?.payload.roomVoices).toBeUndefined()
      if (mode === 'laptop') {
        expect(firstLive?.payload.pillPrivacy).toBe('paused')
        expect(o.posts.slice(before).some((post) => post.payload.pillPrivacy === 'allowed')).toBe(false)
      } else {
        await until(() => o.posts.slice(before).some((post) => post.topic === 'live.changed' && Array.isArray(post.payload.roomVoices)))
      }
    } finally {
      releaseStartup()
      await start.catch(() => undefined)
      if ((await o.call<{ live: boolean }>('live.status')).live) await o.call('live.stop')
      o.orca.settings.get = get
      app.store.liftBiometricOptOut(person.id)
    }
  })

  it.skipIf(process.platform === 'win32')('fences the room roster after a cross-meeting refusal until Tulsa answers', async () => {
    const settings = { cloudProcessing: false }
    const meeting = app.store.createMeeting({ title: 'Synthetic room fence', clientTag: 'internal', settings })
    const other = app.store.createMeeting({ title: 'Synthetic room refusal', clientTag: 'internal', settings })
    const person = app.store.createPerson('Synthetic room participant')
    o.settings.set('ffmpegPath', fakeFfmpeg('fake-ffmpeg-pcm.mjs'))
    try {
      await o.call('live.start', { meetingId: meeting.id, mode: 'room' })
      await until(() => o.posts.some((post) => post.topic === 'live.changed' && post.payload.meetingId === meeting.id && Array.isArray(post.payload.roomVoices) && post.payload.roomVoices.length > 0))
      const before = o.posts.length
      const result = await o.call<{ privacyRevision: string }>('notice.record', {
        meetingId: other.id, personId: person.id, consent: 'refused'
      })
      expect(await o.call('privacy.status')).toEqual({ revision: result.privacyRevision })
      expect(o.posts[before]).toEqual({ topic: 'privacy.changed', payload: { revision: result.privacyRevision } })
      expect(o.posts[before + 1]).toMatchObject({ topic: 'live.changed', payload: { live: true, pills: [] } })
      expect(o.posts[before + 1]?.payload.roomVoices).toBeUndefined()
      await until(() => o.posts.slice(before + 2).some((post) => post.topic === 'live.changed' && Array.isArray(post.payload.roomVoices)))
      expect(await o.call('live.status')).toMatchObject({ live: true, roomVoices: [{ label: 'Voice 1', state: 'unverified' }] })
    } finally {
      if ((await o.call<{ live: boolean }>('live.status')).live) await o.call('live.stop')
      app.store.liftBiometricOptOut(person.id)
    }
  })

  it.skipIf(process.platform === 'win32')('clears cached laptop suggestions after a cross-meeting withdrawal and starts restricted capture without pills', async () => {
    const settings = { cloudProcessing: false }
    const meeting = app.store.createMeeting({ title: 'Synthetic laptop', clientTag: 'internal', settings })
    const other = app.store.createMeeting({ title: 'Synthetic consent', clientTag: 'internal', settings })
    const person = app.store.createPerson('Synthetic participant')
    o.settings.set('ffmpegPath', fakeFfmpeg('fake-ffmpeg-pcm.mjs'))
    try {
      await o.call('live.start', { meetingId: meeting.id })
      await until(() => String(o.statusBar.at(-1)?.text).startsWith('Tulsa live: Decision:'))
      expect(await o.call('live.status')).toMatchObject({ live: true, pillPrivacy: 'allowed', pills: [{ kind: 'decision' }] })
      const before = o.posts.length
      await o.call('notice.record', { meetingId: other.id, personId: person.id, consent: 'withdrawn' })
      await until(() => o.posts.slice(before).some((post) => post.topic === 'live.changed' && post.payload.pillPrivacy === 'paused'))
      expect(await o.call('live.status')).toMatchObject({ live: true, pillPrivacy: 'paused', pills: [] })
      expect(o.statusBar.at(-1)).toMatchObject({ text: 'Tulsa: live' })
      await o.call('live.stop')

      const restricted = app.store.createMeeting({ title: 'Restricted laptop', clientTag: 'internal', settings })
      const calls = pillModel.calls
      expect(await o.call('live.start', { meetingId: restricted.id })).toMatchObject({ live: true, pillPrivacy: 'paused', pills: [] })
      await o.call('live.stop')
      expect(app.store.getTranscript(restricted.id)?.segments).toHaveLength(1)
      expect(pillModel.calls).toBe(calls)
      expect(app.store.listLivePills(restricted.id)).toEqual([])
    } finally {
      if ((await o.call<{ live: boolean }>('live.status')).live) await o.call('live.stop')
      app.store.liftBiometricOptOut(person.id)
    }
  })
})

it('uses the previous suggestion after dismissal and keeps suggestion details out of the tooltip', async () => {
  const statusBarPath = '../plugin/src/capture-status-bar.ts'
  const { captureStatusBar } = await import(statusBarPath)
  const first = { id: 'a', kind: 'action', text: 'Bring the synthetic sample.', why: 'Private rationale', sources: [], at: 0, latencyMs: 0 }
  const latest = { ...first, id: 'b', text: 'A new synthetic sample '.repeat(5) }
  const live = { live: true, mode: 'laptop' as const, pillPrivacy: 'allowed' as const, pills: [first, latest] }
  const item = captureStatusBar(live)
  expect(item.text).toMatch(/^Tulsa live: A new synthetic sample .*\.\.\.$/)
  expect(item.text.length).toBeLessThanOrEqual(64)
  expect(item.tooltip).toBe('Live listening: microphone and system audio.')
  expect(captureStatusBar({ ...live, pills: [first, { ...latest, dismissed: true }] })).toMatchObject({
    text: 'Tulsa live: Bring the synthetic sample.',
    tooltip: item.tooltip
  })


})

describe('Linux window capture', () => {
  it('follows the window, and falls back to its region when ffmpeg is too old for -window_id', async () => {
    const { ScreenCapture } = await import('../plugin/src/screen-capture.ts')
    const { spawn } = await import('node:child_process')
    const runs: string[][] = []
    // "Old ffmpeg": exits at once on -window_id, runs fine with a region.
    const cap = new ScreenCapture((_cmd, args) => {
      runs.push(args)
      const script = args.includes('-window_id')
      ? 'process.stderr.write("Unrecognized option window_id\\n"); process.exit(1)'
      : 'process.stdin.on("data", () => process.exit(0)); setInterval(() => {}, 1000)'
      return spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] })
    })
    const target = { platform: 'linux', display: ':0.0', region: { x: 100, y: 50, width: 1280, height: 720 }, windowId: '0x3a00003' }
    const how = await worker.startCapture(cap, { ffmpeg: 'ffmpeg', target, mode: 'changes', sink: { sendScreen: () => undefined }, onExit: () => undefined })
    expect(how).toBe('region')
    expect(runs[0]).toContain('-window_id')
    expect(runs[1]).toEqual(expect.arrayContaining(['-video_size', '1280x720', ':0.0+100,50']))
    await cap.stop()

    const modern = new ScreenCapture(() => spawn(process.execPath, ['-e', 'process.stdin.on("data", () => process.exit(0)); setInterval(() => {}, 1000)'], { stdio: ['pipe', 'pipe', 'pipe'] }))
    expect(await worker.startCapture(modern, { ffmpeg: 'ffmpeg', target, mode: 'faces', sink: { sendScreen: () => undefined }, onExit: () => undefined })).toBe('window')
    await modern.stop()
  })
})
