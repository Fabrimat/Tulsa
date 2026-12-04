import { ApiError } from '../api.ts'
import { h, replace } from '../dom.ts'
import { openRoom } from '../room-entry.ts'
import { busy, callout, errorCallout, textButton, type AppContext, type View } from '../ui.ts'

/** Hosts the live room. The live token is read from the session at mount time and never stored here. */
export function mountRoomView(container: HTMLElement, ctx: AppContext, id: string, demoSize?: number): View {
  const demo = demoSize !== undefined && Number.isInteger(demoSize) && demoSize >= 1 && demoSize <= 99 ? demoSize : undefined
  let alive = true
  let room: { destroy(): void } | null = null
  const stage = h('div', { class: 'room-stage' })
  const back = () => ctx.navigate({ name: 'meeting', id })
  replace(container, h('div', { class: 'stack gap-md' }, h('h1', { class: 'sr-only' }, 'Live room'), stage))

  const live = ctx.session.live()
  if (!live && !demo) {
    replace(stage, callout('warning', 'No live token', 'Sign out and sign in again with a live token to use the room.'), textButton('collapse', 'Back to meeting', back))
    return { destroy() {} }
  }
  replace(stage, busy('Opening the room'))
  ctx.api.getMeeting(id).then(
    (detail) => {
      if (!alive) return
      replace(stage)
      room = openRoom(stage, { meetingId: id, meetingTitle: detail.meeting.title, liveToken: ctx.session.live() ?? live ?? '', onExit: back, ...(demo ? { demo: { voices: demo } } : {}) })
    },
    (err: unknown) => {
      if (!alive) return
      replace(stage, errorCallout(err, 'Could not open the room'), err instanceof ApiError && err.kind === 'unauthorized' ? textButton('sign-out', 'Sign in again', () => ctx.signOut()) : textButton('collapse', 'Back to meeting', back))
    }
  )
  return {
    destroy() {
      alive = false
      room?.destroy()
      room = null
    }
  }
}
