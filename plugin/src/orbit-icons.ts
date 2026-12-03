// Line icons use a 24 px coordinate system and inherit the surrounding text color.
const paths: Record<string, string> = {
  activity: 'M2 12h4l3-7 4 14 3-9 2 2h4',
  calendar: 'M4 5h16v16H4z M8 3v4m8-4v4M4 10h16',
  add: 'M12 5v14M5 12h14',
  refresh: 'M20 6v5h-5m5 0a8 8 0 1 0-1 6',
  settings: 'M10 3h4l1 3 3 1 3 3-2 2 1 4-2 3-4-1-2 3h-3l-1-3-4-1-1-3 2-3-1-4 3-2 3 1z M15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
  collapse: 'M15 5l-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  play: 'M8 5l11 7-11 7z',
  stop: 'M6 6h12v12H6z',
  upload: 'M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4',
  'file-text': 'M5 3h9l5 5v13H5z M14 3v5h5M8 12h8m-8 4h8',
  check: 'M5 12l4 4L19 6',
  close: 'M6 6l12 12M18 6 6 18',
  flag: 'M5 21V4h14l-2 4 2 4H5',
  search: 'M16 16l5 5M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0',
  cloud: 'M6 17a4 4 0 1 1 1-8 5 5 0 0 1 9-1 4.5 4.5 0 0 1 1 9z',
  edit: 'M4 16 15 5l4 4L8 20l-5 1z',
  branch: 'M5 20v-3c0-5 7-5 7-10V3m-4 4 4-4 4 4m3 13v-3c0-3-3-4-5-6',
  lock: 'M5 11h14v10H5z M8 11V7a4 4 0 1 1 8 0v4',
  microphone: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M6 11a6 6 0 0 0 12 0m-6 6v4',
  room: 'M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5m6-3h6',
  thumb: 'M7 10v10h11l3-9h-6V6l-2-2-6 6H3v10h4'
}

export function icon(name: string): SVGSVGElement | null {
  const path = paths[name]
  if (!path) return null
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
  line.setAttribute('d', path)
  drawing.append(line)
  return drawing
}
