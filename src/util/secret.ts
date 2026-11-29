import { inspect } from 'node:util'

/**
 * Wraps a secret so it cannot end up in logs, JSON or error messages by accident.
 * Read it only at the call site that needs it, with `reveal()`.
 */
export class Secret {
  readonly #value: string
  constructor(value: string) {
    this.#value = value
  }
  reveal(): string {
    return this.#value
  }
  toString(): string {
    return '[redacted]'
  }
  toJSON(): string {
    return '[redacted]'
  }
  [inspect.custom](): string {
    return 'Secret([redacted])'
  }
}
