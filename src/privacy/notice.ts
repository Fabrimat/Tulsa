import type { Meeting } from '../domain/types.ts'

/**
 * Builds the notice the user can send or paste to participants. Tulsa never sends
 * it: the user does, then records who was notified (ParticipantNotice).
 */
export interface NoticeOptions {
  /** Who is recording, as participants know them. */
  organizer: string
  /** Where content is processed, e.g. "Deepgram (EU)" and "Anthropic Claude". */
  cloudProcessors?: string[]
  /** How long raw audio and transcripts are kept, in plain words. */
  retention?: string
  /** How to object or ask for deletion. */
  contact: string
}

export function buildParticipantNotice(meeting: Meeting, opts: NoticeOptions): string {
  const s = meeting.settings
  const lines: string[] = []
  lines.push(`Notice about "${meeting.title}" (${meeting.occurredAt.slice(0, 10)})`)
  lines.push('')
  lines.push(
    `${opts.organizer} will record this meeting and use Tulsa, a meeting assistant, to produce a transcript, a summary and a list of action items.`
  )
  lines.push('')
  lines.push('What happens to the recording:')
  lines.push('- Audio is transcribed and speakers are separated.')
  if (s.cloudProcessing) {
    const who = opts.cloudProcessors?.length ? opts.cloudProcessors.join(' and ') : 'cloud services'
    lines.push(`- Audio and transcript are processed by ${who}.`)
  } else {
    lines.push('- Nothing is sent to cloud services; processing stays on our own machine.')
  }
  if (s.voiceprints) {
    lines.push(
      '- Voice identification: speakers who agree are recognised by a voice template (biometric data). Without your consent you stay an anonymous speaker label and no template is made.'
    )
  }
  if (s.faceTracking) {
    lines.push(
      '- Face identification: people on camera who agree are recognised by a face template (biometric data). Without your consent no template is made.'
    )
  }
  if (opts.retention) lines.push(`- Retention: ${opts.retention}.`)
  lines.push('')
  if (s.voiceprints || s.faceTracking) {
    lines.push('Please reply whether you agree to voice/face identification. You can withdraw at any time.')
  }
  lines.push(`Questions, objections or deletion requests: ${opts.contact}.`)
  return lines.join('\n')
}
