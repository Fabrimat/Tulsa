#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createApp } from '../app.ts'
import { installProcessGuards } from '../util/process-guards.ts'
import type { McpDeps } from './server.ts'
import { log } from '../util/log.ts'
import { parseBind } from '../config/config.ts'
import { checkBindHost } from '../config/tokens.ts'
import { createMcpHttpServer } from './http.ts'
import { createMcpServer } from './server.ts'

/**
 * tulsa-mcp stdio   MCP over stdio, read-only, for local agents (Claude Code)
 * tulsa-mcp stdio --write   the same with write tools, for the configured Orca bot only
 * tulsa-mcp http    MCP over streamable HTTP at TULSA_MCP_BIND (default 127.0.0.1:8788)/mcp
 */
async function main(mode: string | undefined): Promise<void> {
  installProcessGuards()
  const app = createApp()
  const { config, store } = app
  const deps: McpDeps = {
    store,
    report: app.report,
    ask: app.ask,
    // After the user's answer the memory note shows the item's new status.
    onDecision: async (item) => {
      await app.report.writeMemoryNote(item.meetingId)
    }
  }

  if (mode === 'http') {
    const tokens = config.tokens
    if (!tokens) throw new Error('http mode needs TULSA_MCP_TOKEN and TULSA_ADMIN_TOKEN (or the legacy TULSA_API_TOKEN)')
    const { host, port } = parseBind(process.env.TULSA_MCP_BIND ?? '127.0.0.1:8788')
    checkBindHost(host, 'TULSA_MCP_BIND')
    // Legacy single token: as before, read-only unless TULSA_MCP_WRITE=1 (which then also allows
    // ask_meetings). Role tokens: the MCP token is read-only, the admin token gets everything.
    const legacyWrite = tokens.legacy && process.env.TULSA_MCP_WRITE === '1'
    const server = createMcpHttpServer({
      ...deps,
      token: tokens.mcp,
      adminToken: tokens.legacy ? undefined : tokens.admin,
      writeTools: legacyWrite,
      cloudTools: legacyWrite
    })
    await new Promise<void>((resolve) => server.listen(port, host, resolve))
    log('info', 'mcp.http_listening', { host, port })
    const stop = () => server.close(() => store.close())
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    return
  }
  if (mode !== undefined && mode !== 'stdio') throw new Error('usage: tulsa-mcp [stdio [--write]|http]')
  // F3: write tools (surfacing, approval relay, people) only for the process started with
  // --write, i.e. the configured Orca bot. Any other local agent gets a read-only Tulsa.
  const server = createMcpServer({ ...deps, writeTools: process.argv.includes('--write') })
  await server.connect(new StdioServerTransport())
  log('info', 'mcp.stdio_ready', {})
}

main(process.argv[2]).catch((err: unknown) => {
  log('error', 'mcp.start_failed', { error: (err as Error).message.slice(0, 200) })
  process.exit(1)
})
