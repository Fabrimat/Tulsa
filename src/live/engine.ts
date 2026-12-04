import { newId } from '../util/ids.ts'
import type { MemoryIndex } from './memory-index.ts'
import type { PillModel } from './pill-model.ts'
import { signals } from './prefilter.ts'
import type { EngineStats, LiveEvent, Pill, PillKind } from './types.ts'

export interface EngineOptions {
  model: PillModel
  memory: MemoryIndex
  /** Stable session header for the model: client, project, participants. */
  header: string
  /** A pill later than this after its trigger is dropped, never shown late. Default 5000 ms. */
  budgetMs?: number
  /**
   * At most one pill per this interval. Default 90 s: on the bench, 3 minutes dropped an open
   * question 2 minutes after a decision (recall 83%), 90 s kept it with no false pills
   * (docs/PILL-TUNING.md, 2026-12-02).
   */
  minIntervalMs?: number
  /** At most this many pills per hour. Default 8. */
  maxPerHour?: number
  /** Pills too similar to one shown within this window are dropped. Default 15 minutes. */
  dedupeWindowMs?: number
  /**
   * Context checkpoint: past this many lines, the oldest part is replaced by one line and a new
   * cached prefix starts (rare, so caching still pays). Default 800 lines, keeping the last 300.
   */
  maxContextLines?: number
  /** Re-check live authorization immediately before each dispatch, including coalesced triggers. */
  canDispatch?: () => boolean
  onPill?: (pill: Pill) => void
}

function clock(ms: number): string {
  const s = Math.floor(ms / 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`
}

function words(s: string): Set<string> {
  return new Set(s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
}

function similar(a: string, b: string): boolean {
  const x = words(a)
  const y = words(b)
  if (x.size === 0 || y.size === 0) return false
  let inter = 0
  for (const w of x) if (y.has(w)) inter++
  return inter / (x.size + y.size - inter) >= 0.5
}

const KINDS: readonly PillKind[] = ['decision', 'action', 'open-question', 'memory', 'screen', 'conflict']

/**
 * Turns live events into a few timely pills. Precision over recall:
 * - a cheap local pre-filter decides whether a model call is worth it at all;
 * - one call in flight; triggers that arrive meanwhile are coalesced into the next call;
 * - a pill that would land after `budgetMs` from its trigger is dropped, never shown late;
 * - rate limits, duplicate suppression and per-kind muting after a dismissal.
 * Time is in ms from session start and comes from the events, so the same code runs live and
 * in the offline harness (where model latency is simulated).
 */
export class PillEngine {
  readonly #o: Required<Omit<EngineOptions, 'onPill' | 'canDispatch'>> & Pick<EngineOptions, 'onPill' | 'canDispatch'>
  #context: string[] = []
  readonly #shown: Pill[] = []
  readonly #muted = new Map<PillKind, number>()
  #busyUntil = 0
  #inFlight = false
  #pending: LiveEvent | null = null
  #lock: Promise<void> = Promise.resolve()
  #stopped = false
  #activeCall?: AbortController
  readonly stats: EngineStats = {
    events: 0,
    candidates: 0,
    modelCalls: 0,
    coalesced: 0,
    pills: 0,
    dropped: { late: 0, 'rate-limited': 0, duplicate: 0, muted: 0, 'model-declined': 0, 'model-error': 0 },
    latenciesMs: [],
    checkpoints: 0,
    maxContextChars: 0
  }

  constructor(opts: EngineOptions) {
    this.#o = { budgetMs: 5000, minIntervalMs: 90_000, maxPerHour: 8, dedupeWindowMs: 15 * 60_000, maxContextLines: 800, ...opts }
  }

  get pills(): readonly Pill[] {
    return this.#shown
  }

  stop(): void {
    this.#stopped = true
    this.#activeCall?.abort()
    this.#pending = null
    this.#context = []
    this.#shown.length = 0
  }

  /** The user dismissed a pill: mute its kind for a while. */
  dismiss(pillId: string, at: number, muteMs = 10 * 60_000): void {
    const p = this.#shown.find((x) => x.id === pillId)
    if (p) this.#muted.set(p.kind, at + muteMs)
  }

  #line(e: LiveEvent): string {
    return e.type === 'screen' ? `[${clock(e.at)}] SCREEN: ${e.description}` : `[${clock(e.at)}] ${e.name ?? e.speaker}: ${e.text}`
  }

  /** Feeds one event. Resolves when any work it caused is finished (or coalesced). */
  async push(e: LiveEvent): Promise<Pill[]> {
    if (this.#stopped) return []
    this.stats.events++
    // Append-only context: lines are only ever added at the end (prompt cache friendly)...
    this.#context.push(this.#line(e))
    // ...except at a rare checkpoint that bounds prompt size in long meetings.
    if (this.#context.length > this.#o.maxContextLines) {
      const keep = Math.min(300, Math.floor(this.#o.maxContextLines / 2))
      const dropped = this.#context.length - keep
      const shown = this.#shown.map((p) => p.text).join(' | ') || 'none'
      this.#context = [`[${dropped} earlier lines omitted. Pills shown so far: ${shown}]`, ...this.#context.slice(-keep)]
      this.stats.checkpoints++
    }
    this.stats.maxContextChars = Math.max(this.stats.maxContextChars, this.#context.reduce((n, l) => n + l.length + 1, 0))
    const sig = signals(e, this.#o.memory.terms)
    if (sig.length === 0) return []
    this.stats.candidates++
    // Do not even call the model when the rate limit would drop the pill anyway.
    if (this.#rateLimited(e.at)) {
      this.stats.dropped['rate-limited']++
      return []
    }
    if (this.#inFlight || this.#busyUntil > e.at) {
      // A call is in flight: keep only the newest trigger for the next call.
      if (this.#pending) this.stats.coalesced++
      this.#pending = e
      return []
    }
    const out: Pill[] = []
    this.#inFlight = true
    const run = this.#lock.then(async () => {
      let next: LiveEvent | null = e
      while (next) {
        const startAt = Math.max(next.at, this.#busyUntil)
        const pill = await this.#call(next, startAt)
        if (pill) out.push(pill)
        next = this.#pending
        this.#pending = null
        if (next && next.at + this.#o.budgetMs <= this.#busyUntil) {
          // It waited behind the previous call past its own deadline.
          this.stats.dropped.late++
          next = null
        }
      }
    })
    this.#lock = run.catch(() => undefined)
    try {
      await run
    } finally {
      this.#inFlight = false
    }
    return out
  }

  #rateLimited(at: number): boolean {
    const last = this.#shown.at(-1)
    if (last && at - last.at < this.#o.minIntervalMs) return true
    const hour = this.#shown.filter((p) => at - p.at < 3_600_000).length
    return hour >= this.#o.maxPerHour
  }

  async #call(trigger: LiveEvent, startAt: number): Promise<Pill | null> {
    if (this.#stopped) return null
    const deadline = trigger.at + this.#o.budgetMs
    const remaining = deadline - startAt
    if (remaining <= 0) {
      this.stats.dropped.late++
      return null
    }
    const sig = signals(trigger, this.#o.memory.terms)
    const memory = this.#o.memory.search(trigger.type === 'screen' ? trigger.description : trigger.text)
    if (this.#o.canDispatch && !this.#o.canDispatch()) return null
    const ctrl = new AbortController()
    this.#activeCall = ctrl
    const timer = setTimeout(() => ctrl.abort(), remaining)
    this.stats.modelCalls++
    let result
    try {
      result = await this.#o.model.decide(
        {
          header: this.#o.header,
          context: this.#context,
          trigger: this.#line(trigger),
          signals: sig,
          memory,
          shown: this.#shown.map((p) => p.text)
        },
        ctrl.signal,
        this.#o.canDispatch
      )
    } catch (err) {
      // A spending cap is not a model error: stop the run (the harness reports the spend).
      if ((err as Error).name === 'BudgetExceededError') throw err
      this.#busyUntil = Math.max(this.#busyUntil, deadline)
      this.stats.dropped[ctrl.signal.aborted ? 'late' : 'model-error']++
      return null
    } finally {
      clearTimeout(timer)
      this.#activeCall = undefined
    }
    if (this.#stopped) return null
    const doneAt = startAt + result.latencyMs
    this.#busyUntil = doneAt
    const d = result.decision
    if (!d.show || !d.text || !d.kind || !KINDS.includes(d.kind)) {
      this.stats.dropped['model-declined']++
      return null
    }
    if (doneAt > deadline) {
      this.stats.dropped.late++
      return null
    }
    if ((this.#muted.get(d.kind) ?? -1) > doneAt) {
      this.stats.dropped.muted++
      return null
    }
    if (this.#rateLimited(doneAt)) {
      this.stats.dropped['rate-limited']++
      return null
    }
    const text = d.text
    if (this.#shown.some((p) => doneAt - p.at < this.#o.dedupeWindowMs && similar(p.text, text))) {
      this.stats.dropped.duplicate++
      return null
    }
    const pill: Pill = {
      id: newId(),
      kind: d.kind,
      text: d.text.replace(/\s+/g, ' ').trim().slice(0, 120),
      why: (d.why ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
      sources: (d.sources ?? []).slice(0, 5).map((s) => s.slice(0, 200)),
      at: doneAt,
      triggerAt: trigger.at,
      latencyMs: doneAt - trigger.at
    }
    this.#shown.push(pill)
    this.stats.pills++
    this.stats.latenciesMs.push(pill.latencyMs)
    this.#o.onPill?.(pill)
    return pill
  }
}
