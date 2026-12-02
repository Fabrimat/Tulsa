import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildFfmpegArgs, defaultDevices, Recorder } from '../plugin/src/recorder.ts'

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-ffmpeg.mjs')
const fakeSpawn = (_cmd: string, args: string[]) => spawn(process.execPath, [FAKE, ...args], { stdio: ['pipe', 'ignore', 'pipe'] })

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-rec-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('buildFfmpegArgs', () => {
  it('records mic and system audio as two 16 kHz PCM channels, mic first', () => {
    const args = buildFfmpegArgs('linux', { mic: 'default', system: 'sink.monitor' }, '/tmp/x.wav')
    expect(args.slice(args.indexOf('-f'), args.indexOf('-f') + 4)).toEqual(['-f', 'pulse', '-i', 'default'])
    expect(args).toContain('sink.monitor')
    const filter = args[args.indexOf('-filter_complex') + 1]
    expect(filter).toContain('[mic][sys]join=inputs=2:channel_layout=stereo')
    expect(args.slice(-5)).toEqual(['pcm_s16le', '-ar', '16000', '-y', '/tmp/x.wav'])
    expect(args.at(-1)).toBe('/tmp/x.wav')
  })

  it('uses the right input format per platform', () => {
    expect(buildFfmpegArgs('darwin', defaultDevices('darwin'), 'o.wav')).toEqual(expect.arrayContaining(['avfoundation', ':BlackHole 2ch']))
    expect(buildFfmpegArgs('win32', defaultDevices('win32'), 'o.wav')).toEqual(expect.arrayContaining(['dshow', 'audio=Stereo Mix']))
  })

  it('needs both devices', () => {
    expect(() => buildFfmpegArgs('linux', { mic: 'default', system: ' ' }, 'o.wav')).toThrow(/system audio/)
  })
})

describe('Recorder', () => {
  it('starts, stops cleanly with "q" and reports the file size', async () => {
    const rec = new Recorder(fakeSpawn)
    const path = join(dir, 'm.wav')
    const state = await rec.start({ ffmpeg: 'ffmpeg', platform: 'linux', devices: defaultDevices('linux'), meetingId: 'm1', path })
    expect(state.meetingId).toBe('m1')
    expect(rec.state?.path).toBe(path)
    await expect(rec.start({ ffmpeg: 'ffmpeg', platform: 'linux', devices: defaultDevices('linux'), meetingId: 'm2', path })).rejects.toThrow(/already running/)
    const done = await rec.stop()
    expect(done.bytes).toBeGreaterThan(44)
    expect(rec.state).toBeNull()
    await expect(rec.stop()).rejects.toThrow(/No recording/)
  })

  it('reports a device error right away', async () => {
    const rec = new Recorder(fakeSpawn)
    await expect(
      rec.start({ ffmpeg: 'ffmpeg', platform: 'linux', devices: { mic: 'missing-device', system: 'x' }, meetingId: 'm', path: join(dir, 'x.wav') })
    ).rejects.toThrow(/stopped right away: \[pulse\] missing-device/)
    expect(rec.state).toBeNull()
  })
})

describe('Recorder concurrency', () => {
  it('two overlapping starts never spawn two recorders', async () => {
    let spawned = 0
    const rec = new Recorder((cmd, args) => {
      spawned++
      return fakeSpawn(cmd, args)
    })
    const opts = (p: string) => ({ ffmpeg: 'ffmpeg', platform: 'linux' as const, devices: defaultDevices('linux'), meetingId: 'm', path: join(dir, p) })
    const results = await Promise.allSettled([rec.start(opts('a.wav')), rec.start(opts('b.wav'))])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(spawned).toBe(1)
    await rec.stop()
  })

  it('abort kills a running recording and frees the slot', async () => {
    const rec = new Recorder(fakeSpawn)
    await rec.start({ ffmpeg: 'ffmpeg', platform: 'linux', devices: defaultDevices('linux'), meetingId: 'm', path: join(dir, 'a.wav') })
    rec.abort()
    expect(rec.state).toBeNull()
    await rec.start({ ffmpeg: 'ffmpeg', platform: 'linux', devices: defaultDevices('linux'), meetingId: 'm', path: join(dir, 'b.wav') })
    await rec.stop()
  })
})
