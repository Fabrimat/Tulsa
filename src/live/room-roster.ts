import { participation } from '../report/participation.ts'
import type { LiveUtterance } from './streaming-stt.ts'

export type RoomVoice =
  | { label: string; state: 'unverified' | 'excluded' }
  | {
    label: string
    state: 'matched'
    name: string
    alias?: string
    matchScore: number
    latest: boolean
    mergeTargets?: string[]
    turns: number
    share: number
    overlappingStarts: number
    excerpt?: string
  }

export interface RoomMatch {
  personId: string
  name: string
  score: number
}

export class RoomRoster {
  readonly #speakers = new Map<string, string>()
  readonly #turns: LiveUtterance[] = []
  readonly #names = new Map<string, string>()
  readonly #merged = new Map<string, string>()
  readonly #uncertain = new Set<string>()
  #unattributed = false

  receive(turn: LiveUtterance): boolean {
    if (!this.#speakers.has(turn.speaker) && this.#speakers.size < 64) {
      this.#speakers.set(turn.speaker, `Voice ${this.#speakers.size + 1}`)
    }
    if (!this.#speakers.has(turn.speaker) || !turn.speakerAttributed ||
      !Number.isFinite(turn.start) || !Number.isFinite(turn.end) || turn.start < 0 || turn.end <= turn.start) {
      this.#unattributed = true
      if (this.#speakers.has(turn.speaker)) this.#uncertain.add(turn.speaker)
      return false
    }
    this.#turns.push(turn)
    return true
  }

  canIdentify(speaker: string): boolean {
    return this.#speakers.has(speaker) && !this.#uncertain.has(speaker)
  }

  #speaker(label: string): string | undefined {
    return [...this.#speakers].find(([, value]) => value === label)?.[0]
  }

  rename(label: string, name: string, current: ReadonlyMap<string, RoomMatch>): boolean {
    const speaker = this.#speaker(label)
    if (!speaker || this.#merged.has(speaker) || !current.has(speaker)) return false
    this.#names.set(speaker, name)
    return true
  }

  merge(from: string, into: string, current: ReadonlyMap<string, RoomMatch>): boolean {
    const source = this.#speaker(from)
    const target = this.#speaker(into)
    if (!source || !target || source === target || this.#merged.has(source) || this.#merged.has(target)) return false
    const identity = current.get(source)?.personId
    if (!identity || current.get(target)?.personId !== identity) return false
    for (const [member, group] of this.#merged) {
      if (group === source) this.#merged.set(member, target)
    }
    this.#merged.set(source, target)
    this.#names.delete(source)
    return true
  }

  snapshot(matches: ReadonlyMap<string, RoomMatch>, prior: ReadonlyMap<string, RoomMatch>, excluded: ReadonlySet<string>, allowExcerpts: boolean): RoomVoice[] {
    // Drop corrections if either endpoint has lost attribution or authorization.
    for (const speaker of this.#names.keys()) if (!matches.has(speaker)) this.#names.delete(speaker)
    for (const [speaker, target] of this.#merged) {
      const person = matches.get(speaker)?.personId
      if (!person || person !== matches.get(target)?.personId) this.#merged.delete(speaker)
    }
    const group = (speaker: string) => this.#merged.get(speaker) ?? speaker
    const matchedTurns = this.#turns.filter((turn) => matches.has(turn.speaker))
    const shownTurns = matchedTurns
      .map((turn) => ({ ...turn, speaker: group(turn.speaker) }))
    const stats = new Map(participation({ segments: shownTurns, speakerNames: {} }).speakers.map((voice) => [voice.speaker, voice]))
    const excerptsAllowed = allowExcerpts && !this.#unattributed &&
      [...this.#speakers.keys()].every((speaker) => matches.has(speaker))
    const latestBySpeaker = new Map<string, LiveUtterance>()
    for (const turn of matchedTurns) {
      const speaker = group(turn.speaker)
      if ((latestBySpeaker.get(speaker)?.end ?? -Infinity) <= turn.end) latestBySpeaker.set(speaker, turn)
    }
    const latest = [...latestBySpeaker.values()].reduce<LiveUtterance | undefined>(
      (last, turn) => !last || turn.end >= last.end ? turn : last, undefined
    )
    const voices: RoomVoice[] = []
    for (const [speaker, label] of this.#speakers) {
      if (this.#merged.has(speaker)) continue
      const old = prior.get(speaker)
      const match = matches.get(speaker)
      const totals = stats.get(speaker)
      if (!match || !totals) {
        voices.push({ label, state: old && excluded.has(old.personId) ? 'excluded' : 'unverified' })
        continue
      }
      const targets = [...this.#speakers]
        .filter(([other]) => other !== speaker && !this.#merged.has(other) && matches.get(other)?.personId === match.personId)
        .map(([, value]) => value)
      const recent = latestBySpeaker.get(speaker)
      // Display grouping must not erase the provider's evidence of overlapping voices.
      const excerpt = excerptsAllowed && recent &&
        !this.#turns.some((turn) => turn.speaker !== recent.speaker && turn.start < recent.end && turn.end > recent.start)
        ? recent.text.trim().slice(0, 360) : undefined
      const alias = this.#names.get(speaker)
      voices.push({
        label, state: 'matched', name: match.name, matchScore: match.score,
        latest: latest !== undefined && group(latest.speaker) === speaker, turns: totals.turns, share: totals.share,
        overlappingStarts: totals.interruptions,
        ...(alias ? { alias } : {}),
        ...(targets.length ? { mergeTargets: targets } : {}),
        ...(excerpt ? { excerpt } : {})
      })
    }
    return voices
  }
}
