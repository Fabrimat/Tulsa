import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { FaceAnalyzer } from '../biometrics/face-analyzer.ts'
import type { SttProvider } from '../stt/provider.ts'

/**
 * Resource limits (F14). Every limit is off (0) by default, so today's behaviour holds until
 * The operator sets values in ~/.config/tulsa/env.
 */

/** At most `max` jobs at once; the rest wait their turn (FIFO). `max` 0 means no limit. */
export class Semaphore {
  readonly max: number
  #running = 0
  readonly #waiting: (() => void)[] = []

  constructor(max: number) {
    this.max = max
  }

  get running(): number {
    return this.#running
  }

  get waiting(): number {
    return this.#waiting.length
  }

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.max <= 0) return job()
    if (this.#running >= this.max) await new Promise<void>((r) => this.#waiting.push(r))
    else this.#running++
    try {
      return await job()
    } finally {
      // Hand the slot straight to the next job, or free it.
      const next = this.#waiting.shift()
      if (next) next()
      else this.#running--
    }
  }
}

/** Bytes under `dir` (files only, symlinks not followed). A missing folder is 0. */
export function dirBytes(dir: string): number {
  let total = 0
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of entries) {
    const p = join(dir, name)
    try {
      const st = lstatSync(p)
      if (st.isDirectory()) total += dirBytes(p)
      else if (st.isFile()) total += st.size
    } catch {
      // Deleted meanwhile: not counted.
    }
  }
  return total
}

export class QuotaExceededError extends Error {
  readonly status = 507
  constructor(message: string) {
    super(message)
    this.name = 'QuotaExceededError'
  }
}

/** Disk quota for meeting media: per meeting and in total. 0 means no limit. */
export class DiskQuota {
  readonly mediaDir: string
  readonly meetingBytes: number
  readonly totalBytes: number

  constructor(opts: { mediaDir: string; meetingBytes?: number; totalBytes?: number }) {
    this.mediaDir = opts.mediaDir
    this.meetingBytes = opts.meetingBytes ?? 0
    this.totalBytes = opts.totalBytes ?? 0
  }

  get enabled(): boolean {
    return this.meetingBytes > 0 || this.totalBytes > 0
  }

  /** Bytes a meeting may still add (Infinity with no quota). Walks the folders only when a quota is set. */
  remaining(meetingId: string): number {
    let left = Infinity
    if (this.meetingBytes > 0) left = Math.min(left, this.meetingBytes - dirBytes(join(this.mediaDir, meetingId)))
    if (this.totalBytes > 0) left = Math.min(left, this.totalBytes - dirBytes(this.mediaDir))
    return left
  }

  /** Throws when the meeting has no room left. */
  check(meetingId: string): void {
    if (this.enabled && this.remaining(meetingId) <= 0) throw new QuotaExceededError('Disk quota for meeting media is used up')
  }
}

/** The same STT provider, with at most `jobs.max` transcriptions at once. */
export function limitStt(stt: SttProvider, jobs: Semaphore): SttProvider {
  if (jobs.max <= 0) return stt
  return { name: stt.name, location: stt.location, transcribe: (auth, input) => jobs.run(() => stt.transcribe(auth, input)) }
}

/** The same face analyzer, with at most `jobs.max` container runs at once. */
export function limitFaceAnalyzer(analyzer: FaceAnalyzer, jobs: Semaphore): FaceAnalyzer {
  if (jobs.max <= 0) return analyzer
  return { model: analyzer.model, analyze: (auth, input) => jobs.run(() => analyzer.analyze(auth, input)) }
}
