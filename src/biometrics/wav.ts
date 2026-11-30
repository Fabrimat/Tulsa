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
      format = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14)
      }
    } else if (id === 'data') {
      if (!format) throw new WavError('WAV data before format')
      if (format.audioFormat !== 1 || format.bits !== 16) throw new WavError('Only 16-bit PCM WAV is supported')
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
export async function readWavRange(path: string, channel: number, startSec: number, endSec: number): Promise<{ sampleRate: number; samples: Float32Array }> {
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
      if (id === 'fmt ') fmt = { channels: head.readUInt16LE(offset + 10), sampleRate: head.readUInt32LE(offset + 12) }
      if (id === 'data') {
        dataStart = offset + 8
        break
      }
      offset += 8 + size + (size % 2)
    }
    if (!fmt || dataStart < 0) throw new WavError('WAV header not found')
    const frameBytes = fmt.channels * 2
    const from = Math.max(0, Math.floor(startSec * fmt.sampleRate))
    const to = Math.max(from, Math.floor(endSec * fmt.sampleRate))
    const buf = Buffer.alloc((to - from) * frameBytes)
    const read = (await fh.read(buf, 0, buf.length, dataStart + from * frameBytes)).bytesRead
    const frames = Math.floor(read / frameBytes)
    const samples = new Float32Array(frames)
    const ch = Math.min(channel, fmt.channels - 1)
    for (let i = 0; i < frames; i++) samples[i] = buf.readInt16LE(i * frameBytes + ch * 2) / 32768
    return { sampleRate: fmt.sampleRate, samples }
  } finally {
    await fh.close()
  }
}
