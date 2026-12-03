import { describe, expect, it } from 'vitest'
import { RoomRoster, type RoomMatch } from '../src/live/room-roster.ts'

const ada = { personId: 'ada', name: 'Ada', score: 0.94 }
const li = { personId: 'li', name: 'Li', score: 0.91 }

describe('live room roster projection', () => {
  it('uses only allowed attributed spans for metrics and clears excerpts and overlap on exclusion', () => {
    const roster = new RoomRoster()
    roster.receive({ speaker: 'a', start: 1, end: 5, text: 'Ada fixture', speakerAttributed: true })
    roster.receive({ speaker: 'b', start: 4, end: 6, text: 'Li overlap fixture', speakerAttributed: true })
    roster.receive({ speaker: 'b', start: 9, end: 11, text: 'Li latest fixture', speakerAttributed: true })
    const matches = new Map<string, RoomMatch>([['a', ada], ['b', li]])
    expect(roster.snapshot(matches, matches, new Set(), true)).toEqual([
      { label: 'Voice 1', state: 'matched', name: 'Ada', matchScore: 0.94, latest: false, turns: 1, share: 0.5, overlappingStarts: 0 },
      { label: 'Voice 2', state: 'matched', name: 'Li', matchScore: 0.91, latest: true, turns: 2, share: 0.5, overlappingStarts: 1, excerpt: 'Li latest fixture' }
    ])
    const authorized = new Map([['b', li]])
    expect(roster.snapshot(authorized, matches, new Set(['ada']), false)).toEqual([
      { label: 'Voice 1', state: 'excluded' },
      { label: 'Voice 2', state: 'matched', name: 'Li', matchScore: 0.91, latest: true, turns: 2, share: 1, overlappingStarts: 0 }
    ])
  })

  it('merges only the same authorized identity and removes corrections when it is withdrawn', () => {
    const roster = new RoomRoster()
    roster.receive({ speaker: 'a', start: 0, end: 3, text: 'First fixture', speakerAttributed: true })
    roster.receive({ speaker: 'b', start: 7, end: 8, text: 'Second fixture', speakerAttributed: true })
    roster.receive({ speaker: 'c', start: 10, end: 11, text: 'Unattributed fixture' })
    expect(roster.canIdentify('c')).toBe(false)
    const different = new Map([['a', ada], ['b', li]])
    expect(roster.merge('Voice 1', 'Voice 2', different)).toBe(false)
    expect(roster.rename('Voice 3', 'Unsafe', different)).toBe(false)
    const same = new Map([['a', ada], ['b', ada]])
    expect(roster.snapshot(same, same, new Set(), true)[0]).toMatchObject({ mergeTargets: ['Voice 2'] })
    expect(roster.rename('Voice 2', 'Session name', same)).toBe(true)
    expect(roster.merge('Voice 1', 'Voice 2', same)).toBe(true)
    expect(roster.snapshot(same, same, new Set(), true)).toEqual([
      { label: 'Voice 2', state: 'matched', name: 'Ada', alias: 'Session name', matchScore: 0.94, latest: true, turns: 2, share: 1, overlappingStarts: 0 },
      { label: 'Voice 3', state: 'unverified' }
    ])
    expect(roster.snapshot(new Map(), same, new Set(['ada']), false)).toEqual([
      { label: 'Voice 1', state: 'excluded' }, { label: 'Voice 2', state: 'excluded' }, { label: 'Voice 3', state: 'unverified' }
    ])
  })

  it.each([['Voice 1', 'Voice 2'], ['Voice 2', 'Voice 1']])('withholds overlapping excerpts after merging %s into %s', (source, target) => {
    const roster = new RoomRoster()
    roster.receive({ speaker: 'a', start: 0, end: 4, text: 'First overlapping fixture', speakerAttributed: true })
    roster.receive({ speaker: 'b', start: 3, end: 6, text: 'Second overlapping fixture', speakerAttributed: true })
    const matches = new Map([['a', ada], ['b', ada]])
    expect(roster.snapshot(matches, matches, new Set(), true).every((voice) => !('excerpt' in voice))).toBe(true)

    expect(roster.merge(source, target, matches)).toBe(true)
    const merged = roster.snapshot(matches, matches, new Set(), true)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ label: target, latest: true })
    expect(merged[0]).not.toHaveProperty('excerpt')

    roster.receive({ speaker: 'b', start: 7, end: 8, text: 'Uncontested fixture', speakerAttributed: true })
    expect(roster.snapshot(matches, matches, new Set(), true)[0]).toMatchObject({ label: target, excerpt: 'Uncontested fixture' })
  })
})
