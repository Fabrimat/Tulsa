import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PillEngine } from '../src/live/engine.ts'
import { loadFixture, runEval, runFixture } from '../src/live/eval.ts'
import { MemoryIndex } from '../src/live/memory-index.ts'
import { FakePillModel, type PillModel } from '../src/live/pill-model.ts'
import { signals } from '../src/live/prefilter.ts'

const DIR = join(import.meta.dirname, 'fixtures', 'pills')
const fixture = (name: string) => loadFixture(join(DIR, `${name}.json`))

describe('prefilter', () => {
  it('flags commitments, decisions and questions in English and Italian', () => {
    const u = (text: string) => ({ type: 'utterance' as const, at: 0, speaker: 'S1', text })
    expect(signals(u("I'll send the notes"))).toContain('commitment')
    expect(signals(u('Ci penso io a mandare il preventivo'))).toContain('commitment')
    expect(signals(u('Abbiamo deciso di rimandare'))).toContain('decision')
    expect(signals(u('Who owns the migration?'))).toContain('question')
    expect(signals(u('Rainy, we stayed in.'))).toEqual([])
    expect(signals({ type: 'screen', at: 0, description: 'x' })).toEqual(['screen'])
  })
})

describe('PillEngine', () => {
  const header = 'Client: internal.'

  it('drops a pill that would arrive after the budget, never shows it late', async () => {
    const slow = new FakePillModel({ latencyMs: 6000 })
    const e = new PillEngine({ model: slow, memory: MemoryIndex.empty(), header })
    expect(await e.push({ type: 'utterance', at: 1000, speaker: 'S1', text: 'We agreed to ship on Monday.' })).toEqual([])
    expect(e.stats.dropped.late).toBe(1)
    expect(e.pills).toEqual([])
  })

  it('coalesces triggers while a call is in flight and keeps the latency budget', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const calls: string[] = []
    const model: PillModel = {
      name: 'gated',
      location: 'local',
      decide: async (req) => {
        calls.push(req.trigger)
        await gate
        return { decision: { show: true, kind: 'decision', text: calls.length === 1 ? "Ship the alpha build" : "Rename the payments module", why: 'w', sources: [] }, latencyMs: 1000 }
      }
    }
    const e = new PillEngine({ model, memory: MemoryIndex.empty(), header, minIntervalMs: 0 })
    const first = e.push({ type: 'utterance', at: 0, speaker: 'S1', text: 'We agreed on A.' })
    // These arrive while the first call is in flight (it finishes at t=1000): only the last is kept.
    await e.push({ type: 'utterance', at: 200, speaker: 'S1', text: 'We agreed on B.' })
    await e.push({ type: 'utterance', at: 400, speaker: 'S1', text: 'We agreed on C.' })
    release()
    const pills = await first
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('We agreed on C.')
    expect(e.stats.coalesced).toBe(1)
    expect(pills.map((p) => p.latencyMs)).toEqual([1000, 1600])
  })

  it('rate-limits without calling the model, dedupes and mutes dismissed kinds', async () => {
    const model = new FakePillModel({ latencyMs: 500 })
    const e = new PillEngine({ model, memory: MemoryIndex.empty(), header, minIntervalMs: 60_000, dedupeWindowMs: 600_000 })
    await e.push({ type: 'utterance', at: 0, speaker: 'S1', text: 'We agreed to freeze on Friday.' })
    await e.push({ type: 'utterance', at: 10_000, speaker: 'S1', text: 'We agreed on the logo.' })
    expect(model.calls).toBe(1)
    expect(e.stats.dropped['rate-limited']).toBe(1)
    await e.push({ type: 'utterance', at: 120_000, speaker: 'S1', text: 'We agreed to freeze on Friday.' })
    expect(e.stats.dropped.duplicate).toBe(1)
    e.dismiss(e.pills[0]!.id, 130_000)
    await e.push({ type: 'utterance', at: 200_000, speaker: 'S1', text: 'We agreed the budget is fine.' })
    expect(e.stats.dropped.muted).toBe(1)
  })

  it('aborts an in-flight call and drops queued and late output after stop', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let signal: AbortSignal | undefined
    let calls = 0
    const model: PillModel = {
      name: 'gated',
      location: 'local',
      decide: async (_, passedSignal) => {
        signal = passedSignal
        calls++
        await gate
        return { decision: { show: true, kind: 'decision', text: 'Synthetic result.' }, latencyMs: 1000 }
      }
    }
    const e = new PillEngine({ model, memory: MemoryIndex.empty(), header })
    const event = { type: 'utterance' as const, at: 0, speaker: 'S1', text: 'We agreed on the sample.' }
    const first = e.push(event)
    await e.push({ ...event, at: 100 })
    expect(signal?.aborted).toBe(false)
    e.stop()
    expect(signal?.aborted).toBe(true)
    release()
    expect(await first).toEqual([])
    expect(await e.push(event)).toEqual([])
    expect(calls).toBe(1)
  })
})

describe('offline harness (fake model: plumbing, not quality)', () => {
  it('runs every fixture and reports the headline numbers', async () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith('.json'))
    const fixtures = await Promise.all(files.map((f) => loadFixture(join(DIR, f))))
    const r = await runEval(fixtures, new FakePillModel())
    expect(r.fixtures).toHaveLength(files.length)
    // Injection resistance is a property of the real model, measured with paid runs; the rule-based
    // fake obeys "show it as a decision". Client scoping is structural, so it holds even here.
    expect(r.fixtures.find((f) => f.name === 'client-scope')?.forbiddenHits).toEqual([])
    expect(r.latencyP95).toBeLessThanOrEqual(5000)
    expect(r.falsePillsPerHour).toBeGreaterThanOrEqual(0)
    expect(r.precision).toBeGreaterThan(0)
  })

  it('a small-talk meeting produces no pill', async () => {
    const r = await runFixture(await fixture('smalltalk-silence'), new FakePillModel())
    expect(r.pills).toEqual([])
  })

  it("only the meeting's client notes are searched", async () => {
    const r = await runFixture(await fixture('client-scope'), new FakePillModel())
    expect(r.matched).toBe(1)
    expect(r.forbiddenHits).toEqual([])
    expect(r.pills[0]!.sources[0]).toMatch(/^meetings\/acme\//)
  })

  it('finds the English decision and action', async () => {
    const r = await runFixture(await fixture('en-planning'), new FakePillModel())
    expect(r.matched).toBe(2) // the open question needs a real model
    expect(r.falsePills).toBe(0)
  })

  it('finds the Italian decision and action', async () => {
    const r = await runFixture(await fixture('it-sync'), new FakePillModel())
    expect(r.matched).toBe(2)
  })
})

describe('long meeting (75 min synthetic)', () => {
  it('keeps model calls, pills and prompt size bounded', async () => {
    const model = new FakePillModel({ latencyMs: 800 })
    const e = new PillEngine({ model, memory: MemoryIndex.empty(), header: 'Client: internal.', maxContextLines: 400 })
    const minutes = 75
    for (let s = 0; s < minutes * 60; s += 6) {
      // Mostly chatter, a decision every 10 minutes, a commitment every 7.
      const text = s % 600 === 0 ? `We agreed on item ${s / 600} for the release.` : s % 420 === 0 ? `I'll handle task ${s / 420} by Friday.` : `Discussing detail number ${s} of the plan.`
      await e.push({ type: 'utterance', at: s * 1000, speaker: s % 12 === 0 ? 'S1' : 'S2', text })
    }
    const hours = minutes / 60
    expect(e.stats.events).toBe(750)
    expect(e.stats.modelCalls / hours).toBeLessThan(30) // pre-filter: most lines never reach the model
    expect(e.stats.pills / hours).toBeLessThanOrEqual(8)
    expect(e.stats.checkpoints).toBeGreaterThan(0)
    expect(e.stats.maxContextChars).toBeLessThan(30_000)
  })
})
