// Room state: applies server messages and derives the tile order, shares and speaking state.
import type { LivePill, LiveRoomVoice, LiveServerMessage } from './messages.ts'

export type SortKey = 'detection' | 'talk' | 'recent'
export const SORT_KEYS: readonly SortKey[] = ['detection', 'talk', 'recent']
export const SORT_LABELS: Record<SortKey, string> = {
  detection: 'Detection order',
  talk: 'Talk time',
  recent: 'Most recent'
}

export interface Utterance { at: number; speaker: string; name?: string; text: string }

const MAX_UTTERANCES = 200
const MAX_PILLS = 50
/** How long after the last roster change a voice still counts as speaking now. */
export const SPEAKING_WINDOW_MS = 8000

export class RoomModel {
  voices: LiveRoomVoice[] = []
  utterances: Utterance[] = []
  pills: LivePill[] = []
  names: Record<string, string> = {}
  onCamera: string[] = []
  status = ''
  error = ''
  ended = false
  /** Per-voice recency rank: bigger = spoke later. Client-side, from roster changes. */
  readonly #spoke = new Map<string, number>()
  #seq = 0
  #changedAt = -Infinity
  readonly #windowMs: number

  /** `windowMs: Infinity` keeps the latest voice highlighted (previews and fixtures). */
  constructor(windowMs: number = SPEAKING_WINDOW_MS) {
    this.#windowMs = windowMs
  }

  /** Returns true when something displayed may have changed. */
  apply(message: LiveServerMessage, now: number = Date.now()): boolean {
    switch (message.type) {
      case 'room-state':
        this.names = { ...message.names }
        this.onCamera = [...message.onCamera]
        this.ended = false
        return true
      case 'room-roster':
        this.#replaceRoster(message.voices, now)
        return true
      case 'utterance':
        this.utterances = [...this.utterances, {
          at: message.at, speaker: message.speaker, text: message.text,
          ...(message.name ? { name: message.name } : {})
        }].slice(-MAX_UTTERANCES)
        return true
      case 'pill':
        this.pills = [...this.pills.filter((p) => p.id !== message.pill.id), message.pill].slice(-MAX_PILLS)
        return true
      case 'names':
        this.names = { ...message.names }
        this.onCamera = [...message.onCamera]
        return true
      case 'pills-paused':
        this.pills = []
        this.utterances = []
        this.names = {}
        this.onCamera = []
        return true
      case 'status':
        this.status = message.message
        return true
      case 'error':
        this.error = message.message
        return true
      case 'ended':
      case 'room-ended':
        this.ended = true
        return true
      case 'ready':
        return false
    }
  }

  /** Each snapshot is complete: whatever it leaves out (policy change, exclusion) disappears. */
  #replaceRoster(next: LiveRoomVoice[], now: number): void {
    const before = new Map(this.voices.map((v) => [v.label, v]))
    for (const v of next) {
      const prev = before.get(v.label)
      if (v.state !== 'matched' || !v.latest) continue
      const moved = !prev || prev.state !== 'matched' || !prev.latest || (v.turns ?? 0) > (prev.turns ?? 0)
      if (moved) {
        this.#spoke.set(v.label, ++this.#seq)
        this.#changedAt = now
      }
    }
    const labels = new Set(next.map((v) => v.label))
    for (const label of this.#spoke.keys()) if (!labels.has(label)) this.#spoke.delete(label)
    for (const v of next) if (v.state !== 'matched') this.#spoke.delete(v.label)
    this.voices = next
  }

  /** Is this voice the one speaking now (latest matched turn, and recent enough)? */
  speaking(voice: LiveRoomVoice, now: number = Date.now()): boolean {
    return voice.state === 'matched' && voice.latest && now - this.#changedAt <= this.#windowMs
  }

  /** Time of the last roster change that could end the speaking state, or undefined. */
  speakingUntil(): number | undefined {
    return Number.isFinite(this.#windowMs) && Number.isFinite(this.#changedAt) ? this.#changedAt + this.#windowMs : undefined
  }

  recency(label: string): number {
    return this.#spoke.get(label) ?? 0
  }

  sorted(key: SortKey): LiveRoomVoice[] {
    return sortVoices(this.voices, key, (label) => this.recency(label))
  }
}

/** Percent 0 to 100 from a server share of 0 to 1. */
export function sharePercent(share: number | undefined): number {
  if (share === undefined || !Number.isFinite(share)) return 0
  return Math.max(0, Math.min(100, Math.round(share * 100)))
}

/**
 * Stable ordering, always ending with detection order (the roster's own order) as tie-break.
 * Excluded and unverified voices carry no talk time, so they sort after matched ones.
 */
export function sortVoices(
  voices: readonly LiveRoomVoice[],
  key: SortKey,
  recency: (label: string) => number = () => 0
): LiveRoomVoice[] {
  const indexed = voices.map((voice, index) => ({ voice, index }))
  const value = (v: LiveRoomVoice): number => {
    if (key === 'talk') return v.state === 'matched' ? (v.share ?? 0) : -1
    if (key === 'recent') return v.state === 'matched' ? recency(v.label) : -1
    return 0
  }
  if (key !== 'detection') indexed.sort((a, b) => value(b.voice) - value(a.voice) || a.index - b.index)
  return indexed.map((x) => x.voice)
}

/** Stable glyph index from the label ("Voice 4" gives 3) so a voice keeps its mark. */
export function glyphIndex(label: string): number {
  const digits = /(\d+)\s*$/.exec(label)
  if (digits?.[1]) return Math.max(0, Number(digits[1]) - 1)
  let hash = 0
  for (const ch of label) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash % 24
}
