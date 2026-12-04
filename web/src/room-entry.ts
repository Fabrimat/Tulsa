// Placeholder for the live room. At integration the head replaces this body with a call to
// `mountRoom` from './live/room-view' (same options, same return shape).
import { h, replace } from './dom.ts'

export interface RoomViewOptions {
  meetingId: string
  meetingTitle: string
  /** Live token, read from the shell's session store at call time; never logged, never in URLs. */
  liveToken: string
  /** Defaults to same-origin: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live` */
  liveUrl?: string
  /** Called when the user leaves the room view. */
  onExit: () => void
  /** Optional: synthetic roster for previews/e2e, bypasses the network entirely. */
  demo?: { voices: number }
}

export function openRoom(container: HTMLElement, options: RoomViewOptions): { destroy(): void } {
  const exit = h('button', { type: 'button', class: 'button', onclick: () => options.onExit() }, 'Back to meeting')
  replace(container, h('section', { class: 'empty' }, h('h3', {}, 'Live room'), h('p', { class: 'muted text-sm' }, 'The live room is not part of this build yet.'), exit))
  return { destroy() { replace(container) } }
}
