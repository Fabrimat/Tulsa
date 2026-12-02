import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildScreenFfmpegArgs, JpegSplitter, parseRegion, ScreenCapture } from '../plugin/src/screen-capture.ts'

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-ffmpeg-mjpeg.mjs')
const jpeg = (t: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(t), Buffer.from([0xff, 0xd9])])

describe('screen capture args', () => {
  it('captures only the meeting window on Windows, a region elsewhere, with scene-change selection', () => {
    const win = buildScreenFfmpegArgs({ platform: 'win32', windowTitle: 'Microsoft Teams' })
    expect(win).toEqual(expect.arrayContaining(['gdigrab', 'title=Microsoft Teams']))
    expect(win.join(' ')).not.toContain('desktop')
    const vf = win[win.indexOf('-vf') + 1]!
    expect(vf).toContain("select='eq(n\\,0)+gt(scene\\,0.08)'")
    expect(win.at(-1)).toBe('pipe:1')
    const mac = buildScreenFfmpegArgs({ platform: 'darwin', screen: 1, region: { x: 10, y: 20, width: 800, height: 600 } })
    expect(mac[mac.indexOf('-vf') + 1]).toMatch(/^crop=800:600:10:20,/)
    const lin = buildScreenFfmpegArgs({ platform: 'linux', display: ':0.0', region: { x: 0, y: 0, width: 1280, height: 720 } })
    expect(lin).toEqual(expect.arrayContaining(['x11grab', '1280x720', ':0.0+0,0']))
    expect(() => buildScreenFfmpegArgs({ platform: 'win32', windowTitle: ' ' })).toThrow(/window title/)
  })

  it('on Linux, records the window itself when its id is known', () => {
    const region = { x: 100, y: 50, width: 1280, height: 720 }
    const args = buildScreenFfmpegArgs({ platform: 'linux', display: ':0.0', region, windowId: '0x3a00003' })
    expect(args.slice(args.indexOf('-f'), args.indexOf('-i') + 2)).toEqual(['-f', 'x11grab', '-framerate', '1', '-window_id', '0x3a00003', '-i', ':0.0'])
    expect(args).not.toContain('-video_size')
    expect(() => buildScreenFfmpegArgs({ platform: 'linux', display: ':0.0', region, windowId: '0x1; rm' })).toThrow(/window id/)
    expect(() => buildScreenFfmpegArgs({ platform: 'linux', display: ':0 -f x', region, windowId: '0x1' })).toThrow(/display/)
  })

  it('parses regions strictly', () => {
    expect(parseRegion('0,0,1280,720')).toEqual({ x: 0, y: 0, width: 1280, height: 720 })
    expect(parseRegion('')).toBeNull()
    expect(parseRegion('0,0,10,10')).toBeNull()
    expect(parseRegion('a,b,c,d')).toBeNull()
  })
})

describe('JpegSplitter', () => {
  it('splits an MJPEG stream across chunk boundaries', () => {
    const s = new JpegSplitter()
    const all = Buffer.concat([jpeg('one'), jpeg('two')])
    expect(s.push(all.subarray(0, 5))).toEqual([])
    expect(s.push(all.subarray(5)).map((b) => b.subarray(3, -2).toString())).toEqual(['one', 'two'])
  })
})

describe('ScreenCapture', () => {
  it('forwards changed screens at most once per interval', async () => {
    let clock = 0
    const sent: string[] = []
    const cap = new ScreenCapture(() => spawn(process.execPath, [FAKE], { stdio: ['pipe', 'pipe', 'pipe'] }), 5000, () => (clock += 3000))
    await cap.start({ ffmpeg: 'ffmpeg', args: [], sink: { sendScreen: (j) => sent.push(Buffer.from(j).subarray(3, -2).toString()) } })
    await new Promise((r) => setTimeout(r, 200))
    await cap.stop()
    // Clock advances 3 s per frame: A at 3 s (sent), B at 6 s (too soon), C at 9 s (sent).
    expect(sent).toEqual(['Slide A: roadmap', 'Slide C: dates'])
  })
})

describe('face frame capture args', () => {
  it('samples the meeting window every 10 s, no scene filter', () => {
    const a = buildScreenFfmpegArgs({ platform: 'win32', windowTitle: 'Zoom Meeting' }, 'faces')
    const vf = a[a.indexOf('-vf') + 1]!
    expect(vf).toContain('fps=1/10')
    expect(vf).not.toContain('scene')
    expect(a).toContain('title=Zoom Meeting')
  })
})

describe('screen capture failures are not silent', () => {
  it('reports ffmpeg exiting at start (e.g. no window with that title)', async () => {
    const cap = new ScreenCapture(() =>
      spawn(process.execPath, ['-e', 'process.stderr.write("[gdigrab] Cannot find window Teams\\n"); process.exit(1)'], { stdio: ['pipe', 'pipe', 'pipe'] })
    )
    await expect(cap.start({ ffmpeg: 'ffmpeg', args: [], sink: { sendScreen: () => undefined } })).rejects.toThrow(/Cannot find window Teams/)
    expect(cap.running).toBe(false)
  })

  it('captures a desktop region on Windows when set', () => {
    const a = buildScreenFfmpegArgs({ platform: 'win32', region: { x: 100, y: 50, width: 1280, height: 720 } })
    expect(a).toEqual(expect.arrayContaining(['gdigrab', '-offset_x', '100', '-offset_y', '50', '-video_size', '1280x720', 'desktop']))
  })
})
