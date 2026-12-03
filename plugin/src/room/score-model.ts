export interface Voice {
  id: string
  name: string
  confidence?: number
  manualName?: boolean
  uncertain?: boolean
  excluded?: boolean
}

export interface Turn {
  id: string
  voiceId: string
  seconds: number
  duration?: number
  topic?: string
  action?: string
  text: string
}

interface VoicePart {
  seconds: number
  turns: number
  overlaps: number
  topics: Set<string>
  actions: Set<string>
}

function emptyPart(): VoicePart {
  return { seconds: 0, turns: 0, overlaps: 0, topics: new Set(), actions: new Set() }
}

/** In-memory roster and rolling transcript for the synthetic room. */
export class RoomScore {
  readonly voices: Voice[]
  readonly #aliases = new Map<string, string>()
  readonly #overlapGroups = new Map<string, number>()
  readonly #anonymous = new Map<string, string>()
  #parts = new Map<string, VoicePart>()
  #recent: Turn[] = []
  #latest = new Map<string, Turn>()
  #active: string[] = []

  constructor(voices: Voice[]) {
    this.voices = voices.map((voice, index) => {
      this.#anonymous.set(voice.id, `Voice ${index + 1}`)
      return { ...voice }
    })
  }

  get recent(): readonly Turn[] {
    return this.#recent
  }

  get active(): readonly string[] {
    return this.#active
  }

  part(id: string): Readonly<VoicePart> | undefined {
    return this.#parts.get(id)
  }

  latest(id: string): Turn | undefined {
    return this.#latest.get(id)
  }

  #included(id: string): Voice | undefined {
    return this.voices.find((voice) => voice.id === id && !voice.excluded)
  }

  #resolve(id: string): string {
    return this.#aliases.get(id) ?? id
  }

  receive(turns: Turn[]): void {
    const accepted = turns
      .map((turn) => ({ ...turn, voiceId: this.#resolve(turn.voiceId) }))
      .filter((turn) => this.#included(turn.voiceId))
    if (turns.length && !accepted.length) return
    const overlapping = new Set(accepted.map(turn => turn.voiceId)).size > 1
    if (overlapping) {
      const group = JSON.stringify(accepted.map(turn => turn.voiceId).sort())
      this.#overlapGroups.set(group, (this.#overlapGroups.get(group) ?? 0) + 1)
    }
    for (const turn of accepted) {
      this.#latest.set(turn.voiceId, turn)
      const part = this.#parts.get(turn.voiceId) ?? emptyPart()
      part.seconds += turn.duration ?? 0
      part.turns++
      if (overlapping) part.overlaps++
      if (turn.topic) part.topics.add(turn.topic)
      if (turn.action) part.actions.add(turn.action)
      this.#parts.set(turn.voiceId, part)
    }
    this.#recent = [...this.#recent, ...accepted].slice(-12)
    this.#active = [...new Set(accepted.map((turn) => turn.voiceId))]
  }

  // Corrections can make an apparent overlap a single voice or a private turn.
  #rebuildOverlaps(): void {
    for (const part of this.#parts.values()) part.overlaps = 0
    const groups = [...this.#overlapGroups]
    this.#overlapGroups.clear()
    for (const [encoded, count] of groups) {
      const ids: string[] = JSON.parse(encoded)
      const visible = ids.map(id => this.#resolve(id)).filter(id => this.#included(id))
      if (new Set(visible).size < 2) continue
      const group = JSON.stringify(visible.sort())
      this.#overlapGroups.set(group, (this.#overlapGroups.get(group) ?? 0) + count)
      for (const id of visible) {
        const part = this.#parts.get(id)
        if (part) part.overlaps += count
      }
    }
  }

  exclude(id: string): void {
    const voice = this.#included(id)
    if (!voice) return
    voice.excluded = true
    voice.name = this.#anonymous.get(id) ?? 'Excluded voice'
    delete voice.confidence
    delete voice.manualName
    delete voice.uncertain
    this.#recent = this.#recent.filter(turn => turn.voiceId !== id)
    this.#active = this.#active.filter(active => active !== id)
    this.#parts.delete(id)
    this.#rebuildOverlaps()
    this.#latest.delete(id)
  }

  rename(id: string, value: string): boolean {
    const voice = this.#included(id)
    const name = value.trim().slice(0, 80)
    if (!voice || !name) return false
    voice.name = name
    voice.uncertain = false
    voice.manualName = true
    delete voice.confidence
    return true
  }

  merge(sourceId: string, targetId: string): boolean {
    const source = this.#included(sourceId)
    const target = this.#included(targetId)
    if (!source || !target || source === target) return false

    this.voices.splice(this.voices.indexOf(source), 1)
    for (const [id, destination] of this.#aliases) {
      if (destination === sourceId) this.#aliases.set(id, targetId)
    }
    this.#aliases.set(sourceId, targetId)
    const redirect = (turn: Turn): Turn => ({ ...turn, voiceId: this.#resolve(turn.voiceId) })
    this.#recent = this.#recent.map(redirect)
    this.#active = [...new Set(this.#active.map((id) => this.#resolve(id)))]
    const sourceTurn = this.#latest.get(sourceId)
    const targetTurn = this.#latest.get(targetId)
    if (sourceTurn && (!targetTurn || sourceTurn.seconds >= targetTurn.seconds)) {
      this.#latest.set(targetId, redirect(sourceTurn))
    }
    const part = this.#parts.get(sourceId)
    if (part) {
      const into = this.#parts.get(targetId) ?? emptyPart()
      into.seconds += part.seconds
      into.turns += part.turns
      into.overlaps += part.overlaps
      for (const topic of part.topics) into.topics.add(topic)
      for (const action of part.actions) into.actions.add(action)
      this.#parts.set(targetId, into)
      this.#parts.delete(sourceId)
    }
    this.#rebuildOverlaps()
    this.#latest.delete(sourceId)
    return true
  }
}
