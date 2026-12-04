// Laptop-side meeting recording with ffmpeg: the microphone and the system audio (what the other
// participants say) as two separate channels of one WAV file. Channel 0 is the mic, channel 1 the
// system audio, so Tulsa can tell "me" from "them" without any biometrics.
// No Orca imports: the main repo's test suite tests this file directly.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { stat } from 'node:fs/promises'

export type Platform = 'darwin' | 'linux' | 'win32'

export interface DeviceConfig {
  /** Microphone. macOS: avfoundation audio device name or index; Linux: PulseAudio/PipeWire
   *  source ("default"); Windows: DirectShow device name. */
  mic: string
  /** System audio. macOS: a loopback device such as "BlackHole 2ch"; Linux: the sink monitor,
   *  e.g. "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor"; Windows: "Stereo Mix" or a
   *  virtual capture device. */
  system: string
}

/** Sensible starting points; the person adjusts them in the plugin settings. */
export function defaultDevices(platform: Platform): DeviceConfig {
  switch (platform) {
    case 'darwin':
      return { mic: 'default', system: 'BlackHole 2ch' }
    case 'win32':
      return { mic: 'Microphone', system: 'Stereo Mix' }
    default:
      return { mic: 'default', system: 'default.monitor' }
  }
}

function input(platform: Platform, device: string): string[] {
  switch (platform) {
    case 'darwin':
      // avfoundation: "<video>:<audio>"; empty video means audio only.
      return ['-f', 'avfoundation', '-i', `:${device}`]
    case 'win32':
      return ['-f', 'dshow', '-i', `audio=${device}`]
    default:
      return ['-f', 'pulse', '-i', device]
  }
}

/**
 * A path typed in a setting or a field, without the double quotes Windows Explorer adds with
 * "Copy as path" ("C:\\Tools\\ffmpeg.exe"). spawn() takes the path as is, so quotes would break it.
 */
export function cleanPath(text: string): string {
  const t = text.trim()
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).trim() : t
}

/** What a failed spawn() means for the person: a missing ffmpeg is the usual cause. */
export function spawnFailure(err: Error): string {
  return (err as NodeJS.ErrnoException).code === 'ENOENT'
    ? 'ffmpeg was not found. Install it, or set the ffmpeg setting to the full path of ffmpeg (ffmpeg.exe on Windows)'
    : err.message
}

/**
 * Windows DirectShow device names from `ffmpeg -list_devices true -f dshow -i dummy` (stderr).
 * Handles both formats: ffmpeg 5+ tags each line `"Name" (audio)`; older builds list audio devices
 * under a "DirectShow audio devices" heading. "Alternative name" lines are skipped.
 */
export function parseDshowDevices(output: string): { name: string; kind: 'audio' | 'video' }[] {
  const out: { name: string; kind: 'audio' | 'video' }[] = []
  let section: 'audio' | 'video' | null = null
  for (const line of output.split(/\r?\n/)) {
    if (/DirectShow video devices/i.test(line)) section = 'video'
    else if (/DirectShow audio devices/i.test(line)) section = 'audio'
    if (/Alternative name/i.test(line)) continue
    // ffmpeg 5+: `"Name" (audio)`, `(audio, video)` or `(none)`; older builds: just `"Name"`.
    const m = /\]\s+"(.+)"(?:\s+\(([^)]*)\))?\s*$/.exec(line)
    if (!m?.[1]) continue
    const kinds = (m[2] ?? '').split(',').map((k) => k.trim()).filter((k): k is 'audio' | 'video' => k === 'audio' || k === 'video')
    if (m[2] !== undefined) for (const kind of kinds) out.push({ name: m[1], kind })
    else if (section) out.push({ name: m[1], kind: section })
  }
  return out
}

/** Lists Windows audio capture devices with this ffmpeg; empty when it cannot (never throws). */
export function listDshowAudioDevices(
  ffmpeg: string,
  run: (cmd: string, args: string[]) => Promise<string> = (cmd, args) =>
    new Promise((resolve) =>
      // ffmpeg always exits with an error here ("dummy" is no file): the list is on stderr either way.
      execFile(cmd, args, { timeout: 10_000, windowsHide: true }, (err, _stdout, stderr) => resolve(err && !stderr ? '' : String(stderr)))
    )
): Promise<string[]> {
  return run(ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'])
    .then((text) => [...new Set(parseDshowDevices(text).filter((d) => d.kind === 'audio').map((d) => d.name))])
    .catch(() => [])
}

/** 16 kHz is what speech models use; WAV/PCM keeps the file decodable without ffmpeg on the server. */
export const SAMPLE_RATE = 16000

/**
 * How the meeting is captured.
 * - `laptop`: an online call. The microphone (you) and the system audio (the others) on two channels.
 * - `room`: an in-person meeting. One microphone in the room picks up everyone; Tulsa tells the
 *   voices apart by diarization. No system audio.
 */
export type AudioMode = 'laptop' | 'room'

/**
 * Room mode: one input. A recording is mono. A live stream keeps the 2-channel wire format, with
 * the room microphone on channel 0 and silence on channel 1 (Tulsa reads channel 0 only).
 */
function roomArgs(platform: Platform, device: string, outPath: string): string[] {
  if (!device.trim()) throw new Error('A room microphone device is needed')
  const live = outPath === '-'
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'error',
    ...input(platform, device),
    '-filter_complex',
    `[0:a]aformat=channel_layouts=mono,aresample=${SAMPLE_RATE}${live ? ',pan=stereo|c0=c0|c1=0*c0' : ''}[out]`,
    '-map',
    '[out]',
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(SAMPLE_RATE),
    ...(live ? ['-f', 's16le', '-flush_packets', '1', 'pipe:1'] : ['-y', outPath])
  ]
}

export function buildFfmpegArgs(platform: Platform, devices: DeviceConfig, outPath: string, mode: AudioMode = 'laptop'): string[] {
  if (mode === 'room') return roomArgs(platform, devices.mic, outPath)
  if (!devices.mic.trim() || !devices.system.trim()) throw new Error('Both a microphone and a system audio device are needed')
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'error',
    ...input(platform, devices.mic),
    ...input(platform, devices.system),
    '-filter_complex',
    `[0:a]aformat=channel_layouts=mono,aresample=${SAMPLE_RATE}[mic];` +
      `[1:a]aformat=channel_layouts=mono,aresample=${SAMPLE_RATE}[sys];` +
      '[mic][sys]join=inputs=2:channel_layout=stereo[out]',
    '-map',
    '[out]',
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(SAMPLE_RATE),
    ...(outPath === '-' ? ['-f', 's16le', '-flush_packets', '1', 'pipe:1'] : ['-y', outPath])
  ]
}

/** Same capture, raw PCM s16le (16 kHz, 2 channels) on stdout, for live sessions. */
export function buildLiveFfmpegArgs(platform: Platform, devices: DeviceConfig, mode: AudioMode = 'laptop'): string[] {
  return buildFfmpegArgs(platform, devices, '-', mode)
}

export interface RecordingState {
  meetingId: string
  path: string
  startedAt: number
  /** How it was captured: decides the layout Tulsa transcribes it with. */
  mode: AudioMode
}

export type Spawner = (cmd: string, args: string[]) => ChildProcess

/**
 * One recording at a time. `stop()` asks ffmpeg to finish cleanly ("q" on stdin) so the WAV
 * header is written, and kills it only if it does not exit in time.
 */
export class Recorder {
  #child: ChildProcess | null = null
  /** Set synchronously at the start of `start()`, so two starts can never both spawn. */
  #busy = false
  #state: RecordingState | null = null
  #exited: Promise<number | null> | null = null
  #stderr = ''
  readonly #spawn: Spawner

  constructor(spawner: Spawner = (cmd, args) => spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] })) {
    this.#spawn = spawner
  }

  get state(): RecordingState | null {
    return this.#state
  }

  async start(opts: {
    ffmpeg: string
    platform: Platform
    devices: DeviceConfig
    meetingId: string
    path: string
    mode?: AudioMode
  }): Promise<RecordingState> {
    if (this.#busy) throw new Error('A recording is already running')
    this.#busy = true
    let child: ChildProcess
    try {
      child = this.#spawn(opts.ffmpeg, buildFfmpegArgs(opts.platform, opts.devices, opts.path, opts.mode ?? 'laptop'))
    } catch (err) {
      this.#busy = false
      throw err
    }
    // Tracked from the moment it exists: stop() and shutdown can always reach it.
    this.#child = child
    this.#stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      // Keep a short tail for error messages (device names, not audio).
      this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-2000)
    })
    this.#exited = new Promise((resolve) => {
      child.once('exit', (code) => resolve(code))
      child.once('error', (err) => {
        this.#stderr = spawnFailure(err)
        resolve(-1)
      })
    })
    // A wrong device makes ffmpeg exit at once: give it a moment to fail loudly.
    const early = await Promise.race([this.#exited, new Promise<'running'>((r) => setTimeout(() => r('running'), 800))])
    if (early !== 'running') {
      this.#exited = null
      this.#child = null
      this.#busy = false
      throw new Error(`ffmpeg stopped right away${this.#stderr ? `: ${this.#stderr.trim().split('\n').pop()}` : ''}`)
    }
    this.#state = { meetingId: opts.meetingId, path: opts.path, startedAt: Date.now(), mode: opts.mode ?? 'laptop' }
    return this.#state
  }

  /** Kills a running ffmpeg without finishing the file (worker shutdown). */
  abort(): void {
    this.#child?.kill('SIGKILL')
    this.#child = null
    this.#state = null
    this.#exited = null
    this.#busy = false
  }

  /** Stops the recording and returns the finished file's state and size. */
  async stop(timeoutMs = 10_000): Promise<RecordingState & { bytes: number }> {
    const child = this.#child
    const state = this.#state
    if (!child || !state || !this.#exited) throw new Error('No recording is running')
    child.stdin?.write('q')
    child.stdin?.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    await this.#exited
    clearTimeout(timer)
    this.#child = null
    this.#state = null
    this.#exited = null
    this.#busy = false
    const bytes = (await stat(state.path)).size
    if (bytes <= 44) throw new Error('The recording is empty')
    return { ...state, bytes }
  }
}
