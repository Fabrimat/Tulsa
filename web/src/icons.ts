import { icon as orbitIcon } from '../../plugin/src/orbit-icons.ts'

// Icons the plugin set lacks, drawn in the same 24 px line style.
const extra: Record<string, string> = {
  theme: 'M12 3a9 9 0 1 0 0 18z M12 3a9 9 0 0 1 0 18',
  'sign-out': 'M10 4H4v16h6 M15 8l4 4-4 4 M19 12H9',
  unlock: 'M5 11h14v10H5z M8 11V7a4 4 0 0 1 7-2.6',
  host: 'M4 5h16v6H4z M4 13h16v6H4z M8 8h.01M8 16h.01',
  alert: 'M12 4 2 20h20z M12 10v4m0 3h.01'
}

export function ico(name: string): SVGSVGElement {
  const known = orbitIcon(name)
  if (known) return known
  const ns = 'http://www.w3.org/2000/svg'
  const drawing = document.createElementNS(ns, 'svg')
  const line = document.createElementNS(ns, 'path')
  drawing.setAttribute('viewBox', '0 0 24 24')
  drawing.setAttribute('aria-hidden', 'true')
  drawing.setAttribute('fill', 'none')
  drawing.setAttribute('stroke', 'currentColor')
  drawing.setAttribute('stroke-width', '1.6')
  drawing.setAttribute('stroke-linecap', 'round')
  drawing.setAttribute('stroke-linejoin', 'round')
  line.setAttribute('d', extra[name] ?? extra.alert ?? '')
  drawing.append(line)
  return drawing
}
