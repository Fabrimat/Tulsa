const paths = {
  rename: 'M4 16 15 5l4 4L8 20l-5 1z',
  merge: 'M5 20v-3c0-5 7-5 7-10V3m-4 4 4-4 4 4m3 13v-3c0-3-3-4-5-6',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3',
  turn: 'M4 4h16v12H9l-5 5z',
  overlap: 'M2 14h4l3-9 5 15 3-11 2 5h3',
  topic: 'M3 3h8l10 10-8 8L3 11z M7 7h1',
  action: 'M3 3h18v18H3z M6 12l4 4 7-8'
}

function svg() {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  node.setAttribute('aria-hidden', 'true')
  node.setAttribute('fill', 'none')
  node.setAttribute('stroke', 'currentColor')
  node.setAttribute('stroke-width', '1.7')
  return node
}

export function icon(key: keyof typeof paths) {
  const node = svg()
  node.setAttribute('viewBox', '0 0 24 24')
  const path = document.createElementNS(node.namespaceURI, 'path')
  path.setAttribute('d', paths[key])
  path.setAttribute('stroke-linejoin', 'round')
  path.setAttribute('stroke-linecap', 'round')
  node.append(path)
  return node
}

export function glyph(index: number) {
  const node = svg()
  node.setAttribute('viewBox', '0 0 40 40')
  const petals = 3 + index % 6
  for (let n = 0; n < petals; n++) {
    const petal = document.createElementNS(node.namespaceURI, 'ellipse')
    petal.setAttribute('cx', '20')
    petal.setAttribute('cy', '13')
    petal.setAttribute('rx', String(3 + Math.floor(index / 6)))
    petal.setAttribute('ry', '9')
    petal.setAttribute('transform', `rotate(${n * 360 / petals} 20 20)`)
    node.append(petal)
  }
  return node
}
