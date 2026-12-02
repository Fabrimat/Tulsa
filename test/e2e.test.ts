import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp, type App } from '../src/app.ts'
import { loadConfig } from '../src/config/config.ts'
import { createHttpServer } from '../src/http/server.ts'
import { createMcpServer } from '../src/mcp/server.ts'

let dir: string
let app: App
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-e2e-'))
  app = createApp(
    loadConfig({
      TULSA_DATA_DIR: join(dir, 'data'),
      TULSA_MEMORY_ROOT: join(dir, 'memory'),
      TULSA_STT_PROVIDER: 'fake',
      TULSA_LLM_PROVIDER: 'fake',
      TULSA_API_TOKEN: 't'.repeat(32)
    })
  )
})
afterEach(() => {
  app.close()
  rmSync(dir, { recursive: true, force: true })
})

async function mcp() {
  const server = createMcpServer({
    store: app.store,
    report: app.report,
    onDecision: async (item) => {
      await app.report.writeMemoryNote(item.meetingId)
    }
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'e2e', version: '0' })
  await client.connect(b)
  return async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    if (r.isError) throw new Error(r.content[0]?.text)
    return JSON.parse(r.content[0]?.text ?? '{}')
  }
}

describe('Mode A end to end (synthetic data, fake providers)', () => {
  it('import -> report over MCP -> surface -> approve -> note rewritten', async () => {
    const m = app.store.createMeeting({
      title: 'Synthetic planning',
      clientTag: 'internal',
      occurredAt: '2026-11-30T09:00:00.000Z',
      settings: { cloudProcessing: false }
    })
    await app.ingest.ingestUpload(m.id, 'teams.vtt', Readable.from(readFileSync(join(import.meta.dirname, 'fixtures', 'teams.vtt'))))

    const call = await mcp()
    const r = await call('generate_report', { meeting_id: m.id })
    expect(r.actionItems).toHaveLength(2)
    expect(r.notePath).toMatch(/^meetings\/internal\//)

    const pending = (await call('action_items', { unsurfaced_only: true })).actionItems
    expect(pending).toHaveLength(2)
    const surfaced = await call('mark_action_item_surfaced', { id: pending[0].id, ref: 'orca-bot-item:1' })
    await call('approve_action_item', { id: pending[0].id, approval_ref: surfaced.approval_ref })

    const note = readFileSync(join(dir, 'memory', r.notePath), 'utf8')
    expect(note).toContain('status: approved')
    expect(note).toContain('status: proposed')
    expect(app.store.listProcessing(m.id).map((e) => e.step)).toEqual(
      expect.arrayContaining(['import', 'llm-report', 'memory-note'])
    )
  })

  it('generate_report explains a refusal when cloud is off and the LLM is cloud', async () => {
    const cloudApp = createApp(app.config, {
      store: app.store,
      llm: { name: 'c', location: 'cloud:anthropic', summarize: async () => ({ summary: '', decisions: [], actionItems: [] }) }
    })
    const m = app.store.createMeeting({ title: 'x', clientTag: 'acme', settings: { cloudProcessing: false } })
    app.store.saveTranscript({ meetingId: m.id, segments: [{ speaker: 'S1', start: 0, end: 1, text: 'hi' }], speakerNames: {}, producedBy: 'import:txt', createdAt: 'now' })
    const server = createMcpServer({ store: app.store, report: cloudApp.report })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'e2e', version: '0' })
    await client.connect(b)
    const res = (await client.callTool({ name: 'generate_report', arguments: { meeting_id: m.id } })) as { content: { text: string }[]; isError?: boolean }
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('cloud processing is off')
  })

  it('HTTP: POST /meetings/:id/report', async () => {
    const server = createHttpServer({ store: app.store, ingest: app.ingest, report: app.report, token: app.config.apiToken! })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const m = app.store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
      const auth = { authorization: `Bearer ${'t'.repeat(32)}` }
      expect((await fetch(`${base}/meetings/${m.id}/report`, { method: 'POST', headers: auth })).status).toBe(409)
      await app.ingest.ingestUpload(m.id, 'meet.txt', Readable.from(readFileSync(join(import.meta.dirname, 'fixtures', 'meet.txt'))))
      const ok = await fetch(`${base}/meetings/${m.id}/report`, { method: 'POST', headers: auth })
      expect(ok.status).toBe(201)
      expect(((await ok.json()) as { notePath: string }).notePath).toMatch(/^meetings\/internal\//)
    } finally {
      await new Promise((r) => server.close(r))
    }
  })

  it('lifting an opt-out is a store (human) action', () => {
    const m = app.store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const p = app.store.createPerson('Ada Example')
    app.store.recordConsent(m.id, p.id, 'refused')
    expect(app.store.biometricOptOuts()).toEqual([p.id])
    expect(app.store.liftBiometricOptOut(p.id)).toBe(true)
    expect(app.store.biometricOptOuts()).toEqual([])
  })
})
