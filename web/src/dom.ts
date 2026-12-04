// Tiny DOM builder. Server-provided text only ever becomes text nodes or attribute values, never
// markup, and no inline style attribute is ever produced (the CSP forbids them).
export type Child = Node | string | number | null | undefined | false
type Value = string | number | boolean | null | undefined | ((event: Event) => void)
export type Props = Record<string, Value>

const FORBIDDEN = new Set(['style', 'innerHTML', 'outerHTML', 'srcdoc'])

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue
    if (FORBIDDEN.has(key)) throw new Error(`Attribute "${key}" is not allowed`)
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value)
    else if (key === 'class') el.className = String(value)
    else el.setAttribute(key, value === true ? '' : String(value))
  }
  append(el, children)
  return el
}

export function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    parent.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)))
  }
}

export function replace(parent: Node, ...children: Child[]): void {
  while (parent.firstChild) parent.removeChild(parent.firstChild)
  append(parent, children)
}
