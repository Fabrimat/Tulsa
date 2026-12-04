/* global console, process, fetch, AbortSignal, URL */
/* eslint-disable no-console */
// Starts the REAL Rust release binary for the real-server e2e, on loopback, with a throwaway data
// directory, synthetic tokens, web/dist as the client and a loopback STT double (like
// scripts/server-contract.mjs). Seeds synthetic meetings, prints READY and runs until killed.
// Prereqs from the repo root: pnpm build (dist/ + web/dist) and the release binary:
//   cargo build --release --locked --manifest-path server-rust/Cargo.toml
// Never touches any installed service: own port, own data dir.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { WebSocketServer } from 'ws'
import { Store } from '../../dist/store/store.js'

const env = JSON.parse(readFileSync(new URL('./real-env.json', import.meta.url), 'utf8'))
const port = Number(process.env.TULSA_E2E_PORT ?? env.port)
const host = '127.0.0.1'
const base = `http://${host}:${port}`
const root = resolve(new URL('../..', import.meta.url).pathname)
const binary = join(root, 'server-rust/target/release/tulsa-server')
// Fail clearly when something already listens on the port: never test (or seed) a foreign server.
const inUse = await new Promise((done) => {
  const probe = connect({ host, port })
  probe.once('connect', () => { probe.destroy(); done(true) })
  probe.once('error', () => done(false))
})
if (inUse) {
  console.error(`Port ${port} is already in use. Stop the other server or set TULSA_E2E_PORT (and the same value for Playwright).`)
  process.exit(2)
}
const storage = await mkdtemp(join(tmpdir(), 'tulsa-web-e2e-'))

const speech = new WebSocketServer({ host, port: 0 })
await once(speech, 'listening')
speech.on('connection', (ws) => {
  let sent = false
  ws.on('message', (message) => {
    const { commit, audio_base_64 } = JSON.parse(String(message))
    if (!commit && (sent || !Buffer.from(audio_base_64, 'base64').some((byte) => byte !== 0))) return
    const words = commit ? [] : [{ type: 'word', speaker_id: 'speaker_0', text: 'Synthetic utterance.', start: 0.25, end: 1 }]
    ws.send(JSON.stringify({ message_type: 'committed_transcript_with_timestamps', words }))
    sent = true
  })
})

const child = spawn(binary, [], {
  cwd: root,
  stdio: ['ignore', 'ignore', 'inherit'],
  env: {
    PATH: process.env.PATH,
    TULSA_BIND: `${host}:${port}`,
    TULSA_APP_ORIGINS: base,
    TULSA_WEB_DIR: join(root, 'web/dist'),
    TULSA_DATA_DIR: storage,
    TULSA_MEMORY_ROOT: join(storage, 'notes'),
    TULSA_API_TOKEN: env.tokens.api,
    TULSA_LIVE_TOKEN: env.tokens.live,
    TULSA_MCP_TOKEN: env.tokens.mcp,
    TULSA_ADMIN_TOKEN: env.tokens.admin,
    TULSA_STT_PROVIDER: 'fake',
    TULSA_LIVE_STT_PROVIDER: 'elevenlabs',
    ELEVENLABS_API_KEY: 'synthetic-e2e-key',
    ELEVENLABS_BASE_URL: `http://${host}:${speech.address().port}`,
    TULSA_LLM_PROVIDER: 'fake'
  }
})

async function cleanup() {
  child.kill('SIGTERM')
  for (const socket of speech.clients) socket.terminate()
  speech.close()
  await wait(500)
  await rm(storage, { recursive: true, force: true })
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, cleanup)
child.once('exit', (code) => {
  console.error(`server exited with ${code}`)
  process.exit(1)
})

const call = async (path, { method = 'GET', body, type = 'application/json' } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${env.tokens.api}`, ...(body === undefined ? {} : { 'content-type': type }) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`)
  return res.json()
}

for (let i = 0; ; i++) {
  try {
    if ((await fetch(base + '/health')).ok) break
  } catch {
    if (i > 200) throw new Error('server did not start')
  }
  await wait(50)
}

const settings = { cloudProcessing: false, voiceprints: false, faceTracking: false }
const reviewed = (await call('/meetings', { method: 'POST', body: { title: 'Seeded synthetic review', clientTag: 'internal', settings } })).meeting
const vtt = ['WEBVTT', '', '00:00:00.250 --> 00:00:01.000', '<v Alex Sample>I will send the synthetic draft by Friday.', '', '00:00:01.250 --> 00:00:02.500', '<v Sam Example>We agree to review the synthetic draft.', ''].join('\n')
await call(`/meetings/${reviewed.id}/upload?filename=seed.vtt`, { method: 'POST', body: vtt, type: 'text/vtt' })
await call(`/meetings/${reviewed.id}/report`, { method: 'POST' })
await call('/meetings', { method: 'POST', body: { title: 'Seeded room meeting', clientTag: 'studio', settings: { ...settings, cloudProcessing: true } } })
const store = new Store({ dataDir: storage })
try {
  store.addActionItem({ meetingId: reviewed.id, text: 'Synthetic second action to reject', owner: 'Sam Example' })
} finally {
  store.close()
}
console.log(`READY ${base}`)
await new Promise(() => {})
