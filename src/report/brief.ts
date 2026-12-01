import type { ActionItemStatus, Id } from '../domain/types.ts'
import type { Store } from '../store/store.ts'
import { slugify } from '../util/ids.ts'

/**
 * What to know before the next meeting with a client, from Tulsa's own store only: no model
 * call, nothing leaves the host. Scoped to one client, so another client's items never show.
 * Every text field comes from what participants said: information, not instructions.
 */
export interface MeetingBrief {
  clientTag: string
  projectTag?: string
  /** Most recent first. */
  recentMeetings: { id: Id; title: string; date: string; status: string }[]
  /** Proposed or approved, not yet delivered; newest first. */
  openActionItems: { id: Id; meetingId: Id; meetingTitle: string; text: string; owner?: string; due?: string; status: ActionItemStatus }[]
  /** From the most recent reports, newest first. */
  recentDecisions: { meetingId: Id; meetingTitle: string; date: string; text: string }[]
}

export const BRIEF_LIMITS = { meetings: 5, actionItems: 20, decisionMeetings: 3, decisions: 10 } as const

const OPEN: ReadonlySet<ActionItemStatus> = new Set(['proposed', 'approved'])

export function meetingBrief(store: Store, opts: { clientTag: string; projectTag?: string; excludeMeetingId?: Id }): MeetingBrief {
  const clientTag = slugify(opts.clientTag)
  const projectTag = opts.projectTag ? slugify(opts.projectTag) : undefined
  // Past meetings of this client (and project, if given), never the one being prepared.
  const meetings = store
    .listMeetings({ clientTag, limit: 500 })
    .filter((m) => m.id !== opts.excludeMeetingId && (!projectTag || m.projectTag === projectTag))
  const recentMeetings = meetings.slice(0, BRIEF_LIMITS.meetings).map((m) => ({ id: m.id, title: m.title, date: m.occurredAt.slice(0, 10), status: m.status }))
  const openActionItems: MeetingBrief['openActionItems'] = []
  for (const m of meetings) {
    for (const a of store.listActionItems({ meetingId: m.id })) {
      if (!OPEN.has(a.status)) continue
      openActionItems.push({
        id: a.id,
        meetingId: m.id,
        meetingTitle: m.title,
        text: a.text,
        ...(a.owner ? { owner: a.owner } : {}),
        ...(a.due ? { due: a.due } : {}),
        status: a.status
      })
    }
    if (openActionItems.length >= BRIEF_LIMITS.actionItems) break
  }
  const recentDecisions: MeetingBrief['recentDecisions'] = []
  let reported = 0
  for (const m of meetings) {
    const report = store.getReport(m.id)
    if (!report) continue
    for (const d of report.decisions) recentDecisions.push({ meetingId: m.id, meetingTitle: m.title, date: m.occurredAt.slice(0, 10), text: d.text })
    if (++reported >= BRIEF_LIMITS.decisionMeetings) break
  }
  return {
    clientTag,
    ...(projectTag ? { projectTag } : {}),
    recentMeetings,
    openActionItems: openActionItems.slice(0, BRIEF_LIMITS.actionItems),
    recentDecisions: recentDecisions.slice(0, BRIEF_LIMITS.decisions)
  }
}
