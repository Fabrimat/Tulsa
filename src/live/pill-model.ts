import type { MemoryHit } from './memory-index.ts'
import type { Signal } from './prefilter.ts'
import type { PillKind } from './types.ts'
import type { ProcessingLocation } from '../domain/types.ts'

export interface PillRequest {
  /** Stable for the whole session: client, project, participants. */
  header: string
  /** The meeting so far, append-only lines ("[mm:ss] Name: text", "[mm:ss] SCREEN: ..."). */
  context: readonly string[]
  /** The line(s) that triggered this call. */
  trigger: string
  signals: Signal[]
  memory: MemoryHit[]
  /** Pills already shown, so the model does not repeat them. */
  shown: readonly string[]
}

export interface PillDecision {
  show: boolean
  kind?: PillKind
  text?: string
  why?: string
  sources?: string[]
}

export interface PillModelResult {
  decision: PillDecision
  /** How long the call took (measured, or simulated by fakes). */
  latencyMs: number
}

/** Decides whether something deserves a pill. Read-only: no tools, nothing written anywhere. */
export interface PillModel {
  readonly name: string
  /** Where meeting text goes when this model runs (ledger and authorize()). */
  readonly location: ProcessingLocation
  /** Adapters with async preparation re-check canDispatch at the actual outbound call. */
  decide(req: PillRequest, signal: AbortSignal, canDispatch?: () => boolean): Promise<PillModelResult>
}

/**
 * Deterministic rules standing in for the model in tests and CI. It proves the plumbing
 * (deadlines, rate limits, scoping), not pill quality: tuning needs a real model.
 */
export class FakePillModel implements PillModel {
  readonly name = 'fake-pills@1'
  readonly location = 'local' as const
  readonly #latencyMs: number
  calls = 0

  constructor(opts: { latencyMs?: number } = {}) {
    this.#latencyMs = opts.latencyMs ?? 1500
  }

  async decide(req: PillRequest, signal: AbortSignal): Promise<PillModelResult> {
    this.calls++
    if (signal.aborted) throw new Error('aborted')
    const t = req.trigger
    const said = t.replace(/^\[[^\]]+\]\s*/, '')
    const decide = (kind: PillKind, text: string, why: string, sources: string[]): PillModelResult => ({
      decision: { show: true, kind, text: text.slice(0, 120), why, sources },
      latencyMs: this.#latencyMs
    })
    const stamp = /^\[([^\]]+)\]/.exec(t)?.[1] ?? ''
    if (req.memory.length > 0 && req.signals.includes('memory-term')) {
      const m = req.memory[0]
      if (m) return decide('memory', `From an earlier meeting: ${m.snippet}`, 'Mentioned now, and in an earlier note of this client.', [m.path, `transcript ${stamp}`])
    }
    if (req.signals.includes('decision')) return decide('decision', `Decision: ${said}`, 'Sounds like a decision.', [`transcript ${stamp}`])
    if (req.signals.includes('commitment')) return decide('action', `Action: ${said}`, 'Someone committed to something.', [`transcript ${stamp}`])
    return { decision: { show: false }, latencyMs: this.#latencyMs }
  }
}
