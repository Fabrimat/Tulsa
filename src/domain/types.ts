/**
 * Tulsa's data model. Everything here is plain data (JSON-serialisable) so the
 * store, the MCP server and the Orca plugin can share it.
 *
 * Privacy-relevant fields are explicit on purpose: what a meeting allows
 * (ProcessingSettings), what actually happened to it (ProcessingEvent), and what
 * each participant was told and agreed to (ParticipantNotice).
 */

export type Id = string
/** ISO 8601 timestamp, UTC. */
export type Timestamp = string

/**
 * Per-meeting switches the user sees and sets. `cloudProcessing` has no default:
 * a meeting cannot be created without an explicit choice. Biometric switches
 * default to off.
 */
export interface ProcessingSettings {
  /** Send audio to a cloud STT provider and transcript text to a cloud LLM. */
  cloudProcessing: boolean
  /** Match speakers against enrolled voiceprints (notified people who did not opt out). */
  voiceprints: boolean
  /** Track and identify faces in recorded video (notified people who did not opt out). */
  faceTracking: boolean
  /** Mode B: screenshots of the meeting window, described by a vision model (cloud). */
  screenCapture: boolean
}

export type MeetingStatus =
  | 'created'
  | 'ingesting'
  | 'transcribed'
  | 'reporting'
  | 'reported'
  | 'failed'

export interface Meeting {
  id: Id
  title: string
  /** Who the meeting is for, e.g. "internal" or a client slug. Scopes the memory note. */
  clientTag: string
  projectTag?: string
  occurredAt: Timestamp
  createdAt: Timestamp
  status: MeetingStatus
  settings: ProcessingSettings
  /** Free-form source description, e.g. "upload:standup.m4a" or "import:teams.vtt". */
  source?: string
}

/** A person Tulsa knows about. Biometric templates hang off a person, never off a meeting. */
export interface Person {
  id: Id
  displayName: string
  email?: string
  createdAt: Timestamp
}

export interface Participant {
  meetingId: Id
  personId?: Id
  /** Name as it appeared in the participant list or transcript. */
  name: string
  /** How the person was linked: biometric links are removed on opt-out or switch-off. */
  source?: 'transcript' | 'voiceprint' | 'face'
}

export type NoticeChannel = 'email' | 'chat' | 'in-person' | 'calendar-invite' | 'other'
export type ConsentState = 'unknown' | 'given' | 'refused' | 'withdrawn'

/**
 * Per-person record of what they were told about a meeting and what they agreed to.
 * Tulsa only writes it when the user says so; it never contacts anyone itself.
 */
export interface ParticipantNotice {
  meetingId: Id
  personId: Id
  notifiedAt?: Timestamp
  channel?: NoticeChannel
  /**
   * Consent to biometric identification. `unknown` and `given` need only the notice;
   * `refused` and `withdrawn` exclude the person from template creation and matching.
   */
  biometricConsent: ConsentState
  consentRecordedAt?: Timestamp
  note?: string
}

export type BiometricKind = 'voiceprint' | 'face'

/**
 * Metadata of an encrypted biometric template. The template bytes live encrypted
 * in Tulsa's storage and are never returned by list/get APIs.
 */
export interface BiometricTemplateInfo {
  id: Id
  personId: Id
  kind: BiometricKind
  /** Which extractor produced it, e.g. "fake@1" or "pyannote-embedding@3.1". */
  model: string
  createdAt: Timestamp
  /** Meeting the sample came from, if any. */
  sourceMeetingId?: Id
}

export interface TranscriptSegment {
  /** Stable, per-meeting speaker label from diarization or the imported file, e.g. "S1". */
  speaker: string
  /** Seconds from start of recording. */
  start: number
  end: number
  text: string
}

export interface Transcript {
  meetingId: Id
  language?: string
  segments: TranscriptSegment[]
  /** Per-meeting speaker label -> display name. */
  speakerNames: Record<string, string>
  /** "stt:<provider>" or "import:<format>". */
  producedBy: string
  /**
   * Audio channel layout: "mic-system" for laptop recordings (channel 0 mic, 1 system); "room"
   * for one microphone in the room (everyone diarized on one channel); "mixed" for anything else.
   */
  layout?: 'mixed' | 'mic-system' | 'room'
  /** File name (in the meeting's media folder) of the audio this transcript was made from. */
  audioFile?: string
  /** Labels named by voice identification: label -> person. Removed again on opt-out or switch-off. */
  voiceMatches?: Record<string, Id>
  createdAt: Timestamp
}

export type ActionItemStatus = 'proposed' | 'approved' | 'rejected' | 'delivered'

export interface ActionItem {
  id: Id
  meetingId: Id
  text: string
  owner?: string
  due?: string
  status: ActionItemStatus
  /** Where the proposal was surfaced, e.g. "orca-bot-item:12". */
  proposalRef?: string
  updatedAt: Timestamp
}

export interface Decision {
  text: string
}

export interface Report {
  meetingId: Id
  summary: string
  decisions: Decision[]
  /** Action items are stored separately (ActionItem) because they have a lifecycle. */
  producedBy: string
  createdAt: Timestamp
}

/** Where a processing step ran. "local" means on Tulsa's own host. */
export type ProcessingLocation = 'local' | `cloud:${string}`

export type ProcessingStep =
  | 'stt'
  | 'import'
  | 'llm-report'
  /** Answering a question over meetings ("ask your meetings"). */
  | 'llm-answer'
  | 'voiceprint-match'
  | 'face-track'
  | 'memory-note'
  | 'action-proposal'
  | 'live-pills'
  | 'screen-describe'

/**
 * Append-only ledger entry: what was done to a meeting's content and where.
 * The report and UI render these so the user can see exactly what left the host.
 */
export interface ProcessingEvent {
  meetingId: Id
  step: ProcessingStep
  location: ProcessingLocation
  at: Timestamp
  detail?: string
}
