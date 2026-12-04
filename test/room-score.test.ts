import { describe, expect, it } from 'vitest'
import { RoomScore } from '../plugin/src/room/score-model.ts'

function fixture() {
  return new RoomScore([
    { id: 'm', name: 'Mara' },
    { id: 'x', name: 'Voice 2', excluded: true },
    { id: 'v', name: 'Voice 3', uncertain: true },
    { id: 'n', name: 'Nora' }
  ])
}

describe('synthetic room score', () => {
  it('keeps excluded voices out of the transcript, activity and correction actions', () => {
    const room = fixture()
    room.receive([
      { id: '1', voiceId: 'm', seconds: 1, text: 'Public fixture' },
      { id: '2', voiceId: 'x', seconds: 1, text: 'Excluded fixture' }
    ])
    room.receive([{ id: '3', voiceId: 'x', seconds: 2, text: 'Another excluded fixture' }])
    expect(room.active).toEqual(['m'])
    expect(room.recent.map((turn) => turn.id)).toEqual(['1'])
    expect(room.latest('x')).toBeUndefined()
    expect(room.rename('x', 'Edited')).toBe(false)
    expect(room.merge('x', 'm')).toBe(false)
    expect(room.merge('m', 'x')).toBe(false)
    expect(room.voices.map((voice) => voice.name)).toEqual(['Mara', 'Voice 2', 'Voice 3', 'Nora'])
  })

  it('keeps roster order and resolves history and future turns across chained merges', () => {
    const room = fixture()
    room.receive([
      { id: '1', voiceId: 'v', seconds: 1, text: 'First fixture' },
      { id: '2', voiceId: 'm', seconds: 1, text: 'Overlapping fixture' }
    ])
    expect(room.active).toEqual(['v', 'm'])
    expect(room.rename('v', ' Vale ')).toBe(true)
    expect(room.voices[2]).toMatchObject({ name: 'Vale', uncertain: false })
    expect(room.merge('v', 'm')).toBe(true)
    expect(room.active).toEqual(['m'])
    expect(room.merge('m', 'n')).toBe(true)
    room.receive([{ id: '3', voiceId: 'v', seconds: 2, text: 'Later fixture' }])
    expect(room.recent.map((turn) => turn.voiceId)).toEqual(['n', 'n', 'n'])
    expect(room.latest('n')?.id).toBe('3')
    expect(room.voices.map((voice) => voice.id)).toEqual(['x', 'n'])
  })
})

it('withholds excluded metrics and annotations after playback and label corrections', () => {
  const room = fixture()
  room.receive([
    { id: 'm', voiceId: 'm', seconds: 1, duration: 3, action: 'Print map', text: 'Public' },
    { id: 'v', voiceId: 'v', seconds: 1, duration: 2, topic: 'Route', text: 'Overlap' }
  ])
  expect(room.part('v')).toMatchObject({ seconds: 2, turns: 1, overlaps: 1 })
  room.merge('v', 'm')
  expect(room.part('m')).toMatchObject({ seconds: 5, turns: 2, topics: new Set(['Route']), actions: new Set(['Print map']) })
  room.exclude('m')
  room.receive([{ id: 'next', voiceId: 'v', seconds: 5, text: 'Hidden' }])
  expect(room.part('m')).toBeUndefined()
  expect(room.latest('m')).toBeUndefined()
  expect(room.voices.find(voice => voice.id === 'm')?.name).toBe('Voice 1')
  expect(room.recent).toEqual([])
})

it('removes overlap evidence from remaining voices after an alias is excluded', () => {
  const room = fixture()
  room.receive([
    { id: 'm', voiceId: 'm', seconds: 1, text: 'Public' },
    { id: 'v', voiceId: 'v', seconds: 1, text: 'Private' }
  ])
  room.merge('v', 'n')
  room.exclude('n')
  expect(room.part('m')?.overlaps).toBe(0)
})
