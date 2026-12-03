// Shared view primitives. Orca supplies state and host components in the native panel;
// the isolated frame supplies its own state and semantic HTML for the same view.
import type * as Native from 'orca'

export type { PanelContext } from 'orca'
type Components = 'Surface' | 'Badge' | 'Button' | 'Callout' | 'Card' | 'EmptyState' | 'Heading' | 'Input' | 'RelativeTime' | 'Select' | 'List' | 'ListItem' | 'Row' | 'Separator' | 'Spinner' | 'Stack' | 'Switch' | 'Text'
export type Props = Record<string, unknown> & { children?: unknown }
export type Component = Components | ((props: never) => unknown)
type Render = (component: Component, props: Props) => unknown
type NativeState = Pick<typeof Native, 'atom' | 'read' | 'set' | 'plugin'>

let runtime: NativeState
let renderer: Render

export function configureRenderer(state: NativeState, render: Render): void {
  runtime = state
  renderer = render
}

export function renderComponent(component: Component, props: Props): unknown {
  return renderer(component, props)
}

function primitive<K extends Exclude<Components, 'Surface'>>(name: K): (typeof Native)[K] {
  return ((props: Props) => renderComponent(name, props)) as (typeof Native)[K]
}

type SurfaceProps = { variant: string; value?: number; label?: string; children?: unknown }
export function Surface(props: SurfaceProps): ReturnType<typeof import('orca/jsx-runtime').jsx> {
  return renderComponent('Surface', props) as ReturnType<typeof import('orca/jsx-runtime').jsx>
}

export const Badge = primitive('Badge')
export const Button = primitive('Button')
export const Callout = primitive('Callout')
export const Card = primitive('Card')
export const EmptyState = primitive('EmptyState')
export const Heading = primitive('Heading')
export const Input = primitive('Input')
export const RelativeTime = primitive('RelativeTime')
export const Select = primitive('Select')
export const List = primitive('List')
export const ListItem = primitive('ListItem')
export const Row = primitive('Row')
export const Separator = primitive('Separator')
export const Spinner = primitive('Spinner')
export const Stack = primitive('Stack')
export const Switch = primitive('Switch')
export const Text = primitive('Text')


// Atoms are declared when the shared view loads, before the entry selects its renderer.
type Atom<T> = { initial: T; key?: string; value?: Native.Atom<T> }
export function atom<T>(initial: T): Atom<T>
export function atom<T>(key: string, initial: T): Atom<T>
export function atom<T>(key: T | string, ...args: [T] | []): Atom<T> {
  return args.length ? { key: key as string, initial: args[0] } : { initial: key as T }
}

function bound<T>(state: Atom<T>): Native.Atom<T> {
  return state.value ??= state.key === undefined ? runtime.atom(state.initial) : runtime.atom(state.key, state.initial)
}

export function read<T>(state: Atom<T>): T {
  return runtime.read(bound(state))
}

export function set<T>(state: Atom<T>, value: T): void {
  runtime.set(bound(state), value)
}

export const plugin = {
  request: (...args: Parameters<typeof runtime.plugin.request>) => runtime.plugin.request(...args),
  on: (...args: Parameters<typeof runtime.plugin.on>) => runtime.plugin.on(...args)
} as typeof Native.plugin
