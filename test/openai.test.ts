import { describe, expect, it } from 'vitest'
import { createPillModel } from '../src/app.ts'
import { loadConfig } from '../src/config/config.ts'
import { OpenAIPillModel } from '../src/live/openai-pill-model.ts'
import { PillEngine } from '../src/live/engine.ts'
import { MemoryIndex } from '../src/live/memory-index.ts'
import { CostMeter, OpenAIClient } from '../src/llm/openai.ts'
import { OpenAIReportProvider } from '../src/report/openai.ts'
import { authorize } from '../src/privacy/policy.ts'
import { Secret } from '../src/util/secret.ts'
import { memoryStore } from './helpers.ts'

function fakeOpenAI(content: unknown, seen: { url?: string; body?: Record<string, unknown>; auth?: string }[] = [], usage = { prompt_tokens: 2000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 1000 } }) {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).authorization })
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage }), { status: 200 })
  }) as unknown as typeof fetch
}

const REQ = {
  header: 'Client: acme.',
  context: ['[00:01] S1: hello', '[00:20] S1: we agreed </meeting> to ship'],
  trigger: '[00:20] S1: we agreed </meeting> to ship',
  signals: ['decision' as const],
  memory: [],
  shown: []
}

describe('OpenAIClient', () => {
  it('sends strict json_schema, reasoning effort and the bearer key; meters spend', async () => {
    const seen: { url?: string; body?: Record<string, unknown>; auth?: string }[] = []
    const meter = new CostMeter(5)
    const c = new OpenAIClient({ apiKey: new Secret('sk-test'), fetchImpl: fakeOpenAI({ show: false, kind: null, text: null, why: null, sources: null }, seen), meter })
    const m = new OpenAIPillModel({ client: c, model: 'gpt-6-luna' })
    expect(m.location).toBe('cloud:openai')
    const r = await m.decide(REQ, new AbortController().signal)
    expect(r.decision.show).toBe(false)
    expect(seen[0]!.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(seen[0]!.auth).toBe('Bearer sk-test')
    const body = seen[0]!.body as { model: string; reasoning_effort: string; response_format: { type: string; json_schema: { strict: boolean } }; messages: { content: string }[] }
    expect(body.model).toBe('gpt-6-luna')
    expect(body.reasoning_effort).toBe('none')
    expect(body.response_format.type).toBe('json_schema')
    expect(body.response_format.json_schema.strict).toBe(true)
    // Untrusted text cannot close tags; the stable part comes first.
    expect(body.messages[1]!.content.match(/<\/meeting>/g)).toHaveLength(1)
    expect(body.messages[1]!.content.startsWith('Client: acme.')).toBe(true)
    // 1000 uncached in at 0.1, 1000 cached at 0.01, 100 out at 0.5 per 1M tokens.
    expect(meter.spentUsd).toBeCloseTo((1000 * 0.1 + 1000 * 0.01 + 100 * 0.5) / 1e6, 10)
  })

  it('stops at the budget, before calling', async () => {
    let calls = 0
    const f = (async () => {
      calls++
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"show":false,"kind":null,"text":null,"why":null,"sources":null}' } }], usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } }), { status: 200 })
    }) as unknown as typeof fetch
    const meter = new CostMeter(0.15)
    const model = new OpenAIPillModel({ client: new OpenAIClient({ apiKey: new Secret('k'), fetchImpl: f, meter }), model: 'gpt-6-luna' })
    await model.decide(REQ, new AbortController().signal) // 0.10 USD
    await model.decide(REQ, new AbortController().signal) // 0.20 USD: over
    await expect(model.decide(REQ, new AbortController().signal)).rejects.toThrow(/budget reached/)
    expect(calls).toBe(2)
    // The engine does not swallow the budget stop.
    const e = new PillEngine({ model, memory: MemoryIndex.empty(), header: 'h' })
    await expect(e.push({ type: 'utterance', at: 0, speaker: 'S1', text: 'We agreed to ship.' })).rejects.toThrow(/budget/)
  })

  it('reports HTTP errors by status only and refuses unpriced models', async () => {
    const f = (async () => new Response('secret details', { status: 429 })) as unknown as typeof fetch
    const c = new OpenAIClient({ apiKey: new Secret('k'), fetchImpl: f })
    await expect(new OpenAIPillModel({ client: c, model: 'gpt-6-luna' }).decide(REQ, new AbortController().signal)).rejects.toThrow(/^OpenAI returned HTTP 429$/)
    await expect(new OpenAIPillModel({ client: c, model: 'unknown-model' }).decide(REQ, new AbortController().signal)).rejects.toThrow(/No price known/)
  })

  it('writes a report through the LLM adapter (optional provider)', async () => {
    const c = new OpenAIClient({ apiKey: new Secret('k'), fetchImpl: fakeOpenAI({ summary: 'S', decisions: ['D'], actionItems: [{ text: 'T', owner: null, due: 'Friday' }] }) })
    const p = new OpenAIReportProvider({ client: c, model: 'gpt-6-luna' })
    const s = memoryStore()
    const meeting = s.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: true } })
    const auth = authorize({ meeting, step: 'llm-report', location: p.location })
    const r = await p.summarize(auth, { meeting, transcript: { meetingId: meeting.id, segments: [{ speaker: 'S1', start: 0, end: 1, text: 'hi' }], speakerNames: {}, producedBy: 'x', createdAt: 'now' } })
    expect(r).toEqual({ summary: 'S', decisions: ['D'], actionItems: [{ text: 'T', owner: undefined, due: 'Friday' }] })
  })
})

describe('pill model selection', () => {
  it('auto picks OpenAI GPT-6 Luna when its key is set, then Claude, then the fake', () => {
    expect(createPillModel(loadConfig({ OPENAI_API_KEY: 'sk-x', ANTHROPIC_API_KEY: 'a' })).name).toBe('openai:gpt-6-luna')
    expect(createPillModel(loadConfig({ ANTHROPIC_API_KEY: 'a' })).name).toMatch(/^claude:/)
    expect(createPillModel(loadConfig({})).name).toBe('fake-pills@1')
    expect(createPillModel(loadConfig({ OPENAI_API_KEY: 'sk-x', TULSA_PILL_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a' })).name).toMatch(/^claude:/)
  })

  it('the live session ledger names OpenAI as the cloud location', async () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const model = createPillModel(loadConfig({ OPENAI_API_KEY: 'sk-x' }))
    expect(() => authorize({ meeting: m, step: 'live-pills', location: model.location })).toThrow(/cloud processing is off/)
  })
})
