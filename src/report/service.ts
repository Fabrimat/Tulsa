import type { ActionItem, Id, Meeting, Report } from '../domain/types.ts'
import { authorize, excludedPeople } from '../privacy/policy.ts'
import type { Store } from '../store/store.ts'
import type { ActionItemSink } from '../actions/sink.ts'
import { writeNote } from '../memory/note.ts'
import { nowIso } from '../util/ids.ts'
import { log } from '../util/log.ts'
import type { LlmProvider } from './llm.ts'

export interface ReportDeps {
  store: Store
  llm: LlmProvider
  /** Root of central memory (~/memory). Omit to skip the note. */
  memoryRoot?: string
  /** Where action items are proposed. Omit to keep them only in Tulsa. */
  sink?: ActionItemSink
}

export interface ReportResult {
  report: Report
  actionItems: ActionItem[]
  notePath?: string
  proposed: number
}

export class ReportError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'ReportError'
    this.status = status
  }
}

/**
 * Transcript -> report -> memory note -> proposed action items. Every step is
 * authorized and lands in the processing ledger. Re-running replaces the report
 * and adds only items that were not proposed before (same text).
 */
export class ReportService {
  readonly #d: ReportDeps

  constructor(deps: ReportDeps) {
    this.#d = deps
  }

  #meeting(id: Id): Meeting {
    const m = this.#d.store.getMeeting(id)
    if (!m) throw new ReportError(`Meeting ${id} not found`, 404)
    return m
  }

  #requireOutputAllowed(
    meetingId: Id,
    message = 'Report output unavailable while Tulsa cannot verify participant exclusions'
  ): void {
    const { store } = this.#d
    if (excludedPeople(store.listNotices(meetingId), store.biometricOptOuts()).size) {
      throw new ReportError(message, 409)
    }
  }

  async generate(meetingId: Id): Promise<ReportResult> {
    const { store, llm } = this.#d
    const meeting = this.#meeting(meetingId)
    this.#requireOutputAllowed(meetingId)
    const transcript = store.getTranscript(meetingId)
    if (!transcript || transcript.segments.length === 0) {
      throw new ReportError(`Meeting ${meetingId} has no transcript yet`, 409)
    }
    const auth = authorize({ meeting, step: 'llm-report', location: llm.location })

    store.setMeetingStatus(meetingId, 'reporting')
    const started = Date.now()
    let draft
    try {
      draft = await llm.summarize(auth, { meeting, transcript })
    } catch (err) {
      store.setMeetingStatus(meetingId, 'failed')
      log('error', 'report.llm_failed', { meetingId, provider: llm.name, error: (err as Error).name })
      throw err
    }
    store.recordProcessing({ meetingId, step: 'llm-report', location: llm.location, detail: llm.name })

    try {
      this.#requireOutputAllowed(meetingId)
    } catch (err) {
      if (store.getMeeting(meetingId)?.status === 'reporting') store.setMeetingStatus(meetingId, meeting.status)
      throw err
    }
    const report: Report = {
      meetingId,
      summary: draft.summary,
      decisions: draft.decisions.map((text) => ({ text })),
      producedBy: `llm:${llm.name}`,
      createdAt: nowIso()
    }
    store.saveReport(report)

    const existing = new Set(store.listActionItems({ meetingId }).map((i) => normalize(i.text)))
    for (const a of draft.actionItems) {
      if (!a.text.trim() || existing.has(normalize(a.text))) continue
      store.addActionItem({ meetingId, text: a.text.trim(), owner: a.owner, due: a.due })
      existing.add(normalize(a.text))
    }
    store.setMeetingStatus(meetingId, 'reported')

    const notePath = await this.writeMemoryNote(meetingId)
    const proposed = await this.proposeActionItems(meetingId)
    log('info', 'report.done', {
      meetingId,
      provider: llm.name,
      decisions: report.decisions.length,
      actionItems: store.listActionItems({ meetingId }).length,
      proposed,
      note: Boolean(notePath),
      ms: Date.now() - started
    })
    this.#requireOutputAllowed(meetingId)
    return { report, actionItems: store.listActionItems({ meetingId }), notePath, proposed }
  }

  /** (Re)writes the memory note, e.g. after an approval changed an item's status. */
  async writeMemoryNote(meetingId: Id): Promise<string | undefined> {
    const { store, memoryRoot } = this.#d
    if (!memoryRoot) return undefined
    const meeting = this.#meeting(meetingId)
    const report = store.getReport(meetingId)
    if (!report) return undefined
    this.#requireOutputAllowed(meetingId)
    const auth = authorize({ meeting, step: 'memory-note', location: 'local' })
    const path = await writeNote(auth, memoryRoot, meeting, report, store.listActionItems({ meetingId }), [
      ...store.listProcessing(meetingId),
      { meetingId, step: 'memory-note', location: 'local', at: nowIso() }
    ], () => this.#requireOutputAllowed(meetingId))
    store.recordProcessing({ meetingId, step: 'memory-note', location: 'local', detail: path })
    return path
  }

  /** Proposes every item still `proposed` and not yet surfaced. Returns how many. */
  async proposeActionItems(meetingId: Id): Promise<number> {
    const { store, sink } = this.#d
    if (!sink) return 0
    const meeting = this.#meeting(meetingId)
    const auth = authorize({ meeting, step: 'action-proposal', location: 'local' })
    let count = 0
    try {
      for (const item of store.listActionItems({ meetingId, status: 'proposed' })) {
        if (item.proposalRef) continue
        this.#requireOutputAllowed(meetingId)
        try {
          const ref = await sink.propose(auth, meeting, item)
          store.setActionItemStatus(item.id, 'proposed', ref)
          count++
        } catch (err) {
          // Leave it unproposed; a later call retries. Never fail the report for this.
          log('warn', 'report.propose_failed', { meetingId, itemId: item.id, sink: sink.name, error: (err as Error).name })
          // Not the message: CLI errors echo their arguments, which contain item text.
        }
      }
    } finally {
      if (count > 0) store.recordProcessing({ meetingId, step: 'action-proposal', location: 'local', detail: `${sink.name}, ${count} item(s)` })
    }
    return count
  }

  /** Records the user's answer. Approval does not deliver anything by itself. */
  async decide(itemId: Id, decision: 'approved' | 'rejected', meetingId?: Id): Promise<ActionItem> {
    const { store } = this.#d
    const updated = store.withWriteTransaction(() => {
      const item = store.listActionItems({ meetingId }).find((i) => i.id === itemId)
      if (!item) throw new ReportError(`Action item ${itemId} not found`, 404)
      this.#requireOutputAllowed(item.meetingId)
      if (item.status !== 'proposed') throw new ReportError(`Action item is already ${item.status}`, 409)
      const updated = store.decideActionItemAsHuman(itemId, decision)
      if (!updated) throw new ReportError('Action item is no longer proposed', 409)
      return updated
    })
    await this.writeMemoryNote(updated.meetingId).catch((err: unknown) =>
      log('warn', 'report.decision_note_failed', { itemId, error: (err as Error).name })
    )
    this.#requireOutputAllowed(
      updated.meetingId,
      'Decision recorded. Action item output unavailable while Tulsa cannot verify participant exclusions.'
    )
    return updated
  }
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim()
}
