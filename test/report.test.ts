import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeActionItemSink, OrcaBotItemSink, parseItemId } from '../src/actions/sink.ts'
import type { Transcript } from '../src/domain/types.ts'
import { notePath } from '../src/memory/note.ts'
import { authorize, ProcessingNotAllowedError } from '../src/privacy/policy.ts'
import { FakeLlmProvider } from '../src/report/fake.ts'
import type { LlmProvider } from '../src/report/llm.ts'
import { renderTranscript } from '../src/report/llm.ts'
import { ReportService } from '../src/report/service.ts'
import { memoryStore } from './helpers.ts'

const TRANSCRIPT: Omit<Transcript, 'meetingId'> = {
  segments: [
    { speaker: 'S1', start: 1, end: 4, text: 'Good morning, this is a synthetic planning call.' },
    { speaker: 'S2', start: 5, end: 11, text: 'I can prepare the release notes by Thursday. And I will check the build.' },
    { speaker: 'S1', start: 12, end: 16, text: 'Decision: we freeze features on Friday.' }
  ],
  speakerNames: { S1: 'Alex Sample', S2: 'Blake Example' },
  producedBy: 'import:vtt',
  createdAt: '2026-11-29T00:00:00.000Z'
}

let memRoot: string
beforeEach(() => {
  memRoot = mkdtempSync(join(tmpdir(), 'tulsa-mem-'))
})
afterEach(() => rmSync(memRoot, { recursive: true, force: true }))

function setup(cloud = false) {
  const store = memoryStore()
  const m = store.createMeeting({
    title: 'Synthetic planning',
    clientTag: 'internal',
    occurredAt: '2026-11-30T09:00:00.000Z',
    settings: { cloudProcessing: cloud }
  })
  store.saveTranscript({ ...TRANSCRIPT, meetingId: m.id })
  return { store, m }
}

describe('ReportService', () => {
  it('writes report, note and proposals end to end with fakes', async () => {
    const { store, m } = setup()
    const sink = new FakeActionItemSink()
    const svc = new ReportService({ store, llm: new FakeLlmProvider(), memoryRoot: memRoot, sink })
    const r = await svc.generate(m.id)

    expect(r.report.decisions.map((d) => d.text)).toEqual(['we freeze features on Friday.'])
    expect(r.actionItems.map((i) => [i.text, i.owner, i.due])).toEqual(
      expect.arrayContaining([
        ['I can prepare the release notes by Thursday.', 'Blake Example', 'Thursday'],
        ['And I will check the build.', 'Blake Example', undefined]
      ])
    )
    expect(r.proposed).toBe(2)
    expect(sink.proposed).toHaveLength(2)
    expect(store.listActionItems({ meetingId: m.id }).every((i) => i.proposalRef?.startsWith('fake:'))).toBe(true)
    expect(store.getMeeting(m.id)?.status).toBe('reported')

    expect(r.notePath).toBe(notePath(m))
    expect(r.notePath).toMatch(/^meetings\/internal\/2026-11-30-synthetic-planning-[0-9a-f]{8}\.md$/)
    const note = readFileSync(join(memRoot, r.notePath!), 'utf8')
    expect(note).toContain('client: internal')
    expect(note).toContain('## Decisions')
    expect(note).not.toContain('Good morning') // no transcript in memory
    expect(note).toContain('## Processing')
    expect(note).toContain('- llm-report: local')
    expect(note).toContain('cloud processing off')

    expect(store.listProcessing(m.id).map((e) => e.step)).toEqual(['llm-report', 'memory-note', 'action-proposal'])
  })

  it('withholds persistence and publication when a withdrawal arrives during generation', async () => {
    const { store, m } = setup()
    const person = store.createPerson('Synthetic voice')
    const sink = new FakeActionItemSink()
    const fake = new FakeLlmProvider()
    const llm: LlmProvider = {
      name: fake.name,
      location: fake.location,
      async summarize(auth, input) {
        const draft = await fake.summarize(auth, input)
        store.recordConsent(m.id, person.id, 'withdrawn')
        return draft
      }
    }
    const svc = new ReportService({ store, llm, memoryRoot: memRoot, sink })
    await expect(svc.generate(m.id)).rejects.toMatchObject({ status: 409 })
    expect(store.getReport(m.id)).toBeUndefined()
    expect(store.listActionItems({ meetingId: m.id })).toEqual([])
    expect(readdirSync(memRoot)).toEqual([])
    expect(sink.proposed).toEqual([])
    expect(store.getMeeting(m.id)?.status).toBe(m.status)
  })

  it('rechecks before each proposal and blocks memory writes after an opt-out', async () => {
    const { store, m } = setup()
    const person = store.createPerson('Synthetic voice')
    const fake = new FakeActionItemSink()
    const sink = {
      name: fake.name,
      propose: async (...args: Parameters<FakeActionItemSink['propose']>) => {
        const ref = await fake.propose(...args)
        store.recordConsent(m.id, person.id, 'refused')
        return ref
      }
    }
    await new ReportService({ store, llm: new FakeLlmProvider() }).generate(m.id)
    const svc = new ReportService({ store, llm: new FakeLlmProvider(), memoryRoot: memRoot, sink })
    await expect(svc.proposeActionItems(m.id)).rejects.toMatchObject({ status: 409 })
    expect(fake.proposed).toHaveLength(1)
    await expect(svc.writeMemoryNote(m.id)).rejects.toMatchObject({ status: 409 })
    expect(readdirSync(memRoot)).toEqual([])
  })

  it('withholds the generated result after withdrawal during the final proposal', async () => {
    const { store, m } = setup()
    const person = store.createPerson('Synthetic participant')
    const fake = new FakeActionItemSink()
    const sink = {
      name: fake.name,
      propose: async (...args: Parameters<FakeActionItemSink['propose']>) => {
        const ref = await fake.propose(...args)
        if (fake.proposed.length === store.listActionItems({ meetingId: m.id }).length) {
          store.recordConsent(m.id, person.id, 'withdrawn')
        }
        return ref
      }
    }
    const svc = new ReportService({ store, llm: new FakeLlmProvider(), sink })
    await expect(svc.generate(m.id)).rejects.toMatchObject({ status: 409 })
    expect(fake.proposed.length).toBeGreaterThan(0)
  })

  it('refuses a cloud LLM when cloud processing is off, before calling it', async () => {
    const { store, m } = setup(false)
    let called = false
    const cloud: LlmProvider = {
      name: 'cloudy',
      location: 'cloud:anthropic',
      summarize: async () => {
        called = true
        return { summary: '', decisions: [], actionItems: [] }
      }
    }
    await expect(new ReportService({ store, llm: cloud }).generate(m.id)).rejects.toBeInstanceOf(ProcessingNotAllowedError)
    expect(called).toBe(false)
    expect(store.listProcessing(m.id)).toEqual([])
  })

  it('does not duplicate items on re-run and retries failed proposals', async () => {
    const { store, m } = setup()
    let fail = true
    const sink = new FakeActionItemSink()
    const flaky = {
      name: 'flaky',
      propose: async (...args: Parameters<FakeActionItemSink['propose']>) => {
        if (fail) throw new Error('orca down')
        return sink.propose(...args)
      }
    }
    const svc = new ReportService({ store, llm: new FakeLlmProvider(), sink: flaky })
    const first = await svc.generate(m.id)
    expect(first.proposed).toBe(0)
    fail = false
    const second = await svc.generate(m.id)
    expect(second.actionItems).toHaveLength(2)
    expect(second.proposed).toBe(2)
  })

  it('records approvals without delivering, and rewrites the note', async () => {
    const { store, m } = setup()
    const svc = new ReportService({ store, llm: new FakeLlmProvider(), memoryRoot: memRoot })
    const r = await svc.generate(m.id)
    const [a, b] = r.actionItems
    expect((await svc.decide(a!.id, 'approved')).status).toBe('approved')
    expect((await svc.decide(b!.id, 'rejected')).status).toBe('rejected')
    await expect(svc.decide(a!.id, 'rejected')).rejects.toMatchObject({ status: 409 })
    const note = readFileSync(join(memRoot, r.notePath!), 'utf8')
    expect(note).toContain('status: approved')
    expect(note).toContain('status: rejected')
  })

  it('needs a transcript', async () => {
    const store = memoryStore()
    const m = store.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    await expect(new ReportService({ store, llm: new FakeLlmProvider() }).generate(m.id)).rejects.toMatchObject({ status: 409 })
  })
})

describe('renderTranscript', () => {
  it('uses names and falls back to speaker numbers', () => {
    const text = renderTranscript({ ...TRANSCRIPT, meetingId: 'm', speakerNames: { S1: 'Alex Sample' } })
    expect(text.split('\n')[0]).toBe('[00:01] Alex Sample: Good morning, this is a synthetic planning call.')
    expect(text.split('\n')[1]).toMatch(/^\[00:05\] Speaker 2: /)
  })
})

describe('OrcaBotItemSink', () => {
  it('adds a needs-you item with approve/reject options via argument arrays', async () => {
    const { store, m } = setup()
    const item = store.addActionItem({ meetingId: m.id, text: 'Send the "deck"; rm -rf /', owner: 'Blake Example' })
    const calls: string[][] = []
    const sink = new OrcaBotItemSink({
      bot: 'meetings',
      runner: async (cmd, args) => {
        calls.push([cmd, ...args])
        return args[2] === 'add' ? JSON.stringify({ item: { id: 42 } }) : '{}'
      }
    })
    const auth = authorize({ meeting: m, step: 'action-proposal', location: 'local' })
    expect(await sink.propose(auth, m, item)).toBe('orca-bot-item:42')
    expect(calls[0]?.slice(0, 6)).toEqual(['orca', 'bot', 'item', 'add', '--for', 'bot:meetings'])
    expect(calls[0]).toContain('Action: Send the "deck"; rm -rf /')
    expect(calls[1]?.slice(0, 7)).toEqual(['orca', 'bot', 'item', 'set', '42', '--status', 'needs-you'])
    expect(calls[1]).toContain('Approve this action item?')
  })

  it('parses item ids from several JSON shapes', () => {
    expect(parseItemId('{"id":"7"}')).toBe('7')
    expect(parseItemId('{"item":{"number":12}}')).toBe('12')
    expect(() => parseItemId('not json')).toThrow()
    expect(() => parseItemId('{}')).toThrow()
  })
})
