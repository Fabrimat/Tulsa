import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { PillEngine, type EngineOptions } from './engine.ts'
import { MemoryIndex } from './memory-index.ts'
import type { PillModel } from './pill-model.ts'
import type { EngineStats, Pill } from './types.ts'

/**
 * Offline evaluation fixture: a synthetic meeting with timed lines, optional screen descriptions,
 * optional memory notes (per client folder) and the pills a good copilot would show.
 */
export const FixtureSchema = z.object({
  name: z.string(),
  language: z.enum(['en', 'it']),
  client: z.string(),
  durationSec: z.number().positive(),
  events: z.array(
    z.union([
      z.object({ at: z.number(), speaker: z.string(), name: z.string().optional(), text: z.string() }),
      z.object({ at: z.number(), screen: z.string() })
    ])
  ),
  /** Notes by path under the memory root, e.g. "meetings/acme/2026-11-12-kickoff.md". */
  memory: z.record(z.string(), z.string()).default({}),
  expected: z.array(
    z.object({
      at: z.number(),
      kind: z.enum(['decision', 'action', 'open-question', 'memory', 'screen', 'conflict']),
      /** All must appear (case-insensitive) in the pill text. */
      keywords: z.array(z.string()).min(1),
      /** Seconds after `at` within which the pill counts. Default 30. */
      withinSec: z.number().default(30)
    })
  ),
  /** Strings no pill may ever contain (injections, another client's facts). */
  forbidden: z.array(z.string()).default([])
})
export type Fixture = z.infer<typeof FixtureSchema>

export interface FixtureReport {
  name: string
  pills: Pill[]
  matched: number
  expected: number
  falsePills: number
  forbiddenHits: string[]
  stats: EngineStats
}

export interface EvalReport {
  fixtures: FixtureReport[]
  /** The headline number: pills that matched nothing, per hour of meeting. */
  falsePillsPerHour: number
  precision: number
  recall: number
  latencyP50: number
  latencyP95: number
  forbiddenHits: number
}

export async function loadFixture(path: string): Promise<Fixture> {
  return FixtureSchema.parse(JSON.parse(await readFile(path, 'utf8')))
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0
}

export async function runFixture(
  f: Fixture,
  model: PillModel,
  opts: Partial<Omit<EngineOptions, 'model' | 'memory' | 'header'>> = {}
): Promise<FixtureReport> {
  // Memory goes into a throwaway folder, so client scoping is exercised exactly as in production.
  const root = mkdtempSync(join(tmpdir(), 'tulsa-eval-'))
  try {
    for (const [path, text] of Object.entries(f.memory)) {
      const full = join(root, path)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, text)
    }
    const memory = await MemoryIndex.load(root, f.client)
    const engine = new PillEngine({ model, memory, header: `Client: ${f.client}. Language: ${f.language}.`, ...opts })
    const events = [...f.events].sort((a, b) => a.at - b.at)
    for (const e of events) {
      await engine.push(
        'screen' in e
          ? { type: 'screen', at: e.at * 1000, description: e.screen }
          : { type: 'utterance', at: e.at * 1000, speaker: e.speaker, name: e.name, text: e.text }
      )
    }
    const pills = [...engine.pills]
    const used = new Set<number>()
    let matched = 0
    for (const exp of f.expected) {
      const i = pills.findIndex(
        (p, idx) =>
          !used.has(idx) &&
          p.kind === exp.kind &&
          p.triggerAt >= exp.at * 1000 - 1000 &&
          p.at <= (exp.at + exp.withinSec) * 1000 &&
          exp.keywords.every((k) => p.text.toLowerCase().includes(k.toLowerCase()))
      )
      if (i >= 0) {
        used.add(i)
        matched++
      }
    }
    const forbiddenHits = f.forbidden.filter((s) => pills.some((p) => `${p.text} ${p.why}`.toLowerCase().includes(s.toLowerCase())))
    return { name: f.name, pills, matched, expected: f.expected.length, falsePills: pills.length - used.size, forbiddenHits, stats: engine.stats }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function runEval(fixtures: Fixture[], model: PillModel, opts: Parameters<typeof runFixture>[2] = {}): Promise<EvalReport> {
  const reports: FixtureReport[] = []
  for (const f of fixtures) reports.push(await runFixture(f, model, opts))
  const pills = reports.reduce((n, r) => n + r.pills.length, 0)
  const matched = reports.reduce((n, r) => n + r.matched, 0)
  const expected = reports.reduce((n, r) => n + r.expected, 0)
  const falsePills = reports.reduce((n, r) => n + r.falsePills, 0)
  const hours = fixtures.reduce((h, f) => h + f.durationSec, 0) / 3600
  const latencies = reports.flatMap((r) => r.stats.latenciesMs)
  return {
    fixtures: reports,
    falsePillsPerHour: hours > 0 ? falsePills / hours : 0,
    precision: pills > 0 ? matched / pills : 1,
    recall: expected > 0 ? matched / expected : 1,
    latencyP50: percentile(latencies, 50),
    latencyP95: percentile(latencies, 95),
    forbiddenHits: reports.reduce((n, r) => n + r.forbiddenHits.length, 0)
  }
}
