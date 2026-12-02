import { describe, expect, it } from 'vitest'
import { findMeetingWindow, firstMeetingWindow, isWayland, matchWindow, parseXwininfoTree, WaylandError, type WindowInfo } from '../plugin/src/window-finder.ts'

// Synthetic windows as these apps show them (no real meetings).
const WINDOWS: WindowInfo[] = [
  { owner: 'OUTLOOK', title: 'Inbox - Outlook' },
  { owner: 'WINWORD', title: 'Microsoft Teams rollout plan.docx - Word' },
  { owner: 'ms-teams', title: 'Microsoft Teams' },
  { owner: 'ms-teams', title: 'Weekly sync | Microsoft Teams' },
  { owner: 'chrome', title: 'Discord pricing - Google Search - Google Chrome' },
  { owner: 'chrome', title: 'Meet - abc-defg-hij - Google Chrome' },
  { owner: 'Discord', title: '#general | Test Server - Discord' },
  { owner: 'Code', title: 'meet.ts - Visual Studio Code' }
]

describe('meeting windows: anchored title AND owning program', () => {
  it('prefers the call window over the main window', () => {
    expect(matchWindow(WINDOWS, 'teams')?.title).toBe('Weekly sync | Microsoft Teams')
    expect(matchWindow([{ owner: 'ms-teams', title: 'Microsoft Teams' }], 'teams')?.title).toBe('Microsoft Teams')
    expect(matchWindow(WINDOWS, 'meet')?.title).toBe('Meet - abc-defg-hij - Google Chrome')
    expect(matchWindow([{ owner: 'firefox', title: 'Meet – Weekly sync — Mozilla Firefox' }], 'meet')).not.toBeNull()
    expect(matchWindow(WINDOWS, 'discord')?.title).toBe('#general | Test Server - Discord')
  })

  it('never picks documents, searches or editors that only mention the app', () => {
    const decoys = WINDOWS.filter((w) => !['ms-teams', 'Discord'].includes(w.owner) && !w.title.startsWith('Meet - '))
    for (const app of ['teams', 'meet', 'discord'] as const) expect(matchWindow(decoys, app)).toBeNull()
    // A "Meet" title from a program that is not a browser is not Google Meet.
    expect(matchWindow([{ owner: 'notepad', title: 'Meet - notes - Google Chrome' }], 'meet')).toBeNull()
    // Teams on the web is accepted only from a browser.
    expect(matchWindow([{ owner: 'msedge', title: 'Standup | Microsoft Teams - Microsoft Edge' }], 'teams')).not.toBeNull()
  })

  it('auto tries Teams, then Meet, then Discord', () => {
    expect(firstMeetingWindow(WINDOWS.filter((w) => w.owner !== 'ms-teams'))?.app).toBe('meet')
    expect(firstMeetingWindow([{ owner: 'discord', title: 'Discord' }])?.app).toBe('discord')
    expect(firstMeetingWindow([{ owner: 'notepad', title: 'Notepad' }])).toBeNull()
  })
})

const XWININFO = `
xwininfo: Window id: 0x1e5 (the root window) (has no name)

  Root window id: 0x1e5 (the root window) (has no name)
     5 children:
     0x3a00003 "Meet - abc-defg-hij - Google Chrome": ("google-chrome" "Google-chrome")  1280x720+0+0  +100+50
     0x4200007 "Discord": ("discord" "discord")  1024x768+0+0  +1400+0
     0x2800001 "tooltip": ("x" "X")  120x20+0+0  +5+5
     0x5000001 "Offscreen": ("x" "X")  800x600+0+0  +-50+10
`

describe('Linux (X11) windows', () => {
  it('parses class and absolute geometry, skipping tiny or off-screen windows', () => {
    expect(parseXwininfoTree(XWININFO)).toEqual([
      { id: '0x3a00003', title: 'Meet - abc-defg-hij - Google Chrome', owner: 'google-chrome', region: { x: 100, y: 50, width: 1280, height: 720 } },
      { id: '0x4200007', title: 'Discord', owner: 'discord', region: { x: 1400, y: 0, width: 1024, height: 768 } }
    ])
  })

  it('finds the window on Linux and on Windows through the same API', async () => {
    const linux = await findMeetingWindow('linux', ['meet'], async (cmd, args) => {
      expect([cmd, ...args]).toEqual(['xwininfo', '-root', '-tree'])
      return XWININFO
    }, { XDG_SESSION_TYPE: 'x11' })
    expect(linux).toMatchObject({ platform: 'linux', app: 'meet', owner: 'google-chrome', windowId: '0x3a00003', region: { x: 100, y: 50, width: 1280, height: 720 } })
    const win = await findMeetingWindow('win32', ['teams'], async (cmd) => {
      expect(cmd).toBe('powershell.exe')
      return WINDOWS.map((w) => `${w.owner}\t${w.title}`).join('\r\n')
    })
    expect(win).toEqual({ platform: 'win32', app: 'teams', title: 'Weekly sync | Microsoft Teams', owner: 'ms-teams' })
  })

  it('says clearly that Wayland cannot be captured', async () => {
    expect(isWayland({ XDG_SESSION_TYPE: 'wayland' })).toBe(true)
    expect(isWayland({ XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' })).toBe(false)
    await expect(findMeetingWindow('linux', ['meet'], async () => XWININFO, { XDG_SESSION_TYPE: 'wayland' })).rejects.toBeInstanceOf(WaylandError)
  })
})
