import { describe, expect, it } from 'vitest'
import { buildFrame, FRAME_BYTES, FRAME_PAYLOAD_BYTES, FRAME_SAMPLES, FrameBuilder, floatToS16, Resampler } from '../../src/live/pcm.ts'

function sine(freq: number, rate: number, seconds: number, amp = 0.5): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds))
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate)
  return out
}

function zeroCrossings(x: Float32Array): number {
  let n = 0
  for (let i = 1; i < x.length; i++) if ((x[i - 1] ?? 0) < 0 && (x[i] ?? 0) >= 0) n++
  return n
}

describe('frame constants', () => {
  it('is 100 ms: 1600 samples, 6400 payload bytes, one prefix byte', () => {
    expect(FRAME_SAMPLES).toBe(1600)
    expect(FRAME_PAYLOAD_BYTES).toBe(6400)
    expect(FRAME_BYTES).toBe(6401)
  })
})

describe('Resampler', () => {
  it('48 kHz to 16 kHz gives a third of the samples and keeps the pitch', () => {
    const out = new Resampler(48000).process(sine(440, 48000, 1))
    expect(out.length).toBeGreaterThanOrEqual(15998)
    expect(out.length).toBeLessThanOrEqual(16000)
    expect(Math.abs(zeroCrossings(out) - 440)).toBeLessThanOrEqual(2)
    const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    expect(peak).toBeGreaterThan(0.45)
    expect(peak).toBeLessThanOrEqual(0.5)
  })

  it('handles non-integer ratios such as 44.1 kHz', () => {
    const out = new Resampler(44100).process(sine(300, 44100, 1))
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(2)
    expect(Math.abs(zeroCrossings(out) - 300)).toBeLessThanOrEqual(2)
  })

  it('attenuates a tone above the output Nyquist instead of aliasing it at full level', () => {
    // 15 kHz at amplitude 0.5 would alias to 1 kHz at 0.5 without a low-pass. The box filter
    // attenuates it to about 8% (peak about 0.04).
    const out = new Resampler(48000).process(sine(15000, 48000, 0.5))
    expect(out.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeLessThan(0.08)
  })

  it('chunking does not change the result', () => {
    const input = sine(220, 44100, 0.5)
    const whole = new Resampler(44100).process(input)
    const r = new Resampler(44100)
    const parts: number[] = []
    for (let i = 0; i < input.length; i += 1000) parts.push(...r.process(input.subarray(i, i + 1000)))
    expect(parts.length).toBe(whole.length)
    for (let i = 0; i < whole.length; i++) expect(parts[i]).toBeCloseTo(whole[i] ?? 0, 5)
  })

  it('passes 16 kHz through and rejects bad rates', () => {
    const input = sine(100, 16000, 0.1)
    expect(Array.from(new Resampler(16000).process(input))).toEqual(Array.from(input))
    expect(() => new Resampler(0)).toThrow(RangeError)
    expect(() => new Resampler(Number.NaN)).toThrow(RangeError)
  })
})

describe('floatToS16', () => {
  it('converts, clamps and neutralises non-finite samples', () => {
    expect(Array.from(floatToS16(Float32Array.of(0, 1, -1, 0.5, 2, -3, Number.NaN)))).toEqual([0, 32767, -32768, 16384, 32767, -32768, 0])
  })
})

describe('FrameBuilder', () => {
  it('emits only complete 100 ms frames and keeps the remainder', () => {
    const b = new FrameBuilder()
    expect(b.push(new Int16Array(1000))).toHaveLength(0)
    expect(b.pending).toBe(1000)
    const frames = b.push(new Int16Array(2300))
    expect(frames).toHaveLength(2)
    expect(b.pending).toBe(100)
    for (const f of frames) {
      expect(f.length).toBe(6401)
      expect(f[0]).toBe(0x01)
    }
  })

  it('puts mono in channel 0 and zeros in channel 1, little-endian', () => {
    const mono = new Int16Array(FRAME_SAMPLES)
    mono[0] = 0x1234
    mono[1] = -2
    mono[FRAME_SAMPLES - 1] = 32767
    const frame = buildFrame(mono)
    const view = new DataView(frame.buffer)
    expect(frame[1]).toBe(0x34)
    expect(frame[2]).toBe(0x12)
    expect(view.getInt16(1, true)).toBe(0x1234)
    expect(view.getInt16(3, true)).toBe(0)
    expect(view.getInt16(5, true)).toBe(-2)
    expect(view.getInt16(7, true)).toBe(0)
    expect(view.getInt16(1 + (FRAME_SAMPLES - 1) * 4, true)).toBe(32767)
    for (let i = 0; i < FRAME_SAMPLES; i++) expect(view.getInt16(3 + i * 4, true)).toBe(0)
  })

  it('one second of 48 kHz input yields 10 frames end to end', () => {
    const frames = new FrameBuilder().push(floatToS16(new Resampler(48000).process(sine(200, 48000, 1))))
    expect(frames.length).toBeGreaterThanOrEqual(9)
    expect(frames.length).toBeLessThanOrEqual(10)
  })
})
