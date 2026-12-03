import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { TranscriptSegment } from '../domain/types.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import type { Secret } from '../util/secret.ts'
import { MIC_LABEL, SttError, type ChannelLayout, type SttInput, type SttProvider, type SttResult } from './provider.ts'

export interface DeepgramOptions {
  apiKey: Secret
  /** https://api.deepgram.com or the EU endpoint https://api.eu.deepgram.com */
  baseUrl: string
  model?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/**
 * Deepgram pre-recorded transcription with diarization. Audio is streamed from
 * disk, never buffered whole. Error bodies are not propagated (they can echo
 * request details); only the status is.
 */
export class DeepgramProvider implements SttProvider {
  readonly name = 'deepgram'
  readonly location
  readonly #opts: DeepgramOptions

  constructor(opts: DeepgramOptions) {
    this.#opts = opts
    const host = new URL(opts.baseUrl).host
    this.location = `cloud:deepgram${host.includes('.eu.') ? '-eu' : ''}` as const
  }

  async transcribe(auth: Authorization, input: SttInput): Promise<SttResult> {
    requireStep(auth, 'stt')
    const url = new URL('/v1/listen', this.#opts.baseUrl)
    url.searchParams.set('model', this.#opts.model ?? 'nova-3')
    url.searchParams.set('diarize', 'true')
    url.searchParams.set('smart_format', 'true')
    url.searchParams.set('punctuate', 'true')
    url.searchParams.set('utterances', 'true')
    url.searchParams.set('detect_language', 'true')
    // Deepgram keeps audio and transcripts for model improvement unless the request opts out.
    // Opting out means they are kept only while the request is processed.
    url.searchParams.set('mip_opt_out', 'true')
    if (input.layout === 'mic-system') url.searchParams.set('multichannel', 'true')

    const size = (await stat(input.path)).size
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.#opts.timeoutMs ?? 15 * 60_000)
    let res: Response
    try {
      res = await (this.#opts.fetchImpl ?? fetch)(url, {
        method: 'POST',
        headers: {
          Authorization: `Token ${this.#opts.apiKey.reveal()}`,
          'Content-Type': input.mimeType,
          'Content-Length': String(size)
        },
        body: Readable.toWeb(createReadStream(input.path)) as ReadableStream,
        duplex: 'half',
        signal: ctrl.signal
      } as RequestInit)
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw new SttError('Deepgram request timed out')
      throw new SttError('Deepgram request failed')
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new SttError(`Deepgram returned HTTP ${res.status}`, res.status)
    }
    return parseDeepgramResponse(await res.json(), input.layout)
  }
}

interface DgUtterance {
  channel?: number
  speaker?: number
  start?: number
  end?: number
  transcript?: string
}

/**
 * With `mic-system`, channel 0 is the organizer's microphone: one person, label M1, whatever
 * diarization says. Channel 1 is diarized as usual (S1, S2, ...). Segments are time-ordered.
 */
export function parseDeepgramResponse(json: unknown, layout: ChannelLayout = 'mixed'): SttResult {
  const root = (json ?? {}) as {
    metadata?: { duration?: number }
    results?: {
      utterances?: DgUtterance[]
      channels?: { detected_language?: string; alternatives?: { transcript?: string }[] }[]
    }
  }
  const channel = root.results?.channels?.[0]
  const utterances = root.results?.utterances ?? []
  let segments: TranscriptSegment[] = utterances
    .filter((u) => (u.transcript ?? '').trim() !== '')
    .map((u) => ({
      speaker: layout === 'mic-system' && (u.channel ?? 0) === 0 ? MIC_LABEL : `S${(u.speaker ?? 0) + 1}`,
      start: u.start ?? 0,
      end: u.end ?? u.start ?? 0,
      text: (u.transcript ?? '').trim()
    }))
  segments.sort((a, b) => a.start - b.start)
  if (segments.length === 0) {
    const plain = channel?.alternatives?.[0]?.transcript?.trim()
    const duration = root.metadata?.duration ?? 0
    segments = plain ? [{ speaker: 'S1', start: 0, end: duration, text: plain }] : []
  }
  return { segments, language: channel?.detected_language, durationSec: root.metadata?.duration }
}
