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

/** A top-level window: its title and the program that owns it (process name or X11 class). */
export interface WindowInfo {
  title: string
  owner: string
}

const BROWSERS = /^(chrome|google-chrome|chromium|msedge|microsoft-edge|firefox|brave|brave-browser|opera|vivaldi)$/i
const BROWSER_SUFFIX = /\s[-–—]\s(Google Chrome|Chromium|Mozilla Firefox|Microsoft\u200b? Edge|Brave|Opera|Vivaldi)$/

/**
 * Anchored title patterns AND the owning program, most specific first, so a document or a
 * browser tab that merely mentions "Teams" or "Discord" is never captured.
 */
const RULES: Record<MeetingApp, { owner: RegExp; titles: RegExp[] }[]> = {
  teams: [
    // New/classic Teams desktop: "Weekly sync | Microsoft Teams", main window "Microsoft Teams".
    { owner: /^(ms-teams|teams|teams-for-linux)$/i, titles: [/\s\|\s[^|]*Microsoft Teams$/, /^Microsoft Teams$/] },
    // Teams on the web: "Weekly sync | Microsoft Teams - Google Chrome".
    { owner: BROWSERS, titles: [/\s\|\s[^|]*Microsoft Teams(\s[-–—]\s.+)?$/] }
  ],
  // Meet runs in a browser tab: "Meet - abc-defg-hij - Google Chrome".
  meet: [{ owner: BROWSERS, titles: [/^Meet\s[-–]\s.+/] }],
  // Discord desktop: "#general | Server - Discord" or "Discord".
  discord: [{ owner: /^discord$/i, titles: [/\s[-–]\sDiscord$/, /^Discord$/] }]
}

function matches(w: WindowInfo, app: MeetingApp, titleIndex: number): boolean {
  return RULES[app].some(
    (r) => r.owner.test(w.owner) && r.titles[titleIndex]?.test(w.title) === true && (app !== 'meet' || BROWSER_SUFFIX.test(w.title))
  )
}

export function matchWindow(windows: readonly WindowInfo[], app: MeetingApp): WindowInfo | null {
  const maxTitles = Math.max(...RULES[app].map((r) => r.titles.length))
  for (let i = 0; i < maxTitles; i++) {
    const hit = windows.find((w) => matches(w, app, i))
    if (hit) return hit
  }
  return null
}

export function firstMeetingWindow(windows: readonly WindowInfo[], apps: readonly MeetingApp[] = MEETING_APPS): { app: MeetingApp; window: WindowInfo } | null {
  for (const app of apps) {
    const w = matchWindow(windows, app)
    if (w) return { app, window: w }
  }
  return null
}

/** `xwininfo -root -tree` lines: 0x3a00003 "Title": ("class" "Class")  1280x720+0+0  +100+50 */
export interface X11Window extends WindowInfo {
  /** X11 window id ("0x3a00003"): x11grab -window_id follows the window when it moves. */
  id: string
  region: Region
}

export function parseXwininfoTree(output: string): X11Window[] {
  const out: X11Window[] = []
  for (const line of output.split('\n')) {
    const m = /(0x[0-9a-f]+) "(.*)":\s+\("([^"]*)"[^)]*\)\s+(\d+)x(\d+)[+-]-?\d+[+-]-?\d+\s+\+(-?\d+)\+(-?\d+)\s*$/i.exec(line)
    if (!m) continue
    const [, id, title, owner, w, h, x, y] = m
    const width = Number(w)
    const height = Number(h)
    // Skip tiny helper windows and anything partly off screen (x11grab cannot capture it).
    if (width < 200 || height < 150 || Number(x) < 0 || Number(y) < 0) continue
    out.push({ id: (id ?? '').toLowerCase(), title: title ?? '', owner: owner ?? '', region: { x: Number(x), y: Number(y), width, height } })
  }
  return out
}

export type Runner = (cmd: string, args: string[]) => Promise<string>
/** 15 s: a cold PowerShell start can take several seconds, more on a slow or emulated machine. */
export const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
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

/** Windows: process name and title of every top-level window (PowerShell, no extra tools). */
/**
 * Windows PowerShell writes to a pipe in the console's legacy code page, which mangles titles such
 * as "Meet – abc – Google Chrome" (en dash) or "Microsoft\u200b Edge" into "?". Node reads UTF-8.
 */
export const POWERSHELL_UTF8 = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; '

/** Windows PowerShell 5.1 ships with Windows (x64 and native ARM64), so no install is needed. */
export function powershellArgs(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', POWERSHELL_UTF8 + script]
}

export const WINDOW_LIST_SCRIPT = "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | ForEach-Object { $_.ProcessName + [char]9 + $_.MainWindowTitle }"

export async function windowsWindows(run: Runner = defaultRunner): Promise<WindowInfo[]> {
  const out = await run('powershell.exe', powershellArgs(WINDOW_LIST_SCRIPT))
  return out
    .split(/\r?\n/)
    .map((l) => l.split('\t'))
    .filter((p) => p.length >= 2 && p[1]?.trim())
    .map((p) => ({ owner: (p[0] ?? '').trim(), title: p.slice(1).join('\t').trim() }))
}

/** Linux/X11: visible top-level windows with absolute geometry (needs xwininfo, part of x11-utils). */
export async function x11Windows(run: Runner = defaultRunner, env: NodeJS.ProcessEnv = process.env): Promise<X11Window[]> {
  if (isWayland(env)) throw new WaylandError()
  return parseXwininfoTree(await run('xwininfo', ['-root', '-tree']))
}

export type FoundWindow =
  | { platform: 'win32'; app: MeetingApp; title: string; owner: string }
  | { platform: 'linux'; app: MeetingApp; title: string; owner: string; windowId: string; region: Region }

/** Finds the meeting window for `apps` on this platform, or null when none is open. */
export async function findMeetingWindow(
  platform: 'win32' | 'linux',
  apps: readonly MeetingApp[] = MEETING_APPS,
  run: Runner = defaultRunner,
  env: NodeJS.ProcessEnv = process.env
): Promise<FoundWindow | null> {
  if (platform === 'win32') {
    const hit = firstMeetingWindow(await windowsWindows(run), apps)
    return hit ? { platform, app: hit.app, title: hit.window.title, owner: hit.window.owner } : null
  }
  const windows = await x11Windows(run, env)
  const hit = firstMeetingWindow(windows, apps)
  if (!hit) return null
  const w = hit.window as X11Window
  return { platform, app: hit.app, title: w.title, owner: w.owner, windowId: w.id, region: w.region }
}
