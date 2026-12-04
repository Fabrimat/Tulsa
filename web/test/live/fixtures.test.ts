import { describe, expect, it } from 'vitest'
import { demoVoices } from '../../src/live/fixtures.ts'
import { parseServerMessage } from '../../src/live/messages.ts'
import { sharePercent } from '../../src/live/model.ts'

describe('demo rosters', () => {
  it.each([3, 8, 20])('has %i voices with a speaker, an unverified voice and a correction', (n) => {
    const voices = demoVoices(n)
    expect(voices).toHaveLength(n)
    expect(new Set(voices.map((v) => v.label)).size).toBe(n)
    expect(voices.filter((v) => v.state === 'matched' && v.latest)).toHaveLength(1)
    expect(voices.some((v) => v.state === 'unverified')).toBe(true)
    expect(voices.some((v) => v.state === 'matched' && v.alias)).toBe(true)
    expect(voices.some((v) => v.state === 'excluded')).toBe(n > 3)
  })

  it('shares add up to about 100% and survive the real parser', () => {
    for (const n of [3, 8, 20]) {
      const voices = demoVoices(n)
      const total = voices.reduce((sum, v) => sum + (v.state === 'matched' ? sharePercent(v.share) : 0), 0)
      expect(Math.abs(total - 100)).toBeLessThanOrEqual(n)
      const parsed = parseServerMessage(JSON.stringify({ type: 'room-roster', voices }))
      expect(parsed?.type === 'room-roster' && parsed.voices.length).toBe(n)
    }
  })

  it('excluded voices carry no identity', () => {
    for (const v of demoVoices(20)) if (v.state === 'excluded') expect(Object.keys(v).sort()).toEqual(['label', 'state'])
  })
})
