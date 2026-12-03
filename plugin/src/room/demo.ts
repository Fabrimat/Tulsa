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

const replies = [
  'Two first-time visitors have offered to try the route.',
  'I have the route file ready for printing.',
  'The first group can meet us at the side entrance.',
  'Moving this bench gives us enough clearance.',
  'The larger labels are readable from the far wall.',
  'The smaller workshop is available after lunch.',
  'I added a column for the second group’s feedback.',
  'We have enough spare materials for another session.'
]

export function createDemo(count: number) {
  const voices: Voice[] = Array.from({ length: count }, (_, index) => {
    const excluded = (index === 1 && count === 3) || index === 4
    return {
      id: String(index),
      name: excluded ? `Voice ${index + 1}` : names[index] ?? `Voice ${index + 1}`,
      uncertain: index === 2 || index === 7 || index >= names.length,
      confidence: excluded ? undefined : index === 2 || index === 7 || index >= names.length ? 61 + index % 12 : 98 - index % 9,
      excluded
    }
  })
  const room = new RoomScore(voices)
  const topics = ['Wayfinding', 'Printed route', 'Visitor testing', 'Floor plan', 'Label design', 'Room booking', 'Feedback', 'Materials']
  const actions: Record<number, string> = { 1: 'Bring the printed route Thursday', 5: 'Check rooms after lunch' }
  const included = voices.filter(voice => !voice.excluded)
  let step = 0

  function emit(speakers: Voice[]): void {
    const turns: Turn[] = speakers.map((speaker, offset) => {
      const index = Number(speaker.id)
      const subject = index % lines.length
      return {
        id: `${step}-${offset}`, voiceId: speaker.id, seconds: step * 8,
        duration: 2 + (index + step) % 6, topic: topics[subject],
        action: actions[subject], text: (step % 2 ? replies : lines)[subject] ?? ''
      }
    })
    step++
    room.receive(turns)
  }

  function advance(): void {
    const available = room.voices.filter(voice => !voice.excluded)
    const first = step % available.length
    const primary = available[first]
    const next = available[(first + 1) % available.length]
    if (!primary) return emit([])
    emit(step % 5 === 2 && next && next !== primary ? [primary, next] : [primary])
  }

  // Open mid-meeting with history for every included voice.
  for (const voice of included) emit([voice])
  included.forEach((voice, index) => {
    if (index % 2 === 0) emit([voice])
  })
  const first = included[0]
  const other = included[Math.min(2, included.length - 1)]
  if (first && other && first !== other) emit([first, other])
  return { room, advance }
}
