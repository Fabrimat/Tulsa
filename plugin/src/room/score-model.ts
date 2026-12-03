export interface Voice {
  id: string
  name: string
  uncertain?: boolean
  excluded?: boolean
}

export interface Turn {
  id: string
  voiceId: string
  seconds: number
  text: string
}

/** In-memory roster and rolling transcript for the synthetic room. */
export class RoomScore {
  readonly voices: Voice[]
  readonly #aliases = new Map<string, string>()
  #recent: Turn[] = []
  #latest = new Map<string, Turn>()
  #active: string[] = []

  constructor(voices: Voice[]) {
    this.voices = voices.map((voice) => ({ ...voice }))
  }

  get recent(): readonly Turn[] {
    return this.#recent
  }

  get active(): readonly string[] {
    return this.#active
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
    for (const turn of accepted) this.#latest.set(turn.voiceId, turn)
    this.#recent = [...this.#recent, ...accepted].slice(-12)
    this.#active = [...new Set(accepted.map((turn) => turn.voiceId))]
  }

  rename(id: string, value: string): boolean {
    const voice = this.#included(id)
    const name = value.trim().slice(0, 80)
    if (!voice || !name) return false
    voice.name = name
    voice.uncertain = false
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
    this.#latest.delete(sourceId)
    return true
  }
}
