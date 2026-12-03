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
const play = find<HTMLButtonElement>('#play')
const roster = find<HTMLUListElement>('#voices')
const current = find<HTMLDivElement>('#current')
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
const rows = new Map<string, {
  row: HTMLLIElement
  name: HTMLElement
  note: HTMLElement
  rename?: HTMLButtonElement
  merge?: HTMLButtonElement
}>()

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

function createRow(voice: Voice) {
  const row = element('li', '', 'voice')
  const identity = element('div')
  const name = element('strong', voice.name, 'voice-name')
  const note = element('div', '', 'voice-note')
  identity.append(name, note)
  row.append(identity)
  if (voice.excluded) {
    row.dataset.excluded = 'true'
    note.textContent = 'Excluded'
    return { row, name, note }
  }

  const actions = element('div', '', 'voice-actions')
  const rename = element('button', 'Rename')
  const merge = element('button', 'Merge')
  rename.addEventListener('click', () => editVoice(voice, 'rename'))
  merge.addEventListener('click', () => editVoice(voice, 'merge'))
  actions.append(rename, merge)
  row.append(actions)
  return { row, name, note, rename, merge }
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
  for (const voice of voices) {
    let nodes = rows.get(voice.id)
    if (!nodes) {
      nodes = createRow(voice)
      rows.set(voice.id, nodes)
      roster.append(nodes.row)
    }
    if (voice.excluded) continue
    const speaking = active.includes(voice.id)
    nodes.row.dataset.active = String(speaking)
    nodes.row.dataset.overlap = String(speaking && overlap)
    nodes.name.textContent = voice.name
    const identity = voice.uncertain ? 'Uncertain identity' : ''
    const status = speaking ? (overlap ? 'Overlapping' : 'Speaking') : ''
    const latest = demo.room.latest(voice.id)
    nodes.note.textContent = [status, identity, !speaking && latest ? `Last turn ${timeLabel(latest.seconds)}` : ''].filter(Boolean).join(' · ')
    nodes.note.hidden = !nodes.note.textContent
    nodes.rename?.setAttribute('aria-label', `Rename ${voice.name}`)
    nodes.merge?.setAttribute('aria-label', `Merge ${voice.name}`)
    if (nodes.merge) nodes.merge.hidden = !canMerge
  }
  total.textContent = String(voices.length)

  current.parentElement?.classList.toggle('overlap', overlap)
  const currentLabel = active.map((id) => {
    const voice = byId.get(id)
    return `${voice?.name ?? ''}${voice?.uncertain ? ' (uncertain)' : ''}`
  }).join(' + ')
  const status = overlap ? 'Overlapping speech' : 'Speaking'
  const currentText = active.length ? `${status} · ${currentLabel}` : 'No current speaker'
  current.replaceChildren(element('strong', currentText, active.length ? 'signal' : ''))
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
