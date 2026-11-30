// Finds the meeting window of Teams, Google Meet (in a browser) or Discord, so screen
// understanding and face frames capture that window only. Windows: exact title for gdigrab.
// Linux (X11): the window's absolute geometry for x11grab. No Orca imports: tested from the repo.
import { execFile } from 'node:child_process'

/** Same shape as screen-capture's Region (kept local: no cross-file import needed). */
export interface Region {
  x: number
  y: number
  width: number
  height: number
}

export type MeetingApp = 'teams' | 'meet' | 'discord'
export const MEETING_APPS: readonly MeetingApp[] = ['teams', 'meet', 'discord']

/** Title patterns, most specific first (a call window beats the app's main window). */
const PATTERNS: Record<MeetingApp, RegExp[]> = {
  // New Teams: "Weekly sync | Microsoft Teams"; classic: "Meeting with X | Microsoft Teams".
  teams: [/\|\s*Microsoft Teams/i, /Microsoft Teams/i],
  // Browser tab title: "Meet - abc-defg-hij - Google Chrome" / "Meet – Weekly sync — Mozilla Firefox".
  meet: [/^Meet\s*[-–:]/i, /Google Meet/i, /meet\.google\.com/i],
  // Voice/video call: "#general | Server - Discord" or "Discord".
  discord: [/\|.*[-–]\s*Discord$/i, /Discord$/i]
}

export function matchTitle(titles: readonly string[], app: MeetingApp): string | null {
  for (const re of PATTERNS[app]) {
    const hit = titles.find((t) => re.test(t))
    if (hit) return hit
  }
  return null
}

export function firstMeetingWindow(titles: readonly string[], apps: readonly MeetingApp[] = MEETING_APPS): { app: MeetingApp; title: string } | null {
  for (const app of apps) {
    const title = matchTitle(titles, app)
    if (title) return { app, title }
  }
  return null
}

/** `xwininfo -root -tree` lines: 0x3a00003 "Title": ("class" "Class")  1280x720+0+0  +100+50 */
export interface X11Window {
  title: string
  region: Region
}

export function parseXwininfoTree(output: string): X11Window[] {
  const out: X11Window[] = []
  for (const line of output.split('\n')) {
    const m = /0x[0-9a-f]+ "(.*)":.*?\s(\d+)x(\d+)[+-]-?\d+[+-]-?\d+\s+\+(-?\d+)\+(-?\d+)\s*$/i.exec(line)
    if (!m) continue
    const [, title, w, h, x, y] = m
    const width = Number(w)
    const height = Number(h)
    // Skip tiny helper windows and anything partly off screen (x11grab cannot capture it).
    if (width < 200 || height < 150 || Number(x) < 0 || Number(y) < 0) continue
    out.push({ title: title ?? '', region: { x: Number(x), y: Number(y), width, height } })
  }
  return out
}

export type Runner = (cmd: string, args: string[]) => Promise<string>
const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
  )

export class WaylandError extends Error {
  constructor() {
    super(
      'This Linux session uses Wayland: x11grab records black frames there. Use an Xorg session for screen understanding and face frames (audio works either way).'
    )
    this.name = 'WaylandError'
  }
}

export function isWayland(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.XDG_SESSION_TYPE === 'wayland' || (Boolean(env.WAYLAND_DISPLAY) && env.XDG_SESSION_TYPE !== 'x11')
}

/** Windows: titles of all top-level windows (PowerShell, no extra tools). */
export async function windowsTitles(run: Runner = defaultRunner): Promise<string[]> {
  const out = await run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | ForEach-Object { $_.MainWindowTitle }"
  ])
  return out.split(/\r?\n/).map((t) => t.trim()).filter(Boolean)
}

/** Linux/X11: visible top-level windows with absolute geometry (needs xwininfo, part of x11-utils). */
export async function x11Windows(run: Runner = defaultRunner, env: NodeJS.ProcessEnv = process.env): Promise<X11Window[]> {
  if (isWayland(env)) throw new WaylandError()
  return parseXwininfoTree(await run('xwininfo', ['-root', '-tree']))
}

export type FoundWindow =
  | { platform: 'win32'; app: MeetingApp; title: string }
  | { platform: 'linux'; app: MeetingApp; title: string; region: Region }

/** Finds the meeting window for `apps` on this platform, or null when none is open. */
export async function findMeetingWindow(
  platform: 'win32' | 'linux',
  apps: readonly MeetingApp[] = MEETING_APPS,
  run: Runner = defaultRunner,
  env: NodeJS.ProcessEnv = process.env
): Promise<FoundWindow | null> {
  if (platform === 'win32') {
    const hit = firstMeetingWindow(await windowsTitles(run), apps)
    return hit ? { platform, ...hit } : null
  }
  const windows = await x11Windows(run, env)
  const hit = firstMeetingWindow(windows.map((w) => w.title), apps)
  if (!hit) return null
  const w = windows.find((x) => x.title === hit.title)
  return w ? { platform, app: hit.app, title: hit.title, region: w.region } : null
}
