// Mode B screen understanding, laptop side: captures ONLY the meeting window (Windows, by title)
// or a chosen region (macOS/Linux), never the whole desktop. ffmpeg's own scene-change filter
// decides when the screen changed, so no image library is needed here. JPEGs go to Tulsa, which
// describes them and keeps only the text. No Orca imports: tested from the main repo.
import { spawn, type ChildProcess } from 'node:child_process'

/** Same as recorder.ts spawnFailure (kept local: this file loads without the others). */
function spawnFailure(err: Error): string {
  return (err as NodeJS.ErrnoException).code === 'ENOENT'
    ? 'ffmpeg was not found. Install it, or set the ffmpeg setting to the full path of ffmpeg (ffmpeg.exe on Windows)'
    : err.message
}

export type ScreenTarget =
  /** gdigrab needs the window's exact title (Teams titles look like "Meeting with X | Microsoft Teams"). */
  | { platform: 'win32'; windowTitle: string }
  | { platform: 'win32'; region: Region }
  | { platform: 'darwin'; screen: number; region: Region }
  /**
   * Linux/Xorg. With `windowId`, x11grab records that window only and follows it when it
   * moves (`-window_id`, ffmpeg 5.1 or newer); `region` is the fallback for older ffmpeg.
   */
  | { platform: 'linux'; display: string; region: Region; windowId?: string }

export interface Region {
  x: number
  y: number
  width: number
  height: number
}

/** "x,y,w,h" -> Region, or null when missing or invalid. */
export function parseRegion(text: string | undefined): Region | null {
  const parts = (text ?? '').split(',').map((p) => Number(p.trim()))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0)) return null
  const [x, y, width, height] = parts as [number, number, number, number]
  return width >= 64 && height >= 64 ? { x, y, width, height } : null
}

/** How different a frame must be (ffmpeg scene score, 0..1) to count as a new screen. */
export const SCENE_THRESHOLD = 0.08

/**
 * `changes`: first frame, then only frames that differ (screen understanding).
 * `faces`: one frame every 10 s, smaller (live face identification).
 */
export function buildScreenFfmpegArgs(target: ScreenTarget, mode: 'changes' | 'faces' = 'changes'): string[] {
  let input: string[]
  let crop = ''
  if (target.platform === 'win32' && 'region' in target) {
    const r = target.region
    // A region of the desktop (where the meeting window is), never the whole desktop.
    input = ['-f', 'gdigrab', '-framerate', '1', '-offset_x', String(r.x), '-offset_y', String(r.y), '-video_size', `${r.width}x${r.height}`, '-i', 'desktop']
  } else if (target.platform === 'win32') {
    if (!target.windowTitle.trim()) throw new Error('Set the meeting window title to capture')
    input = ['-f', 'gdigrab', '-framerate', '1', '-i', `title=${target.windowTitle.trim()}`]
  } else if (target.platform === 'darwin') {
    const r = target.region
    input = ['-f', 'avfoundation', '-capture_cursor', '0', '-framerate', '1', '-i', `${target.screen}:none`]
    crop = `crop=${r.width}:${r.height}:${r.x}:${r.y},`
  } else if (target.windowId !== undefined) {
    if (!/^0x[0-9a-f]{1,8}$/i.test(target.windowId)) throw new Error('Invalid X11 window id')
    if (!/^[A-Za-z0-9.:-]*$/.test(target.display)) throw new Error('Invalid X display')
    input = ['-f', 'x11grab', '-framerate', '1', '-window_id', target.windowId, '-i', target.display]
  } else {
    const r = target.region
    input = ['-f', 'x11grab', '-framerate', '1', '-video_size', `${r.width}x${r.height}`, '-i', `${target.display}+${r.x},${r.y}`]
  }
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'error',
    ...input,
    // First frame, then only frames that differ enough from the previous one.
    '-vf',
    mode === 'faces'
      ? `${crop}fps=1/10,scale='min(960\\,iw)':-2`
      : `${crop}select='eq(n\\,0)+gt(scene\\,${SCENE_THRESHOLD})',scale='min(1280\\,iw)':-2`,
    '-fps_mode',
    'vfr',
    '-c:v',
    'mjpeg',
    '-q:v',
    '6',
    '-f',
    'image2pipe',
    'pipe:1'
  ]
}

/** Splits an MJPEG byte stream into JPEG images (SOI 0xFFD8 ... EOI 0xFFD9). */
export class JpegSplitter {
  #buf: Buffer = Buffer.alloc(0)
  static readonly MAX = 4 * 1024 * 1024

  push(chunk: Buffer): Buffer[] {
    this.#buf = Buffer.concat([this.#buf, chunk])
    const out: Buffer[] = []
    for (;;) {
      const start = this.#buf.indexOf(Buffer.from([0xff, 0xd8]))
      if (start < 0) {
        this.#buf = Buffer.alloc(0)
        break
      }
      const end = this.#buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2)
      if (end < 0) {
        this.#buf = this.#buf.subarray(start)
        // Never grow without bound on a broken stream.
        if (this.#buf.length > JpegSplitter.MAX) this.#buf = Buffer.alloc(0)
        break
      }
      out.push(Buffer.from(this.#buf.subarray(start, end + 2)))
      this.#buf = this.#buf.subarray(end + 2)
    }
    return out
  }
}

export interface ScreenSink {
  sendScreen(jpeg: Uint8Array): void
}

/** Runs the screen ffmpeg and forwards changed screens, at most one every `minIntervalMs`. */
export class ScreenCapture {
  #child: ChildProcess | null = null
  #lastSent = -Infinity

  // Plain fields, no parameter properties: plugin files must survive type-stripping loaders.
  readonly spawner: (cmd: string, args: string[]) => ChildProcess
  readonly minIntervalMs: number
  readonly now: () => number

  constructor(
    spawner: (cmd: string, args: string[]) => ChildProcess = (cmd, args) => spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] }),
    minIntervalMs = 5000,
    now: () => number = Date.now
  ) {
    this.spawner = spawner
    this.minIntervalMs = minIntervalMs
    this.now = now
  }

  get running(): boolean {
    return this.#child !== null
  }

  /**
   * Starts ffmpeg and waits briefly: a wrong window title or device makes ffmpeg exit at once,
   * and that error is thrown here instead of failing silently. `onExit` reports a later stop.
   */
  async start(opts: { ffmpeg: string; args: string[]; sink: ScreenSink; onExit?: (message: string) => void }): Promise<void> {
    if (this.#child) throw new Error('Screen capture is already running')
    const child = this.spawner(opts.ffmpeg, opts.args)
    this.#child = child
    let stderr = ''
    const splitter = new JpegSplitter()
    child.stdout?.on('data', (d: Buffer) => {
      for (const jpeg of splitter.push(d)) {
        const t = this.now()
        if (t - this.#lastSent < this.minIntervalMs || jpeg.length > 1024 * 1024) continue
        this.#lastSent = t
        opts.sink.sendScreen(new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.length))
      }
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-2000)
    })
    const last = () => stderr.trim().split('\n').pop() ?? ''
    const exited = new Promise<number | null>((r) => {
      child.once('exit', (code) => r(code))
      child.once('error', (err) => {
        stderr = spawnFailure(err)
        r(-1)
      })
    })
    const early = await Promise.race([exited, new Promise<'running'>((r) => setTimeout(() => r('running'), 800))])
    if (early !== 'running') {
      if (this.#child === child) this.#child = null
      throw new Error(`ffmpeg stopped right away${last() ? `: ${last()}` : ''}`)
    }
    void exited.then(() => {
      if (this.#child === child) {
        this.#child = null
        opts.onExit?.(`screen capture stopped${last() ? `: ${last()}` : ''}`)
      }
    })
  }

  async stop(timeoutMs = 3000): Promise<void> {
    const child = this.#child
    if (!child) return
    this.#child = null
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    child.stdin?.write('q')
    child.stdin?.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    await exited
    clearTimeout(timer)
  }

  abort(): void {
    this.#child?.kill('SIGKILL')
    this.#child = null
  }
}
