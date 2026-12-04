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
  readonly eligiblePersonIds: readonly Id[]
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

/** Consent states that exclude a person from biometrics (no template creation, no matching). */
export const BIOMETRIC_OPT_OUT: ReadonlySet<string> = new Set(['refused', 'withdrawn'])

/** Person-wide and meeting-specific exclusions for content without reliable attribution. */
export function excludedPeople(notices: readonly ParticipantNotice[], optedOut: readonly Id[]): Set<Id> {
  const excluded = new Set(optedOut)
  for (const notice of notices) {
    if (BIOMETRIC_OPT_OUT.has(notice.biometricConsent)) excluded.add(notice.personId)
  }
  return excluded
}

/**
 * People eligible for biometric identification in this meeting (the user's
 * decisions, 2026-11-30): notified, and consent not `refused` or `withdrawn`.
 * `unknown` and `given` need only the notice. `optedOut` adds people who
 * refused or withdrew in any other meeting: an opt-out follows the person.
 */
export function eligiblePeople(
  notices: readonly ParticipantNotice[],
  optedOut: readonly Id[] = []
): Id[] {
  const out = new Set(optedOut)
  return notices
    .filter((n) => Boolean(n.notifiedAt) && !BIOMETRIC_OPT_OUT.has(n.biometricConsent) && !out.has(n.personId))
    .map((n) => n.personId)
}

export interface AuthorizeInput {
  meeting: Meeting
  step: ProcessingStep
  location: ProcessingLocation
  /** Required for biometric steps. */
  notices?: readonly ParticipantNotice[]
  /** Required for biometric steps: `Store.biometricOptOuts()`. Missing means refusal (fail closed). */
  optedOut?: readonly Id[]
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

  if (step === 'screen-describe' && !s.screenCapture) {
    throw new ProcessingNotAllowedError(meeting.id, step, 'screen capture is off for this meeting')
  }

  let eligiblePersonIds: Id[] = []
  if (BIOMETRIC_STEPS.has(step)) {
    if (step === 'voiceprint-match' && !s.voiceprints) {
      throw new ProcessingNotAllowedError(meeting.id, step, 'voiceprints are off for this meeting')
    }
    if (step === 'face-track' && !s.faceTracking) {
      throw new ProcessingNotAllowedError(meeting.id, step, 'face tracking is off for this meeting')
    }
    if (!input.optedOut) {
      throw new ProcessingNotAllowedError(meeting.id, step, 'the opt-out list was not provided')
    }
    eligiblePersonIds = eligiblePeople(input.notices ?? [], input.optedOut)
    if (eligiblePersonIds.length === 0) {
      throw new ProcessingNotAllowedError(
        meeting.id,
        step,
        'no participant is eligible (notified and not opted out)'
      )
    }
  }

  return {
    meetingId: meeting.id,
    step,
    location,
    eligiblePersonIds
  } as unknown as Authorization
}

/** Guard for adapters: the authorization must be for this exact step. */
export function requireStep(auth: Authorization, step: ProcessingStep): void {
  if (auth.step !== step) {
    throw new Error(`Authorization is for "${auth.step}", not "${step}"`)
  }
}
