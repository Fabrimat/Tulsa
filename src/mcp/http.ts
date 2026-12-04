import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type RequestListener, type Server } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Secret } from '../util/secret.ts'
import { log } from '../util/log.ts'
import { AuthThrottle } from '../util/throttle.ts'
import { createMcpServer, type McpDeps } from './server.ts'

const digest = (s: string) => createHash('sha256').update(s).digest()

/**
 * Streamable HTTP endpoint at POST /mcp, stateless (a fresh server and transport
 * per request), for MCP gateways. A bearer token is always
 * required, which also blocks DNS rebinding and cross-site requests.
 */
export function createMcpHttpHandler(
  deps: McpDeps & {
    /** TULSA_MCP_TOKEN: read tools only, never cloud calls (no ask_meetings). */
    token: Secret
    /** TULSA_ADMIN_TOKEN: the full surface, write tools and ask_meetings included. */
    adminToken?: Secret
    throttle?: AuthThrottle
    trackRequest?: (request: Promise<void>) => void
  }
): RequestListener {
  if (!deps.token || deps.token.reveal().length < 16) throw new Error('The MCP HTTP endpoint needs TULSA_MCP_TOKEN or TULSA_API_TOKEN (16+ chars)')
  const throttle = deps.throttle ?? new AuthThrottle()
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    const from = req.socket.remoteAddress ?? 'unknown'
    if (throttle.blocked(from)) {
      res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Too many failed attempts' }))
      return
    }
    const header = req.headers.authorization ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (given === '') {
      // No credential: refused, but not counted as a failed guess.
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    const admin = deps.adminToken ? timingSafeEqual(digest(given), digest(deps.adminToken.reveal())) : false
    const read = timingSafeEqual(digest(given), digest(deps.token.reveal()))
    if (!admin && !read) {
      throttle.failure(from)
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    throttle.success(from)
    if (req.method !== 'POST') {
      // Stateless mode: no server-initiated SSE stream, no sessions to delete.
      res.writeHead(405, { allow: 'POST' }).end()
      return
    }
    // The admin token gets everything. The MCP token gets read tools only, and no ask_meetings
    // (it can trigger cloud calls). Legacy single-token setups keep TULSA_MCP_WRITE=1.
    const server = admin
      ? createMcpServer({ ...deps, writeTools: true, cloudTools: true })
      : createMcpServer({ ...deps, writeTools: deps.writeTools ?? false, cloudTools: deps.cloudTools ?? false })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    const request = server
      .connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch((err: unknown) => {
        log('error', 'mcp.http_error', { error: (err as Error).name })
        if (!res.headersSent) res.writeHead(500).end()
      })
    deps.trackRequest?.(request)
  }
}

export function createMcpHttpServer(deps: Parameters<typeof createMcpHttpHandler>[0]): Server {
  return createServer(createMcpHttpHandler(deps))
}
