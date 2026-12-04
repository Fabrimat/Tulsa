// Pass the server executable followed by its arguments. For example:
// mise exec -- node scripts/server-contract.mjs node dist/cli/main.js serve-server
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { Store } from '../dist/store/store.js'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket, { WebSocketServer } from 'ws'

const [command, ...args] = process.argv.slice(2)
assert(command, 'Usage: node scripts/server-contract.mjs <server executable> [arguments...]')
const host = '127.0.0.1'
const tokens = Object.fromEntries(['api', 'live', 'mcp', 'admin'].map((role) => [role, randomBytes(32).toString('hex')]))
const storage = await mkdtemp(join(tmpdir(), 'tulsa-contract-'))
const shutdown = new globalThis.AbortController()
const children = []
const sockets = []
const timeoutMs = 10000
const appOrigin = 'https://tulsa-host.example-tailnet.ts.net'
// Only the Rust listener serves the browser client; the Node serve-server has no /app routes.
const servesApp = basename(command) !== 'node'
const webDir = join(storage, 'web')
const appIndex = '<!doctype html><title>Synthetic Tulsa client</title>'
await mkdir(webDir)
await writeFile(join(webDir, 'index.html'), appIndex)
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

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => shutdown.abort(new Error(`Interrupted by ${signal}`)))
}

async function unusedPort() {
  const reservation = createServer().listen(0, host)
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()))
  return port
}

function launch(port, roleTokens) {
  const child = spawn(command, args, {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      PATH: process.env.PATH,
      TULSA_BIND: `${host}:${port}`,
      TULSA_APP_ORIGINS: appOrigin,
      TULSA_WEB_DIR: webDir,
      TULSA_DATA_DIR: storage,
      TULSA_MEMORY_ROOT: join(storage, 'notes'),
      TULSA_API_TOKEN: roleTokens.api,
      TULSA_LIVE_TOKEN: roleTokens.live,
      TULSA_MCP_TOKEN: roleTokens.mcp,
      TULSA_ADMIN_TOKEN: roleTokens.admin,
      TULSA_STT_PROVIDER: 'fake',
      TULSA_LIVE_STT_PROVIDER: 'elevenlabs',
      ELEVENLABS_API_KEY: 'synthetic-contract-key',
      ELEVENLABS_BASE_URL: `http://${host}:${speech.address().port}`,
      TULSA_LLM_PROVIDER: 'fake'
    }
  })
  const exit = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }))
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const server = { child, exit, base: `http://${host}:${port}` }
  children.push(server)
  return server
}

function deadline() {
  return globalThis.AbortSignal.any([shutdown.signal, globalThis.AbortSignal.timeout(timeoutMs)])
}

async function stop({ child, exit }) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const timer = new globalThis.AbortController()
  try {
    await Promise.race([exit, wait(2000, undefined, { signal: timer.signal, ref: false })])
  } finally {
    timer.abort()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
}

async function runContract(server) {
  function request(path, { method = 'GET', token, json, body, headers = {}, signal = deadline() } = {}) {
    return globalThis.fetch(server.base + path, {
      method,
      redirect: 'error',
      signal,
      headers: {
        ...headers,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json === undefined ? {} : { 'content-type': 'application/json' })
      },
      body: json === undefined ? body : JSON.stringify(json)
    })
  }

  async function rest(path, status, { role = 'api', method = 'GET', ...options } = {}) {
    const response = await request(path, { token: tokens[role], method, ...options })
    assert.equal(response.status, status, `${method} ${path} (${role})`)
    const payload = await response.json()
    if (status >= 400) assert.equal(typeof payload.error, 'string', `${method} ${path} error body`)
    return payload
  }

  async function ready() {
    const signal = deadline()
    for (;;) {
      signal.throwIfAborted()
      try {
        const response = await request('/health', { signal })
        assert.equal(response.status, 200, 'GET /health')
        return await response.json()
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error
      }
      await wait(50, undefined, { signal })
    }
  }

  const health = await Promise.race([ready(), server.exit.then(({ code, signal, error }) => {
    throw error ?? new Error(`Server exited during startup (${code ?? signal})`)
  })])
  assert.equal(health.ok, true)
  assert(Number.isSafeInteger(health.rssBytes) && health.rssBytes > 0, 'health exposes positive process RSS')
  process.stdout.write('PASS health and RSS\n')

  if (servesApp) {
    await checkApp(server.base)
    process.stdout.write('PASS browser client under /app/ without authentication\n')
  }

  await rest('/meetings', 401, { role: 'anonymous' })
  await rest('/meetings', 401, { token: 'invalid-contract-token' })
  await rest('/meetings', 401, { role: 'live' })
  await rest('/meetings', 401, { role: 'mcp' })
  // Browsers and preflights send requests without a credential on their own. They are refused
  // but never counted as failed guesses, so they cannot lock the address out (block at 20).
  for (let attempt = 0; attempt < 25; attempt++) {
    await rest('/meetings', 401, { role: 'anonymous' })
    await rest('/meetings', 401, { role: 'anonymous', headers: { authorization: 'Bearer ' } })
    const mcp = await request('/mcp', { method: 'POST', headers: { accept: 'application/json, text/event-stream' }, json: {} })
    assert.equal(mcp.status, 401, 'MCP without a credential')
    await mcp.body?.cancel()
  }
  await rest('/meetings', 200)
  process.stdout.write('PASS missing credentials are refused without throttling\n')
  const previous = (await rest('/meetings', 200, { role: 'admin' })).meetings
  assert.deepEqual(previous.map(({ title, clientTag }) => [title, clientTag]), [['Existing synthetic meeting', 'existing']])
  const input = {
    title: 'Synthetic contract meeting',
    clientTag: 'internal',
    settings: { cloudProcessing: false }
  }
  const { meeting } = await rest('/meetings', 201, { method: 'POST', json: input })
  assert.equal(meeting.title, input.title)
  assert.equal(meeting.clientTag, input.clientTag)
  assert.equal(meeting.settings.cloudProcessing, false)
  const path = `/meetings/${meeting.id}`
  const { meeting: live } = await rest('/meetings', 201, {
    method: 'POST',
    json: { ...input, title: 'Synthetic live room', clientTag: 'live-test', settings: { cloudProcessing: true } }
  })
  const list = await rest('/meetings?limit=1&client=internal', 200)
  assert.deepEqual(list.meetings.map(({ id }) => id), [meeting.id])
  assert.equal((await rest(path, 200)).meeting.id, meeting.id)
  const patched = await rest(path + '/settings', 200, { method: 'PATCH', json: { faceTracking: true } })
  assert.equal(patched.meeting.settings.faceTracking, true)
  assert.equal(patched.meeting.settings.cloudProcessing, false)
  assert.equal((await rest(path, 200)).meeting.settings.faceTracking, true)
  await Promise.all([
    rest(path + '/settings', 200, { method: 'PATCH', json: { faceTracking: false } }),
    rest(path + '/settings', 200, { method: 'PATCH', json: { screenCapture: true } })
  ])
  const afterConcurrentPatch = (await rest(path, 200)).meeting.settings
  assert.equal(afterConcurrentPatch.faceTracking, false)
  assert.equal(afterConcurrentPatch.screenCapture, true)
  await rest(path, 403, { method: 'DELETE' })
  await checkAbortedUpload(server.base, meeting.id, async () => {
    const changed = await rest(path + '/settings', 200, {
      method: 'PATCH', json: { cloudProcessing: false, screenCapture: false }
    })
    assert.equal(changed.meeting.settings.screenCapture, false)
  })
  process.stdout.write('PASS REST role isolation, meeting creation, filtering, reads and settings\n')

  const actionText = 'I will send the synthetic draft by Friday.'
  const transcript = [
    'WEBVTT', '',
    '00:00:00.250 --> 00:00:01.000', `<v Alex Sample>${actionText}`, '',
    '00:00:01.250 --> 00:00:02.500', '<v Sam Example>We agree to review the synthetic draft.', ''
  ].join('\n')
  const uploaded = await rest(path + '/upload?filename=contract.vtt', 201, {
    method: 'POST',
    body: transcript,
    headers: { 'content-type': 'text/vtt' }
  })
  assert.equal(uploaded.meetingId, meeting.id)
  assert.equal(uploaded.producedBy, 'import:vtt')
  assert.equal(uploaded.segments, 2)
  assert.equal(uploaded.speakers, 2)
  const imported = await rest(path, 200)
  const segment = imported.transcript.segments[0]
  assert.equal(segment.text, actionText)
  assert.equal(segment.start, 0.25)
  assert.equal((segment.end - segment.start) * 1000, 750)
  assert(imported.processing.some(({ step, location }) => step === 'import' && location === 'local'))

  const report = await rest(path + '/report', 201, { method: 'POST' })
  assert(report.report.summary.length > 0)
  assert.equal(report.actionItems.length, 1)
  const [item] = report.actionItems
  assert.equal(item.text, actionText)
  assert.equal(item.status, 'proposed')
  const approval = `/action-items/${item.id}/approve`
  await rest(path + approval, 403, { method: 'POST' })
  await rest(`/meetings/${live.id}` + approval, 404, { method: 'POST', role: 'admin' })
  const decision = await rest(path + approval, 200, { method: 'POST', role: 'admin' })
  assert.equal(decision.actionItem.id, item.id)
  assert.equal(decision.actionItem.status, 'approved')
  await rest(path + approval, 409, { method: 'POST', role: 'admin' })
  const reported = await rest(path, 200)
  assert.equal(reported.report.summary, report.report.summary)
  assert.equal(reported.actionItems.find(({ id }) => id === item.id)?.status, 'approved')
  const store = new Store({ dataDir: storage })
  try {
    const rejectable = store.addActionItem({ meetingId: meeting.id, text: 'Synthetic rejected action' })
    const rejection = `/action-items/${rejectable.id}/reject`
    await rest(path + rejection, 403, { method: 'POST' })
    await rest(`/meetings/${live.id}` + rejection, 404, { method: 'POST', role: 'admin' })
    const rejected = await rest(path + rejection, 200, { method: 'POST', role: 'admin' })
    assert.equal(rejected.actionItem.id, rejectable.id)
    assert.equal(rejected.actionItem.status, 'rejected')
    await rest(path + rejection, 409, { method: 'POST', role: 'admin' })
    await rest(path + `/action-items/${rejectable.id}/approve`, 409, { method: 'POST', role: 'admin' })
    assert.equal(store.listActionItems({ meetingId: meeting.id }).find(({ id }) => id === rejectable.id)?.status, 'rejected')
    const additional = store.addActionItem({ meetingId: meeting.id, text: 'Synthetic disconnected approval' })
    await checkAbortedUpload(server.base, meeting.id, async (until) => {
      const canceled = new globalThis.AbortController()
      const submitted = request(path + `/action-items/${additional.id}/approve`, {
        method: 'POST', token: tokens.admin, signal: canceled.signal
      }).catch(() => undefined)
      try {
        await until(() => store.listActionItems({ meetingId: meeting.id }).find(({ id }) => id === additional.id)?.status === 'approved')
      } finally {
        canceled.abort()
        await submitted
      }
    })
    await eventually(async () => (await readFile(join(storage, 'notes', report.notePath), 'utf8')).includes('Synthetic disconnected approval (status: approved)'))
  } finally {
    store.close()
  }
  process.stdout.write('PASS transcript upload, 750 ms persisted segment, report, approval and rejection lifecycle\n')

  await checkOrigins(server.base)
  process.stdout.write('PASS WebSocket Origin allowlist\n')

  const laptop = (await rest('/meetings', 201, { method: 'POST', json: { title: 'Synthetic laptop', clientTag: 'laptop', settings: { cloudProcessing: true } } })).meeting
  await checkLive(server.base, laptop.id, 'mic-system')
  await checkLive(server.base, live.id, 'room')
  process.stdout.write('PASS native WebSocket auth, capture and room observation\n')

  let rpcId = 0
  const protocolVersion = '2025-03-26'
  async function rpc(role, method, params, status = 200) {
    const id = ++rpcId
    const response = await request('/mcp', {
      method: 'POST',
      token: tokens[role],
      headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': protocolVersion },
      json: { jsonrpc: '2.0', id, method, params }
    })
    assert.equal(response.status, status, `MCP ${method} (${role})`)
    const body = await response.text()
    if (status !== 200) return undefined
    assert.match(response.headers.get('content-type'), /^application\/json/i)
    const payload = JSON.parse(body)
    assert.equal(payload.jsonrpc, '2.0')
    assert.equal(payload.id, id)
    return payload
  }

  const init = { protocolVersion, capabilities: {}, clientInfo: { name: 'tulsa-contract', version: '1.0.0' } }
  await rpc('anonymous', 'initialize', init, 401)
  await rpc('api', 'initialize', init, 401)
  await rpc('live', 'initialize', init, 401)
  const initialized = (await rpc('mcp', 'initialize', init)).result
  assert(initialized.serverInfo.name)
  assert(initialized.capabilities.tools)
  assert.equal(initialized.protocolVersion, protocolVersion)
  assert.equal((await rpc('mcp', 'initialize', { ...init, protocolVersion: '1900-01-01' })).result.protocolVersion, '2025-11-25')
  const lifecycleHeaders = { accept: 'application/json, text/event-stream', 'mcp-protocol-version': protocolVersion }
  const notify = await request('/mcp', { method: 'POST', token: tokens.mcp, headers: lifecycleHeaders, json: { jsonrpc: '2.0', method: 'notifications/initialized' } })
  assert.equal(notify.status, 202)
  assert.equal(await notify.text(), '')
  const ping = (contentType, padding = '') => request('/mcp', {
    method: 'POST', token: tokens.mcp, headers: { ...lifecycleHeaders, 'content-type': contentType },
    body: JSON.stringify({ jsonrpc: '2.0', id: 700, method: 'ping', params: { padding } })
  })
  assert.equal((await ping('Application/JSON; charset=utf-8', 'a'.repeat(1024 * 1024))).status, 200)
  assert.equal((await ping('text/plain; a=application/json')).status, 415)
  const oversized = await ping('application/json', 'a'.repeat(4 * 1024 * 1024))
  assert.equal(oversized.status, 413)
  assert.deepEqual((await oversized.json()).error, { code: -32000, message: 'Payload Too Large: Request body must not exceed 4194304 bytes' })
  for (const [malformed, status, code] of [
    [{ jsonrpc: '2.0', id: 700, method: 'ping', extra: true }, 400, -32700],
    [{ jsonrpc: '2.0', id: 2 ** 53, method: 'ping' }, 400, -32700],
    [{ jsonrpc: '2.0', id: 701, method: 'initialize', params: { ...init, capabilities: { roots: { listChanged: 'invalid' } } } }, 200, -32603]
  ]) {
    const rejected = await request('/mcp', { method: 'POST', token: tokens.mcp, headers: lifecycleHeaders, json: malformed })
    assert.equal(rejected.status, status)
    assert.equal((await rejected.json()).error.code, code)
  }
  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 702, method: 'ping' })
  const rawMcp = (headers, body = pingBody) => new Promise((resolve, reject) => {
    const request = httpRequest(server.base + '/mcp', {
      method: 'POST', signal: deadline(),
      headers: ['Host', new globalThis.URL(server.base).host, 'Authorization', `Bearer ${tokens.mcp}`, 'Content-Length', String(Buffer.byteLength(body)), ...headers]
    }, (response) => {
      response.resume()
      response.once('end', () => resolve(response.statusCode))
      response.once('error', reject)
    })
    request.once('error', reject)
    request.end(body)
  })
  const acceptFields = ['Accept', 'application/json', 'Accept', 'text/event-stream']
  assert.equal(await rawMcp([...acceptFields, 'Content-Type', 'application/json']), 200)
  assert.equal(await rawMcp([...acceptFields, 'Content-Type', 'application/json', 'Content-Type', 'text/plain']), 415)
  assert.equal(await rawMcp([...acceptFields, 'Content-Type', 'application/json'], '\ufeff' + pingBody), 200)
  const readTools = (await rpc('mcp', 'tools/list')).result.tools.map(({ name }) => name)
  const adminTools = (await rpc('admin', 'tools/list')).result.tools.map(({ name }) => name)
  for (const name of ['list_meetings', 'get_meeting', 'action_items', 'people']) {
    assert(readTools.includes(name), `MCP read role exposes ${name}`)
    assert(adminTools.includes(name), `MCP admin role exposes ${name}`)
  }
  for (const name of ['generate_report', 'mark_action_item_surfaced', 'approve_action_item', 'reject_action_item', 'add_person', 'ask_meetings']) {
    assert(!readTools.includes(name), `MCP read role must omit ${name}`)
    assert(adminTools.includes(name), `MCP admin role exposes ${name}`)
  }
  const call = (role, name, args) => rpc(role, 'tools/call', { name, arguments: args })
  function toolData({ error, result }) {
    assert(!error && !result?.isError, 'MCP tool call succeeded')
    return JSON.parse(result.content.find(({ type }) => type === 'text').text)
  }
  const summary = toolData(await call('mcp', 'get_meeting', { id: meeting.id }))
  assert.equal(summary.meeting.id, meeting.id)
  assert.equal(summary.transcript.segments, 2)
  const full = toolData(await call('mcp', 'get_meeting', { id: meeting.id, include_transcript: true }))
  assert.equal(full.transcript.segments[0].text, actionText)
  assert.equal(full.actionItems.find(({ id }) => id === item.id)?.status, 'approved')
  const personArgs = { display_name: 'Synthetic Contract Person' }
  const rejected = await call('mcp', 'add_person', personArgs)
  assert(rejected.error || rejected.result?.isError, 'MCP read role cannot call add_person directly')
  assert.deepEqual(toolData(await call('mcp', 'people', {})).people, [])
  const { person } = toolData(await call('admin', 'add_person', personArgs))
  await checkAbortedUpload(server.base, meeting.id, async () => {
    const { notice } = await rest(path + '/notices', 200, {
      method: 'POST', json: { personId: person.id, notified: false, consent: 'withdrawn' }
    })
    assert.equal(notice.biometricConsent, 'withdrawn')
  })
  assert(toolData(await call('mcp', 'people', {})).people.some(({ id }) => id === person.id))
  const afterWithdrawal = new Store({ dataDir: storage })
  try {
    const blocked = afterWithdrawal.addActionItem({ meetingId: meeting.id, text: 'Synthetic excluded action' })
    const response = await rest(path + `/action-items/${blocked.id}/approve`, 409, { method: 'POST', role: 'admin' })
    assert.deepEqual(Object.keys(response), ['error'])
    assert.equal(afterWithdrawal.listActionItems({ meetingId: meeting.id }).find(({ id }) => id === blocked.id)?.status, 'proposed')
  } finally {
    afterWithdrawal.close()
  }

  process.stdout.write('PASS MCP initialize, discovery, reads and role-restricted mutation\n')

  await rest(path, 200, { method: 'DELETE', role: 'admin' })
  await rest(path, 404)
  assert.deepEqual((await rest('/meetings?client=internal', 200)).meetings, [])
  process.stdout.write('PASS REST admin deletion\n')
}

async function eventually(predicate) {
  const signal = deadline()
  while (!(await predicate())) await wait(10, undefined, { signal })
}

async function checkAbortedUpload(base, meetingId, duringUpload) {
  const { port } = new globalThis.URL(base)
  const socket = createConnection({ host, port: Number(port) })
  const folder = join(storage, 'media', meetingId)
  const parts = async () => (await readdir(folder).catch((err) => {
    if (err.code === 'ENOENT') return []
    throw err
  })).filter((name) => name.endsWith('.part'))
  await once(socket, 'connect', { signal: deadline() })
  try {
    socket.write([
      `POST /meetings/${meetingId}/upload?filename=aborted.wav HTTP/1.1`,
      `Host: ${host}:${port}`,
      `Authorization: Bearer ${tokens.api}`,
      'Content-Length: 8192',
      'Content-Type: audio/wav', '', ''
    ].join('\r\n'))
    socket.write(Buffer.alloc(1024))
    await eventually(async () => (await parts()).length === 1)
    await duringUpload?.(eventually)
  } finally {
    socket.destroy()
  }
  await eventually(async () => (await parts()).length === 0)
}

async function checkApp(base) {
  const app = (path, method = 'GET') => globalThis.fetch(base + path, { method, redirect: 'manual', signal: deadline() })
  function secure(response, label) {
    const csp = response.headers.get('content-security-policy') ?? ''
    assert.match(csp, /default-src 'none'/, `${label} CSP`)
    assert(csp.includes(`connect-src 'self' ${appOrigin.replace('https:', 'wss:')};`), `${label} CSP allows the app WebSocket`)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', label)
    assert.equal(response.headers.get('x-frame-options'), 'DENY', label)
    assert.equal(response.headers.get('cache-control'), 'no-cache', label)
    assert(![...response.headers.keys()].some((name) => name.startsWith('access-control-')), `${label} has no CORS headers`)
  }
  const redirect = await app('/app')
  assert.equal(redirect.status, 308)
  assert.equal(redirect.headers.get('location'), '/app/')
  secure(redirect, 'GET /app')
  const index = await app('/app/')
  assert.equal(index.status, 200)
  assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(await index.text(), appIndex)
  secure(index, 'GET /app/')
  const notAllowed = await app('/app/', 'POST')
  assert.equal(notAllowed.status, 405)
  assert.equal(notAllowed.headers.get('allow'), 'GET, HEAD')
  await notAllowed.body?.cancel()
  // Well past the 20-failure block: unknown names are plain 404s, never counted.
  for (let attempt = 0; attempt < 25; attempt++) {
    const missing = await app('/app/missing.js')
    assert.equal(missing.status, 404)
    assert.match(missing.headers.get('content-type'), /^text\/plain/)
    secure(missing, 'GET /app/missing.js')
    await missing.body?.cancel()
  }
}

async function checkOrigins(base) {
  const url = base.replace('http:', 'ws:') + '/live'
  function upgrade(origin) {
    const socket = new WebSocket(url, { handshakeTimeout: timeoutMs, ...(origin === undefined ? {} : { origin }) })
    sockets.push(socket)
    socket.on('error', () => {})
    return new Promise((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        response.resume()
        resolve({ status: response.statusCode })
      })
      socket.once('open', () => resolve({ socket }))
      socket.once('error', reject)
      deadline().addEventListener('abort', () => reject(new Error('WebSocket upgrade timed out')))
    })
  }
  for (const origin of ['https://evil.example', 'null', appOrigin + ':443', appOrigin.replace('https:', 'http:')]) {
    assert.equal((await upgrade(origin)).status, 403, `Origin ${origin} refused`)
  }
  for (const origin of [appOrigin, undefined]) {
    const { socket, status } = await upgrade(origin)
    assert.equal(status, undefined, `Origin ${origin ?? '(none)'} admitted`)
    const reply = new Promise((resolve) => socket.once('message', (frame) => resolve(JSON.parse(String(frame)))))
    // Authenticated, for a meeting with no room: an application error, not an upgrade refusal.
    socket.send(JSON.stringify({ type: 'observe', token: tokens.live, meetingId: '00000000-0000-4000-8000-000000000000' }))
    assert.equal((await reply).type, 'error')
    socket.close()
  }
}

async function checkLive(base, meetingId, layout) {
  async function connect() {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/live', { handshakeTimeout: timeoutMs })
    sockets.push(socket)
    socket.on('error', () => {}) // The pending open/events calls surface connection failures.
    const closed = new Promise((resolve) => socket.once('close', resolve))
    const messages = []
    socket.on('message', (frame) => messages.push(String(frame)))
    await once(socket, 'open', { signal: deadline() })
    return {
      send: (msg) => socket.send(Buffer.isBuffer(msg) ? msg : JSON.stringify(msg)),
      async next(type) {
        const signal = deadline()
        for (;;) {
          while (messages.length) {
            const event = JSON.parse(messages.shift())
            if (layout === 'room') assert(!['utterance', 'pill', 'names'].includes(event.type), 'Room exposed an unfiltered event')
            if (event.type === type) return event
            assert.notEqual(event.type, 'error', `Waiting for ${type}: ${event.message}`)
          }
          assert.equal(socket.readyState, WebSocket.OPEN, `Socket closed while waiting for ${type}`)
          await wait(10, undefined, { signal })
        }
      },
      closed: () => Promise.race([
        closed,
        wait(timeoutMs, undefined, { signal: shutdown.signal, ref: false }).then(() => assert.fail('WebSocket did not close'))
      ])
    }
  }

  const hello = { type: 'hello', meetingId, token: tokens.live, layout, ...(layout === 'room' ? { roomRoster: true } : {}) }
  const wrongRole = await connect()
  wrongRole.send({ ...hello, token: tokens.api })
  assert.equal(typeof (await wrongRole.next('error')).message, 'string')
  await wrongRole.closed()

  const recorder = await connect()
  recorder.send(hello)
  const ready = await recorder.next('ready')
  assert.equal(ready.meetingId, meetingId)
  assert(Number.isSafeInteger(ready.startedAt) && ready.startedAt > 0)
  const observer = await connect()
  observer.send({ type: 'observe', token: tokens.live, meetingId })
  const state = await observer.next('room-state')
  assert.equal(state.meetingId, meetingId)
  assert.equal(state.startedAt, ready.startedAt)
  assert.equal(state.layout, hello.layout)
  assert.deepEqual(state.names, {})
  assert.deepEqual(state.onCamera, [])

  const pcm = Buffer.alloc(6401)
  pcm[0] = 0x01
  for (let sample = 0; sample < 1600; sample++) {
    pcm.writeInt16LE(Math.round(1000 * Math.sin(sample * 2 * Math.PI * 440 / 16000)), sample * 4 + 1)
  }
  for (let frame = 0; frame < 10; frame++) {
    recorder.send(pcm)
    await wait(100, undefined, { signal: shutdown.signal })
  }
  if (layout === 'room') {
    for (const client of [recorder, observer]) {
      assert.deepEqual((await client.next('room-roster')).voices, [])
      assert.deepEqual((await client.next('room-roster')).voices, [{ label: 'Voice 1', state: 'unverified' }])
    }
    recorder.send({ type: 'stop' })
    await Promise.all([recorder.next('room-ended'), observer.next('room-ended')])
    await Promise.all([recorder.closed(), observer.closed()])
    return
  }
  const [utterance, observedUtterance] = await Promise.all([recorder.next('utterance'), observer.next('utterance')])
  assert.equal(utterance.durationMs, 750)
  assert.equal(utterance.text, 'Synthetic utterance.')
  assert.deepEqual(observedUtterance, utterance)
  recorder.send({ type: 'stop' })
  const [ended, observed] = await Promise.all([recorder.next('ended'), observer.next('ended')])
  assert.equal(ended.segments, 1)
  assert.equal(ended.seconds, 1)
  assert.deepEqual(observed, ended)
  await Promise.all([recorder.closed(), observer.closed()])
}

try {
  const invalid = launch(await unusedPort(), { ...tokens, live: tokens.api })
  const rejected = await Promise.race([
    invalid.exit,
    wait(timeoutMs, undefined, { signal: shutdown.signal, ref: false }).then(() => assert.fail('Server accepted duplicate role tokens'))
  ])
  if (rejected.error) throw rejected.error
  assert(Number.isInteger(rejected.code) && rejected.code !== 0, 'Duplicate role tokens must yield a nonzero startup exit')
  process.stdout.write('PASS duplicate role tokens rejected at startup\n')
  const seed = spawn(process.execPath, ['dist/cli/main.js', 'create', '--title', 'Existing synthetic meeting', '--client', 'existing', '--cloud', 'no'], {
    env: { PATH: process.env.PATH, TULSA_DATA_DIR: storage, TULSA_MEMORY_ROOT: join(storage, 'notes'), TULSA_STT_PROVIDER: 'fake', TULSA_LLM_PROVIDER: 'fake' },
    stdio: 'ignore'
  })
  assert.equal((await once(seed, 'exit'))[0], 0, 'Seed a SQLite database with the existing Node CLI')
  await runContract(launch(await unusedPort(), tokens))
} finally {
  shutdown.abort()
  for (const socket of sockets) socket.terminate()
  await Promise.all(children.map(stop))
  for (const socket of speech.clients) socket.terminate()
  await new Promise((resolve) => speech.close(resolve))
  await rm(storage, { recursive: true, force: true })
}
