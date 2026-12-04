// Line icons for the room view. Shared Orbit icons come from the plugin (read-only import).
import { icon as orbit } from '../../../plugin/src/orbit-icons.ts'
import { icon as mark } from '../../../plugin/src/room/marks.ts'

const extra: Record<string, string> = {
  info: 'M12 11v6m0-10v.5M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0',
  warn: 'M12 4 2.5 20h19z M12 10v4m0 3v.5',
  camera: 'M3 7h4l2-3h6l2 3h4v13H3z M8 13a4 4 0 1 0 8 0 4 4 0 1 0-8 0',
  sort: 'M7 4v16m0 0-3-3m3 3 3-3M17 20V4m0 0-3 3m3-3 3 3',
  similarity: 'M3 12h3l2-6 3 12 3-9 2 3h5',
  record: 'M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0',
  back: 'M15 5l-7 7 7 7',
  mic: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M6 11a6 6 0 0 0 12 0m-6 6v4'
}

export function ico(name: string): SVGSVGElement {
  const path = extra[name]
  if (path) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    const line = document.createElementNS(ns, 'path')
    for (const [k, v] of Object.entries({
      viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor',
      'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
    })) svg.setAttribute(k, v)
    line.setAttribute('d', path)
    svg.append(line)
    return svg
  }
  const shared = orbit(name)
  if (shared) return shared
  // marks.ts icons are typed to its own key set; ask only for names it has.
  return mark(name as Parameters<typeof mark>[0])
}
