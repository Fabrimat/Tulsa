import { ApiError, MAX_UPLOAD_BYTES, MEDIA_EXTENSIONS, TRANSCRIPT_EXTENSIONS, uploadKind, type ActionItemRow, type Layout, type MeetingDetail, type PersonRow } from '../api.ts'
import { type Child, h, replace } from '../dom.ts'
import { ico } from '../icons.ts'
import { formatBytes, formatSeconds, ledgerLines, leftHost } from '../format.ts'
import { glyph } from '../../../plugin/src/room/marks.ts'
import { badge, busy, callout, card, cloudBadge, errorCallout, errorText, field, iconButton, statusBadge, textButton, type AppContext, type Tone, type View } from '../ui.ts'

const ACTION_STATUS: Record<string, { label: string; tone: Tone }> = {
  proposed: { label: 'Pending approval', tone: 'warning' },
  approved: { label: 'Approved', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'danger' },
  delivered: { label: 'Delivered', tone: 'success' }
}

/** Mirrors the plugin: results are withheld when speaker attribution cannot be verified. */
export function resultsRestricted(detail: MeetingDetail, people: readonly PersonRow[]): boolean {
  const withheld =
    detail.speakerExposureRestricted !== true &&
    (people.some((person) => person.biometricOptOut) || (detail.notices ?? []).some(({ biometricConsent }) => biometricConsent === 'refused' || biometricConsent === 'withdrawn'))
  return detail.speakerExposureRestricted === true || withheld || Boolean(detail.transcript?.excludedSpeakers?.length)
}

export function mountDetail(container: HTMLElement, ctx: AppContext, id: string): View {
  let alive = true
  // Aborted on destroy: in-flight reads, decisions and uploads stop and show nothing.
  const controller = new AbortController()
  const { signal } = controller
  let showUpload = false
  let seq = 0
  let detail: MeetingDetail | null = null
  let people: PersonRow[] = []
  let peopleFailed = false
  let focusKey: string | null = null
  let notice: HTMLElement | null = null
  let pendingAction: { itemId: string; decision: 'approve' | 'reject' } | null = null
  let actionError: { itemId: string; text: string } | null = null
  let unlocking = false
  let working: string | null = null
  const root = h('div', { class: 'stack gap-md' })
  const unsubscribe = ctx.session.subscribe(() => alive && detail && draw())

  const load = (): void => {
    const mine = ++seq
    if (!detail) replace(root, h('h1', { class: 'sr-only' }, 'Meeting'), busy('Loading meeting'))
    // The opt-out list is read only after the meeting read succeeded, so a rejected token costs one attempt.
    ctx.api.getMeeting(id, signal).then(
      async (next) => {
        let who: PersonRow[] = []
        let failed = false
        try {
          who = await ctx.api.listPeople(signal)
        } catch {
          failed = true
        }
        if (!alive || mine !== seq) return
        detail = next
        people = who
        peopleFailed = failed
        draw()
      },
      (err: unknown) => {
        if (!alive || mine !== seq) return
        const unauthorized = err instanceof ApiError && err.kind === 'unauthorized'
        replace(root, backRow(), h('h1', { class: 'sr-only' }, 'Meeting'), errorCallout(err, 'Could not load the meeting'), unauthorized ? textButton('sign-out', 'Sign in again', () => ctx.signOut()) : textButton('refresh', 'Try again', load))
      }
    )
  }

  const backRow = () => h('div', { class: 'row gap-xs' }, iconButton('collapse', 'Back to meetings', () => ctx.navigate({ name: 'list' })))

  const draw = (): void => {
    if (!detail) return
    const d = detail
    const m = d.meeting
    const restricted = peopleFailed || resultsRestricted(d, people)
    const notified = (d.notices ?? []).filter((n) => n.notifiedAt).length
    replace(
      root,
      h('div', { class: 'row justify-between gap-sm' }, backRow(), h('div', { class: 'row gap-xs' }, iconButton('refresh', 'Refresh meeting', load), statusBadge(m.status))),
      h('div', { class: 'stack gap-xs' }, h('h1', {}, m.title), h('p', { class: 'muted text-sm' }, `${m.clientTag} · ${m.occurredAt.slice(0, 10)}`), h('div', { class: 'row gap-xs wrap' }, cloudBadge(Boolean(m.settings?.cloudProcessing)), badge(`${notified} notified`))),
      notice,
      roomCard(m.title),
      peopleFailed
        ? h('div', { class: 'stack gap-sm' }, callout('warning', 'Results hidden for now', 'Tulsa could not check who opted out, so it is not showing the report, action items or participation.'), textButton('refresh', 'Try again', load))
        : restricted ? callout('warning', 'Some speaker information is hidden', 'Tulsa withholds reports, action items and participation whose source speakers cannot be verified.') : null,
      restricted ? null : reportCard(d),
      restricted ? null : actionsCard(d),
      restricted ? null : participationCard(d),
      !d.transcript || showUpload ? uploadCard() : textButton('upload', 'Upload another file', () => { showUpload = true; focusKey = 'picker'; draw() }, 'outline'),
      ledgerCard(d)
    )
    // Redraws rebuild the DOM: put keyboard focus back on the control the person just used.
    if (focusKey) {
      const target = root.querySelector<HTMLElement>(`[data-focus="${focusKey}"]`)
      target?.focus()
      if (target && document.activeElement === target) focusKey = null
      else if (target && (target as HTMLButtonElement).disabled !== true) focusKey = null
    }
  }

  // Room entry: needs the live token; browser recording captures the microphone only.
  const roomCard = (title: string): HTMLElement => {
    const live = ctx.session.live()
    const enter = textButton('room', 'Open live room', () => ctx.navigate({ name: 'room', id }), 'solid', !live)
    return card(
      'Live room',
      h('div', { class: 'row gap-xs wrap' }, enter),
      live ? null : h('p', { class: 'muted text-sm' }, 'Add a live token at sign in to use the room (sign out, then sign in again with it).'),
      h('p', { class: 'muted text-sm row gap-xs' }, ico('microphone'), `Browser recording captures only the microphone of this device for ${title}. System audio capture stays in the Orca plugin.`)
    )
  }

  const reportCard = (d: MeetingDetail): HTMLElement => {
    const report = d.report
    const generate = textButton('file-text', report ? 'Rewrite report' : 'Generate report', () => void generateReport(), report ? 'outline' : 'solid', working !== null || !d.transcript, 'report')
    return card(
      'Report',
      report
        ? h('div', { class: 'stack gap-sm' }, h('p', {}, report.summary), report.decisions.length ? h('h4', {}, 'Decisions') : null, h('ul', { class: 'plain' }, ...report.decisions.map((x) => h('li', {}, x.text))))
        : h('p', { class: 'muted text-sm' }, d.transcript ? 'The transcript is ready to turn into a report.' : 'No report yet. Add a transcript or recording first.'),
      working === 'report' ? busy('Writing the report') : null,
      generate
    )
  }

  const generateReport = async (): Promise<void> => {
    focusKey = 'report'
    working = 'report'
    draw()
    try {
      const result = await ctx.api.report(id, signal)
      if (!alive) return
      working = null
      notice = callout('success', 'Report written', `${result.actionItems.length} action item(s) proposed.`)
      load()
    } catch (err) {
      if (!alive) return
      working = null
      notice = errorCallout(err, 'Could not write the report')
      draw()
    }
  }

  // Approvals: buttons only act with an admin token in memory, after an explicit confirmation.
  const actionsCard = (d: MeetingDetail): HTMLElement | null => {
    if (!d.actionItems.length) return null
    const admin = ctx.session.admin()
    const pending = d.actionItems.some((item) => item.status === 'proposed')
    return card(
      'Action items',
      pending ? approvalLock(Boolean(admin)) : null,
      h('ul', { class: 'plain stack gap-sm' }, ...d.actionItems.map((item) => actionRow(item, Boolean(admin))))
    )
  }

  const approvalLock = (unlocked: boolean): HTMLElement => {
    if (unlocked) {
      return h('div', { class: 'row gap-xs wrap' }, badge('Approvals unlocked', 'success', 'unlock'), textButton('lock', 'Lock approvals', () => { focusKey = 'unlock'; ctx.session.setAdmin(null) }, 'outline', false, 'lock'))
    }
    if (!unlocking) return h('div', { class: 'row gap-xs wrap' }, textButton('lock', 'Unlock approvals', () => { unlocking = true; draw() }, 'outline', false, 'unlock'), h('span', { class: 'muted text-sm' }, 'Needs the admin token. It stays in memory only.'))
    const input = h('input', { type: 'password', name: 'admin', autocomplete: 'off', spellcheck: 'false' })
    const form = h('form', { class: 'row gap-xs wrap', 'aria-label': 'Unlock approvals', onsubmit: (event: Event) => {
      event.preventDefault()
      const token = input.value.trim()
      input.value = ''
      unlocking = false
      focusKey = 'lock'
      if (token) ctx.session.setAdmin(token)
      else { focusKey = 'unlock'; draw() }
    } }, field('Admin token', input), textButton('check', 'Unlock', () => form.requestSubmit(), 'solid'), textButton('close', 'Cancel', () => { unlocking = false; focusKey = 'unlock'; draw() }))
    queueMicrotask(() => input.focus())
    return form
  }

  const actionRow = (item: ActionItemRow, unlocked: boolean): HTMLElement => {
    const status = ACTION_STATUS[item.status]
    const confirming = pendingAction?.itemId === item.id ? pendingAction.decision : null
    const children: Child[] = [
      h('div', { class: 'row gap-xs wrap' }, h('strong', {}, item.text), badge(status?.label ?? item.status, status?.tone ?? 'neutral')),
      h('p', { class: 'muted text-sm' }, `${item.owner ?? 'Unassigned'} · ${item.due ? `Due ${item.due}` : 'No due date'}`)
    ]
    if (item.status === 'proposed') {
      if (confirming) {
        const verb = confirming === 'approve' ? 'Approve' : 'Reject'
        children.push(
          h('div', { class: 'confirm', role: 'group', 'aria-label': `Confirm ${verb.toLowerCase()}` },
            h('p', {}, `${verb} this action item? ${confirming === 'approve' ? 'This only marks it approved in Tulsa; nothing is sent elsewhere.' : 'It will be marked rejected in Tulsa.'}`),
            h('div', { class: 'row gap-xs wrap' }, textButton(confirming === 'approve' ? 'check' : 'close', `Confirm ${verb.toLowerCase()}`, () => void decide(item.id, confirming), confirming === 'approve' ? 'solid' : 'danger', working !== null, 'confirm'), textButton(null, 'Cancel', () => { pendingAction = null; focusKey = `${confirming}-${item.id}`; draw() }))
          )
        )
      } else {
        children.push(
          h('div', { class: 'row gap-xs wrap' },
            textButton('check', 'Approve', () => { pendingAction = { itemId: item.id, decision: 'approve' }; actionError = null; focusKey = 'confirm'; draw() }, 'outline', !unlocked || working !== null, `approve-${item.id}`),
            textButton('close', 'Reject', () => { pendingAction = { itemId: item.id, decision: 'reject' }; actionError = null; focusKey = 'confirm'; draw() }, 'outline', !unlocked || working !== null, `reject-${item.id}`)
          )
        )
      }
    }
    if (actionError?.itemId === item.id) children.push(callout('danger', 'Decision not applied', actionError.text))
    return h('li', { class: 'action-item stack gap-xs', tabindex: '-1', 'data-focus': `item-${item.id}` }, ...children)
  }

  const decide = async (itemId: string, decision: 'approve' | 'reject'): Promise<void> => {
    working = 'decide'
    draw()
    let text = ''
    let rejectedOrThrottled = false
    try {
      await ctx.api.decide(id, itemId, decision, signal)
    } catch (err) {
      if (!alive) return
      if (err instanceof ApiError) {
        text =
          err.kind === 'forbidden' ? 'This token cannot decide action items. Use the admin token.'
          : err.kind === 'not-found' ? 'That action item was not found in this meeting.'
          : err.kind === 'conflict' ? `Already decided or blocked: ${errorText(err)} The list was reloaded.`
          : err.kind === 'unauthorized' ? 'The admin token was rejected. Approvals are locked again.'
          : errorText(err)
        rejectedOrThrottled = err.kind === 'unauthorized' || err.kind === 'throttled'
        if (err.kind === 'unauthorized') ctx.session.setAdmin(null)
      } else text = 'Something went wrong.'
    }
    if (!alive) return
    working = null
    pendingAction = null
    actionError = text ? { itemId, text } : null
    focusKey = `item-${itemId}`
    // The decision may have been recorded even on a conflict, so reload. A rejected or throttled
    // token is the exception: no automatic follow-up request.
    if (rejectedOrThrottled) draw()
    else load()
  }

  const participationCard = (d: MeetingDetail): HTMLElement | null => {
    const speakers = d.participation?.speakers ?? []
    if (speakers.length < 2) return null
    return card(
      'Participation',
      h('p', { class: 'muted text-sm' }, 'From the transcript only: talk time, longest stretch, questions and interruptions.'),
      h('ul', { class: 'plain stack gap-sm' }, ...speakers.map((s, index) => {
        const ring = h('span', { class: 'voice-ring', 'aria-hidden': 'true' })
        ring.style.setProperty('--share', `${Math.round(s.share * 100)}%`)
        const mark = h('span', { class: 'voice-orb' })
        mark.append(glyph(index))
        ring.append(mark)
        return h('li', { class: 'row gap-sm' }, ring, h('div', { class: 'stack' }, h('strong', {}, s.name ?? s.speaker), h('span', { class: 'muted text-sm' }, `${Math.round(s.share * 100)}% · ${s.turns} turn(s), longest ${formatSeconds(s.longestTurnSeconds)} · ${s.questions} question(s) · ${s.interruptions} interruption(s)`)))
      }))
    )
  }

  const ledgerCard = (d: MeetingDetail): HTMLElement => {
    const lines = ledgerLines(d.processing ?? [])
    return card(
      'What was processed where',
      lines.length === 0
        ? h('p', { class: 'muted text-sm' }, 'Nothing processed yet.')
        : h('div', { class: 'stack gap-xs' }, leftHost(d.processing) ? badge('Some content left the Tulsa host', 'warning', 'cloud') : badge('Everything stayed on the Tulsa host', 'success', 'host'), h('ul', { class: 'plain' }, ...lines.map((line) => h('li', { class: 'text-sm' }, line))))
    )
  }

  // Upload: the File is streamed as the raw body. The selection stays after a failure for retry.
  let chosen: File | null = null
  // One input node for the whole view: redraws must not empty the picker next to a kept selection.
  const picker = h('input', { type: 'file', name: 'file', accept: [...TRANSCRIPT_EXTENSIONS, ...MEDIA_EXTENSIONS].join(','), 'data-focus': 'picker' })
  picker.addEventListener('change', () => {
    chosen = picker.files?.[0] ?? null
    uploadError = null
    focusKey = 'picker'
    draw()
  })
  let layout: Layout = 'mixed'
  let uploadError: HTMLElement | null = null
  const uploadCard = (): HTMLElement => {
    picker.disabled = working !== null
    const kind = chosen ? uploadKind(chosen.name) : null
    const tooBig = chosen ? chosen.size > MAX_UPLOAD_BYTES : false
    const layouts: [Layout, string, string][] = [['room', 'room', 'Room (one mic)'], ['mic-system', 'microphone', 'Mic and system'], ['mixed', 'activity', 'Mixed']]
    const layoutGroup =
      kind === 'media'
        ? h('fieldset', { class: 'layouts' }, h('legend', { class: 'text-sm' }, 'Audio layout'), ...layouts.map(([value, icon, label]) => {
            const input = h('input', { type: 'radio', name: 'layout', value, checked: layout === value, onchange: () => { layout = value } })
            return h('label', { class: 'choice' }, input, ico(icon), h('span', {}, label))
          }))
        : null
    const problem = chosen && !kind ? 'This file type is not accepted. Use a transcript (.vtt, .srt, .txt) or an audio or video file.' : tooBig ? 'This file is larger than 2 GiB.' : ''
    const send = textButton('upload', uploadError ? 'Retry upload' : 'Upload', () => void upload(), 'solid', !chosen || !kind || tooBig || working !== null)
    return card(
      'Upload a recording or transcript',
      h('div', { class: 'stack gap-sm' },
        field('File', picker, 'Transcript (.vtt, .srt, .txt) or audio or video.'),
        chosen ? h('p', { class: 'text-sm' }, `${chosen.name} · ${formatBytes(chosen.size)}`) : null,
        layoutGroup,
        problem ? callout('warning', 'Cannot upload this file', problem) : null,
        uploadError,
        working === 'upload' ? busy('Uploading and processing. This can take a while.') : null,
        send
      )
    )
  }

  const upload = async (): Promise<void> => {
    if (!chosen) return
    const kind = uploadKind(chosen.name)
    working = 'upload'
    uploadError = null
    draw()
    try {
      const result = await ctx.api.upload(id, chosen, kind === 'media' ? layout : undefined, signal)
      if (!alive) return
      working = null
      chosen = null
      showUpload = false
      picker.value = ''
      notice = callout('success', 'Upload processed', result?.segments !== undefined ? `${result.segments} transcript segment(s).` : 'The file was processed.')
      load()
    } catch (err) {
      if (!alive) return
      working = null
      uploadError = errorCallout(err, 'Upload failed')
      draw()
    }
  }

  replace(container, root)
  load()
  return {
    destroy() {
      alive = false
      controller.abort()
      unsubscribe()
    }
  }
}
