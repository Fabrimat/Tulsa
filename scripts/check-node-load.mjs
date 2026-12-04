/* global console, process */
/* eslint-disable no-console */
// Imports every src/ and plugin/src/*.ts module under Node's own type stripping (how `pnpm tulsa`
// and `pnpm mcp` run), so TS-only syntax (parameter properties, enums) fails CI, not production.
import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const files = []
const walk = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f)
    if (statSync(p).isDirectory()) walk(p)
    else if (/\.ts$/.test(f) && !/(^|[\\/])(cli|mcp)[\\/]main\.ts$/.test(p)) files.push(p)
  }
}
walk('src')
// Plugin files without Orca imports (the others need Orca's loader).
for (const f of ['client.ts', 'recorder.ts', 'live-client.ts', 'screen-capture.ts', 'window-finder.ts']) {
  try {
    statSync(join('plugin/src', f))
    files.push(join('plugin/src', f))
  } catch {
    // not on this branch yet
  }
}
let failed = 0
for (const f of files) {
  try {
    await import(pathToFileURL(resolve(f)).href)
  } catch (err) {
    failed++
    console.error(`${f}: ${err.message.split('\n')[0]}`)
  }
}
console.log(`${files.length - failed}/${files.length} modules load under Node type stripping`)
process.exit(failed ? 1 : 0)
