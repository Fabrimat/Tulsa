import { Api, ApiError } from '../api.ts'
import { h, replace } from '../dom.ts'
import { ico } from '../icons.ts'
import { callout, errorCallout, field, switchRow, type AppContext, type View } from '../ui.ts'

function secret(name: string): HTMLInputElement {
  return h('input', { type: 'password', name, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' })
}

export function mountSignIn(container: HTMLElement, ctx: AppContext): View {
  const api = secret('api')
  api.required = true
  const live = secret('live')
  const admin = secret('admin')
  const remember = h('input', { type: 'checkbox' })
  const status = h('div', { class: 'stack gap-sm', 'aria-live': 'polite' })
  const submit = h('button', { type: 'submit', class: 'button solid' }, ico('lock'), h('span', {}, 'Sign in'))
  let working = false

  const form = h('form', { class: 'card', novalidate: true, 'aria-label': 'Sign in' },
    h('h2', {}, 'Sign in'),
    field('API token (required)', api),
    field('Live token (optional)', live, 'Needed for the live room and microphone recording.'),
    field('Admin token (optional)', admin, 'Kept in memory only, never saved. Needed to approve or reject action items.'),
    switchRow('Remember on this device', remember),
    h('p', { class: 'muted text-sm' }, 'Remembered tokens stay in this browser until you sign out. Without it they last for this tab only.'),
    status,
    submit
  )

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (working) return
    const token = api.value.trim()
    if (!token) {
      replace(status, callout('danger', 'API token required', 'Enter the API token to continue.'))
      api.focus()
      return
    }
    working = true
    submit.disabled = true
    replace(status, h('div', { class: 'busy', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Checking the token'))
    // Validate with the cheapest authenticated read. The live and admin tokens are never probed:
    // failed attempts count toward the server's throttle.
    const probe = new Api({ api: () => token, admin: () => null })
    probe.listMeetings(1).then(
      () => {
        ctx.session.signIn({ api: token, live: live.value.trim(), admin: admin.value.trim(), remember: remember.checked })
        api.value = live.value = admin.value = ''
        ctx.navigate({ name: 'list' })
      },
      (err: unknown) => {
        working = false
        submit.disabled = false
        replace(status, errorCallout(err, err instanceof ApiError && err.kind === 'network' ? 'Offline' : 'Sign in failed'))
      }
    )
  })

  replace(container, h('div', { class: 'signin' }, form))
  return { destroy() { api.value = live.value = admin.value = '' } }
}
