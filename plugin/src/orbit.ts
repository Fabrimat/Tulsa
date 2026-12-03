import { configureRenderer, type Component, type Props } from './panel-renderer'
import Panel, { setup } from './panel-view'
import { icon } from './orbit-icons'
import { score } from './score'
import { glyph, icon as roomIcon } from './room/marks'

const mount = document.querySelector<HTMLElement>('#orbit')
if (!mount) throw new Error('Missing Tulsa panel root')
const root = mount

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: unknown[]): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag)
  if (className) result.className = className
  for (const child of children.flat(Infinity)) {
    if (typeof child === 'string' || typeof child === 'number') result.append(String(child))
    else if (child instanceof Node) result.append(child)
  }
  return result
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function invoke(fn: unknown, ...args: unknown[]): void {
  if (typeof fn === 'function') void fn(...args)
}

function render(component: Component, p: Props): unknown {
  if (typeof component === 'function') return component(p as never)
  const { children } = p
  const label = str(p.label)
  const title = str(p.title)
  const description = str(p.description)
  const tone = str(p.tone)
  switch (component) {
    case 'Surface': {
      const surface = node('div', str(p.variant), children)
      if (p.variant === 'voice-ring' && typeof p.value === 'number') surface.style.setProperty('--share', `${p.value * 100}%`)
      if (p.variant === 'voice-orb' && typeof p.value === 'number') surface.append(glyph(p.value))
      if (p.variant === 'voice-lock') surface.append(roomIcon('lock'))
      if (p.variant === 'toolbar') {
        surface.setAttribute('role', 'group')
        surface.setAttribute('aria-label', 'Meeting views')
        for (const button of Array.from(surface.querySelectorAll('button'))) {
          button.setAttribute('aria-pressed', String(button.classList.contains('solid')))
        }
      }
      if (label) surface.setAttribute('aria-label', label)
      return surface
    }
    case 'Stack':
    case 'Row':
      return node('div', [component.toLowerCase(), p.gap && `gap-${p.gap}`, p.justify && `justify-${p.justify}`, p.wrap && 'wrap'].filter(Boolean).join(' '), children)
    case 'Card':
      return node('section', 'card', title && node('h3', '', title), description && node('p', 'muted description', description), children)
    case 'Heading': {
      const heading = node(p.level === 1 ? 'h1' : 'h2', '', children)
      heading.tabIndex = -1
      return heading
    }
    case 'Text':
      return node('span', [p.muted && 'muted', p.size && `text-${p.size}`, p.weight && 'medium'].filter(Boolean).join(' '), children)
    case 'Badge':
      return node('span', `badge ${tone}`, children)
    case 'Button': {
      const symbol = icon(str(p.icon))
      const name = [children].flat(Infinity).filter((child) => typeof child === 'string').join('').trim()
      const iconOnly = Boolean(name && symbol) && p.size === 'sm' && p.variant === 'ghost'
      const button = node('button', `button ${tone} ${str(p.variant)}${iconOnly ? ' icon-button' : ''}`, symbol, iconOnly ? null : children)
      button.type = 'button'
      button.disabled = Boolean(p.disabled)
      if (iconOnly) {
        button.setAttribute('aria-label', name)
        button.title = name
      }
      button.onclick = () => invoke(p.onPress)
      return button
    }
    case 'Input':
    case 'Select':
    case 'Switch': {
      const control = component === 'Select' ? node('select') : node('input')
      const caption = node('span', p.labelHidden ? 'sr-only' : '', label)
      if (control instanceof HTMLInputElement) {
        control.type = component === 'Switch' ? 'checkbox' : str(p.type) || 'text'
        control.placeholder = str(p.placeholder)
        if (control.type === 'checkbox') {
          control.setAttribute('role', 'switch')
          control.checked = Boolean(p.checked)
          control.onchange = (event) => invoke(p.onChange, (event.currentTarget as HTMLInputElement).checked)
        } else {
          control.oninput = (event) => invoke(p.onChange, (event.currentTarget as HTMLInputElement | HTMLSelectElement).value)
        }
      } else {
        const placeholder = node('option', '', str(p.placeholder) || 'Select')
        placeholder.value = ''
        placeholder.disabled = true
        control.append(placeholder)
        for (const item of p.options as { value: string; label: string }[]) {
          const option = node('option', '', item.label)
          option.value = item.value
          control.append(option)
        }
        control.onchange = (event) => invoke(p.onChange, (event.currentTarget as HTMLInputElement | HTMLSelectElement).value)
      }
      control.disabled = Boolean(p.disabled)
      if (component !== 'Switch') control.value = str(p.value)
      if (control instanceof HTMLInputElement && typeof p.maxLength === 'number') control.maxLength = p.maxLength
      return node('label', component === 'Switch' ? 'switch' : 'field', caption, control)
    }
    case 'List': {
      const list = node('ul', 'list', children)
      list.setAttribute('aria-label', label)
      return list
    }
    case 'ListItem': {
      const info = node('span', 'list-info', node('strong', '', title), node('small', 'muted', description), children)
      const marker = node('span', 'orb', icon(str(p.icon)))
      const body = p.onPress
        ? node('button', 'list-entry', marker, info, icon('next'))
        : node('div', 'list-entry', marker, info)
      if (body instanceof HTMLButtonElement) {
        body.type = 'button'
        body.disabled = Boolean(p.disabled)
        body.onclick = () => invoke(p.onPress)
      }
      return node('li', '', body)
    }
    case 'EmptyState':
      return node('div', 'empty', node('span', 'orb', icon(str(p.icon))), node('strong', '', title), description && node('p', 'muted', description))
    case 'Callout': {
      const callout = node('div', `callout ${tone}`, title && node('strong', '', title), children)
      callout.setAttribute('role', tone === 'danger' ? 'alert' : 'status')
      return callout
    }
    case 'Spinner': {
      const status = node('div', 'busy', node('span', 'spinner'), label)
      status.setAttribute('role', 'status')
      return status
    }
    case 'RelativeTime': {
      const date = new Date(p.at as number | string)
      const time = node('time', '', date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
      time.dateTime = date.toISOString()
      return time
    }
    case 'Separator':
      return node('hr')
  }
}

// Keep the real controls mounted during live updates and while form fields are edited.
function update(parent: Node, current: ChildNode | undefined, next: ChildNode): void {
  if (!current) {
    parent.appendChild(next)
    return
  }
  if (current.nodeName !== next.nodeName) {
    current.replaceWith(next)
    return
  }
  if (current instanceof Element && next instanceof Element) {
    for (const { name } of Array.from(current.attributes)) {
      if (!next.hasAttribute(name)) current.removeAttribute(name)
    }
    for (const { name, value } of Array.from(next.attributes)) {
      if (current.getAttribute(name) !== value) current.setAttribute(name, value)
    }
    const option = next instanceof HTMLSelectElement ? next.value : undefined
    syncChildren(current, Array.from(next.childNodes))
    if (current instanceof HTMLElement && next instanceof HTMLElement) {
      // Render callbacks belong to the newly rendered tree. Events act on the mounted control.
      current.onclick = next.onclick
      if (current instanceof HTMLInputElement && next instanceof HTMLInputElement) {
        if (current.value !== next.value && !composing.has(current)) current.value = next.value
        current.checked = next.checked
      } else if (current instanceof HTMLSelectElement && next instanceof HTMLSelectElement) {
        current.value = option ?? ''
      }
      current.onchange = next.onchange
      current.oninput = next.oninput
    }
  } else if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue
}

function syncChildren(parent: Node, children: ChildNode[]): void {
  const current = Array.from(parent.childNodes)
  const keyed = new Map(current.flatMap((child) => child instanceof HTMLElement && child.dataset.key
    ? [[child.dataset.key, child] as const] : []))
  const unkeyed = current.filter((child) => !(child instanceof HTMLElement && child.dataset.key))
  children.forEach((child, index) => {
    const key = child instanceof HTMLElement ? child.dataset.key : undefined
    const match = key === undefined ? unkeyed.shift() : keyed.get(key)
    if (key !== undefined) keyed.delete(key)
    const position = parent.childNodes.item(index)
    if (match && match !== position) parent.insertBefore(match, position)
    else if (!match) {
      parent.insertBefore(child, position)
      return
    }
    update(parent, match, child)
  })
  for (const child of [...keyed.values(), ...unkeyed]) child.remove()
}

const composing = new WeakSet<EventTarget>()
root.addEventListener('compositionstart', (event) => {
  if (event.target) composing.add(event.target)
})
root.addEventListener('compositionend', (event) => {
  if (event.target) composing.delete(event.target)
})

let queued = false
function draw(): void {
  queued = false
  const previous = document.activeElement
  const hadFocus = previous instanceof HTMLElement && root.contains(previous)
  const previousName = previous?.getAttribute('aria-label') ?? previous?.textContent
  const body = Panel() as unknown as HTMLElement
  const connection = body.querySelector('.connection .row')?.lastElementChild
  const badge = connection?.matches('h1') ? null : connection
  const header = node('header', 'brand', icon('activity'), node('strong', '', 'tulsa'), node('span', 'muted', 'Meetings'), node('div', 'brand-status', badge))
  body.querySelector('.connection')?.remove()
  syncChildren(root, [header, node('div', 'content', body)])
  if (hadFocus && !root.contains(document.activeElement)) {
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
    const equivalent = buttons.find(button => (button.ariaLabel ?? button.textContent) === previousName)
    const target = equivalent ?? root.querySelector<HTMLElement>('h2') ?? buttons[0]
    target?.focus({ preventScroll: true })
  }
}

const frameState = {
  atom: (key: unknown, ...args: unknown[]) => ({ value: args.length ? args[0] : key }),
  read: (state: { value: unknown }) => state.value,
  set: (state: { value: unknown }, value: unknown) => {
    if (Object.is(state.value, value)) return
    state.value = value
    if (!queued) {
      queued = true
      queueMicrotask(draw)
    }
  },
  plugin: orca.plugin
}

configureRenderer(frameState as unknown as Parameters<typeof configureRenderer>[0], render)
const themeRoot = document.documentElement
function applyTheme(): void {
  const theme = themeRoot.classList.contains('light') ? 'light' : 'dark'
  for (const [key, color] of Object.entries(score[theme])) {
    themeRoot.style.setProperty(`--orbit-${key}`, color)
  }
}
new MutationObserver(applyTheme).observe(themeRoot, { attributeFilter: ['class'] })
applyTheme()
setup({ subscriptions: [] })
draw()
