import { z } from 'zod'
import type { Pill } from './types.ts'
import type { RoomVoice } from './room-roster.ts'

/**
 * Laptop <-> server live protocol over one WebSocket per session.
 * - The first message must be `hello` (JSON) within 5 s; the token is never in the URL.
 * - Binary frames: 1 type byte + payload. 0x01 = audio (PCM s16le, 16 kHz, 2 channels: mic, system).
 *   With `layout: 'room'` in the hello, channel 0 is the one room microphone and channel 1 is
 *   ignored (the laptop sends silence there, so the wire format never changes).
 * - Everything else is JSON text.
 */
export const FRAME_AUDIO = 0x01
export const FRAME_SCREEN = 0x02
export const FRAME_FACE = 0x03

export const LIVE_SAMPLE_RATE = 16000
export const LIVE_CHANNELS = 2
/** Bytes of audio per second at the live format. */
export const AUDIO_BYTES_PER_SEC = LIVE_SAMPLE_RATE * LIVE_CHANNELS * 2

export const ClientMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    token: z.string().min(16).max(512),
    meetingId: z.string().uuid(),
    /** Default mic-system (laptop: mic plus system audio). */
    layout: z.enum(['mic-system', 'room']).optional(),
    /** Request a privacy-filtered roster instead of room utterances and pills. */
    roomRoster: z.boolean().optional()
  }),
  z.object({
    type: z.literal('observe'),
    token: z.string().min(16).max(512),
    meetingId: z.string().uuid()
  }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('dismiss'), pillId: z.string().uuid() }),
  z.object({ type: z.literal('feedback'), pillId: z.string().uuid(), useful: z.boolean() }),
  z.object({ type: z.literal('room-privacy-sync'), revision: z.string().uuid() }),
  z.object({ type: z.literal('room-rename'), label: z.string().max(16), name: z.string().trim().min(1).max(80) }),
  z.object({ type: z.literal('room-merge'), from: z.string().max(16), into: z.string().max(16) })
])
export type ClientMessage = z.infer<typeof ClientMessage>

type RoomStateMessage = {
  type: 'room-state'
  meetingId: string
  startedAt: number
  layout: 'mic-system' | 'room'
  names: Record<string, string>
  onCamera: string[]
}

export type ServerMessage = RoomStateMessage
  | { type: 'ready'; meetingId: string; startedAt: number; pillPrivacy?: 'allowed' | 'paused' }
  | { type: 'pills-paused' }
  | { type: 'pill'; pill: Pill }
  | { type: 'utterance'; at: number; durationMs: number; speaker: string; name?: string; text: string }
  | { type: 'room-roster'; voices: RoomVoice[]; privacyRevision?: string }
  | { type: 'status'; message: string }
  /** Speaker labels identified so far (voice), and people seen on camera (faces). */
  | { type: 'names'; names: Record<string, string>; onCamera: string[] }
  | { type: 'error'; message: string }
  | { type: 'ended'; segments: number; pills: number; seconds: number }
  | { type: 'room-ended' }
