import { stat } from 'node:fs/promises'
import type { TranscriptSegment } from '../domain/types.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { MIC_LABEL, type SttInput, type SttProvider, type SttResult } from './provider.ts'

/** Deterministic provider for tests and local demos. Runs locally, reads only file size. */
export class FakeSttProvider implements SttProvider {
  readonly name = 'fake'
  readonly location = 'local' as const
  readonly calls: SttInput[] = []
  readonly #segments: TranscriptSegment[]

  constructor(segments?: TranscriptSegment[]) {
    this.#segments = segments ?? [
      { speaker: 'S1', start: 0, end: 4, text: 'Welcome everyone, this is a synthetic test meeting.' },
      { speaker: 'S2', start: 4, end: 9, text: 'Thanks. I will send the draft by Friday.' },
      { speaker: 'S1', start: 9, end: 13, text: 'Great, then we agree to ship the beta next week.' }
    ]
  }

  async transcribe(auth: Authorization, input: SttInput): Promise<SttResult> {
    requireStep(auth, 'stt')
    await stat(input.path)
    this.calls.push(input)
    // With the laptop layout, the first speaker is the organizer's own microphone.
    const segments = this.#segments.map((s) => ({
      ...s,
      speaker: input.layout === 'mic-system' && s.speaker === 'S1' ? MIC_LABEL : s.speaker
    }))
    return { segments, language: 'en', durationSec: 13 }
  }
}
