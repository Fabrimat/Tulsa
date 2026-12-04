import { describe, expect, it } from 'vitest'
import type { LiveRoomVoice } from '../../src/live/messages.ts'
import { glyphIndex, RoomModel, sharePercent, sortVoices } from '../../src/live/model.ts'

const matched = (label: string, extra: Partial<Extract<LiveRoomVoice, { state: 'matched' }>> = {}): LiveRoomVoice =>
  ({ label, state: 'matched', name: `Person ${label}`, latest: false, ...extra })

describe('sharePercent', () => {
  it('rounds, clamps and tolerates missing values', () => {
    expect(sharePercent(0.376)).toBe(38)
    expect(sharePercent(0)).toBe(0)
    expect(sharePercent(1)).toBe(100)
    expect(sharePercent(1.4)).toBe(100)
    expect(sharePercent(-0.2)).toBe(0)
    expect(sharePercent(undefined)).toBe(0)
    expect(sharePercent(Number.NaN)).toBe(0)
  })
})

describe('RoomModel roster', () => {
  it('replaces the whole roster on every snapshot', () => {
    const m = new RoomModel()
    m.apply({ type: 'room-roster', voices: [matched('Voice 1', { excerpt: 'secret words' }), matched('Voice 2')] })
    expect(m.voices.map((v) => v.label)).toEqual(['Voice 1', 'Voice 2'])
    m.apply({ type: 'room-roster', voices: [{ label: 'Voice 1', state: 'excluded' }] })
    expect(m.voices).toEqual([{ label: 'Voice 1', state: 'excluded' }])
    expect(JSON.stringify(m.voices)).not.toContain('secret words')
  })

  it('pills-paused clears pills, utterances and identities, not the roster', () => {
    const m = new RoomModel()
    m.apply({ type: 'room-roster', voices: [matched('Voice 1')] })
    m.apply({ type: 'names', names: { A: 'Mara' }, onCamera: ['Mara'] })
    m.apply({ type: 'utterance', at: 1, durationMs: 500, speaker: 'A', text: 'hello' })
    m.apply({ type: 'pill', pill: { id: 'p1', kind: 'topic', text: 'x', at: 1 } })
    expect(m.utterances).toHaveLength(1)
    m.apply({ type: 'pills-paused' })
    expect(m.utterances).toEqual([])
    expect(m.pills).toEqual([])
    expect(m.names).toEqual({})
    expect(m.onCamera).toEqual([])
    expect(m.voices).toHaveLength(1)
  })

  it('bounds the utterance list', () => {
    const m = new RoomModel()
    for (let i = 0; i < 500; i++) m.apply({ type: 'utterance', at: i, durationMs: 1, speaker: 'A', text: String(i) })
    expect(m.utterances.length).toBeLessThanOrEqual(200)
    expect(m.utterances.at(-1)?.text).toBe('499')
  })

  it('tracks ended and error messages', () => {
    const m = new RoomModel()
    m.apply({ type: 'error', message: 'boom' })
    m.apply({ type: 'room-ended' })
    expect(m.error).toBe('boom')
    expect(m.ended).toBe(true)
  })
})

describe('speaking and recency', () => {
  it('a voice speaks only while its latest turn is recent', () => {
    const m = new RoomModel(8000)
    m.apply({ type: 'room-roster', voices: [matched('Voice 1', { latest: true, turns: 1 })] }, 1000)
    const v = m.voices[0] as LiveRoomVoice
    expect(m.speaking(v, 5000)).toBe(true)
    expect(m.speaking(v, 9001)).toBe(false)
    // An identical snapshot is not new speech.
    m.apply({ type: 'room-roster', voices: [matched('Voice 1', { latest: true, turns: 1 })] }, 9000)
    expect(m.speaking(v, 9001)).toBe(false)
    m.apply({ type: 'room-roster', voices: [matched('Voice 1', { latest: true, turns: 2 })] }, 9500)
    expect(m.speaking(v, 9501)).toBe(true)
  })

  it('excluded and unverified voices never speak', () => {
    const m = new RoomModel()
    expect(m.speaking({ label: 'Voice 1', state: 'excluded' })).toBe(false)
  })

  it('recent order follows who spoke last and survives snapshots', () => {
    const m = new RoomModel()
    m.apply({ type: 'room-roster', voices: [matched('Voice 1', { latest: true, turns: 1 }), matched('Voice 2', { turns: 1 })] }, 1)
    m.apply({ type: 'room-roster', voices: [matched('Voice 1', { turns: 1 }), matched('Voice 2', { latest: true, turns: 2 })] }, 2)
    expect(m.sorted('recent').map((v) => v.label)).toEqual(['Voice 2', 'Voice 1'])
    m.apply({ type: 'room-roster', voices: [matched('Voice 1', { turns: 1 }), matched('Voice 2', { turns: 2 })] }, 3)
    expect(m.sorted('recent').map((v) => v.label)).toEqual(['Voice 2', 'Voice 1'])
  })
})

describe('sortVoices', () => {
  const voices: LiveRoomVoice[] = [
    { label: 'Voice 1', state: 'unverified' },
    matched('Voice 2', { share: 0.2 }),
    matched('Voice 3', { share: 0.5 }),
    { label: 'Voice 4', state: 'excluded' },
    matched('Voice 5', { share: 0.2 })
  ]

  it('keeps detection order as given', () => {
    expect(sortVoices(voices, 'detection').map((v) => v.label)).toEqual(['Voice 1', 'Voice 2', 'Voice 3', 'Voice 4', 'Voice 5'])
  })

  it('sorts by talk time, stable on ties, non-matched last', () => {
    expect(sortVoices(voices, 'talk').map((v) => v.label)).toEqual(['Voice 3', 'Voice 2', 'Voice 5', 'Voice 1', 'Voice 4'])
  })

  it('sorts by recency with a stable detection tie-break', () => {
    const rank: Record<string, number> = { 'Voice 5': 3, 'Voice 2': 1 }
    expect(sortVoices(voices, 'recent', (l) => rank[l] ?? 0).map((v) => v.label)).toEqual(['Voice 5', 'Voice 2', 'Voice 3', 'Voice 1', 'Voice 4'])
  })

  it('does not mutate its input', () => {
    const copy = [...voices]
    sortVoices(voices, 'talk')
    expect(voices).toEqual(copy)
  })
})

describe('glyphIndex', () => {
  it('uses the voice number so a voice keeps its mark', () => {
    expect(glyphIndex('Voice 1')).toBe(0)
    expect(glyphIndex('Voice 12')).toBe(11)
    expect(glyphIndex('Guest')).toBe(glyphIndex('Guest'))
  })
})
