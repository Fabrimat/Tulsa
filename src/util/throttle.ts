/**
 * Brute-force throttling for token checks (F16): after `maxFailures` failed attempts from one
 * address within `windowMs`, that address is refused for `blockMs`, right or wrong token.
 * In memory, per process: a restart clears it, which is fine for a tailnet-only service.
 */
export class AuthThrottle {
  readonly #o: { maxFailures: number; windowMs: number; blockMs: number; now: () => number }
  readonly #failures = new Map<string, number[]>()
  readonly #blockedUntil = new Map<string, number>()

  constructor(opts: Partial<{ maxFailures: number; windowMs: number; blockMs: number; now: () => number }> = {}) {
    this.#o = { maxFailures: 20, windowMs: 10 * 60_000, blockMs: 15 * 60_000, now: Date.now, ...opts }
  }

  /** True while the address is blocked. */
  blocked(address: string): boolean {
    const until = this.#blockedUntil.get(address)
    if (until === undefined) return false
    if (this.#o.now() < until) return true
    this.#blockedUntil.delete(address)
    return false
  }

  failure(address: string): void {
    const now = this.#o.now()
    const recent = (this.#failures.get(address) ?? []).filter((t) => now - t < this.#o.windowMs)
    recent.push(now)
    if (recent.length >= this.#o.maxFailures) {
      this.#blockedUntil.set(address, now + this.#o.blockMs)
      this.#failures.delete(address)
    } else this.#failures.set(address, recent)
    // Bounded memory: forget the oldest addresses past a cap.
    const oldest = this.#failures.keys().next().value
    if (this.#failures.size > 10_000 && oldest !== undefined) this.#failures.delete(oldest)
  }

  success(address: string): void {
    this.#failures.delete(address)
  }
}
