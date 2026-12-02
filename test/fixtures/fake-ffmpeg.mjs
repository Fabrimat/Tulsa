/* global process, Buffer, setInterval, clearInterval */
// Stands in for ffmpeg in tests: writes a growing file at the last argument until it reads "q".
import { appendFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.some((a) => a.includes('missing-device'))) {
  process.stderr.write('[pulse] missing-device: No such entity\n')
  process.exit(1)
}
const out = args[args.length - 1]
writeFileSync(out, Buffer.alloc(44)) // WAV header placeholder
const timer = setInterval(() => appendFileSync(out, Buffer.alloc(3200)), 20)
process.stdin.on('data', (d) => {
  if (d.toString().includes('q')) {
    clearInterval(timer)
    process.exit(0)
  }
})
