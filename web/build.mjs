/* global console */
/* eslint-disable no-console */
// Builds the web app into web/dist as one FLAT directory (the server serves no subfolders).
//   web/src/main.ts -> app.js, web/src/sw.ts -> sw.js, web/src/live/pcm-worklet.ts -> pcm-worklet.js,
//   Orbit theme variables + plugin/src/orbit.css + web/src/app.css (+ live/room.css) -> app.css,
//   web/public/* copied as is. The service worker embeds the exact list of built files.
import { build, transform } from 'esbuild'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { score } from '../plugin/src/score.ts'

const root = dirname(fileURLToPath(import.meta.url))
const src = join(root, 'src')
const dist = join(root, 'dist')

export function themeCss() {
  const vars = (theme) => Object.entries(theme).map(([key, value]) => `--orbit-${key}:${value};`).join('')
  return [
    `:root{color-scheme:dark;${vars(score.dark)}}`,
    `@media (prefers-color-scheme: light){:root:not(.dark){color-scheme:light;${vars(score.light)}}}`,
    `:root.light{color-scheme:light;${vars(score.light)}}`,
    `:root.dark{color-scheme:dark;${vars(score.dark)}}`
  ].join('\n')
}

async function main() {
  rmSync(dist, { recursive: true, force: true })
  mkdirSync(dist, { recursive: true })
  for (const name of readdirSync(join(root, 'public'))) copyFileSync(join(root, 'public', name), join(dist, name))

  const common = { bundle: true, format: 'esm', target: 'es2022', minify: true, legalComments: 'none', logLevel: 'warning' }
  await build({ ...common, entryPoints: [join(src, 'main.ts')], outfile: join(dist, 'app.js') })
  const worklet = join(src, 'live', 'pcm-worklet.ts')
  if (existsSync(worklet)) await build({ ...common, entryPoints: [worklet], outfile: join(dist, 'pcm-worklet.js') })

  const sheets = [join(root, '..', 'plugin', 'src', 'orbit.css'), join(src, 'app.css'), join(src, 'live', 'room.css')].filter(existsSync)
  const css = [themeCss(), ...sheets.map((file) => readFileSync(file, 'utf8'))].join('\n')
  writeFileSync(join(dist, 'app.css'), (await transform(css, { loader: 'css', minify: true })).code)

  const assets = readdirSync(dist).sort()
  const hash = createHash('sha256')
  for (const name of assets) hash.update(name).update(readFileSync(join(dist, name)))
  const version = hash.digest('hex').slice(0, 12)
  await build({
    ...common,
    entryPoints: [join(src, 'sw.ts')],
    outfile: join(dist, 'sw.js'),
    define: { __ASSETS__: JSON.stringify(assets), __VERSION__: JSON.stringify(version) }
  })
  console.log(`web/dist: ${assets.length + 1} files, version ${version}`)
}

await main()
