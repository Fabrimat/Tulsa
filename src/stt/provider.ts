import type { ProcessingLocation, TranscriptSegment } from '../domain/types.ts'
import type { Authorization } from '../privacy/policy.ts'

export interface SttInput {
  /** Path to the media file in Tulsa's storage. */
  path: string
  mimeType: string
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
