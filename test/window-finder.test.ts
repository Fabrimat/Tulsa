import { describe, expect, it } from 'vitest'
import { findMeetingWindow, firstMeetingWindow, isWayland, matchTitle, parseXwininfoTree, WaylandError } from '../plugin/src/window-finder.ts'

// Synthetic window titles as these apps show them (no real meetings).
const WIN_TITLES = [
  'Inbox - Outlook',
  'Microsoft Teams',
  'Weekly sync | Microsoft Teams',
  'Meet - abc-defg-hij - Google Chrome',
  '#general | Test Server - Discord',
  'Visual Studio Code'
]

describe('meeting window titles', () => {
  it('prefers the call window over the app main window', () => {
    expect(matchTitle(WIN_TITLES, 'teams')).toBe('Weekly sync | Microsoft Teams')
    expect(matchTitle(['Microsoft Teams'], 'teams')).toBe('Microsoft Teams')
    expect(matchTitle(WIN_TITLES, 'meet')).toBe('Meet - abc-defg-hij - Google Chrome')
    expect(matchTitle(['Meet – Weekly sync — Mozilla Firefox'], 'meet')).toBe('Meet – Weekly sync — Mozilla Firefox')
    expect(matchTitle(WIN_TITLES, 'discord')).toBe('#general | Test Server - Discord')
    expect(matchTitle(['Meeting notes.docx - Word'], 'meet')).toBeNull()
  })

  it('auto tries Teams, then Meet, then Discord', () => {
    expect(firstMeetingWindow(['Meet - x - Google Chrome', 'Discord'])).toEqual({ app: 'meet', title: 'Meet - x - Google Chrome' })
    expect(firstMeetingWindow(['Discord'])).toEqual({ app: 'discord', title: 'Discord' })
    expect(firstMeetingWindow(['Notepad'])).toBeNull()
  })
})

const XWININFO = `
xwininfo: Window id: 0x1e5 (the root window) (has no name)

  Root window id: 0x1e5 (the root window) (has no name)
  Parent window id: 0x0 (none)
     5 children:
     0x3a00003 "Meet - abc-defg-hij - Google Chrome": ("google-chrome" "Google-chrome")  1280x720+0+0  +100+50
     0x4200007 "Discord": ("discord" "discord")  1024x768+0+0  +1400+0
     0x2800001 "tooltip": ("x" "X")  120x20+0+0  +5+5
     0x5000001 "Offscreen": ("x" "X")  800x600+0+0  +-50+10
     0x5100001 (has no name): ()  1x1+-1+-1  +-1+-1
`

describe('Linux (X11) windows', () => {
  it('parses absolute geometry and skips tiny or off-screen windows', () => {
    expect(parseXwininfoTree(XWININFO)).toEqual([
      { title: 'Meet - abc-defg-hij - Google Chrome', region: { x: 100, y: 50, width: 1280, height: 720 } },
      { title: 'Discord', region: { x: 1400, y: 0, width: 1024, height: 768 } }
    ])
  })

  it('finds the window on Linux and on Windows through the same API', async () => {
    const linux = await findMeetingWindow('linux', ['meet'], async (cmd, args) => {
      expect([cmd, ...args]).toEqual(['xwininfo', '-root', '-tree'])
      return XWININFO
    }, { XDG_SESSION_TYPE: 'x11' })
    expect(linux).toEqual({ platform: 'linux', app: 'meet', title: 'Meet - abc-defg-hij - Google Chrome', region: { x: 100, y: 50, width: 1280, height: 720 } })
    const win = await findMeetingWindow('win32', ['teams'], async (cmd) => {
      expect(cmd).toBe('powershell.exe')
      return WIN_TITLES.join('\r\n')
    })
    expect(win).toEqual({ platform: 'win32', app: 'teams', title: 'Weekly sync | Microsoft Teams' })
  })

  it('says clearly that Wayland cannot be captured', async () => {
    expect(isWayland({ XDG_SESSION_TYPE: 'wayland' })).toBe(true)
    expect(isWayland({ XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' })).toBe(false)
    await expect(findMeetingWindow('linux', ['meet'], async () => XWININFO, { XDG_SESSION_TYPE: 'wayland' })).rejects.toBeInstanceOf(WaylandError)
  })
})
