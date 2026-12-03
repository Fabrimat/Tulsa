import { RoomScore, type Turn, type Voice } from './score-model.ts'

const names = ['Mara Chen', 'Jon Bell', 'Voice 3', 'Leila Okafor', 'Ravi Singh', 'Nora Ellis', 'Theo Ruiz', 'Voice 8', 'Ada Grant', 'Idris Khan', 'Lina Moss', 'Noah Park', 'Mina Ford', 'Pia Cole', 'Sol Reed', 'Hana Lin', 'Ivo Gray', 'Omar Hale', 'Ana Cruz', 'Nico Ray']
const lines = [
  'Could we test the wayfinding with people who have never visited the workshop?',
  'I can bring the printed route on Thursday and take notes at the entrance.',
  'Let’s give the first group the signs before we explain how the route works.',
  'We should leave a clear path between the bench and the display boards.',
  'Can we try a larger type size on the labels across the back wall?',
  'I’ll check which rooms are free after lunch.',
  'We can gather the feedback on one sheet so the next group can compare it.',
  'Please keep the spare materials by the door for the second session.'
]

export function createDemo(count: number) {
  const voices: Voice[] = Array.from({ length: count }, (_, index) => {
    const excluded = (index === 1 && count === 3) || index === 4
    return {
      id: String(index),
      name: excluded ? `Voice ${index + 1}` : names[index] ?? `Voice ${index + 1}`,
      uncertain: index === 2 || index === 7 || index >= names.length,
      excluded
    }
  })
  const room = new RoomScore(voices)
  let step = 0

  function advance(): void {
    const index = step === 1 ? (count === 3 ? 2 : 1) : step < 3 ? 0 : (step - 1) % count
    const speakers = step % 5 === 2 ? [index, count > 2 ? 2 : 1] : [index]
    const turns: Turn[] = speakers.map((speaker, offset) => ({
      id: `${step}-${offset}`,
      voiceId: String(speaker),
      seconds: 27 + step * 6,
      text: lines[(step + offset) % lines.length] ?? ''
    }))
    step++
    room.receive(turns)
  }

  for (let index = 0; index < 3; index++) advance()
  return { room, advance }
}
