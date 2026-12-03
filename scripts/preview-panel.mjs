// Browser evidence for headless hosts. Executes the real panel's render and event
// handlers with synthetic worker responses, then maps the Orca tree to static HTML.
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { setImmediate } from 'node:timers/promises'

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c])

const flatten = (children) => [children].flat(Infinity).filter((child) => child != null && typeof child !== 'boolean')
const label = (children) => flatten(children).map((child) => typeof child === 'object' ? label(child.props.children) : child).join('')
const gaps = { xs: 0, sm: 1, md: 3, lg: 4 }
const disabled = (props) => props.disabled ? ' disabled' : ''

function render(tree) {
  return flatten(tree).map((node) => {
    if (typeof node !== 'object') return escape(node)
    const p = node.props
    const content = render(p.children)
    const title = escape(p.title)
    const description = p.description ? '<p class="quiet">' + escape(p.description) + '</p>' : ''
    const tone = escape(p.tone || 'neutral')
    const gap = ' style="gap:var(--space-' + (gaps[p.gap] ?? 1) + ')"'
    switch (node.type) {
      case 'Stack': return '<div class="stack"' + gap + '>' + content + '</div>'
      case 'Row': return '<div class="row ' + (p.justify === 'between' ? 'between' : '') + '"' + gap + '>' + content + '</div>'
      case 'Heading': {
        const tag = 'h' + (p.level || 2)
        return '<' + tag + '>' + content + '</' + tag + '>'
      }
      case 'Text': return '<p class="' + (p.muted ? 'quiet ' : '') + (p.size === 'sm' || p.size === 'xs' ? 'small ' : '') + (p.weight && p.weight !== 'regular' ? 'emphasis' : '') + '">' + content + '</p>'
      case 'Button':
      case 'IconButton': return '<button class="' + tone + ' ' + escape(p.variant || 'solid') + '"' + disabled(p) + '>' + (content || escape(p.label)) + '</button>'
      case 'Badge': return '<span class="badge ' + tone + '">' + content + '</span>'
      case 'Callout': return '<aside class="callout ' + tone + '">' + (title ? '<strong>' + title + '</strong>' : '') + content + '</aside>'
      case 'Card': return '<section class="card">' + (title ? '<h3>' + title + '</h3>' : '') + description + content + '</section>'
      case 'EmptyState': return '<section class="empty"><h3>' + title + '</h3>' + description + content + '</section>'
      case 'List': return '<ul class="stack" aria-label="' + escape(p.label) + '">' + content + '</ul>'
      case 'ListItem': return '<li>' + (p.onPress ? '<button class="list-item"' + disabled(p) + '>' : '<div class="list-item">') + '<strong>' + title + '</strong>' + description + content + (p.onPress ? '</button>' : '</div>') + '</li>'
      case 'KeyValue': return '<dl>' + p.items.map((item) => '<dt>' + escape(item.label) + '</dt><dd>' + escape(item.value) + '</dd>').join('') + '</dl>'
      case 'Input': return '<label>' + (p.labelHidden ? '' : escape(p.label)) + '<input aria-label="' + escape(p.label) + '" type="' + escape(p.type || 'text') + '" placeholder="' + escape(p.placeholder) + '" value="' + escape(p.value ?? p.defaultValue) + '"' + disabled(p) + '></label>'
      case 'Select': return '<label>' + (p.labelHidden ? '' : escape(p.label)) + '<select aria-label="' + escape(p.label) + '"' + disabled(p) + '>' +
        (p.placeholder ? '<option value="">' + escape(p.placeholder) + '</option>' : '') +
        p.options.map((option) => '<option' + ((p.value ?? p.defaultValue) === option.value ? ' selected' : '') + disabled(option) + '>' + escape(option.label) + '</option>').join('') + '</select></label>'
      case 'Switch': return '<label class="switch"><input type="checkbox" role="switch"' + (p.checked ? ' checked' : '') + disabled(p) + '>' + escape(p.label) + '</label>'
      case 'Separator': return '<hr>'
      case 'Spinner': return '<p role="status" class="loading">' + escape(p.label) + '…</p>'
      case 'RelativeTime': return '<time>' + escape(new Date(p.at).toISOString().slice(11, 16)) + ' UTC</time>'
      default: throw new Error('Unsupported Orca component: ' + node.type)
    }
  }).join('')
}

function find(tree, target) {
  for (const node of flatten(tree)) {
    if (typeof node !== 'object') continue
    const p = node.props
    if ([p.title, p.label, label(p.children)].includes(target) && (p.onPress || p.onChange)) return p
    const match = find(p.children, target)
    if (match) return match
  }
}

function document(content, tokens, theme) {
  const palette = Object.entries(tokens[theme]).map(([key, value]) => '--' + key + ':' + value).join(';')
  const space = tokens.space.map((size, index) => '--space-' + index + ':' + size + 'px').join(';')
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Tulsa panel preview</title>
<style>
:root { color-scheme:${theme}; ${palette}; ${space}; --radius:${tokens.radius}px; --motion:${tokens.motionMs}ms; --body:${tokens.type.body}; --heading:${tokens.type.heading} }
* { box-sizing:border-box }
body { margin:0; background:var(--paper); color:var(--ink); font:16px/1.5 var(--body); overflow-wrap:anywhere }
main { max-width:540px; margin:auto; padding:var(--space-4) var(--space-3) }
.stack,.card,.empty,.callout,label { display:flex; flex-direction:column; gap:var(--space-1); min-width:0 }
.row { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-1); min-width:0 }
.between { justify-content:space-between }
h1,h2,h3,p,dl,dd,ul,hr {margin:0}
h1,h2,h3 { font:24px/1.2 var(--heading) }
h3 {font-size:20px}
.quiet { color:var(--quiet) }
.small,.badge,dt { font-size:14px }
.emphasis,strong {font-weight:650}
.card,.empty,.callout,.list-item { background:var(--surface); padding:var(--space-3); border:1px solid var(--rule); border-radius:var(--radius) }
.empty { padding-block:var(--space-4) }
.callout { border-inline-start:4px solid currentColor }
.accent,.success {color:var(--signal)}
.warning,.danger {color:var(--overlap)}
button,input,select { color:inherit; font:inherit; border:1px solid var(--rule); border-radius:var(--radius); min-width:0; max-width:100%; background:var(--surface); padding:var(--space-1) var(--space-2) }
button { font-size:14px; cursor:pointer; transition:background var(--motion) }
button:focus-visible,input:focus-visible,select:focus-visible {outline:2px solid var(--signal); outline-offset:2px}
button:disabled {opacity:.55; cursor:default}
button.accent.solid {background:var(--signal); border-color:var(--signal); color:var(--paper)}
button.ghost {border-color:transparent; background:transparent}
button.outline,.badge {border:1px solid currentColor}
.badge {border-radius:var(--radius); padding:0 var(--space-1)}
ul {padding:0; list-style:none}
.list-item {width:100%; text-align:start; display:grid; gap:var(--space-0); font-size:16px}
.list-item .quiet {font-size:14px}
.switch {flex-direction:row; align-items:center}
.switch input {accent-color:var(--signal); width:18px; height:18px}
hr {border:0; border-top:1px solid var(--rule); width:100%}
dt {color:var(--quiet)}
.loading {color:var(--signal)}
@media (prefers-reduced-motion:reduce) { :root { --motion:${tokens.reducedMotionMs}ms } }
</style><main>${content}</main></html>`
}

export async function createPreview(root, requests) {
  const require = createRequire(resolve(root, 'package.json'))
  const ts = require('typescript')
  const modules = new Map()
  const events = new Map()
  const intervals = new Map()
  let now = Date.now()
  const clock = {
    Date: class extends Date { static now() { return now } },
    setInterval(callback, ms) { intervals.set(callback, ms); return callback },
    clearInterval(callback) { intervals.delete(callback) }
  }
  const ui = new Proxy({
    atom: (...args) => ({ value: args.at(-1) }),
    read: (atom) => atom.value,
    set: (atom, value) => { atom.value = value },
    plugin: {
      on: (name, handler) => events.set(name, handler),
      request: async (name, input) => {
        if (!Object.hasOwn(requests, name)) throw new Error('Missing synthetic response for ' + name)
        const fixture = requests[name]
        return typeof fixture === 'function' ? fixture(input) : globalThis.structuredClone(fixture)
      }
    }
  }, { get: (target, key) => key in target ? target[key] : key })

  function jsx(type, props, ...children) {
    const input = { ...props, children }
    return typeof type === 'function' ? type(input) : { type, props: input }
  }

  function load(path) {
    if (modules.has(path)) return modules.get(path)
    const output = ts.transpileModule(readFileSync(path, 'utf8'), {
      fileName: path,
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', target: ts.ScriptTarget.ES2023 }
    }).outputText
    const exports = {}
    modules.set(path, exports)
    const importLocal = (id) => {
      if (id === 'orca') return ui
      if (id === 'orca/jsx-runtime') {
        return { jsx: (type, props) => typeof type === 'function' ? type(props) : { type, props } }
      }
      if (!id.startsWith('.')) return require(id)
      const base = resolve(dirname(path), id)
      const source = [base, base + '.ts', base + '.tsx'].find(existsSync)
      if (!source) throw new Error('Cannot resolve ' + id + ' from ' + path)
      return load(source)
    }
    new Function('require', 'exports', 'jsx', 'setInterval', 'clearInterval', 'Date', output)(importLocal, exports, jsx, clock.setInterval, clock.clearInterval, clock.Date)
    return exports
  }

  const panel = load(resolve(root, 'plugin/src/panel.tsx'))
  const { score } = load(resolve(root, 'plugin/src/score.ts'))
  panel.setup({ subscriptions: [] })
  const settle = () => setImmediate()
  await settle()
  function control(target) {
    const props = find(panel.default(), target)
    if (!props || props.disabled) throw new Error('Control unavailable: ' + target)
    return props
  }
  return {
    async tick(ms) {
      now += ms
      for (const [callback, interval] of intervals) if (ms === interval) callback()
      await settle()
    },
    async press(target) { await control(target).onPress(); await settle() },
    async change(target, value) { await control(target).onChange(value); await settle() },
    async emit(name, value) { await events.get(name)?.(value); await settle() },
    html(theme) { return document(render(panel.default()), score, theme) }
  }
}
