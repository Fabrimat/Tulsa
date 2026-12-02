/* global process, Buffer, setInterval, clearInterval */
// Stands in for live ffmpeg: writes 0.1 s of stereo 16 kHz PCM to stdout every 20 ms until "q".
const timer = setInterval(() => process.stdout.write(Buffer.alloc(6400, 1)), 20)
process.stdin.on('data', (d) => {
  if (d.toString().includes('q')) {
    clearInterval(timer)
    process.exit(0)
  }
})
