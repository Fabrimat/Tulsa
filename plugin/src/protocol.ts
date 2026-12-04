// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { MeetingDetail, MeetingRow, MeetingSettings, PersonRow } from './client'
import type { LivePill, LiveRoomCorrection, LiveRoomVoice } from './live-client'

export interface LiveStatus {
  live: boolean
  meetingId?: string
  startedAt?: number
  mode?: 'laptop' | 'room'
  pillPrivacy?: 'allowed' | 'paused' | 'unverified'
  pills: (LivePill & { dismissed?: boolean; useful?: boolean })[]
  /** Present only after the server sends a privacy-filtered room snapshot. */
  roomVoices?: LiveRoomVoice[]
  note?: string
}

export interface RecordingUpload {
  producedBy: string
  segments: number
  bytes: number
}

export interface RecordingStatus {
  recoveries?: { meetingId: string; path: string }[]
  recording: boolean
  mode?: 'laptop' | 'room'
  meetingId?: string
  startedAt?: number
}

export interface TulsaStatus {
  url: string
  hasToken: boolean
  reachable: boolean
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'privacy.status': { output: { revision: string } }
    'tulsa.status': { output: TulsaStatus }
    /** Saves the URL (a setting) and/or the token (an encrypted secret). */
    'tulsa.configure': { input: { url?: string; token?: string; liveToken?: string }; output: TulsaStatus }
    'meetings.list': { output: { meetings: MeetingRow[] } }
    'meeting.get': { input: { id: string }; output: MeetingDetail }
    'meeting.create': {
      input: { title: string; clientTag: string; settings: MeetingSettings }
      output: { meeting: MeetingRow }
    }
    'meeting.settings': { input: { id: string; settings: Partial<MeetingSettings> }; output: { meeting: MeetingRow } }
    /** `path` is a file on this computer; the worker streams it to Tulsa. */
    'meeting.upload': { input: { id: string; path: string }; output: { producedBy: string; segments: number } }
    'meeting.report': { input: { id: string }; output: { notePath: string | null; actionItems: number } }
    'people.list': { output: { people: PersonRow[] } }
    'people.add': { input: { displayName: string }; output: { id: string } }
    /** What the user did or heard: never sent to anyone by Tulsa. */
    'notice.record': {
      input: { meetingId: string; personId: string; notified?: string; consent?: 'given' | 'refused' | 'withdrawn' }
      output: { ok: true; privacyRevision?: string }
    }
    'biometrics.identify': { input: { meetingId: string; kind: 'voice' | 'face' }; output: { summary: string } }
    'biometrics.enroll': { input: { meetingId: string; kind: 'voice' | 'face'; label: string; personId: string }; output: { ok: true } }
    /** Mode B: live copilot for a meeting (audio streamed to Tulsa, pills back). */
    'live.status': { output: LiveStatus }
    /** mode: laptop (mic + system audio, default) or room (one microphone in the room). */
    'live.start': { input: { meetingId: string; mode?: 'laptop' | 'room' }; output: LiveStatus }
    'live.stop': { output: LiveStatus }
    'live.room-correct': { input: { meetingId: string; startedAt: number; correction: LiveRoomCorrection }; output: { ok: true } }
    'live.dismiss': { input: { pillId: string }; output: LiveStatus }
    'live.feedback': { input: { pillId: string; useful: boolean }; output: LiveStatus }
    /** Laptop recording: mic and system audio as two channels. */
    'recording.status': { output: RecordingStatus }
    'recording.start': { input: { meetingId: string; mode?: 'laptop' | 'room' }; output: RecordingStatus }
    /** Stops, uploads to the meeting, and deletes the local file once Tulsa has it. */
    'recording.stop': { output: RecordingUpload }
    'recording.retry': { input: { meetingId: string }; output: RecordingUpload }
  }
  interface PluginPanelEvents {
    'privacy.changed': { revision: string }
    /** Something changed in Tulsa through this plugin: panels reload their list. */
    'meetings.changed': { id?: string }
    /** Pills and state changes of the live session. */
    'live.changed': LiveStatus
  }
}
