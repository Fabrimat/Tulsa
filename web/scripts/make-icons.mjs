/* global console, process, Buffer */
/* eslint-disable no-console */
// Generates the PWA icons (Orbit glyph: rotated ellipses) without image dependencies.
// Run with `node web/scripts/make-icons.mjs`; the PNG and SVG outputs are committed.
import { writeFileSync } from 'node:fs'
import { deflateSync, crc32 } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { score } from '../../plugin/src/score.ts'

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')
const PETALS = 5
const ALPHA = 0.8
const hex = (value) => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16))
const paper = hex(score.dark.paper)
const petal = hex(score.dark.signal)

/** Petal geometry in a 512 box, centered on (256, 256) and scaled around the center. */
function petals(scale) {
  return Array.from({ length: PETALS }, (_, n) => ({ angle: (n * 360) / PETALS, cy: 256 - 90 * scale, rx: 44 * scale, ry: 112 * scale }))
}

function covers(p, x, y) {
  const a = (-p.angle * Math.PI) / 180
  const dx = x - 256
  const dy = y - 256
  const rx = dx * Math.cos(a) - dy * Math.sin(a)
  const ry = dx * Math.sin(a) + dy * Math.cos(a)
  const ex = rx
  const ey = ry - (p.cy - 256)
  return (ex * ex) / (p.rx * p.rx) + (ey * ey) / (p.ry * p.ry) <= 1
}

function insideRounded(x, y, radius) {
  const cx = Math.min(Math.max(x, radius), 512 - radius)
  const cy = Math.min(Math.max(y, radius), 512 - radius)
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2
}

function render(size, { scale, rounded }) {
  const shapes = petals(scale)
  const rgba = Buffer.alloc(size * size * 4)
  const grid = 3
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let sy = 0; sy < grid; sy++) {
        for (let sx = 0; sx < grid; sx++) {
          const x = ((px + (sx + 0.5) / grid) * 512) / size
          const y = ((py + (sy + 0.5) / grid) * 512) / size
          if (rounded && !insideRounded(x, y, 112)) continue
          const n = shapes.filter((s) => covers(s, x, y)).length
          const k = 1 - (1 - ALPHA) ** n
          r += paper[0] + (petal[0] - paper[0]) * k
          g += paper[1] + (petal[1] - paper[1]) * k
          b += paper[2] + (petal[2] - paper[2]) * k
          a += 255
        }
      }
      const samples = grid * grid
      const covered = a / 255
      const i = (py * size + px) * 4
      rgba[i] = covered ? Math.round(r / covered) : 0
      rgba[i + 1] = covered ? Math.round(g / covered) : 0
      rgba[i + 2] = covered ? Math.round(b / covered) : 0
      rgba[i + 3] = Math.round((covered / samples) * 255)
    }
  }
  return rgba
}

function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

function png(size, rgba) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 6, 0, 0, 0], 8)
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function svg() {
  const shapes = petals(0.92)
    .map((p) => `<ellipse cx="256" cy="${p.cy.toFixed(1)}" rx="${p.rx.toFixed(1)}" ry="${p.ry.toFixed(1)}" transform="rotate(${p.angle} 256 256)"/>`)
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="${score.dark.paper}"/><g fill="${score.dark.signal}" fill-opacity="${ALPHA}">${shapes}</g></svg>\n`
}

writeFileSync(join(out, 'icon-192.png'), png(192, render(192, { scale: 0.92, rounded: true })))
writeFileSync(join(out, 'icon-512.png'), png(512, render(512, { scale: 0.92, rounded: true })))
// Maskable: full-bleed background, glyph inside the central 80% safe zone.
writeFileSync(join(out, 'icon-maskable-512.png'), png(512, render(512, { scale: 0.62, rounded: false })))
writeFileSync(join(out, 'icon.svg'), svg())
console.log('icons written to', process.argv[1] ? out : '')
