/* global process, Buffer, setTimeout */
// Stands in for the screen ffmpeg: emits three "JPEGs" (SOI + text + EOI), split across writes.
const jpeg = (t) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(t), Buffer.from([0xff, 0xd9])])
const all = Buffer.concat([jpeg('Slide A: roadmap'), jpeg('Slide B: budget'), jpeg('Slide C: dates')])
process.stdout.write(all.subarray(0, 10))
setTimeout(() => process.stdout.write(all.subarray(10)), 30)
process.stdin.on('data', () => process.exit(0))
