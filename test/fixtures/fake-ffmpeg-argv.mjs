/* global process, Buffer, setInterval, clearInterval */
// Stands in for ffmpeg in the Windows smoke test. It records the argv it really received (after the
// OS command-line round trip) next to the output, then behaves like fake-ffmpeg.mjs until "q".
import { appendFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('-list_devices')) {
  // ffmpeg 5+ format: the list is on stderr and ffmpeg exits with an error.
  process.stderr.write('[dshow @ 000001] "Integrated Camera" (video)\r\n')
  process.stderr.write('[dshow @ 000001]   Alternative name "@device_pnp_\\\\?\\usb#vid_0000"\r\n')
  process.stderr.write('[dshow @ 000001] "Microphone Array (Synthetic Audio)" (audio)\r\n')
  process.stderr.write('[dshow @ 000001]   Alternative name "@device_cm_{00000000-0000-0000-0000-000000000000}\\wave_{1}"\r\n')
  process.stderr.write('[dshow @ 000001] "CABLE Output (VB-Audio Virtual Cable)" (audio)\r\n')
  process.stderr.write('dummy: Immediate exit requested\r\n')
  process.exit(1)
}
if (args.some((a) => a === 'audio=Microphone')) {
  process.stderr.write('[dshow @ 000001] Could not find audio only device with name [Microphone] among source devices of type audio.\r\n')
  process.stderr.write('[in#0 @ 000002] Error opening input: I/O error\r\n')
  process.exit(1)
}
const out = args[args.length - 1]
writeFileSync(`${out}.argv.json`, JSON.stringify(args))
writeFileSync(out, Buffer.alloc(44))
const timer = setInterval(() => appendFileSync(out, Buffer.alloc(3200)), 20)
process.stdin.on('data', (d) => {
  if (d.toString().includes('q')) {
    clearInterval(timer)
    process.exit(0)
  }
})
