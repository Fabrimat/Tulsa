// Pure PCM helpers for browser capture: resample to 16 kHz, convert to s16le, build /live frames.
// No DOM or Web Audio imports so they run (and are tested) in plain Node.

export const LIVE_SAMPLE_RATE = 16000
export const FRAME_AUDIO = 0x01
/** One frame is 100 ms of audio. */
export const FRAME_SAMPLES = LIVE_SAMPLE_RATE / 10
/** Interleaved stereo s16le: mono in channel 0, zeros in channel 1. */
export const FRAME_PAYLOAD_BYTES = FRAME_SAMPLES * 2 * 2
export const FRAME_BYTES = 1 + FRAME_PAYLOAD_BYTES
export const PCM_WORKLET_NAME = 'tulsa-pcm'

/**
 * Streaming sample-rate converter. Each output sample is the area-weighted average of the input
 * span it covers, so down-sampling (48 kHz or 44.1 kHz to 16 kHz) is low-passed instead of
 * aliased. Chunk boundaries never change the result.
 */
export class Resampler {
  readonly ratio: number
  #pending = new Float32Array(0)
  /** Input samples already dropped from `#pending`, and output samples produced so far. */
  #base = 0
  #produced = 0

  constructor(inRate: number, outRate: number = LIVE_SAMPLE_RATE) {
    if (!Number.isFinite(inRate) || inRate <= 0 || !Number.isFinite(outRate) || outRate <= 0) {
      throw new RangeError('sample rates must be positive')
    }
    this.ratio = inRate / outRate
  }

  process(input: Float32Array): Float32Array {
    if (this.ratio === 1) return input.slice()
    const buf = new Float32Array(this.#pending.length + input.length)
    buf.set(this.#pending)
    buf.set(input, this.#pending.length)
    const out: number[] = []
    // Positions are computed from the output index, so rounding never depends on chunk sizes.
    for (;;) {
      const lo = this.#produced * this.ratio - this.#base
      const hi = (this.#produced + 1) * this.ratio - this.#base
      if (hi > buf.length) break
      let sum = 0
      for (let i = Math.floor(lo); i < hi; i++) sum += (buf[i] ?? 0) * (Math.min(hi, i + 1) - Math.max(lo, i))
      out.push(sum / this.ratio)
      this.#produced++
    }
    const used = Math.max(0, Math.floor(this.#produced * this.ratio - this.#base))
    this.#pending = buf.slice(used)
    this.#base += used
    return Float32Array.from(out)
  }
}

/** Float [-1, 1] to signed 16-bit, clamped. */
export function floatToS16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length)
  for (let i = 0; i < input.length; i++) {
    const v = input[i] ?? 0
    const x = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0
    out[i] = Math.round(x < 0 ? x * 0x8000 : x * 0x7fff)
  }
  return out
}

/** Collects mono s16 samples and emits complete 100 ms /live audio frames (prefix byte + stereo). */
export class FrameBuilder {
  #samples = new Int16Array(FRAME_SAMPLES)
  #filled = 0

  push(mono: Int16Array): Uint8Array[] {
    const frames: Uint8Array[] = []
    let offset = 0
    while (offset < mono.length) {
      const take = Math.min(FRAME_SAMPLES - this.#filled, mono.length - offset)
      this.#samples.set(mono.subarray(offset, offset + take), this.#filled)
      this.#filled += take
      offset += take
      if (this.#filled === FRAME_SAMPLES) {
        frames.push(buildFrame(this.#samples))
        this.#filled = 0
      }
    }
    return frames
  }

  /** Samples waiting for the next full frame. */
  get pending(): number {
    return this.#filled
  }
}

/** 0x01 + interleaved stereo s16le, channel 0 = mono, channel 1 = silence. */
export function buildFrame(mono: Int16Array): Uint8Array {
  const frame = new Uint8Array(1 + mono.length * 4)
  frame[0] = FRAME_AUDIO
  const view = new DataView(frame.buffer)
  for (let i = 0; i < mono.length; i++) view.setInt16(1 + i * 4, mono[i] ?? 0, true)
  return frame
}
