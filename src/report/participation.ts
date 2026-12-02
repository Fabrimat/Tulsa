import type { Transcript } from '../domain/types.ts'

/**
 * Who talked how much, from the transcript alone: no cloud call, no biometrics. Computed on
 * demand (never stored), so a name removed by an opt-out disappears from it at once.
 * Never written to the memory note: participation stays in Tulsa only (the user, 2026-12-02).
 */
export interface SpeakerParticipation {
  /** Transcript label, e.g. "S2" or "M1". */
  speaker: string
  /** Display name if the transcript has one for this label. */
  name?: string
  talkSeconds: number
  /** Share of all talk time, 0 to 1. */
  share: number
  /** Uninterrupted stretches of speech (consecutive segments of this speaker). */
  turns: number
  longestTurnSeconds: number
  /** Segments that end with a question mark. */
  questions: number
  /** Times this speaker started while someone else was still talking. */
  interruptions: number
}

export interface Participation {
  /** From the first segment's start to the last segment's end. */
  durationSeconds: number
  talkSeconds: number
  speakers: SpeakerParticipation[]
}

/** Segments of the same speaker closer than this are one turn. */
const TURN_GAP_SECONDS = 2
/** Overlap needed to count as an interruption (diarization jitter is smaller). */
const INTERRUPT_OVERLAP_SECONDS = 0.5

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits

export function participation(transcript: Pick<Transcript, 'segments' | 'speakerNames'>): Participation {
  const segments = transcript.segments
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start)
    .slice()
    .sort((a, b) => a.start - b.start)
  const by = new Map<string, { talk: number; turns: number; longest: number; questions: number; interruptions: number; turnStart: number; turnEnd: number }>()
  let last: { speaker: string; end: number } | null = null
  // The furthest end so far, per speaker: who is "still talking" when a segment starts.
  const talkingUntil = new Map<string, number>()
  for (const s of segments) {
    let st = by.get(s.speaker)
    if (!st) {
      st = { talk: 0, turns: 0, longest: 0, questions: 0, interruptions: 0, turnStart: s.start, turnEnd: -Infinity }
      by.set(s.speaker, st)
    }
    st.talk += s.end - s.start
    if (/\?\s*$/.test(s.text)) st.questions++
    const continues = last?.speaker === s.speaker && s.start - st.turnEnd <= TURN_GAP_SECONDS
    if (!continues) {
      st.turns++
      st.turnStart = s.start
      for (const [other, until] of talkingUntil) {
        if (other !== s.speaker && until - s.start >= INTERRUPT_OVERLAP_SECONDS) {
          st.interruptions++
          break
        }
      }
    }
    st.turnEnd = Math.max(st.turnEnd, s.end)
    st.longest = Math.max(st.longest, st.turnEnd - st.turnStart)
    talkingUntil.set(s.speaker, Math.max(talkingUntil.get(s.speaker) ?? -Infinity, s.end))
    last = { speaker: s.speaker, end: s.end }
  }
  const talkSeconds = [...by.values()].reduce((n, s) => n + s.talk, 0)
  const first = segments[0]
  const durationSeconds = first ? Math.max(...segments.map((s) => s.end)) - first.start : 0
  const speakers = [...by.entries()]
    .map(([speaker, s]) => ({
      speaker,
      ...(transcript.speakerNames[speaker] ? { name: transcript.speakerNames[speaker] } : {}),
      talkSeconds: round(s.talk),
      share: talkSeconds > 0 ? round(s.talk / talkSeconds, 3) : 0,
      turns: s.turns,
      longestTurnSeconds: round(s.longest),
      questions: s.questions,
      interruptions: s.interruptions
    }))
    .sort((a, b) => b.talkSeconds - a.talkSeconds || a.speaker.localeCompare(b.speaker))
  return { durationSeconds: round(durationSeconds), talkSeconds: round(talkSeconds), speakers }
}
