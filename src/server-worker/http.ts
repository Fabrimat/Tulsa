import { pathToFileURL } from 'node:url'
import { createApp } from '../app.ts'
import { loadConfig } from '../config/config.ts'
import { createHttpServer } from '../http/server.ts'
import { LiveSessions } from '../live/session.ts'
import { log } from '../util/log.ts'
import type { RequestListener } from 'node:http'

async function main(mode: string | undefined, meetingId: string | undefined): Promise<void> {
  const app = createApp(loadConfig({ ...process.env, TULSA_LOCAL_STT_WINDOW_SEC: process.env.TULSA_LOCAL_STT_WINDOW_SEC ?? '60' }))
  if (mode === '--initialize') {
    try {
      await LiveSessions.sweepOrphanFrames(app.store.mediaDir)
    } finally {
      app.close()
    }
    return
  }
  if (mode === '--write-note' && meetingId) {
    try {
      await app.report.writeMemoryNote(meetingId)
    } finally {
      app.close()
    }
    return
  }
  if (!mode) throw new Error('Missing private socket path')
  const tokens = app.config.tokens
  if (!tokens || tokens.legacy) throw new Error('Four role tokens are required')

  const active = new Set<Promise<void>>()
  const trackRequest = (request: Promise<void>) => {
    active.add(request)
    void request.then(() => active.delete(request), () => active.delete(request))
  }
  let handler: RequestListener | undefined
  const server = createHttpServer({
    store: app.store,
    ingest: app.ingest,
    report: app.report,
    voiceprints: app.voiceprints,
    faces: app.faces,
    token: tokens.api,
    adminToken: tokens.admin,
    trackRequest,
    mcp: async (req, res) => {
      if (!handler) {
        const { createMcpHttpHandler } = await import('../mcp/http.ts')
        handler = createMcpHttpHandler({
          store: app.store,
          report: app.report,
          ask: app.ask,
          token: tokens.mcp,
          adminToken: tokens.admin,
          trackRequest,
          onDecision: async (item) => { await app.report.writeMemoryNote(item.meetingId) }
        })
      }
      handler(req, res)
    }
  })
  server.once('error', () => {
    log('error', 'server.job_socket_failed', {})
    process.exitCode = 1
  })
  server.listen(mode)
  const stop = () => {
    server.close(() => {
      void (async () => {
        while (active.size) await Promise.allSettled([...active])
        app.close()
      })()
    })
  }
  process.stdin.once('end', stop)
  process.stdin.resume()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2], process.argv[3]).catch(() => {
    log('error', 'server.job_failed', {})
    process.exitCode = 1
  })
}
