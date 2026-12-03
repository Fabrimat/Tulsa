import { glyph, icon } from './marks.ts'
import { score } from '../score.ts'
import { createDemo } from './demo.ts'
import type { Voice } from './score-model.ts'

function find<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing room element: ${selector}`)
  return element
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}

const root = document.documentElement
const systemTheme = matchMedia('(prefers-color-scheme: dark)')
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

function applyTokens(): void {
  const theme = root.classList.contains('dark') || (!root.classList.contains('light') && systemTheme.matches)
    ? 'dark' : 'light'
  root.dataset.roomTheme = theme
  for (const [key, value] of Object.entries({ ...score[theme], ...score.type })) {
    root.style.setProperty(`--${key}`, value)
  }
  score.space.forEach((value, index) => root.style.setProperty(`--s${index + 1}`, `${value}px`))
  root.style.setProperty('--radius', `${score.radius}px`)
  root.style.setProperty('--motion', `${reducedMotion.matches ? score.reducedMotionMs : score.motionMs}ms`)
}

new MutationObserver(applyTokens).observe(root, { attributes: true, attributeFilter: ['class'] })
systemTheme.addEventListener('change', applyTokens)
reducedMotion.addEventListener('change', applyTokens)
applyTokens()

const count = find<HTMLSelectElement>('#voice-count')
const sort = find<HTMLSelectElement>('#sort')
const play = find<HTMLButtonElement>('#play')
const roster = find<HTMLUListElement>('#voices')
const current = find<HTMLDivElement>('#current')
const activity = find<HTMLDivElement>('#activity')
const transcript = find<HTMLOListElement>('#turns')
const total = find<HTMLSpanElement>('#roster-count')
const dialog = find<HTMLDialogElement>('#edit')
const form = find<HTMLFormElement>('#edit form')
const fields = find<HTMLDivElement>('#edit-fields')
const editTitle = find<HTMLHeadingElement>('#edit-title')
const save = find<HTMLButtonElement>('#save')
const confirmation = find<HTMLParagraphElement>('#confirmation')
const announcement = find<HTMLParagraphElement>('#current-announcement')

for (let size = 2; size <= 32; size++) count.add(new Option(String(size), String(size)))
count.value = '8'
let demo = createDemo(Number(count.value))
let timer: number | undefined
let restoreFocus: HTMLElement | undefined
let saveEdit: (() => boolean) | undefined
const rows = new Map<string, ReturnType<typeof createRow>>()

function editVoice(voice: Voice, operation: 'rename' | 'merge'): void {
  const source = rows.get(voice.id)
  restoreFocus = source?.[operation]
  editTitle.textContent = operation === 'rename' ? `Rename ${voice.name}` : `Merge ${voice.name}`
  fields.replaceChildren()
  const label = element('label', operation === 'rename' ? 'Name' : 'Merge into')
  label.htmlFor = 'voice-edit-value'
  let control: HTMLInputElement | HTMLSelectElement
  if (operation === 'rename') {
    const input = element('input')
    input.value = voice.name
    input.required = true
    input.maxLength = 80
    control = input
    save.textContent = 'Save name'
    saveEdit = () => {
      if (!demo.room.rename(voice.id, input.value)) {
        input.setCustomValidity('Enter a voice name.')
        input.reportValidity()
        return false
      }
      confirmation.textContent = `Voice renamed to ${voice.name}.`
      return true
    }
    input.addEventListener('input', () => input.setCustomValidity(''))
  } else {
    const target = element('select')
    target.add(new Option('Choose a voice', ''))
    target.required = true
    for (const other of demo.room.voices) {
      if (voice.id !== other.id && !other.excluded) target.add(new Option(other.name, other.id))
    }
    control = target
    save.textContent = 'Merge voices'
    saveEdit = () => {
      const destination = demo.room.voices.find((candidate) => candidate.id === target.value)
      if (!destination || !demo.room.merge(voice.id, destination.id)) return false
      restoreFocus = rows.get(destination.id)?.rename
      confirmation.textContent = `${voice.name} merged into ${destination.name}.`
      return true
    }
  }
  control.id = label.htmlFor
  fields.append(label, control)
  dialog.showModal()
  control.focus()
  if (control instanceof HTMLInputElement) control.select()
}

function labeledIcon(kind: Parameters<typeof icon>[0], label: string) {
  const item = element('span', '', 'badge')
  item.append(icon(kind))
  item.setAttribute('role', 'img')
  item.title = label
  item.setAttribute('aria-label', label)
  return item
}

function createRow(voice: Voice) {
  const row = element('li', '', 'voice')
  const identity = element('div', '', 'identity')
  const avatar = element('span', '', 'avatar')
  avatar.append(voice.excluded ? icon('lock') : glyph(Number(voice.id)))
  const name = element('strong', voice.name, 'voice-name')
  const note = element('div', '', 'confidence')
  const heading = element('div')
  heading.append(name, note)
  identity.append(avatar, heading)
  row.append(identity)
  if (voice.excluded) {
    row.dataset.excluded = 'true'
    note.textContent = 'Excluded'
    return { row, name, note }
  }
  const metrics = element('div', '', 'metrics')
  const share = element('span', '', 'ring')
  const pct = element('b')
  share.setAttribute('role', 'img')
  share.append(pct)
  const turns = labeledIcon('turn', 'Turns')
  const overlaps = labeledIcon('overlap', 'Overlapping turns')
  metrics.append(share, turns, overlaps)
  const excerpt = element('p', '', 'excerpt')
  const chips = element('div', '', 'chips')
  const actions = element('div', '', 'voice-actions')
  const status = element('span', '', 'voice-status')
  function button(kind: 'rename' | 'merge' | 'lock', onClick: () => void) {
    const control = element('button')
    control.append(icon(kind))
    control.addEventListener('click', onClick)
    return control
  }
  const rename = button('rename', () => editVoice(voice, 'rename'))
  const merge = button('merge', () => editVoice(voice, 'merge'))
  const exclude = button('lock', () => {
    demo.room.exclude(voice.id)
    rows.delete(voice.id)
    row.remove()
    render()
    roster.focus()
    confirmation.textContent = `${voice.name} excluded.`
  })
  actions.append(status, rename, merge, exclude)
  row.append(metrics, excerpt, chips, actions)
  return { row, name, note, share, pct, turns, overlaps, excerpt, chips, status, rename, merge, exclude }
}

function timeLabel(seconds: number): string {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

function render(): void {
  const { voices, active, recent } = demo.room
  const byId = new Map(voices.map((voice) => [voice.id, voice]))
  const overlap = active.length > 1
  const canMerge = voices.filter((voice) => !voice.excluded).length > 1

  for (const [id, nodes] of rows) {
    if (byId.has(id)) continue
    nodes.row.remove()
    rows.delete(id)
  }
  const duration = voices.reduce((sum, voice) => sum + (demo.room.part(voice.id)?.seconds ?? 0), 0)
  const value = (voice: Voice) => sort.value === 'share' ? demo.room.part(voice.id)?.seconds : demo.room.latest(voice.id)?.seconds
  const ordered = sort.value === 'seat' ? voices : [...voices].sort((a, b) => (value(b) ?? -1) - (value(a) ?? -1))
  const focus = document.activeElement
  for (const [index, voice] of ordered.entries()) {
    let nodes = rows.get(voice.id)
    if (!nodes) {
      nodes = createRow(voice)
      rows.set(voice.id, nodes)
      roster.append(nodes.row)
    }
    if (roster.children[index] !== nodes.row) roster.insertBefore(nodes.row, roster.children[index] ?? null)
    if (voice.excluded || !nodes.share) continue
    const speaking = active.includes(voice.id)
    nodes.row.dataset.active = String(speaking)
    nodes.row.dataset.overlap = String(speaking && overlap)
    nodes.name.textContent = voice.name
    const part = demo.room.part(voice.id)
    const percent = duration ? Math.round((part?.seconds ?? 0) * 100 / duration) : 0
    nodes.status.textContent = speaking ? 'Speaking' : ''
    nodes.note.textContent = voice.manualName ? 'Named manually' : `${voice.confidence}% ID confidence${voice.uncertain ? ' · uncertain' : ''}`
    nodes.pct.textContent = `${percent}%`
    nodes.share.style.setProperty('--share', `${percent}%`)
    nodes.share.title = nodes.share.ariaLabel = `${percent}% talk share`
    for (const [badge, value, label] of [
      [nodes.turns, part?.turns ?? 0, 'turns'],
      [nodes.overlaps, part?.overlaps ?? 0, 'overlapping turns']
    ] as const) {
      if (badge.lastChild?.nodeType === Node.TEXT_NODE) badge.lastChild.remove()
      badge.append(String(value))
      badge.title = badge.ariaLabel = `${value} ${label}`
    }
    nodes.excerpt.textContent = demo.room.latest(voice.id)?.text ?? 'No turn yet'
    nodes.excerpt.title = nodes.excerpt.textContent
    nodes.chips.replaceChildren()
    for (const [kind, items] of [['topic', part?.topics], ['action', part?.actions]] as const) {
      for (const text of items ?? []) {
        const chip = labeledIcon(kind, `${kind === 'topic' ? 'Topic' : 'Action'}: ${text}`)
        chip.append(text)
        nodes.chips.append(chip)
      }
    }
    for (const [button, verb] of [[nodes.rename, 'Rename'], [nodes.merge, 'Merge'], [nodes.exclude, 'Exclude']] as const) {
      button.title = button.ariaLabel = `${verb} ${voice.name}`
    }
    if (nodes.merge) nodes.merge.hidden = !canMerge
  }
  if (focus instanceof HTMLElement && roster.contains(focus) && document.activeElement !== focus) focus.focus({ preventScroll: true })
  total.textContent = String(voices.length)
  roster.classList.toggle('dense', voices.length >= 20)

  current.parentElement?.classList.toggle('overlap', overlap)
  const currentLabel = active.map((id) => {
    const voice = byId.get(id)
    return `${voice?.name ?? ''}${voice?.uncertain ? ' (uncertain)' : ''}`
  }).join(' + ')
  const status = overlap ? 'Overlapping speech' : 'Speaking'
  const currentText = active.length ? `${status} · ${currentLabel}` : 'No current speaker'
  current.replaceChildren(element('strong', currentText, active.length ? 'signal' : ''))
  activity.replaceChildren(...recent.map(turn => {
    const bar = element('i')
    bar.style.height = `${3 + (turn.duration ?? 0) * 3}px`
    return bar
  }))
  if (announcement.textContent !== currentText) announcement.textContent = currentText

  transcript.replaceChildren(...[...recent].reverse().map((turn) => {
    const voice = byId.get(turn.voiceId)
    const row = element('li', '', 'turn')
    const heading = element('header')
    const name = `${voice?.name ?? ''}${voice?.uncertain ? ' (uncertain)' : ''}`
    heading.append(element('time', timeLabel(turn.seconds)), element('strong', name))
    row.append(heading, element('p', turn.text))
    return row
  }))
}

function pause(): void {
  window.clearInterval(timer)
  timer = undefined
  play.textContent = 'Play stream'
}

sort.addEventListener('change', render)
count.addEventListener('change', () => {
  pause()
  demo = createDemo(Number(count.value))
  rows.clear()
  roster.replaceChildren()
  render()
})
play.addEventListener('click', () => {
  if (timer !== undefined) {
    pause()
    return
  }
  play.textContent = 'Pause stream'
  timer = window.setInterval(() => {
    demo.advance()
    render()
  }, 2200)
})
form.addEventListener('submit', (event) => {
  event.preventDefault()
  if (!saveEdit?.()) return
  render()
  dialog.close()
})
find<HTMLButtonElement>('#cancel').addEventListener('click', () => dialog.close())
dialog.addEventListener('close', () => restoreFocus?.focus())

render()
