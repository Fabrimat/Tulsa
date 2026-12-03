// Run after pnpm build. Uses temporary storage and synthetic audio only.
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { setTimeout, clearTimeout } from 'node:timers'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'

const [mode, model] = process.argv.slice(2)
const consolidated = mode === 'server'
const data = await mkdtemp(join(tmpdir(), 'tulsa-bench-'))
const token = randomBytes(32).toString('hex')
const port = 18787
const env = {
  PATH: process.env.PATH,
  TULSA_API_TOKEN: token,
  TULSA_LIVE_TOKEN: randomBytes(32).toString('hex'),
  TULSA_MCP_TOKEN: randomBytes(32).toString('hex'),
  TULSA_ADMIN_TOKEN: randomBytes(32).toString('hex'),
  TULSA_DATA_DIR: data,
  TULSA_MEMORY_ROOT: join(data, 'notes'),
  TULSA_BIND: `127.0.0.1:${port}`,
  TULSA_MCP_BIND: '127.0.0.1:18788',
  TULSA_STT_PROVIDER: 'fake',
  TULSA_LLM_PROVIDER: 'fake',
  ...(model ? { TULSA_LIVE_STT_PROVIDER: 'local', TULSA_LOCAL_WHISPER_DIR: model } : {})
}
const rss = async (pid) => Number((await readFile(`/proc/${pid}/status`, 'utf8')).match(/^VmRSS:\s+(\d+)/m)?.[1])
const api = spawn(process.execPath, [...process.execArgv, 'dist/cli/main.js', consolidated ? 'serve-server' : 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
async function listening(child) {
  const ready = new RegExp('listening')
  child.stderr.setEncoding('utf8')
  await new Promise((resolve, reject) => {
    child.once('exit', (code) => reject(new Error(`Startup exited with ${code}`)))
    child.stderr.on('data', (data) => {
      if (process.env.BENCH_DEBUG) process.stderr.write(data)
      if (ready.test(data)) resolve()
    })
  })
}
let mcp
let ws
let observer
try {
  await listening(api)
  if (!consolidated) {
    mcp = spawn(process.execPath, [...process.execArgv, 'dist/mcp/main.js', 'http'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    await listening(mcp)
  }
  const base = `http://127.0.0.1:${port}`
  const post = async (path, body) => {
    const response = await globalThis.fetch(base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    if (!response.ok) throw new Error(`POST ${path}: ${response.status}`)
    return response.json()
  }
  await wait(1000)
  async function mcpRequest() {
    const response = await globalThis.fetch(consolidated ? base + '/mcp' : 'http://127.0.0.1:18788/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.TULSA_MCP_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    if (!response.ok) throw new Error(`MCP: ${response.status}`)
    await response.json()
  }
  async function snapshot(phase) {
    const children = (await readFile(`/proc/${api.pid}/task/${api.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean)
    process.stdout.write(JSON.stringify({ phase, apiKiB: await rss(api.pid), mcpKiB: mcp ? await rss(mcp.pid) : null, childKiB: await Promise.all(children.map(rss)) }) + '\n')
  }
  await snapshot('idle')
  await mcpRequest()
  await snapshot('after-mcp')
  const { meeting } = await post('/meetings', { title: 'Synthetic meeting', clientTag: 'internal', settings: { cloudProcessing: false } })
  ws = new WebSocket(`ws://127.0.0.1:${port}/live`)
  await once(ws, 'open')
  function message(type, socket = ws) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.off('message', onMessage)
        reject(new Error(`Timed out waiting for ${type}`))
      }, 20000)
      function onMessage(value) {
        const event = JSON.parse(String(value))
        if (event.type !== type && event.type !== 'error') return
        clearTimeout(timer)
        socket.off('message', onMessage)
        if (event.type === 'error') reject(new Error(event.message))
        else resolve(event)
      }
      socket.on('message', onMessage)
    })
  }
  const ready = message('ready')
  ws.send(JSON.stringify({ type: 'hello', token: env.TULSA_LIVE_TOKEN, meetingId: meeting.id, layout: 'room' }))
  await ready
  if (consolidated) {
    const health = await (await globalThis.fetch(base + '/health')).json()
    if (!(health.rssBytes > 0)) throw new Error('Missing API RSS')
    observer = new WebSocket(`ws://127.0.0.1:${port}/live`)
    await once(observer, 'open')
    const state = message('room-state', observer)
    observer.send(JSON.stringify({ type: 'observe', token: env.TULSA_LIVE_TOKEN, meetingId: meeting.id }))
    const room = await state
    if (room.meetingId !== meeting.id || room.layout !== 'room') throw new Error('Unexpected room snapshot')
  }
  const loud = Buffer.alloc(6401)
  loud[0] = 1
  for (let i = 0; i < 1600; i++) loud.writeInt16LE(Math.round(10000 * Math.sin(i * 2 * Math.PI * 440 / 16000)), i * 4 + 1)
  const quiet = Buffer.alloc(loud.length)
  quiet[0] = 1
  for (let i = 0; i < 50; i++) {
    ws.send(i % 25 < 15 ? loud : quiet)
    await wait(100)
  }
  await snapshot('live')
  const ended = Promise.all([message('ended'), ...(observer ? [message('ended', observer)] : [])])
  ws.send(JSON.stringify({ type: 'stop' }))
  await ended
  await snapshot('after-stop')
  await wait(17000)
  await snapshot('after-17s')
} finally {
  ws?.terminate()
  observer?.terminate()
  for (const child of [api, mcp]) {
    if (!child || child.exitCode !== null || child.signalCode !== null) continue
    const exit = once(child, 'exit')
    child.kill()
    await exit
  }
  await rm(data, { force: true, recursive: true })
}
