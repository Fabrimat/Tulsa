// Synthetic rosters for previews and e2e screenshots (RoomViewOptions.demo). Invented names only.
import type { LiveRoomVoice } from './messages.ts'

const NAMES = [
  'Mara Chen', 'Jon Bell', 'Leila Okafor', 'Ravi Singh', 'Nora Ellis', 'Theo Ruiz', 'Ada Grant', 'Idris Khan',
  'Lina Moss', 'Noah Park', 'Mina Ford', 'Pia Cole', 'Sol Reed', 'Hana Lin', 'Ivo Gray', 'Omar Hale',
  'Ana Cruz', 'Nico Ray', 'Wren Doyle', 'Kai Mercer'
]

const EXCERPTS = [
  'Could we test the wayfinding with people who have never visited the workshop?',
  'I can bring the printed route on Thursday and take notes at the entrance.',
  'Let us give the first group the signs before we explain how the route works.',
  'We should leave a clear path between the bench and the display boards, wide enough for a wheelchair and a trolley at the same time.',
  'Can we try a larger type size on the labels across the back wall?',
  'I will check which rooms are free after lunch.',
  'We can gather the feedback on one sheet so the next group can compare it.',
  'Please keep the spare materials by the door for the second session.'
]

/** Deterministic roster: `count` voices with a speaker now, unverified, excluded and corrected ones. */
export function demoVoices(count: number): LiveRoomVoice[] {
  const n = Math.max(1, Math.min(32, Math.floor(count)))
  // Which indexes are not plain matched voices. Rooms of 3 stay readable: no excluded voice.
  const unverified = new Set(n >= 3 ? [2, 9, 13, 18].filter((i) => i < n && (n > 3 || i === 2)) : [])
  const excluded = new Set(n > 3 ? [4, 11, 16].filter((i) => i < n) : [])
  const weights = Array.from({ length: n }, (_, i) => (unverified.has(i) || excluded.has(i) ? 0 : 1 + ((n - i) * 7) % 11))
  const total = weights.reduce((a, b) => a + b, 0) || 1
  const speaking = n > 1 ? 1 : 0
  return Array.from({ length: n }, (_, i): LiveRoomVoice => {
    const label = `Voice ${i + 1}`
    if (excluded.has(i)) return { label, state: 'excluded' }
    if (unverified.has(i)) return { label, state: 'unverified' }
    const share = Math.round(((weights[i] ?? 0) / total) * 1000) / 1000
    return {
      label, state: 'matched',
      name: NAMES[i % NAMES.length] ?? label,
      ...(i === 1 ? { alias: 'Jonathan Bell' } : {}),
      matchScore: Math.round((0.93 - ((i * 5) % 17) / 100) * 100) / 100,
      latest: i === speaking,
      turns: 2 + ((i * 3) % 9),
      share,
      overlappingStarts: i % 4 === 3 ? 1 : 0,
      ...(i % 6 !== 5 ? { excerpt: EXCERPTS[i % EXCERPTS.length] } : {}),
      ...(i === 0 ? { mergeTargets: ['Voice 2'] } : {})
    }
  })
}

/** People "seen on camera" in the demo (room mode normally leaves this empty). */
export function demoOnCamera(count: number): string[] {
  return count > 3 ? [NAMES[0] ?? '', NAMES[3] ?? ''].filter(Boolean) : []
}
