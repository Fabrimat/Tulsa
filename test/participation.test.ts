import { describe, expect, it } from 'vitest'
import { participation } from '../src/report/participation.ts'

const seg = (speaker: string, start: number, end: number, text = 'Synthetic words.') => ({ speaker, start, end, text })

describe('participation', () => {
  it('talk time, share, turns and longest stretch per speaker', () => {
    const p = participation({
      speakerNames: { S1: 'Alex Sample' },
      segments: [
        seg('S1', 0, 10),
        seg('S1', 11, 20), // same turn (gap 1 s)
        seg('S2', 20, 25, 'Can we ship Monday?'),
        seg('S1', 30, 35), // new turn
        seg('S2', 40, 50)
      ]
    })
    expect(p.durationSeconds).toBe(50)
    expect(p.talkSeconds).toBe(39)
    const [a, b] = p.speakers
    expect(a).toMatchObject({ speaker: 'S1', name: 'Alex Sample', talkSeconds: 24, turns: 2, longestTurnSeconds: 20, questions: 0, interruptions: 0 })
    expect(a?.share).toBeCloseTo(24 / 39, 3)
    expect(b).toMatchObject({ speaker: 'S2', talkSeconds: 15, turns: 2, longestTurnSeconds: 10, questions: 1 })
    expect(b?.name).toBeUndefined()
  })

  it('counts starting over someone else as an interruption, not small jitter', () => {
    const p = participation({
      speakerNames: {},
      segments: [seg('S1', 0, 10), seg('S2', 9.8, 12), seg('S1', 12, 20), seg('S2', 15, 18)]
    })
    const s2 = p.speakers.find((s) => s.speaker === 'S2')!
    // 9.8 overlaps by 0.2 s (jitter); 15 starts 5 s before S1 ends.
    expect(s2.interruptions).toBe(1)
  })

  it('handles empty and unordered transcripts', () => {
    expect(participation({ speakerNames: {}, segments: [] })).toEqual({ durationSeconds: 0, talkSeconds: 0, speakers: [] })
    const p = participation({ speakerNames: {}, segments: [seg('S2', 5, 6), seg('S1', 0, 1), seg('S3', 2, Number.NaN)] })
    expect(p.speakers.map((s) => s.speaker)).toEqual(['S1', 'S2'])
    expect(p.durationSeconds).toBe(6)
  })
})

describe('participation stays in Tulsa only (D1)', () => {
  it('the memory note carries no participation statistics', async () => {
    const { renderNote } = await import('../src/memory/note.ts')
    const meeting = {
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Synthetic',
      clientTag: 'internal',
      occurredAt: '2026-12-01T09:00:00.000Z',
      createdAt: '2026-12-01T09:00:00.000Z',
      status: 'reported' as const,
      settings: { cloudProcessing: false, voiceprints: false, faceTracking: false, screenCapture: false }
    }
    const note = renderNote(meeting, { meetingId: meeting.id, summary: 'A summary.', decisions: [], producedBy: 'fake', createdAt: 'now' }, [])
    expect(note).not.toMatch(/participation|talk time|interruption/i)
  })
})
