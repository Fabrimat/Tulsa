import { ApiError } from './api.ts'
import { type Child, h } from './dom.ts'
import { ico } from './icons.ts'
import { statusLabel } from './format.ts'
import type { Route } from './router.ts'
import type { Api } from './api.ts'
import type { Session } from './session.ts'

/** What every view gets from the shell. */
export interface AppContext {
  session: Session
  api: Api
  navigate(route: Route): void
  signOut(): void
}

export interface View {
  /** Called on route change and sign-out: releases timers, requests, the microphone, sockets. */
  destroy(): void
}

export type Tone = 'neutral' | 'success' | 'warning' | 'danger'

export function iconButton(name: string, label: string, onClick: (event: Event) => void, extra = ''): HTMLButtonElement {
  return h('button', { type: 'button', class: `button icon-button ${extra}`.trim(), 'aria-label': label, title: label, onclick: onClick }, ico(name))
}

export function textButton(name: string | null, label: string, onClick: (event: Event) => void, variant = '', disabled = false, focus?: string): HTMLButtonElement {
  return h('button', { type: 'button', class: `button ${variant}`.trim(), disabled, 'data-focus': focus, onclick: onClick }, name ? ico(name) : null, h('span', {}, label))
}

export function badge(text: string, tone: Tone = 'neutral', icon?: string): HTMLSpanElement {
  return h('span', { class: `badge ${tone === 'neutral' ? '' : tone}`.trim() }, icon ? ico(icon) : null, text)
}

export function cloudBadge(cloud: boolean): HTMLSpanElement {
  return cloud ? badge('Cloud allowed', 'warning', 'cloud') : badge('Local only', 'neutral', 'lock')
}

export function statusBadge(status: string): HTMLSpanElement {
  const tone: Tone = /fail|error/i.test(status) ? 'danger' : /ready|done|complete/i.test(status) ? 'success' : 'neutral'
  return badge(statusLabel(status), tone)
}

export function callout(tone: Tone, title: string, ...body: Child[]): HTMLElement {
  return h('aside', { class: `callout ${tone === 'neutral' ? '' : tone}`.trim(), role: tone === 'danger' || tone === 'warning' ? 'alert' : 'status' }, h('strong', {}, title), ...body)
}

export function busy(label: string): HTMLElement {
  return h('div', { class: 'busy', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), label)
}

export function card(title: string, ...children: Child[]): HTMLElement {
  return h('section', { class: 'card', 'aria-label': title }, h('h3', {}, title), ...children)
}

let counter = 0
export function uid(prefix: string): string {
  counter += 1
  return `${prefix}-${counter}`
}

export function field(label: string, input: HTMLInputElement | HTMLSelectElement, hint?: string): HTMLElement {
  const id = uid('f')
  input.id = id
  return h('div', { class: 'field' }, h('label', { for: id }, label), input, hint ? h('span', { class: 'muted text-xs' }, hint) : null)
}

export function switchRow(label: string, input: HTMLInputElement): HTMLLabelElement {
  input.type = 'checkbox'
  input.setAttribute('role', 'switch')
  return h('label', { class: 'switch' }, h('span', {}, label), input)
}

/** The message to show for a failed call. Never includes tokens: ApiError messages are fixed or server text. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.message
  return 'Something went wrong.'
}

export function errorCallout(err: unknown, title = 'Request failed'): HTMLElement {
  const kind = err instanceof ApiError ? err.kind : 'server'
  const tone: Tone = kind === 'throttled' || kind === 'network' ? 'warning' : 'danger'
  return callout(tone, kind === 'unauthorized' ? 'Token rejected' : kind === 'throttled' ? 'Too many failed attempts' : kind === 'network' ? 'Offline' : title, errorText(err))
}
