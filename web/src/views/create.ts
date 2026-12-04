import { h, replace } from '../dom.ts'
import { ico } from '../icons.ts'
import { callout, errorCallout, field, switchRow, textButton, type AppContext, type View } from '../ui.ts'

export function mountCreate(container: HTMLElement, ctx: AppContext): View {
  let working = false
  let alive = true
  const title = h('input', { type: 'text', name: 'title', autocomplete: 'off', required: true })
  const client = h('input', { type: 'text', name: 'client', autocomplete: 'off', placeholder: 'internal', required: true })
  const voice = h('input', { type: 'checkbox' })
  const face = h('input', { type: 'checkbox' })
  const status = h('div', { class: 'stack gap-sm', 'aria-live': 'polite' })
  // No default: the person has to pick cloud processing or local only before submitting.
  const radio = (value: 'yes' | 'no', icon: string, label: string) => {
    const input = h('input', { type: 'radio', name: 'cloud', value })
    return { input, row: h('label', { class: 'switch' }, h('span', { class: 'row gap-xs' }, ico(icon), label), input) }
  }
  const local = radio('no', 'lock', 'Local only')
  const cloud = radio('yes', 'cloud', 'Allow cloud processing')
  const submit = textButton('add', 'Create meeting', () => form.requestSubmit(), 'solid', true)
  submit.type = 'submit'

  const sync = (): void => {
    submit.disabled = working || !title.value.trim() || !client.value.trim() || !(local.input.checked || cloud.input.checked)
  }
  for (const input of [title, client, local.input, cloud.input]) input.addEventListener('input', sync)

  const form = h('form', { class: 'stack gap-md', 'aria-label': 'New meeting', novalidate: true },
    h('h1', {}, 'New meeting'),
    h('p', { class: 'muted text-sm' }, 'Set processing permissions before adding a recording or starting a live session.'),
    h('section', { class: 'card', 'aria-label': 'Meeting details' }, h('h3', {}, 'Meeting details'), field('Title', title), field('Client tag', client)),
    h('fieldset', { class: 'card' },
      h('legend', {}, 'Cloud processing (required)'),
      local.row,
      cloud.row,
      h('p', { class: 'muted text-sm' }, 'Allowing cloud processing lets Tulsa send content to the configured cloud providers. Local only keeps processing on the Tulsa host.')
    ),
    h('section', { class: 'card', 'aria-label': 'Privacy' },
      h('h3', {}, 'Privacy'),
      switchRow('Voice identification', voice),
      switchRow('Face identification', face),
      h('p', { class: 'muted text-sm' }, 'Identification only includes people you notified who did not opt out.')
    ),
    status,
    h('div', { class: 'row gap-xs wrap' }, submit, textButton('close', 'Cancel', () => ctx.navigate({ name: 'list' })))
  )

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    sync()
    if (submit.disabled) {
      replace(status, callout('warning', 'Choose cloud processing', 'Pick Local only or Allow cloud processing before creating the meeting.'))
      return
    }
    working = true
    sync()
    replace(status, h('div', { class: 'busy', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Creating the meeting'))
    ctx.api
      .createMeeting({ title: title.value.trim(), clientTag: client.value.trim(), settings: { cloudProcessing: cloud.input.checked, voiceprints: voice.checked, faceTracking: face.checked } })
      .then(
        (meeting) => {
          if (alive) ctx.navigate({ name: 'meeting', id: meeting.id })
        },
        (err: unknown) => {
          if (!alive) return
          working = false
          sync()
          replace(status, errorCallout(err, 'Could not create the meeting'))
        }
      )
  })

  replace(container, form)
  title.focus()
  return { destroy() { alive = false } }
}
