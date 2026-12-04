import type { MeetingRow } from '../api.ts'
import { h, replace } from '../dom.ts'
import { ico } from '../icons.ts'
import { glyph } from '../../../plugin/src/room/marks.ts'
import { routeHref } from '../router.ts'
import { ApiError } from '../api.ts'
import { badge, busy, cloudBadge, errorCallout, iconButton, statusBadge, textButton, type AppContext, type View } from '../ui.ts'

export function meetingEntry(row: MeetingRow, index: number): HTMLElement {
  const orb = h('span', { class: 'orb' })
  orb.append(glyph(index))
  return h('li', {},
    h('a', { class: 'list-entry', href: routeHref({ name: 'meeting', id: row.id }) },
      orb,
      h('span', { class: 'list-info' },
        h('strong', {}, row.title),
        h('span', { class: 'muted text-sm' }, `${row.clientTag} · ${row.occurredAt.slice(0, 10)}`),
        h('span', { class: 'row gap-xs wrap' }, statusBadge(row.status), cloudBadge(Boolean(row.settings?.cloudProcessing)))
      ),
      ico('next')
    )
  )
}

export function mountList(container: HTMLElement, ctx: AppContext): View {
  let alive = true
  let seq = 0
  const filter = h('input', { type: 'search', name: 'client', placeholder: 'Client', autocomplete: 'off', 'aria-label': 'Filter by client' })
  const body = h('div', { class: 'stack gap-md' })

  const load = (): void => {
    const mine = ++seq
    replace(body, busy('Loading meetings'))
    ctx.api.listMeetings(50, filter.value).then(
      (rows) => {
        if (!alive || mine !== seq) return
        if (rows.length === 0) {
          replace(body, h('section', { class: 'empty' }, ico('calendar'), h('h3', {}, filter.value.trim() ? 'No meetings for this client' : 'No meetings yet'), textButton('add', 'New meeting', () => ctx.navigate({ name: 'new' }), 'solid')))
          return
        }
        replace(body, h('ul', { class: 'list', 'aria-label': 'Meetings' }, ...rows.map(meetingEntry)))
      },
      (err: unknown) => {
        if (!alive || mine !== seq) return
        const unauthorized = err instanceof ApiError && err.kind === 'unauthorized'
        replace(body, errorCallout(err, 'Could not load meetings'), unauthorized ? textButton('sign-out', 'Sign in again', () => ctx.signOut()) : textButton('refresh', 'Try again', load))
      }
    )
  }

  const form = h('form', { class: 'row gap-xs wrap', role: 'search', onsubmit: (event: Event) => { event.preventDefault(); load() } },
    filter,
    iconButton('search', 'Apply client filter', () => form.requestSubmit()),
    iconButton('refresh', 'Refresh meetings', load),
    iconButton('add', 'New meeting', () => ctx.navigate({ name: 'new' }), 'accent')
  )
  replace(container, h('div', { class: 'stack gap-md' }, h('div', { class: 'row justify-between wrap gap-sm' }, h('h2', {}, 'Meetings'), badge('Latest 50')), form, body))
  load()
  return { destroy() { alive = false } }
}
