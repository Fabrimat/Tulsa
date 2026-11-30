/** Mode B types: what the live session feeds the pill engine and what comes out. */

export type PillKind = 'decision' | 'action' | 'open-question' | 'memory' | 'screen' | 'conflict'

/** Something that happened in the meeting, at `at` milliseconds from the session start. */
export type LiveEvent =
  | { type: 'utterance'; at: number; speaker: string; name?: string; text: string }
  | { type: 'screen'; at: number; description: string }

export interface Pill {
  id: string
  kind: PillKind
  /** One short line, at most 120 characters. Untrusted: render as plain text. */
  text: string
  /** Why this pill: one sentence. */
  why: string
  /** Where it comes from: "transcript 12:03", "note meetings/acme/…", "screen 14:20". */
  sources: string[]
  /** When it could be shown (ms from session start). */
  at: number
  /** The event that triggered it. */
  triggerAt: number
  latencyMs: number
}

export type DropReason = 'late' | 'rate-limited' | 'duplicate' | 'muted' | 'model-declined' | 'model-error'

export interface EngineStats {
  events: number
  candidates: number
  modelCalls: number
  coalesced: number
  pills: number
  dropped: Record<DropReason, number>
  latenciesMs: number[]
  /** Times the context was cut back (long meetings). */
  checkpoints: number
  /** Largest meeting context sent, in characters (prompt size driver). */
  maxContextChars: number
}
