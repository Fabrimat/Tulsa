import type {
  Id,
  Meeting,
  ParticipantNotice,
  ProcessingLocation,
  ProcessingStep
} from '../domain/types.ts'

/**
 * The single choke point for processing meeting content.
 *
 * Every adapter that touches meeting content (STT, LLM, voiceprint, face, memory
 * note, action proposals) takes an `Authorization` as an argument. The only way to
 * get one is `authorize()`, which checks the meeting's ProcessingSettings. This
 * makes "forgot to check the toggle" a type error instead of a privacy incident.
 *
 * Tulsa does not decide who may be recorded: compliance is the user's call. It
 * enforces what the user set, makes it visible, and records what happened.
 */

declare const authorizationBrand: unique symbol

export interface Authorization {
  readonly [authorizationBrand]: true
  readonly meetingId: Id
  readonly step: ProcessingStep
  readonly location: ProcessingLocation
  /** For biometric steps: the only people whose templates may be used. */
  readonly consentedPersonIds: readonly Id[]
}

export class ProcessingNotAllowedError extends Error {
  readonly meetingId: Id
  readonly step: ProcessingStep
  constructor(meetingId: Id, step: ProcessingStep, reason: string) {
    super(`Processing step "${step}" not allowed for meeting ${meetingId}: ${reason}`)
    this.name = 'ProcessingNotAllowedError'
    this.meetingId = meetingId
    this.step = step
  }
}

const BIOMETRIC_STEPS: ReadonlySet<ProcessingStep> = new Set(['voiceprint-match', 'face-track'])

export function isCloud(location: ProcessingLocation): boolean {
  return location !== 'local'
}

/** People who gave biometric consent for this meeting and have not withdrawn it. */
export function consentedPeople(notices: readonly ParticipantNotice[]): Id[] {
  return notices.filter((n) => n.biometricConsent === 'given').map((n) => n.personId)
}

export interface AuthorizeInput {
  meeting: Meeting
  step: ProcessingStep
  location: ProcessingLocation
  /** Required for biometric steps. */
  notices?: readonly ParticipantNotice[]
}

export function authorize(input: AuthorizeInput): Authorization {
  const { meeting, step, location } = input
  const s = meeting.settings

  if (isCloud(location) && !s.cloudProcessing) {
    throw new ProcessingNotAllowedError(
      meeting.id,
      step,
      `cloud processing is off for this meeting (${location})`
    )
  }

  let consentedPersonIds: Id[] = []
  if (BIOMETRIC_STEPS.has(step)) {
    if (step === 'voiceprint-match' && !s.voiceprints) {
      throw new ProcessingNotAllowedError(meeting.id, step, 'voiceprints are off for this meeting')
    }
    if (step === 'face-track' && !s.faceTracking) {
      throw new ProcessingNotAllowedError(meeting.id, step, 'face tracking is off for this meeting')
    }
    consentedPersonIds = consentedPeople(input.notices ?? [])
    if (consentedPersonIds.length === 0) {
      throw new ProcessingNotAllowedError(
        meeting.id,
        step,
        'no participant has recorded biometric consent'
      )
    }
  }

  return {
    meetingId: meeting.id,
    step,
    location,
    consentedPersonIds
  } as unknown as Authorization
}

/** Guard for adapters: the authorization must be for this exact step. */
export function requireStep(auth: Authorization, step: ProcessingStep): void {
  if (auth.step !== step) {
    throw new Error(`Authorization is for "${auth.step}", not "${step}"`)
  }
}
