/* global process, Buffer, setInterval, setTimeout */
// Stands in for live ffmpeg that dies mid-session (device unplugged): PCM for ~1.2 s, then exit 1.
setInterval(() => process.stdout.write(Buffer.alloc(6400, 1)), 20)
setTimeout(() => {
  process.stderr.write('Audio device lost\n')
  process.exit(1)
}, 1200)
