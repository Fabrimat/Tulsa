import { open, readFile } from 'node:fs/promises'

export interface PcmAudio {
  sampleRate: number
  /** One Float32Array per channel, samples in [-1, 1]. */
  channels: Float32Array[]
}

export class WavError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WavError'
  }
}

/** Limits that keep a crafted file from hanging or exhausting the process. */
export const WAV_LIMITS = { maxChannels: 8, minRate: 8000, maxRate: 192_000 }

function checkFormat(f: { audioFormat: number; channels: number; sampleRate: number; bits: number }): void {
  if (f.audioFormat !== 1 || f.bits !== 16) throw new WavError('Only 16-bit PCM WAV is supported')
  if (!Number.isInteger(f.channels) || f.channels < 1 || f.channels > WAV_LIMITS.maxChannels) throw new WavError('Unsupported channel count')
  if (f.sampleRate < WAV_LIMITS.minRate || f.sampleRate > WAV_LIMITS.maxRate) throw new WavError('Unsupported sample rate')
}

/**
 * Minimal reader for 16-bit PCM WAV, the format the laptop recorder writes. Other formats
 * would need ffmpeg, which server does not have on the host, so they are refused clearly.
 */
export function parseWav(buf: Buffer): PcmAudio {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new WavError('Not a WAV file')
  }
  let offset = 12
  let format: { channels: number; sampleRate: number; bits: number; audioFormat: number } | undefined
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    let size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > buf.length) throw new WavError('Truncated WAV format chunk')
      format = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14)
      }
    } else if (id === 'data') {
      if (!format) throw new WavError('WAV data before format')
      checkFormat(format)
      // ffmpeg writing to a pipe can leave size 0 or 0xFFFFFFFF: read to the end then.
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body
      const frames = Math.floor(size / (2 * format.channels))
      const channels = Array.from({ length: format.channels }, () => new Float32Array(frames))
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < format.channels; c++) {
          channels[c]![i] = buf.readInt16LE(body + (i * format.channels + c) * 2) / 32768
        }
      }
      return { sampleRate: format.sampleRate, channels }
    }
    offset = body + size + (size % 2)
  }
  throw new WavError('WAV has no data')
}

export async function readWav(path: string): Promise<PcmAudio> {
  return parseWav(await readFile(path))
}

/** Writes 16-bit PCM WAV (used by tests to build synthetic recordings). */
export function encodeWav(audio: PcmAudio): Buffer {
  const nc = audio.channels.length
  const frames = audio.channels[0]?.length ?? 0
  const data = Buffer.alloc(frames * nc * 2)
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nc; c++) {
      const v = Math.max(-1, Math.min(1, audio.channels[c]![i]!))
      data.writeInt16LE(Math.round(v * 32767), (i * nc + c) * 2)
    }
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(nc, 22)
  header.writeUInt32LE(audio.sampleRate, 24)
  header.writeUInt32LE(audio.sampleRate * nc * 2, 28)
  header.writeUInt16LE(nc * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/**
 * Reads only [startSec, endSec) of one channel from a 16-bit PCM WAV, without loading the file.
 * Used during live sessions, where the WAV grows for hours.
 */
export async function readWavRange(path: string, channel: number | 'mix', startSec: number, endSec: number): Promise<{ sampleRate: number; samples: Float32Array }> {
  const fh = await open(path, 'r')
  try {
    const head = Buffer.alloc(4096)
    const { bytesRead } = await fh.read(head, 0, head.length, 0)
    let offset = 12
    let fmt: { channels: number; sampleRate: number } | undefined
    let dataStart = -1
    while (offset + 8 <= bytesRead) {
      const id = head.toString('ascii', offset, offset + 4)
      const size = head.readUInt32LE(offset + 4)
      if (id === 'fmt ') {
      if (size < 16 || offset + 24 > bytesRead) throw new WavError('Truncated WAV format chunk')
      const f = { audioFormat: head.readUInt16LE(offset + 8), channels: head.readUInt16LE(offset + 10), sampleRate: head.readUInt32LE(offset + 12), bits: head.readUInt16LE(offset + 22) }
      checkFormat(f)
      fmt = f
    }
      if (id === 'data') {
        dataStart = offset + 8
        break
      }
      offset += 8 + size + (size % 2)
    }
    if (!fmt || dataStart < 0) throw new WavError('WAV header not found')
    const frameBytes = fmt.channels * 2
    const from = Math.max(0, Math.floor(startSec * fmt.sampleRate))
    // At most 10 minutes per read: callers read speech segments, never whole recordings.
    const to = Math.min(Math.max(from, Math.floor(endSec * fmt.sampleRate)), from + 600 * fmt.sampleRate)
    const samples = new Float32Array(to - from)
    const ch = channel === 'mix' ? 'mix' : Math.min(channel, fmt.channels - 1)
    const framesPerRead = Math.min(samples.length, Math.floor(1024 ** 2 / frameBytes))
    const buf = Buffer.allocUnsafe(framesPerRead * frameBytes)
    let frames = 0
    while (frames < samples.length) {
      const length = Math.min(buf.length, (samples.length - frames) * frameBytes)
      const { bytesRead } = await fh.read(buf, 0, length, dataStart + (from + frames) * frameBytes)
      const count = Math.floor(bytesRead / frameBytes)
      for (let i = 0; i < count; i++) {
        const pos = i * frameBytes
        if (ch === 'mix') {
          let sum = 0
          for (let c = 0; c < fmt.channels; c++) sum += buf.readInt16LE(pos + c * 2)
          samples[frames + i] = sum / (32768 * fmt.channels)
        } else {
          samples[frames + i] = buf.readInt16LE(pos + ch * 2) / 32768
        }
      }
      frames += count
      if (count === 0) break
    }
    return { sampleRate: fmt.sampleRate, samples: samples.subarray(0, frames) }
  } finally {
    await fh.close()
  }
}

/**
 * Channel count, sample rate and duration of a 16-bit PCM WAV, from its header and the file size
 * (the size, not the data chunk's length field: a live WAV grows before its header is final).
 */
export async function wavInfo(path: string): Promise<{ channels: number; sampleRate: number; durationSec: number }> {
  const fh = await open(path, 'r')
  try {
    const head = Buffer.alloc(4096)
    const { bytesRead } = await fh.read(head, 0, head.length, 0)
    if (bytesRead < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') throw new WavError('Not a WAV file')
    let offset = 12
    let fmt: { channels: number; sampleRate: number } | undefined
    while (offset + 8 <= bytesRead) {
      const id = head.toString('ascii', offset, offset + 4)
      const size = head.readUInt32LE(offset + 4)
      if (id === 'fmt ') {
        if (size < 16 || offset + 24 > bytesRead) throw new WavError('Truncated WAV format chunk')
        const f = { audioFormat: head.readUInt16LE(offset + 8), channels: head.readUInt16LE(offset + 10), sampleRate: head.readUInt32LE(offset + 12), bits: head.readUInt16LE(offset + 22) }
        checkFormat(f)
        fmt = { channels: f.channels, sampleRate: f.sampleRate }
      }
      if (id === 'data' && fmt) {
        const dataBytes = Math.max(0, (await fh.stat()).size - (offset + 8))
        return { ...fmt, durationSec: dataBytes / (fmt.channels * 2) / fmt.sampleRate }
      }
      offset += 8 + size + (size % 2)
    }
    throw new WavError('WAV header not found')
  } finally {
    await fh.close()
  }
}
