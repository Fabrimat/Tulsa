import { encodeWav, readWavRange, wavInfo } from '../biometrics/wav.ts'

/**
 * Cuts a stored WAV into mono 16 kHz chunks for providers with an upload size limit (OpenAI:
 * 25 MB per file). Reads one range at a time, never the whole file. No ffmpeg needed.
 */
export const CHUNK_RATE = 16000

/** Which audio a chunk carries: one channel, or all channels averaged (mixed and room files). */
export type ChannelPick = number | 'mix'

export interface WavChunk {
  /** Seconds from the start of the recording. */
  start: number
  end: number
  /** Mono 16-bit PCM WAV at 16 kHz. */
  wav: Buffer
  samples: Float32Array
}

/** Linear resampling: enough for speech recognition, no dependency. */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples
  const n = Math.floor((samples.length * to) / from)
  const out = new Float32Array(n)
  const ratio = from / to
  for (let i = 0; i < n; i++) {
    const x = i * ratio
    const i0 = Math.floor(x)
    const i1 = Math.min(i0 + 1, samples.length - 1)
    const t = x - i0
    out[i] = (samples[i0] ?? 0) * (1 - t) + (samples[i1] ?? 0) * t
  }
  return out
}

export async function* wavChunks(path: string, pick: ChannelPick, maxSec: number): AsyncGenerator<WavChunk> {
  const info = await wavInfo(path)
  for (let start = 0; start < info.durationSec; start += maxSec) {
    const end = Math.min(info.durationSec, start + maxSec)
    let mono: Float32Array
    if (pick === 'mix' && info.channels > 1) {
      const chans = await Promise.all(Array.from({ length: info.channels }, (_, c) => readWavRange(path, c, start, end)))
      mono = new Float32Array(chans[0]?.samples.length ?? 0)
      for (const c of chans) for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] ?? 0) + (c.samples[i] ?? 0) / chans.length
    } else {
      mono = (await readWavRange(path, pick === 'mix' ? 0 : pick, start, end)).samples
    }
    const samples = resample(mono, info.sampleRate, CHUNK_RATE)
    yield { start, end, samples, wav: encodeWav({ sampleRate: CHUNK_RATE, channels: [samples] }) }
  }
}

/** A short clip [from, to) of mono samples as WAV (known-speaker references, 2 to 10 s). */
export function clip(samples: Float32Array, fromSec: number, toSec: number): Buffer {
  const a = Math.max(0, Math.floor(fromSec * CHUNK_RATE))
  const b = Math.min(samples.length, Math.floor(toSec * CHUNK_RATE))
  return encodeWav({ sampleRate: CHUNK_RATE, channels: [samples.slice(a, b)] })
}

/** Float samples (-1..1) as 16-bit PCM. */
export function toPcm16(samples: Float32Array): Buffer {
  const b = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((samples[i] ?? 0) * 32767))), i * 2)
  return b
}

/**
 * Writes one channel (or the mix) of a stored WAV as a whole mono 16 kHz WAV file, reading 10
 * minutes at a time. For providers that take long files but transcribe one channel per request.
 */
export async function writeMonoWav(srcPath: string, pick: ChannelPick, outPath: string): Promise<void> {
  const { WavWriter } = await import('../live/wav-writer.ts')
  const w = new WavWriter(outPath, CHUNK_RATE, 1)
  await w.open()
  try {
    for await (const c of wavChunks(srcPath, pick, 600)) w.write(toPcm16(c.samples))
  } finally {
    await w.close()
  }
}
