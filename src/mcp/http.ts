import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Secret } from '../util/secret.ts'
import { log } from '../util/log.ts'
import { createMcpServer, type McpDeps } from './server.ts'

const digest = (s: string) => createHash('sha256').update(s).digest()

/**
 * Streamable HTTP endpoint at POST /mcp, stateless (a fresh server and transport
 * per request), for gateways such as MCP gateway. A bearer token is always
 * required, which also blocks DNS rebinding and cross-site requests.
 */
export function createMcpHttpServer(deps: McpDeps & { token: Secret }): Server {
  if (!deps.token || deps.token.reveal().length < 16) throw new Error('The MCP HTTP endpoint needs TULSA_API_TOKEN (16+ chars)')
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    const header = req.headers.authorization ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!timingSafeEqual(digest(given), digest(deps.token.reveal()))) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    if (req.method !== 'POST') {
      // Stateless mode: no server-initiated SSE stream, no sessions to delete.
      res.writeHead(405, { allow: 'POST' }).end()
      return
    }
    const server = createMcpServer({ ...deps, writeTools: deps.writeTools ?? false })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    server
      .connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch((err: unknown) => {
        log('error', 'mcp.http_error', { error: (err as Error).name })
        if (!res.headersSent) res.writeHead(500).end()
      })
  })
}
