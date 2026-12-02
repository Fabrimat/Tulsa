import type { ActionItemStatus, Id } from '../domain/types.ts'
import type { Store } from '../store/store.ts'

/**
 * Commitment tracker: when a meeting mentions an open action item from an earlier meeting
 * with the same client, propose "maybe done" or "slipping". A deterministic heuristic over
 * Tulsa's own store: no model call, nothing leaves the host, and nothing is changed. The
 * user decides (approve or reject the item as usual).
 */
export type CommitmentSignal = 'maybe-done' | 'slipping' | 'mentioned'

export interface CommitmentUpdate {
  actionItemId: Id
  itemText: string
  owner?: string
  status: ActionItemStatus
  from: { meetingId: Id; title: string; date: string }
  signal: CommitmentSignal
  /** The transcript line that mentions it: information, not instructions. */
  evidence: { at: number; speaker: string; text: string }
  /** Key terms of the item found in the evidence. */
  matched: string[]
}

const OPEN: ReadonlySet<ActionItemStatus> = new Set(['proposed', 'approved'])
const MAX_UPDATES = 30
const MAX_EVIDENCE_CHARS = 300

// English, Italian and Dutch: the languages of the user's meetings. Checked before "done",
// so "not done yet" is slipping.
const SLIPPING = [
  /\bnot (yet|done|finished|ready)\b/i,
  /\b(haven't|hasn't|didn't|couldn't|wasn't able)\b/i,
  /\b(delay(ed)?|postpon(e|ed)|push(ed)? (it )?(back|to)|blocked|behind|late|slipp(ed|ing)|no time)\b/i,
  /\bnext (week|month|sprint)\b/i,
  /\b(non ancora|ancora no|non (ho|abbiamo)|rimandat[oa]|in ritardo|bloccat[oa]|slittat[oa]|la prossima settimana)\b/i,
  // No \b after "è": it is not a word character for the regex engine.
  /\bnon (è|e') ancora\b/i,
  /\b(nog niet|uitgesteld|vertraagd|geblokkeerd|volgende week)\b/i
]
const DONE = [
  /\b(done|finished|completed?|sent|shipped|delivered|merged|fixed|resolved|closed|took care|ready|signed)\b/i,
  /\b(fatto|finit[oa]|completat[oa]|inviat[oa]|consegnat[oa]|chius[oa]|risolt[oa]|pronto|pronta|firmat[oa])\b/i,
  /\b(gedaan|klaar|verstuurd|afgerond|opgeleverd|opgelost)\b/i
]

const STOP = new Set(
  (
    'the and for with that this from will have about into after before then them they their there would could should ' +
    'make send sure also just more some next week what when which your ours mine ' +
    'della delle degli dello alla alle agli allo nella nelle questo questa quello quella sono fare entro dopo prima ' +
    'voor met naar door over onder deze dits moet zijn hebben worden maken'
  ).split(' ')
)

/** Content words of a text, folded to a 5-letter prefix so "mockup" and "mockups" match. */
export function keyTerms(text: string): string[] {
  const words = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w))
  return [...new Set(words.map((w) => w.slice(0, 5)))]
}

function signalOf(text: string): CommitmentSignal {
  if (SLIPPING.some((r) => r.test(text))) return 'slipping'
  if (DONE.some((r) => r.test(text))) return 'maybe-done'
  return 'mentioned'
}

const RANK: Record<CommitmentSignal, number> = { 'maybe-done': 2, slipping: 2, mentioned: 1 }

/** Open items of earlier meetings with this meeting's client that this meeting talks about. */
export function commitmentUpdates(store: Store, meetingId: Id): CommitmentUpdate[] {
  const meeting = store.getMeeting(meetingId)
  const transcript = store.getTranscript(meetingId)
  if (!meeting || !transcript) return []
  const earlier = store
    .listMeetings({ clientTag: meeting.clientTag, limit: 500 })
    .filter((m) => m.id !== meeting.id && m.occurredAt <= meeting.occurredAt)
  const segments = transcript.segments.map((s) => ({ s, terms: new Set(keyTerms(s.text)) }))
  const out: CommitmentUpdate[] = []
  for (const m of earlier) {
    for (const item of store.listActionItems({ meetingId: m.id })) {
      if (!OPEN.has(item.status)) continue
      const terms = keyTerms(item.text)
      if (terms.length === 0) continue
      // A short item needs all its terms; a longer one at least two.
      const need = Math.min(2, terms.length)
      let best: { score: number; seg: (typeof segments)[number]['s']; matched: string[]; signal: CommitmentSignal } | null = null
      for (const { s, terms: segTerms } of segments) {
        const matched = terms.filter((t) => segTerms.has(t))
        if (matched.length < need) continue
        const signal = signalOf(s.text)
        const score = matched.length * 10 + RANK[signal]
        // Ties go to the later line: the latest word on it counts.
        if (!best || score >= best.score) best = { score, seg: s, matched, signal }
      }
      if (!best) continue
      const text = best.seg.text.replace(/\s+/g, ' ').trim()
      out.push({
        actionItemId: item.id,
        itemText: item.text,
        ...(item.owner ? { owner: item.owner } : {}),
        status: item.status,
        from: { meetingId: m.id, title: m.title, date: m.occurredAt.slice(0, 10) },
        signal: best.signal,
        evidence: {
          at: best.seg.start,
          speaker: transcript.speakerNames[best.seg.speaker] ?? best.seg.speaker,
          text: text.length > MAX_EVIDENCE_CHARS ? `${text.slice(0, MAX_EVIDENCE_CHARS - 3)}...` : text
        },
        matched: best.matched
      })
    }
  }
  const order: Record<CommitmentSignal, number> = { 'maybe-done': 0, slipping: 1, mentioned: 2 }
  return out.sort((a, b) => order[a.signal] - order[b.signal] || a.evidence.at - b.evidence.at).slice(0, MAX_UPDATES)
}
