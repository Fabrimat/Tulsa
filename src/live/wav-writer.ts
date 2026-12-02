import { open, stat, type FileHandle } from 'node:fs/promises'

/**
 * Writes a 16-bit PCM WAV as audio arrives; the header sizes are fixed up on close, so the file
 * is a normal WAV for Mode A afterwards (report, voice enrollment).
 */
export class WavWriter {
  #fh: FileHandle | null = null
  #bytes = 0
  #queue: Promise<unknown> = Promise.resolve()
  /** First write error (disk full, I/O): further writes are skipped, close() still finalizes. */
  error: Error | null = null

  readonly path: string
  readonly sampleRate: number
  readonly channels: number

  constructor(path: string, sampleRate: number, channels: number) {
    this.path = path
    this.sampleRate = sampleRate
    this.channels = channels
  }

  /** Seconds of audio already in the file when it was opened (0 for a new file). */
  existingSeconds = 0

  /**
   * Opens for writing. An existing file (a live session that reconnects) is continued, not
   * replaced: new audio is appended after what is there.
   */
  async open(): Promise<void> {
    const existing = await stat(this.path).catch(() => null)
    if (existing && existing.size >= 44) {
      this.#fh = await open(this.path, 'r+')
      this.#bytes = existing.size - 44
      this.existingSeconds = this.#bytes / (this.sampleRate * this.channels * 2)
      return
    }
    this.#fh = await open(this.path, 'w', 0o600)
    await this.#fh.write(this.#header(0), 0, 44, 0)
  }

  get bytes(): number {
    return this.#bytes
  }

  write(pcm: Buffer): void {
    const fh = this.#fh
    if (!fh) return
    if (this.error) return
    const at = 44 + this.#bytes
    this.#bytes += pcm.length
    // Never leave a rejected promise unhandled: a write error is recorded, not thrown.
    this.#queue = this.#queue.then(() =>
      fh.write(pcm, 0, pcm.length, at).catch((err: unknown) => {
        this.error ??= err as Error
      })
    )
  }

  async close(): Promise<void> {
    const fh = this.#fh
    if (!fh) return
    this.#fh = null
    try {
      await this.#queue
      // The header always gets the final size of what was really queued.
      await fh.write(this.#header(this.#bytes), 0, 44, 0)
    } finally {
      await fh.close()
    }
    if (this.error) throw this.error
  }

  #header(dataBytes: number): Buffer {
    const h = Buffer.alloc(44)
    h.write('RIFF', 0, 'ascii')
    h.writeUInt32LE(36 + dataBytes, 4)
    h.write('WAVE', 8, 'ascii')
    h.write('fmt ', 12, 'ascii')
    h.writeUInt32LE(16, 16)
    h.writeUInt16LE(1, 20)
    h.writeUInt16LE(this.channels, 22)
    h.writeUInt32LE(this.sampleRate, 24)
    h.writeUInt32LE(this.sampleRate * this.channels * 2, 28)
    h.writeUInt16LE(this.channels * 2, 32)
    h.writeUInt16LE(16, 34)
    h.write('data', 36, 'ascii')
    h.writeUInt32LE(dataBytes, 40)
    return h
  }
}
