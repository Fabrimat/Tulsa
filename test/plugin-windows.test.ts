// Windows (x64 and ARM64) behaviour of the plugin's capture code. Most checks run everywhere with
// win32 stubbed; the `runIf(win32)` ones need a real Windows host (CI: windows-latest and
// windows-11-arm) because they go through the real command-line quoting and PowerShell.
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildFfmpegArgs, buildLiveFfmpegArgs, cleanPath, listDshowAudioDevices, parseDshowDevices, Recorder, spawnFailure } from '../plugin/src/recorder.ts'
import { buildScreenFfmpegArgs, ScreenCapture } from '../plugin/src/screen-capture.ts'
import { powershellArgs, POWERSHELL_UTF8, windowsWindows, WINDOW_LIST_SCRIPT } from '../plugin/src/window-finder.ts'

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-ffmpeg-argv.mjs')
const isWin = process.platform === 'win32'

// Every ffmpeg the worker starts is recorded, then run as the fake with the very same arguments.
const spawned = vi.hoisted(() => [] as { cmd: string; args: string[] }[])
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  const { join: joinPath } = await import('node:path')
  const fake = joinPath(import.meta.dirname, 'fixtures', 'fake-ffmpeg-argv.mjs')
  return {
    ...real,
    spawn: (cmd: string, args: string[], opts: Parameters<typeof real.spawn>[2]) => {
      spawned.push({ cmd, args })
      return real.spawn(process.execPath, [fake, ...args], opts)
    },
    execFile: (cmd: string, args: string[], opts: object, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      spawned.push({ cmd, args })
      return real.execFile(process.execPath, [fake, ...args], opts, cb)
    }
  }
})
// This file's own processes skip the mock.
const { spawn: realSpawn, execFile: realExecFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
const realRun = (cmd: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    realExecFile(cmd, args, { timeout: 30_000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
  )

const MIC = 'Microphone Array (Synthetic Audio)'
const SYSTEM = 'CABLE Output (VB-Audio Virtual Cable)'

describe('Windows command lines', () => {
  it('records two DirectShow inputs, mic first, into a WAV', () => {
    expect(buildFfmpegArgs('win32', { mic: MIC, system: SYSTEM }, 'C:\\Users\\me\\AppData\\Local\\Temp\\tulsa-rec-x\\meeting.wav')).toEqual([
      '-hide_banner', '-nostats', '-loglevel', 'error',
      '-f', 'dshow', '-i', `audio=${MIC}`,
      '-f', 'dshow', '-i', `audio=${SYSTEM}`,
      '-filter_complex',
      '[0:a]aformat=channel_layouts=mono,aresample=16000[mic];[1:a]aformat=channel_layouts=mono,aresample=16000[sys];[mic][sys]join=inputs=2:channel_layout=stereo[out]',
      '-map', '[out]', '-c:a', 'pcm_s16le', '-ar', '16000',
      '-y', 'C:\\Users\\me\\AppData\\Local\\Temp\\tulsa-rec-x\\meeting.wav'
    ])
  })

  it('streams live PCM on stdout and records a room mic alone', () => {
    expect(buildLiveFfmpegArgs('win32', { mic: MIC, system: SYSTEM }).slice(-5)).toEqual(['-f', 's16le', '-flush_packets', '1', 'pipe:1'])
    const room = buildFfmpegArgs('win32', { mic: MIC, system: '' }, 'r.wav', 'room')
    expect(room.filter((a) => a === 'dshow')).toHaveLength(1)
    expect(room).toContain(`audio=${MIC}`)
  })

  it('captures the meeting window by title, or a desktop region, with gdigrab', () => {
    const title = 'Weekly sync | Microsoft Teams'
    expect(buildScreenFfmpegArgs({ platform: 'win32', windowTitle: ` ${title} ` }).slice(4, 11)).toEqual(['-f', 'gdigrab', '-framerate', '1', '-i', `title=${title}`, '-vf'])
    const region = buildScreenFfmpegArgs({ platform: 'win32', region: { x: 10, y: 20, width: 1280, height: 720 } }, 'faces')
    expect(region).toEqual(expect.arrayContaining(['-offset_x', '10', '-offset_y', '20', '-video_size', '1280x720', '-i', 'desktop']))
  })
})

describe('Windows helpers', () => {
  it('drops the quotes "Copy as path" adds', () => {
    expect(cleanPath('"C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe"')).toBe('C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe')
    expect(cleanPath('  C:\\ffmpeg\\ffmpeg.exe ')).toBe('C:\\ffmpeg\\ffmpeg.exe')
    expect(cleanPath('"')).toBe('"')
  })

  it('reads DirectShow device names in the current and the older ffmpeg format', () => {
    const current = [
      '[dshow @ 0000020] "Integrated Camera" (video)',
      '[dshow @ 0000020]   Alternative name "@device_pnp_\\\\?\\usb#vid"',
      `[dshow @ 0000020] "${MIC}" (audio)`,
      '[dshow @ 0000020]   Alternative name "@device_cm_{X}\\wave_{Y}"',
      '[dshow @ 0000020] "Capture Card" (audio, video)',
      '[dshow @ 0000020] "Data Only" (data)',
      '[dshow @ 0000020] "Nothing" (none)'
    ].join('\r\n')
    expect(parseDshowDevices(current)).toEqual([
      { name: 'Integrated Camera', kind: 'video' },
      { name: MIC, kind: 'audio' },
      { name: 'Capture Card', kind: 'audio' },
      { name: 'Capture Card', kind: 'video' }
    ])
    const older = [
      '[dshow @ 01] DirectShow video devices (some may be both video and audio devices)',
      '[dshow @ 01]  "Integrated Camera"',
      '[dshow @ 01]     Alternative name "@device_pnp_x"',
      '[dshow @ 01] DirectShow audio devices',
      '[dshow @ 01]  "Stereo Mix (Realtek(R) Audio)"',
      '[dshow @ 01]     Alternative name "@device_cm_y"'
    ].join('\r\n')
    expect(parseDshowDevices(older)).toEqual([
      { name: 'Integrated Camera', kind: 'video' },
      { name: 'Stereo Mix (Realtek(R) Audio)', kind: 'audio' }
    ])
  })

  it('says plainly when ffmpeg is missing', async () => {
    expect(spawnFailure(Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }))).toMatch(/^ffmpeg was not found/)
    const rec = new Recorder((cmd, args) => realSpawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] }))
    const missing = join(tmpdir(), 'no-such-dir-tulsa', isWin ? 'ffmpeg.exe' : 'ffmpeg')
    await expect(rec.start({ ffmpeg: missing, platform: 'win32', devices: { mic: MIC, system: SYSTEM }, meetingId: 'm', path: join(tmpdir(), 'x.wav') })).rejects.toThrow(
      /ffmpeg stopped right away: ffmpeg was not found/
    )
    const screen = new ScreenCapture((cmd, args) => realSpawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] }))
    await expect(screen.start({ ffmpeg: missing, args: [], sink: { sendScreen: () => undefined } })).rejects.toThrow(/ffmpeg was not found/)
  })

  it('asks PowerShell for UTF-8, so en dashes and zero-width spaces in titles survive', async () => {
    const args = powershellArgs(WINDOW_LIST_SCRIPT)
    expect(args.at(-1)).toBe(POWERSHELL_UTF8 + WINDOW_LIST_SCRIPT)
    expect(args).toEqual(expect.arrayContaining(['-NoProfile', '-NonInteractive']))
    const windows = await windowsWindows(async (cmd, a) => {
      expect(cmd).toBe('powershell.exe')
      expect(a).toEqual(args)
      return 'chrome\tMeet – abc-defg-hij – Google Chrome\r\nmsedge\tWeekly sync | Microsoft Teams - Microsoft\u200b Edge\r\n'
    })
    expect(windows[0]).toEqual({ owner: 'chrome', title: 'Meet – abc-defg-hij – Google Chrome' })
  })
})

describe.runIf(isWin)('on a real Windows host', () => {
  it('Windows PowerShell runs and returns UTF-8', async () => {
    expect(await realRun('powershell.exe', powershellArgs('[string][char]0x2013 + [char]0x200B + [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture'))).toMatch(
      /^–\u200b(X64|Arm64)\r?\n?$/
    )
    // The window list itself runs (a CI runner may have no windows with a title).
    expect(Array.isArray(await windowsWindows(realRun))).toBe(true)
    // A cold Windows PowerShell start takes several seconds on a CI runner.
  }, 60_000)

  it('device names and window titles reach ffmpeg unchanged through Windows command-line quoting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tulsa-win-'))
    try {
      const out = join(dir, 'meeting.wav')
      const args = buildFfmpegArgs('win32', { mic: 'Mic "Pro" (USB)\\', system: 'Système – Ünïcode & ^%PATH%' }, out)
      const child: ChildProcess = realSpawn(process.execPath, [FAKE, ...args], { stdio: ['pipe', 'ignore', 'pipe'] })
      const exited = new Promise((r) => child.once('exit', r))
      for (let i = 0; i < 100 && !existsSync(`${out}.argv.json`); i++) await new Promise((r) => setTimeout(r, 50))
      child.stdin?.end('q')
      await exited
      expect(JSON.parse(readFileSync(`${out}.argv.json`, 'utf8'))).toEqual(args)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the worker on Windows (smoke)', () => {
  let server: Server
  let url = ''
  let worker: { default: (orca: unknown) => void; deactivate: () => void }
  const handlers = new Map<string, (input: never) => unknown>()
  const settings = new Map<string, unknown>()
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

  beforeAll(async () => {
    // Only the call the worker makes before recording: GET /meetings/<id>.
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ meeting: { id: req.url?.split('/').pop(), settings: {} } }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    if (!isWin) Object.defineProperty(process, 'platform', { value: 'win32' })
    const workerPath = '../plugin/src/worker.ts'
    worker = await import(workerPath)
    settings.set('url', url)
    worker.default({
      panels: { handle: (n: string, fn: (input: never) => unknown) => void handlers.set(n, fn), post: () => undefined },
      commands: { register: () => undefined },
      settings: { get: async (k: string) => settings.get(k), set: async (k: string, v: unknown) => void settings.set(k, v) },
      secrets: { get: async () => 'w'.repeat(32), set: async () => undefined },
      host: { call: async () => undefined },
      log: () => undefined
    })
  })
  afterAll(async () => {
    worker.deactivate()
    Object.defineProperty(process, 'platform', realPlatform)
    await new Promise((r) => server.close(r))
  })
  const call = (name: string, input: unknown) => handlers.get(name)!(input as never)

  it('builds the dshow command line from the settings and passes it to ffmpeg intact', async () => {
    settings.set('ffmpegPath', '"C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe"')
    settings.set('micDevice', MIC)
    settings.set('systemDevice', SYSTEM)
    spawned.length = 0
    expect(await call('recording.start', { meetingId: 'm-win' })).toMatchObject({ recording: true, meetingId: 'm-win' })
    expect(spawned).toHaveLength(1)
    const { cmd, args } = spawned[0]!
    // The quotes from "Copy as path" are gone; spawn() takes the path as is.
    expect(cmd).toBe('C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe')
    const out = args.at(-1)!
    expect(dirname(out)).toMatch(/tulsa-rec-/)
    expect(args).toEqual(buildFfmpegArgs('win32', { mic: MIC, system: SYSTEM }, out))
    // What the (fake) ffmpeg process really received.
    expect(JSON.parse(readFileSync(`${out}.argv.json`, 'utf8'))).toEqual(args)
    worker.deactivate()
    // The killed fake may still hold the file for a moment on Windows.
    rmSync(dirname(out), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('a wrong device name fails with the names this PC has, not "Tulsa is not reachable"', async () => {
    settings.set('ffmpegPath', 'ffmpeg')
    settings.set('micDevice', '')
    spawned.length = 0
    const err = await Promise.resolve(call('recording.start', { meetingId: 'm-win2' })).catch((e: unknown) => e as Error & { code: string })
    expect(err).toMatchObject({ code: 'capture_failed' })
    expect((err as Error).message).toMatch(/^ffmpeg stopped right away: /)
    expect((err as Error).message).toContain(`Audio devices on this PC: "${MIC}", "${SYSTEM}"`)
    expect(spawned.at(-1)).toEqual({ cmd: 'ffmpeg', args: ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'] })
  })

  it('lists no devices (and never throws) when ffmpeg cannot run', async () => {
    expect(await listDshowAudioDevices('ffmpeg', async () => Promise.reject(new Error('boom')))).toEqual([])
  })
})
