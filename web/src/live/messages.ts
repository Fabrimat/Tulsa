// /live protocol as the browser uses it (docs/API.md, src/live/protocol.ts). Types mirror the
// server and plugin so this folder has no Node-only imports. Nothing here logs or stores tokens.

export type LiveRoomVoice =
  | { label: string; state: 'unverified' | 'excluded' }
  | {
    label: string
    state: 'matched'
    name: string
    /** Correction typed by a person for this meeting; shown instead of `name`. */
    alias?: string
    /** Voice similarity to the identified person (machine confidence). */
    matchScore?: number
    /** The voice of the most recent matched turn. */
    latest: boolean
    turns?: number
    /** Talk share among included speakers, 0 to 1. */
    share?: number
    overlappingStarts?: number
    excerpt?: string
    mergeTargets?: string[]
  }

export interface LivePill {
  id: string
  kind: string
  text: string
  at: number
}

export type LiveServerMessage =
  | { type: 'room-state'; meetingId: string; startedAt: number; layout: string; names: Record<string, string>; onCamera: string[] }
  | { type: 'ready'; meetingId: string; startedAt: number }
  | { type: 'room-roster'; voices: LiveRoomVoice[] }
  | { type: 'utterance'; at: number; durationMs: number; speaker: string; name?: string; text: string }
  | { type: 'pill'; pill: LivePill }
  | { type: 'names'; names: Record<string, string>; onCamera: string[] }
  | { type: 'pills-paused' }
  | { type: 'status'; message: string }
  | { type: 'error'; message: string }
  | { type: 'ended'; segments: number; pills: number; seconds: number }
  | { type: 'room-ended' }

/** `${ws|wss}://host/live` for the page's own origin. */
export function defaultLiveUrl(loc: { protocol: string; host: string }): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/live`
}

/** Observer's first frame. The token travels in the frame, never in the URL. */
export function observeMessage(meetingId: string, token: string): { type: 'observe'; meetingId: string; token: string } {
  return { type: 'observe', meetingId, token }
}

/** Recorder's first frame: one room microphone on channel 0, with the filtered roster. */
export function helloMessage(meetingId: string, token: string): {
  type: 'hello'; meetingId: string; token: string; layout: 'room'; roomRoster: true
} {
  return { type: 'hello', meetingId, token, layout: 'room', roomRoster: true }
}

const str = (v: unknown): v is string => typeof v === 'string'
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter(str) : []
const record = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {}
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (str(x)) out[k] = x
  return out
}

function voice(raw: unknown): LiveRoomVoice | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const v = raw as Record<string, unknown>
  if (!str(v.label)) return undefined
  if (v.state === 'unverified' || v.state === 'excluded') return { label: v.label, state: v.state }
  if (v.state !== 'matched' || !str(v.name)) return undefined
  return {
    label: v.label, state: 'matched', name: v.name, latest: v.latest === true,
    ...(str(v.alias) && v.alias ? { alias: v.alias } : {}),
    ...(num(v.matchScore) ? { matchScore: v.matchScore } : {}),
    ...(num(v.turns) ? { turns: v.turns } : {}),
    ...(num(v.share) ? { share: v.share } : {}),
    ...(num(v.overlappingStarts) ? { overlappingStarts: v.overlappingStarts } : {}),
    ...(str(v.excerpt) && v.excerpt ? { excerpt: v.excerpt } : {}),
    ...(Array.isArray(v.mergeTargets) ? { mergeTargets: strings(v.mergeTargets) } : {})
  }
}

/** Validates one server text frame. Returns undefined for anything malformed or unknown. */
export function parseServerMessage(data: unknown): LiveServerMessage | undefined {
  if (!str(data)) return undefined
  let m: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(data)
    if (!parsed || typeof parsed !== 'object') return undefined
    m = parsed as Record<string, unknown>
  } catch {
    return undefined
  }
  switch (m.type) {
    case 'room-state':
      return { type: 'room-state', meetingId: str(m.meetingId) ? m.meetingId : '', startedAt: num(m.startedAt) ? m.startedAt : 0, layout: str(m.layout) ? m.layout : '', names: record(m.names), onCamera: strings(m.onCamera) }
    case 'ready':
      return { type: 'ready', meetingId: str(m.meetingId) ? m.meetingId : '', startedAt: num(m.startedAt) ? m.startedAt : 0 }
    case 'room-roster':
      return Array.isArray(m.voices)
        ? { type: 'room-roster', voices: m.voices.map(voice).filter((v): v is LiveRoomVoice => v !== undefined) }
        : undefined
    case 'utterance':
      return str(m.speaker) && str(m.text)
        ? { type: 'utterance', at: num(m.at) ? m.at : 0, durationMs: num(m.durationMs) ? m.durationMs : 0, speaker: m.speaker, ...(str(m.name) ? { name: m.name } : {}), text: m.text }
        : undefined
    case 'pill': {
      const p = m.pill as Record<string, unknown> | undefined
      return p && str(p.id) && str(p.text)
        ? { type: 'pill', pill: { id: p.id, kind: str(p.kind) ? p.kind : 'note', text: p.text, at: num(p.at) ? p.at : 0 } }
        : undefined
    }
    case 'names':
      return { type: 'names', names: record(m.names), onCamera: strings(m.onCamera) }
    case 'pills-paused':
      return { type: 'pills-paused' }
    case 'status':
    case 'error':
      return { type: m.type, message: str(m.message) ? m.message : '' }
    case 'ended':
      return { type: 'ended', segments: num(m.segments) ? m.segments : 0, pills: num(m.pills) ? m.pills : 0, seconds: num(m.seconds) ? m.seconds : 0 }
    case 'room-ended':
      return { type: 'room-ended' }
    default:
      return undefined
  }
}

export type CloseKind =
  /** Wrong token or too many failed attempts. Never retried: failures are throttled per IP. */
  | 'auth'
  | 'protocol'
  | 'no-room'
  | 'not-found'
  | 'busy'
  | 'limit'
  | 'max-duration'
  | 'refused'
  | 'dropped'

/** Maps the server's application close codes (src/live/session.ts) to what the UI says. */
export function classifyClose(code: number, reason = ''): CloseKind {
  switch (code) {
    case 4003: return 'auth'
    case 4029: return /attempt/i.test(reason) ? 'auth' : 'limit'
    case 4001: return 'protocol'
    case 4004: return /room/i.test(reason) ? 'no-room' : 'not-found'
    case 4009: return 'busy'
    case 4008: return 'max-duration'
    case 4005: case 4013: case 4000: return 'refused'
    default: return 'dropped'
  }
}

/** An `error` frame that means the credentials were rejected (do not retry). */
export function isAuthError(message: string): boolean {
  return /unauthori[sz]ed|forbidden|\b401\b|\b403\b|invalid token|too many failed attempts/i.test(message)
}

export function closeMessage(kind: CloseKind, reason = ''): string {
  switch (kind) {
    case 'auth': return 'The live token was rejected. Check it in Settings. Retrying is paused so the address is not locked out.'
    case 'protocol': return 'The server did not accept this request.'
    case 'no-room': return 'No room recording is running for this meeting yet.'
    case 'not-found': return 'The server does not know this meeting.'
    case 'busy': return 'Another recorder is already active for this meeting.'
    case 'limit': return /observer/i.test(reason) ? 'This meeting already has the maximum number of viewers.' : 'The server reached a live limit (sessions or disk quota). Try again later.'
    case 'max-duration': return 'The recording reached the maximum length and was stopped.'
    case 'refused': return reason ? `The server stopped the session: ${reason.slice(0, 120)}` : 'The server stopped the session.'
    case 'dropped': return 'The connection was lost.'
  }
}
