// Live room view: Orbit voice tiles over the observe API, plus browser microphone recording.
// Browser-only. Never logs: transcript text and tokens only ever reach the DOM.
import { glyph } from '../../../plugin/src/room/marks.ts'
import { CaptureError, MicCapture, captureSupport, listMicrophones, type MicDevice } from './capture.ts'
import { demoOnCamera, demoVoices } from './fixtures.ts'
import { ico } from './icons.ts'
import { defaultLiveUrl, type CloseKind, type LiveRoomVoice, type LiveServerMessage } from './messages.ts'
import { glyphIndex, RoomModel, SORT_KEYS, SORT_LABELS, sharePercent, type SortKey } from './model.ts'
import { ObserveClient, type ObserveState } from './observe.ts'
import { LiveRecorder, RecorderError } from './recorder.ts'
import { observerAlert, observerBadge, resumesObserving } from './status.ts'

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

const NOTE_SHORT = 'This microphone only. Call audio needs the Orca plugin.'
const NOTE_FULL = 'Browser recording uses this microphone only. System audio (the other side of a call) needs the Orca plugin.'
/** From this many voices the grid uses compact tiles. */
const DENSE_FROM = 12
const SORT_STORE = 'tulsa.room.sort'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function iconButton(name: string, label: string, className = 'lr-btn lr-icon'): HTMLButtonElement {
  const button = el('button', className)
  button.type = 'button'
  button.append(ico(name))
  button.title = button.ariaLabel = label
  return button
}

function readSort(): SortKey {
  try {
    const stored = localStorage.getItem(SORT_STORE)
    return SORT_KEYS.find((k) => k === stored) ?? 'detection'
  } catch {
    return 'detection'
  }
}

function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

interface Tile {
  root: HTMLLIElement
  avatar: HTMLElement
  name: HTMLElement
  sub: HTMLElement
  status: HTMLElement
  ring: HTMLElement
  pct: HTMLElement
  badges: HTMLElement
  excerpt: HTMLElement
  kind: string
}

export function mountRoom(container: HTMLElement, options: RoomViewOptions): { destroy(): void } {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const model = new RoomModel(options.demo ? Infinity : undefined)
  const liveUrl = options.liveUrl ?? defaultLiveUrl(location)
  let sort = readSort()
  let destroyed = false
  let observeState: ObserveState = { kind: 'idle' }
  let observer: ObserveClient | undefined
  let recorder: LiveRecorder | undefined
  let capture: MicCapture | undefined
  let recording: 'idle' | 'starting' | 'recording' | 'stopping' = 'idle'
  let recordingStart = 0
  let alertText = ''
  let warning = ''
  let deviceId = ''
  let announced = ''
  /** True after our own normal stop, until the next recording starts. */
  let stoppedByUser = false
  let clock: ReturnType<typeof setInterval> | undefined
  let fade: ReturnType<typeof setTimeout> | undefined
  let lastLevel = 0
  const tiles = new Map<string, Tile>()

  // Skeleton.
  const root = el('section', 'lr')
  root.setAttribute('aria-label', 'Live room')
  const head = el('header', 'lr-head')
  const back = iconButton('back', 'Leave the room view')
  const titles = el('div', 'lr-titles')
  const title = el('h2', 'lr-title', options.meetingTitle)
  const sub = el('p', 'lr-sub')
  titles.append(title, sub)
  const badge = el('span', 'lr-badge')
  head.append(back, titles, badge)

  const bar = el('div', 'lr-bar')
  const recordButton = el('button', 'lr-btn lr-record')
  recordButton.type = 'button'
  const recordLabel = el('span')
  const recordIcon = el('span', 'lr-btn-icon')
  recordButton.append(recordIcon, recordLabel)
  const deviceField = el('label', 'lr-field')
  const deviceName = el('span', 'sr-only', 'Microphone input')
  const device = el('select')
  device.title = 'Microphone input'
  deviceField.append(deviceName, ico('mic'), device)
  deviceField.hidden = true
  const sortField = el('label', 'lr-field')
  const sortName = el('span', 'sr-only', 'Sort voices by')
  const sortSelect = el('select')
  sortSelect.title = 'Sort voices by'
  for (const key of SORT_KEYS) sortSelect.add(new Option(SORT_LABELS[key], key))
  sortSelect.value = sort
  sortField.append(sortName, ico('sort'), sortSelect)
  const clockText = el('span', 'lr-clock')
  clockText.hidden = true
  const meter = el('span', 'lr-meter')
  meter.hidden = true
  meter.setAttribute('role', 'presentation')
  bar.append(recordButton, deviceField, sortField, clockText, meter)

  const noteRow = el('p', 'lr-note')
  const infoButton = iconButton('info', NOTE_FULL, 'lr-btn lr-icon lr-info')
  noteRow.append(infoButton, el('span', '', NOTE_SHORT))

  const alertBox = el('div', 'lr-alert')
  alertBox.setAttribute('role', 'alert')
  alertBox.hidden = true
  const alertText$ = el('span')
  const retryButton = iconButton('refresh', 'Try again', 'lr-btn lr-icon')
  alertBox.append(ico('warn'), alertText$, retryButton)
  const warnBox = el('p', 'lr-warn')
  warnBox.setAttribute('role', 'status')
  warnBox.hidden = true

  const grid = el('ul', 'lr-grid')
  const empty = el('p', 'lr-empty')
  const feed = el('section', 'lr-feed')
  feed.hidden = true
  const feedTitle = el('h3', 'lr-feed-title', 'Transcript')
  const feedList = el('ol', 'lr-feed-list')
  feed.append(feedTitle, feedList)
  const live = el('p', 'sr-only')
  live.setAttribute('aria-live', 'polite')
  root.append(head, bar, noteRow, alertBox, warnBox, grid, empty, feed, live)
  container.replaceChildren(root)

  // Rendering.
  function describe(v: LiveRoomVoice): { primary: string; kind: string } {
    if (v.state !== 'matched') return { primary: v.label, kind: v.state }
    return { primary: v.alias ?? v.name, kind: 'matched' }
  }

  function badgeEl(name: string, label: string, text = ''): HTMLElement {
    const b = el('span', 'lr-chip')
    b.append(ico(name))
    if (text) b.append(el('span', '', text))
    b.setAttribute('role', 'img')
    b.title = b.ariaLabel = label
    return b
  }

  function makeTile(v: LiveRoomVoice): Tile {
    const { kind } = describe(v)
    const li = el('li', 'lr-tile')
    const avatar = el('span', 'lr-avatar')
    avatar.append(kind === 'excluded' ? ico('lock') : glyph(glyphIndex(v.label)))
    const name = el('strong', 'lr-name')
    const status = el('span', 'lr-status')
    const subline = el('span', 'lr-subline')
    const who = el('div', 'lr-who')
    who.append(name, subline)
    const top = el('div', 'lr-top')
    top.append(avatar, who)
    li.append(top)
    const ring = el('span', 'lr-ring')
    const pct = el('b')
    ring.append(pct)
    ring.setAttribute('role', 'img')
    const badges = el('div', 'lr-badges')
    const metrics = el('div', 'lr-metrics')
    metrics.append(ring, badges, status)
    const excerpt = el('p', 'lr-excerpt')
    if (kind === 'matched') li.append(metrics, excerpt)
    else li.append(status)
    li.setAttribute('role', 'group')
    return { root: li, avatar, name, sub: subline, status, ring, pct, badges, excerpt, kind }
  }

  function updateTile(t: Tile, v: LiveRoomVoice, now: number): void {
    const { primary } = describe(v)
    t.name.textContent = primary
    t.root.dataset.state = v.state
    if (v.state !== 'matched') {
      const excluded = v.state === 'excluded'
      t.sub.textContent = excluded ? 'Excluded' : 'Unverified'
      t.status.textContent = excluded ? 'Excluded from the room view' : 'Not matched to a person yet'
      t.root.ariaLabel = `${v.label}, ${excluded ? 'excluded' : 'unverified'}`
      return
    }
    const speaking = model.speaking(v, now)
    const percent = sharePercent(v.share)
    t.root.dataset.active = String(speaking)
    t.root.dataset.overlap = String(v.overlappingStarts !== undefined && v.overlappingStarts > 0)
    t.sub.textContent = v.alias ? `${v.label} · matched as ${v.name}` : v.label
    t.status.textContent = speaking ? 'Speaking' : ''
    t.status.hidden = !speaking
    t.ring.style.setProperty('--lr-share', `${percent}%`)
    t.pct.textContent = `${percent}%`
    t.ring.title = t.ring.ariaLabel = `${percent}% talk share`
    // Machine confidence, human correction and camera presence stay three different marks.
    const chips: HTMLElement[] = [badgeEl('check', 'Matched to a person', '')]
    if (v.matchScore !== undefined) {
      chips.push(badgeEl('similarity', `Voice similarity ${v.matchScore.toFixed(2)} (machine confidence, not talk share)`, v.matchScore.toFixed(2)))
    }
    if (v.alias) chips.push(badgeEl('edit', `Renamed by a person. Voice matched as ${v.name}`))
    if (model.onCamera.includes(v.alias ?? v.name) || model.onCamera.includes(v.name)) chips.push(badgeEl('camera', 'On camera'))
    if (v.turns !== undefined) chips.push(badgeEl('turn', `${v.turns} turns`, String(v.turns)))
    if (v.overlappingStarts) chips.push(badgeEl('overlap', `${v.overlappingStarts} overlapping starts`, String(v.overlappingStarts)))
    t.badges.replaceChildren(...chips)
    t.excerpt.textContent = v.excerpt ?? ''
    t.excerpt.title = v.excerpt ?? ''
    t.excerpt.hidden = !v.excerpt
    t.root.ariaLabel = `${primary}, ${speaking ? 'speaking, ' : ''}${percent}% talk share${v.alias ? ', renamed' : ''}`
  }

  function renderBadge(): void {
    let text = ''
    let kind = 'idle'
    if (recording === 'recording') {
      text = 'Recording'
      kind = 'rec'
    } else if (recording === 'starting' || recording === 'stopping') {
      text = recording === 'starting' ? 'Starting' : 'Stopping'
    } else if (options.demo) {
      text = 'Preview'
    } else {
      text = observerBadge(observeState, stoppedByUser)
      if (text === 'Live') kind = 'live'
      if (!text && model.ended) text = 'Ended'
    }
    badge.textContent = text
    badge.dataset.kind = kind
    badge.hidden = !text
  }

  function renderStatus(): void {
    let line = ''
    if (options.demo) line = 'Synthetic preview data'
    else if (recording === 'recording') line = 'Recording this room'
    else if (observeState.kind === 'failed' && observeState.reason === 'no-room') line = 'Waiting for a recording to start'
    else if (model.status) line = model.status
    sub.textContent = line
  }

  function renderAlert(): void {
    const message = alertText || (recording === 'idle' ? observerAlert(observeState, stoppedByUser) : '') || model.error
    alertBox.hidden = !message
    alertText$.textContent = message
    // Manual retry only: nothing here reconnects by itself after a failure.
    retryButton.hidden = options.demo !== undefined || recording !== 'idle'
  }

  function renderRecordButton(): void {
    const busy = recording === 'starting' || recording === 'stopping'
    const active = recording === 'recording'
    recordButton.disabled = busy || options.demo !== undefined
    recordButton.dataset.active = String(active)
    recordIcon.replaceChildren(ico(active ? 'stop' : 'record'))
    recordLabel.textContent = active ? 'Stop' : recording === 'starting' ? 'Starting' : recording === 'stopping' ? 'Stopping' : 'Record'
    const label = options.demo ? 'Recording is off in the preview' : active ? 'Stop recording' : 'Record this room with this microphone'
    recordButton.title = recordButton.ariaLabel = label
    device.disabled = recording !== 'idle'
    clockText.hidden = !active
    meter.hidden = !active
    warnBox.hidden = !warning
    warnBox.textContent = warning
  }

  function render(): void {
    if (destroyed) return
    const now = Date.now()
    const voices = model.sorted(sort)
    const seen = new Set<string>()
    let before: Element | null = grid.firstElementChild
    for (const v of voices) {
      seen.add(v.label)
      const kind = describe(v).kind
      let tile = tiles.get(v.label)
      // A voice changing kind (unverified to matched) needs a different tile structure.
      if (tile && tile.kind !== kind) {
        tile.root.remove()
        tiles.delete(v.label)
        tile = undefined
      }
      if (!tile) {
        tile = makeTile(v)
        tiles.set(v.label, tile)
      }
      updateTile(tile, v, now)
      if (before !== tile.root) grid.insertBefore(tile.root, before)
      else before = before.nextElementSibling
    }
    for (const [label, tile] of tiles) {
      if (!seen.has(label)) {
        tile.root.remove()
        tiles.delete(label)
      }
    }
    grid.classList.toggle('lr-dense', voices.length >= DENSE_FROM)
    grid.hidden = voices.length === 0
    empty.hidden = voices.length > 0 || model.utterances.length > 0
    empty.textContent = options.demo ? '' : recording === 'recording'
      ? 'Listening. Voices appear here as people speak.'
      : 'No voices yet. Start recording, or open a room that is being recorded.'
    renderFeed()
    renderBadge()
    renderStatus()
    renderAlert()
    renderRecordButton()
    // The status text above is read out only when the set of people speaking changes.
    const speakingNow = voices.filter((v) => model.speaking(v, now)).map((v) => describe(v).primary).join(' and ')
    const text = speakingNow ? `Speaking: ${speakingNow}` : ''
    if (text !== announced) {
      announced = text
      live.textContent = text
    }
    // Drop the speaking highlight when no new turn has arrived for a while.
    clearTimeout(fade)
    const until = model.speakingUntil()
    if (until !== undefined && until > now && voices.some((v) => model.speaking(v, now))) {
      fade = setTimeout(render, until - now + 50)
    }
  }

  function renderFeed(): void {
    const lines = model.utterances.slice(-8)
    feed.hidden = lines.length === 0 && model.pills.length === 0
    const items: HTMLElement[] = []
    for (const u of lines) {
      const li = el('li', 'lr-line')
      li.append(el('strong', '', u.name ?? u.speaker), el('span', '', u.text))
      items.push(li)
    }
    for (const p of model.pills.slice(-4)) {
      const li = el('li', 'lr-line lr-pill')
      li.append(el('strong', '', p.kind), el('span', '', p.text))
      items.push(li)
    }
    feedList.replaceChildren(...items)
  }

  function onMessage(message: LiveServerMessage): void {
    if (model.apply(message)) render()
  }

  // Observer.
  function startObserver(): void {
    if (options.demo || destroyed) return
    observer = new ObserveClient({
      url: liveUrl,
      meetingId: options.meetingId,
      getToken: () => options.liveToken,
      onMessage,
      onState: (state) => {
        observeState = state
        render()
      }
    })
    observer.start()
  }

  /** After a recording ends or fails, the observer takes over again (it may find the room still live). */
  function resumeObserving(): void {
    if (options.demo || destroyed || !observer) return
    observeState = { kind: 'connecting' }
    observer.start()
  }

  // Recording.
  function tick(): void {
    clockText.textContent = elapsed(performance.now() - recordingStart)
  }

  function onLevel(level: number): void {
    const now = performance.now()
    // A meter is data, not motion; reduced-motion viewers get fewer updates.
    if (now - lastLevel < (reducedMotion.matches ? 500 : 100)) return
    lastLevel = now
    meter.style.setProperty('--lr-level', `${Math.round(level * 100)}%`)
  }

  function failRecording(message: string, reason?: CloseKind): void {
    alertText = message
    void capture?.stop()
    capture = undefined
    recorder?.abort()
    recorder = undefined
    clearInterval(clock)
    warning = ''
    recording = 'idle'
    if (resumesObserving(reason)) resumeObserving()
    else observeState = { kind: 'failed', reason: 'auth', message }
    render()
  }

  async function refreshDevices(): Promise<void> {
    let list: MicDevice[] = []
    try {
      list = await listMicrophones()
    } catch { /* labels stay generic */ }
    if (destroyed) return
    device.replaceChildren(new Option('Default microphone', ''), ...list.map((d) => new Option(d.label, d.id)))
    device.value = list.some((d) => d.id === deviceId) ? deviceId : ''
    deviceField.hidden = list.length < 1
  }

  async function startRecording(): Promise<void> {
    if (recording !== 'idle' || options.demo) return
    alertText = ''
    stoppedByUser = false
    const unsupported = captureSupport()
    if (unsupported) {
      alertText = unsupported.message
      render()
      return
    }
    recording = 'starting'
    render()
    const mic = new MicCapture()
    capture = mic
    try {
      await mic.start({
        deviceId: deviceId || undefined,
        onFrame: (frame) => {
          recorder?.pushFrame(frame)
        },
        onLevel,
        onEnded: () => failRecording('The microphone stopped (unplugged or permission removed).')
      })
    } catch (error) {
      capture = undefined
      await mic.stop()
      recording = 'idle'
      alertText = error instanceof CaptureError ? error.message : 'Could not start the microphone.'
      render()
      return
    }
    void refreshDevices()
    if (destroyed) {
      await mic.stop()
      return
    }
    const rec = new LiveRecorder({
      url: liveUrl,
      meetingId: options.meetingId,
      token: options.liveToken,
      onMessage,
      onWarning: (w) => {
        warning = w ?? ''
        renderRecordButton()
      },
      onClosed: (kind, message) => failRecording(message, kind)
    })
    recorder = rec
    try {
      await rec.connect()
    } catch (error) {
      recorder = undefined
      capture = undefined
      await mic.stop()
      recording = 'idle'
      alertText = error instanceof RecorderError ? error.message : 'Could not reach the server.'
      render()
      return
    }
    if (destroyed || recorder !== rec) {
      rec.abort()
      await mic.stop()
      return
    }
    // The recorder socket now carries the roster; the observer would only duplicate it.
    observer?.stop()
    observeState = { kind: 'idle' }
    // An earlier observer failure ("no active room") is stale once our own recording is up.
    model.error = ''
    model.ended = false
    recording = 'recording'
    recordingStart = performance.now()
    tick()
    clock = setInterval(tick, 1000)
    render()
    live.textContent = 'Recording started'
  }

  async function stopRecording(): Promise<void> {
    if (recording !== 'recording') return
    recording = 'stopping'
    clearInterval(clock)
    render()
    const mic = capture
    const rec = recorder
    capture = undefined
    await mic?.stop()
    await rec?.stop()
    recorder = undefined
    warning = ''
    recording = 'idle'
    live.textContent = 'Recording stopped'
    stoppedByUser = true
    resumeObserving()
    render()
  }

  // Events.
  back.addEventListener('click', () => options.onExit())
  sortSelect.addEventListener('change', () => {
    sort = SORT_KEYS.find((k) => k === sortSelect.value) ?? 'detection'
    try {
      localStorage.setItem(SORT_STORE, sort)
    } catch { /* optional convenience */ }
    render()
  })
  device.addEventListener('change', () => {
    deviceId = device.value
  })
  recordButton.addEventListener('click', () => void (recording === 'recording' ? stopRecording() : startRecording()))
  retryButton.addEventListener('click', () => {
    if (recording !== 'idle') return
    const again = alertText !== ''
    alertText = ''
    model.error = ''
    if (again) void startRecording()
    else if (observer) observer.retry()
    else startObserver()
    render()
  })

  if (options.demo) {
    model.apply({ type: 'room-state', meetingId: options.meetingId, startedAt: Date.now(), layout: 'room', names: {}, onCamera: demoOnCamera(options.demo.voices) })
    model.apply({ type: 'room-roster', voices: demoVoices(options.demo.voices) })
  } else {
    startObserver()
  }
  render()

  return {
    destroy(): void {
      if (destroyed) return
      destroyed = true
      clearInterval(clock)
      clearTimeout(fade)
      observer?.stop()
      const mic = capture
      const rec = recorder
      capture = recorder = undefined
      void mic?.stop()
      // Leaving mid-recording ends it cleanly so the server writes the transcript.
      void rec?.stop()
      root.remove()
    }
  }
}
