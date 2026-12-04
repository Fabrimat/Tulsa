import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { open } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createApp } from '../app.ts'
import { loadConfig } from '../config/config.ts'
import { LiveSessions } from '../live/session.ts'
import { Secret } from '../util/secret.ts'

// An interrupted session can leave a WAV even when STT produced no transcript.
// Its header is then the only durable record of the previous capture layout.
async function compatibleWav(path: string, channels: number): Promise<boolean> {
  const file = await open(path, 'r').catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
    return undefined
  })
  if (!file) return true
  try {
    const header = Buffer.alloc(44)
    const { bytesRead } = await file.read(header)
    return bytesRead === 44 && header.toString('ascii', 0, 4) === 'RIFF' &&
      header.toString('ascii', 8, 16) === 'WAVEfmt ' && header.readUInt16LE(20) === 1 &&
      header.readUInt16LE(22) === channels && header.readUInt32LE(24) === 16000 &&
      header.readUInt16LE(34) === 16 && header.toString('ascii', 36, 40) === 'data'
  } finally {
    await file.close()
  }
}

async function main(): Promise<void> {
  const [, , path, meetingId, layout] = process.argv
  if (!path || !meetingId || !/^[0-9a-f-]{36}$/.test(meetingId) || !['room', 'mic-system'].includes(layout ?? '')) {
    throw new Error('invalid live worker arguments')
  }
  const app = createApp(loadConfig({ ...process.env, TULSA_LOCAL_STT_WINDOW_SEC: process.env.TULSA_LOCAL_STT_WINDOW_SEC ?? '60' }))
  const token = randomBytes(32).toString('hex')
  const live = new LiveSessions({
    store: app.store, ...app.live, voiceprints: app.voiceprints, faces: app.faces,
    memoryRoot: app.config.memoryRoot, ownerName: app.config.ownerName,
    quota: app.quota, token: new Secret(token), maxSessions: 1
  })
  const server = createServer()
  server.on('upgrade', (req, socket, head) => {
    if (!live.handleUpgrade(req, socket, head)) socket.destroy()
  })
  try {
    if (!await compatibleWav(join(app.store.mediaDir, meetingId, 'live.wav'), layout === 'room' ? 1 : 2)) {
      process.stdout.write('F')
      return
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, resolve)
    })
    // Only the parent owns the other ends of these pipes. EOF includes parent death.
    await new Promise<void>((resolve) => {
      process.stdin.once('end', resolve)
      process.stdin.resume()
      process.stdout.write('R' + token)
    })
  } finally {
    server.close()
    await live.close()
    app.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0), () => process.exit(1))
}
