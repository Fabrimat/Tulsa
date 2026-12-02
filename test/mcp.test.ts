import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import type { ActionItem } from '../src/domain/types.ts'
import { createMcpHttpServer } from '../src/mcp/http.ts'
import { createMcpServer } from '../src/mcp/server.ts'
import type { Store } from '../src/store/store.ts'
import { Secret } from '../src/util/secret.ts'
import { memoryStore } from './helpers.ts'

function seed(store: Store) {
  const m = store.createMeeting({
    title: 'Synthetic planning',
    clientTag: 'internal',
    occurredAt: '2026-11-30T09:00:00.000Z',
    settings: { cloudProcessing: false }
  })
  store.saveTranscript({
    meetingId: m.id,
    segments: [
      { speaker: 'S1', start: 1, end: 4, text: 'We discuss the release train.' },
      { speaker: 'S2', start: 5, end: 9, text: 'I will prepare the changelog.' }
    ],
    speakerNames: { S1: 'Alex Sample', S2: 'Blake Example' },
    producedBy: 'import:vtt',
    createdAt: 'now'
  })
  store.saveReport({ meetingId: m.id, summary: 'Release planning.', decisions: [{ text: 'Freeze on Friday.' }], producedBy: 'fake', createdAt: 'now' })
  const item = store.addActionItem({ meetingId: m.id, text: 'Prepare the changelog', owner: 'Blake Example' })
  store.recordProcessing({ meetingId: m.id, step: 'import', location: 'local' })
  return { m, item }
}

async function connect(store: Store, onDecision?: (i: ActionItem) => Promise<void>) {
  const server = createMcpServer({ store, onDecision })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(b)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    const text = r.content[0]?.text ?? ''
    return { isError: Boolean(r.isError), text, data: r.isError ? undefined : JSON.parse(text) }
  }
  return { client, call }
}

describe('MCP server', () => {
  it('lists the tools', async () => {
    const { client } = await connect(memoryStore())
    const names = (await client.listTools()).tools.map((t) => t.name).sort()
    expect(names).toEqual(
      [
        'action_items',
        'add_person',
        'approve_action_item',
        'commitment_updates',
        'get_meeting',
        'list_meetings',
        'mark_action_item_surfaced',
        'meeting_brief',
        'participant_notice',
        'people',
        'reject_action_item',
        'search'
      ].sort()
    )
  })

  it('reads meetings, with the ledger and without the transcript by default', async () => {
    const store = memoryStore()
    const { m } = seed(store)
    const { call } = await connect(store)
    const list = await call('list_meetings', { client: 'internal' })
    expect(list.data.meetings).toHaveLength(1)
    const got = await call('get_meeting', { id: m.id })
    expect(got.data.processing).toMatchObject([{ step: 'import', location: 'local' }])
    expect(got.data.transcript).toEqual({ segments: 2, producedBy: 'import:vtt' })
    const full = await call('get_meeting', { id: m.id, include_transcript: true })
    expect(full.data.transcript.segments).toHaveLength(2)
    expect((await call('get_meeting', { id: '00000000-0000-4000-8000-000000000000' })).isError).toBe(true)
  })

  it('searches across fields', async () => {
    const store = memoryStore()
    seed(store)
    const { call } = await connect(store)
    const r = await call('search', { query: 'changelog' })
    expect(r.data.hits.map((h: { field: string }) => h.field).sort()).toEqual(['action-item', 'transcript'])
    expect(r.data.hits.find((h: { field: string }) => h.field === 'transcript').speaker).toBe('Blake Example')
  })

  it('lets the bot pull unsurfaced items, mark them, and relay a decision', async () => {
    const store = memoryStore()
    const { item } = seed(store)
    const decided: ActionItem[] = []
    const { call } = await connect(store, async (i) => {
      decided.push(i)
    })
    expect((await call('action_items', { unsurfaced_only: true })).data.actionItems).toHaveLength(1)
    const surfaced = await call('mark_action_item_surfaced', { id: item.id, ref: 'orca-bot-item:12' })
    const ref = surfaced.data.approval_ref as string
    expect(ref).toMatch(/^tar_[A-Za-z0-9_-]{32}$/)
    expect((await call('action_items', { unsurfaced_only: true })).data.actionItems).toHaveLength(0)
    // Issued once: surfacing again (e.g. another agent) gets no reference.
    const second = await call('mark_action_item_surfaced', { id: item.id, ref: 'orca-bot-item:99' })
    expect(second.isError).toBe(true)
    // Only the hash is stored, and listings never show it.
    expect(JSON.stringify(await call('action_items', {}))).not.toContain(ref)

    const approved = await call('approve_action_item', { id: item.id, approval_ref: ref })
    expect(approved.data.actionItem).toMatchObject({ status: 'approved', proposalRef: 'orca-bot-item:12' })
    expect(decided.map((i) => i.status)).toEqual(['approved'])
    const again = await call('reject_action_item', { id: item.id, approval_ref: ref })
    expect(again.isError).toBe(true)
    expect(again.text).toContain('already approved')
  })

  it('an agent cannot make up, guess or reuse an approval reference (F3)', async () => {
    const store = memoryStore()
    const { m, item } = seed(store)
    const other = store.addActionItem({ meetingId: m.id, text: 'Another synthetic task' })
    const { call } = await connect(store)
    // Never surfaced: no reference exists, anything given is refused.
    const made = await call('approve_action_item', { id: item.id, approval_ref: 'tar_' + 'A'.repeat(32) })
    expect(made.isError).toBe(true)
    expect(store.getActionItem(item.id)?.status).toBe('proposed')
    const ref = (await call('mark_action_item_surfaced', { id: item.id, ref: 'orca-bot-item:1' })).data.approval_ref as string
    const otherRef = (await call('mark_action_item_surfaced', { id: other.id, ref: 'orca-bot-item:2' })).data.approval_ref as string
    // A reference only works for its own item.
    expect((await call('approve_action_item', { id: other.id, approval_ref: ref })).isError).toBe(true)
    expect((await call('approve_action_item', { id: item.id, approval_ref: ref.slice(0, -1) + (ref.endsWith('A') ? 'B' : 'A') })).isError).toBe(true)
    expect((await call('reject_action_item', { id: item.id, approval_ref: ref })).data.actionItem.status).toBe('rejected')
    // Used once: gone.
    store.setActionItemStatus(item.id, 'proposed')
    expect((await call('approve_action_item', { id: item.id, approval_ref: ref })).isError).toBe(true)
    expect((await call('approve_action_item', { id: other.id, approval_ref: otherRef })).data.actionItem.status).toBe('approved')
  })

  it('a failing onDecision hook does not undo the decision', async () => {
    const store = memoryStore()
    const { item } = seed(store)
    const { call } = await connect(store, async () => {
      throw new Error('disk full')
    })
    const { approvalRef } = store.issueApprovalRef(item.id, 'orca-bot-item:1')
    expect((await call('reject_action_item', { id: item.id, approval_ref: approvalRef })).data.actionItem.status).toBe('rejected')
    expect(store.getActionItem(item.id)?.status).toBe('rejected')
  })

  it('handles notices and people; notices and consent are not on MCP (F3)', async () => {
    const store = memoryStore()
    const { m } = seed(store)
    const { client, call } = await connect(store)
    const notice = await call('participant_notice', { meeting_id: m.id, organizer: 'Sam Organizer', contact: 'privacy@example.com' })
    expect(notice.data.notice).toContain('Nothing is sent to cloud services')
    const p = (await call('add_person', { display_name: 'Ada Example' })).data.person
    store.saveTemplate({ personId: p.id, kind: 'voiceprint', model: 'fake@1', data: Buffer.from('x') })
    store.recordConsent(m.id, p.id, 'withdrawn')
    const people = (await call('people')).data.people
    expect(people[0]).toMatchObject({ biometricOptOut: true })
    expect(JSON.stringify(people)).not.toContain('ciphertext')
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).not.toContain('record_notified')
    expect(names).not.toContain('record_consent')
  })

  it('only decides items that were surfaced to the user', async () => {
    const store = memoryStore()
    const { item } = seed(store)
    const { call } = await connect(store)
    const r = await call('approve_action_item', { id: item.id, approval_ref: 'tar_never-issued-reference' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('approval reference')
    expect(store.getActionItem(item.id)?.status).toBe('proposed')
  })

  it('can run read-only', async () => {
    const server = createMcpServer({ store: memoryStore(), writeTools: false })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(b)
    const names = (await client.listTools()).tools.map((t) => t.name).sort()
    expect(names).toEqual(['action_items', 'commitment_updates', 'get_meeting', 'list_meetings', 'meeting_brief', 'participant_notice', 'people', 'search'])
  })
})

describe('MCP over HTTP', () => {
  it('requires the bearer token and serves tools over POST /mcp', async () => {
    const store = memoryStore()
    seed(store)
    const token = 'k'.repeat(32)
    const server = createMcpHttpServer({ store, token: new Secret(token) })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    try {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
      expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(401)
      const init = await fetch(url, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }
        })
      })
      expect(init.status).toBe(200)
      const res = await fetch(url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}` }, body })
      expect(res.status).toBe(200)
      const out = (await res.json()) as { result: { tools: unknown[] } }
      expect(out.result.tools.length).toBe(8) // read-only by default over HTTP
    } finally {
      await new Promise((r) => server.close(r))
    }
  })
})

describe('MCP meeting_brief', () => {
  it('briefs on one client only, leaving out the upcoming meeting', async () => {
    const store = memoryStore()
    seed(store)
    const other = store.createMeeting({ title: 'Other client sync', clientTag: 'acme-synthetic', settings: { cloudProcessing: false } })
    store.addActionItem({ meetingId: other.id, text: 'Not for internal' })
    const next = store.createMeeting({ title: 'Next planning', clientTag: 'internal', settings: { cloudProcessing: false } })
    const { call } = await connect(store)
    const r = await call('meeting_brief', { meeting_id: next.id })
    expect(r.data.recentMeetings.map((m: { title: string }) => m.title)).toEqual(['Synthetic planning'])
    expect(r.data.openActionItems.map((a: { text: string }) => a.text)).toEqual(['Prepare the changelog'])
    expect(r.data.recentDecisions.map((d: { text: string }) => d.text)).toEqual(['Freeze on Friday.'])
    expect((await call('meeting_brief', { client: 'acme-synthetic' })).data.openActionItems).toHaveLength(1)
    expect((await call('meeting_brief', {})).isError).toBe(true)
  })
})

describe('MCP over HTTP with role tokens (F8)', () => {
  it('the MCP token is read-only without ask_meetings; the admin token gets everything', async () => {
    const { AskService } = await import('../src/report/ask.ts')
    const { FakeLlmProvider } = await import('../src/report/fake.ts')
    const store = memoryStore()
    seed(store)
    const MCP = 'M1n2B3v4C5x6Z7l8K9j0H1g2F3d4S5a6Q7'
    const ADMIN = 'A1s2D3f4G5h6J7k8L9q0W1e2R3t4Y5u6I7'
    const server = createMcpHttpServer({ store, ask: new AskService({ store, llm: new FakeLlmProvider() }), token: new Secret(MCP), adminToken: new Secret(ADMIN) })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    const tools = async (token: string) => {
      const res = await fetch(url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
      return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)
    }
    try {
      const read = await tools(MCP)
      expect(read).not.toContain('ask_meetings')
      expect(read).not.toContain('approve_action_item')
      expect(read).toContain('search')
      const all = await tools(ADMIN)
      expect(all).toContain('ask_meetings')
      expect(all).toContain('approve_action_item')
    } finally {
      await new Promise((r) => server.close(r))
    }
  })
})
