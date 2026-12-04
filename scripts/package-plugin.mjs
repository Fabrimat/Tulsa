/* global console, process */
/* eslint-disable no-console */
// Builds the installable Orca plugin from plugin/: a folder with orca-plugin.json at its root and the
// manifest version set to the release version. The release workflow zips it, attaches it to the
// GitHub release and pushes it to the `orca-plugin` branch (what `orca plugin install` reads).
// Usage: node scripts/package-plugin.mjs <X.Y.Z | vX.Y.Z> <out-dir>
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const [versionArg, outArg] = process.argv.slice(2)
const version = (versionArg ?? '').replace(/^v/, '')
if (!/^\d+\.\d+\.\d+$/.test(version) || !outArg) {
  console.error('usage: node scripts/package-plugin.mjs <X.Y.Z | vX.Y.Z> <out-dir>')
  process.exit(2)
}
const src = resolve('plugin')
const out = resolve(outArg)
if (existsSync(out) && readdirSync(out).length > 0) {
  console.error(`${out} is not empty`)
  process.exit(2)
}
mkdirSync(out, { recursive: true })
// Local tooling output never ships: generated typings, screenshots, installed modules.
const skip = new Set(['.orca', 'node_modules', 'dist', '.gitignore'])
for (const entry of readdirSync(src)) {
  if (skip.has(entry)) continue
  cpSync(join(src, entry), join(out, entry), { recursive: true, filter: (p) => !relative(src, p).split(/[\\/]/).some((part) => part === '.orca' || part === 'node_modules') })
}
const manifestPath = join(out, 'orca-plugin.json')
if (!existsSync(manifestPath)) {
  console.error('orca-plugin.json was not copied')
  process.exit(1)
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
manifest.version = version
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
for (const f of ['LICENSE', 'NOTICE']) if (existsSync(f)) cpSync(f, join(out, f))
console.log(`${manifest.id} ${version} -> ${out}`)
