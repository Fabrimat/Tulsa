import type { ProcessingLocation, TranscriptSegment } from '../domain/types.ts'
import type { Authorization } from '../privacy/policy.ts'

/**
 * How a recording's channels map to people.
 * - `mic-system`: the laptop recorder. Channel 0 is the organizer's microphone, channel 1 the
 *   system audio (everyone else).
 * - `room`: one microphone in the room, everyone on one channel and told apart by diarization
 *   only. Nobody is assumed to be the organizer.
 * - `mixed`: anything else (an uploaded file): diarization over the mixed-down audio.
 */
export type ChannelLayout = 'mixed' | 'mic-system' | 'room'
export const CHANNEL_LAYOUTS: readonly ChannelLayout[] = ['mixed', 'mic-system', 'room']

/** Label of the organizer's own microphone channel in a `mic-system` transcript. */
export const MIC_LABEL = 'M1'

export interface SttInput {
  /** Path to the media file in Tulsa's storage. */
  path: string
  mimeType: string
  layout?: ChannelLayout
}

export interface SttResult {
  segments: TranscriptSegment[]
  language?: string
  durationSec?: number
}

/**
 * Speech-to-text with diarization. Implementations must call
 * `requireStep(auth, 'stt')` and must not log content.
 */
export interface SttProvider {
  /** e.g. "deepgram" or "fake". */
  readonly name: string
  /** Where audio goes when this provider runs. */
  readonly location: ProcessingLocation
  transcribe(auth: Authorization, input: SttInput): Promise<SttResult>
}

export class SttError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'SttError'
    this.status = status
  }
}
