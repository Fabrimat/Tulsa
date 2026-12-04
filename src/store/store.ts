import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ActionItem,
  ActionItemStatus,
  BiometricKind,
  BiometricTemplateInfo,
  ConsentState,
  Id,
  Meeting,
  MeetingStatus,
  NoticeChannel,
  Participant,
  ParticipantNotice,
  Person,
  ProcessingEvent,
  ProcessingSettings,
  Report,
  Transcript
} from '../domain/types.ts'
import { newId, nowIso, slugify } from '../util/ids.ts'
import type { TemplateCipher } from '../privacy/template-cipher.ts'
import { MIGRATIONS } from './migrations.ts'

export interface NewMeeting {
  title: string
  clientTag: string
  projectTag?: string
  occurredAt?: string
  /** `cloudProcessing` is required: the user must choose. Biometrics default off. */
  settings: Pick<ProcessingSettings, 'cloudProcessing'> & Partial<ProcessingSettings>
  source?: string
}

type Row = Record<string, unknown>

export interface FaceAppearance {
  personId: Id
  /** Per-meeting face track label, e.g. "F2". */
  track: string
  start: number
  end: number
  score: number
}

export interface SearchHit {
  meetingId: Id
  title: string
  clientTag: string
  occurredAt: string
  field: 'title' | 'summary' | 'decision' | 'action-item' | 'transcript'
  snippet: string
  actionItemId?: Id
  /** Seconds, for transcript hits. */
  at?: number
  speaker?: string
}

const str = (v: unknown): string => String(v)
const optStr = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v))

/**
 * Tulsa's own storage: one SQLite file plus a media folder. Raw audio and
 * transcripts never leave it; only distilled notes are written to memory.
 */
export class Store {
  readonly db: DatabaseSync
  readonly mediaDir: string
  readonly #cipher: TemplateCipher | undefined
  readonly #optOutListeners = new Set<() => void>()

  constructor(opts: { dataDir: string; cipher?: TemplateCipher; inMemory?: boolean }) {
    if (!opts.inMemory) mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
    this.mediaDir = join(opts.dataDir, 'media')
    this.db = new DatabaseSync(opts.inMemory ? ':memory:' : join(opts.dataDir, 'tulsa.db'))
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    this.#cipher = opts.cipher
    this.#migrate()
  }

  close(): void {
    this.db.close()
  }

  onBiometricOptOut(listener: () => void): () => void {
    this.#optOutListeners.add(listener)
    return () => this.#optOutListeners.delete(listener)
  }

  /** Run synchronous policy reads and their dependent writes under one SQLite writer lock. */
  withWriteTransaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  #migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
    const row = this.db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as Row | undefined
    const current = Number(row?.v ?? 0)
    for (const [i, sql] of MIGRATIONS.entries()) {
      const version = i + 1
      if (version <= current) continue
      this.db.exec('BEGIN')
      try {
        this.db.exec(sql)
        this.db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(version)
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    }
  }

  // ---- meetings -----------------------------------------------------------

  createMeeting(input: NewMeeting): Meeting {
    const clientTag = slugify(input.clientTag)
    if (!clientTag) throw new Error('clientTag is required')
    if (typeof input.settings?.cloudProcessing !== 'boolean') {
      throw new Error('settings.cloudProcessing must be set explicitly')
    }
    const now = nowIso()
    const meeting: Meeting = {
      id: newId(),
      title: input.title.trim() || 'Untitled meeting',
      clientTag,
      projectTag: input.projectTag ? slugify(input.projectTag) : undefined,
      occurredAt: input.occurredAt ?? now,
      createdAt: now,
      status: 'created',
      settings: {
        cloudProcessing: input.settings.cloudProcessing,
        voiceprints: input.settings.voiceprints ?? false,
        faceTracking: input.settings.faceTracking ?? false,
        screenCapture: input.settings.screenCapture ?? false
      },
      source: input.source
    }
    this.db
      .prepare(
        `INSERT INTO meetings (id, title, client_tag, project_tag, occurred_at, created_at, status,
           cloud_processing, voiceprints, face_tracking, screen_capture, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        meeting.id,
        meeting.title,
        meeting.clientTag,
        meeting.projectTag ?? null,
        meeting.occurredAt,
        meeting.createdAt,
        meeting.status,
        Number(meeting.settings.cloudProcessing),
        Number(meeting.settings.voiceprints),
        Number(meeting.settings.faceTracking),
        Number(meeting.settings.screenCapture),
        meeting.source ?? null
      )
    return meeting
  }

  getMeeting(id: Id): Meeting | undefined {
    const row = this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as Row | undefined
    return row ? rowToMeeting(row) : undefined
  }

  listMeetings(filter: { clientTag?: string; limit?: number } = {}): Meeting[] {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500)
    const rows = filter.clientTag
      ? this.db
          .prepare('SELECT * FROM meetings WHERE client_tag = ? ORDER BY occurred_at DESC LIMIT ?')
          .all(slugify(filter.clientTag), limit)
      : this.db.prepare('SELECT * FROM meetings ORDER BY occurred_at DESC LIMIT ?').all(limit)
    return (rows as Row[]).map(rowToMeeting)
  }

  setMeetingStatus(id: Id, status: MeetingStatus): void {
    this.db.prepare('UPDATE meetings SET status = ? WHERE id = ?').run(status, id)
  }

  updateSettings(id: Id, settings: Partial<ProcessingSettings>): Meeting {
    return this.withWriteTransaction(() => {
      const m = this.getMeeting(id)
      if (!m) throw new Error(`Meeting ${id} not found`)
      const next = { ...m.settings, ...settings }
      // Turning a switch off drops what it produced for this meeting.
      if (m.settings.faceTracking && !next.faceTracking) {
        this.db.prepare('DELETE FROM face_appearances WHERE meeting_id = ?').run(id)
        this.#forgetBiometricIdentity({ meetingId: id, voice: false })
      }
      if (m.settings.voiceprints && !next.voiceprints) this.#forgetBiometricIdentity({ meetingId: id, face: false })
      if (m.settings.screenCapture && !next.screenCapture) {
        this.db.prepare('DELETE FROM screen_descriptions WHERE meeting_id = ?').run(id)
      }
      this.db
        .prepare('UPDATE meetings SET cloud_processing = ?, voiceprints = ?, face_tracking = ?, screen_capture = ? WHERE id = ?')
        .run(Number(next.cloudProcessing), Number(next.voiceprints), Number(next.faceTracking), Number(next.screenCapture), id)
      return { ...m, settings: next }
    })
  }

  /** Deletes a meeting and everything derived from it (transcript, report, items, ledger). */
  deleteMeeting(id: Id): void {
    this.db.prepare('DELETE FROM meetings WHERE id = ?').run(id)
  }

  // ---- people, participants, notices --------------------------------------

  createPerson(displayName: string, email?: string): Person {
    const p: Person = { id: newId(), displayName: displayName.trim(), email, createdAt: nowIso() }
    this.db
      .prepare('INSERT INTO people (id, display_name, email, created_at) VALUES (?, ?, ?, ?)')
      .run(p.id, p.displayName, p.email ?? null, p.createdAt)
    return p
  }

  getPerson(id: Id): Person | undefined {
    const r = this.db.prepare('SELECT * FROM people WHERE id = ?').get(id) as Row | undefined
    return r ? rowToPerson(r) : undefined
  }

  listPeople(): Person[] {
    return (this.db.prepare('SELECT * FROM people ORDER BY display_name').all() as Row[]).map(rowToPerson)
  }

  /** Deletes a person, their notices and all their biometric templates. */
  deletePerson(id: Id): void {
    this.db.prepare('DELETE FROM people WHERE id = ?').run(id)
  }

  addParticipant(p: Participant): void {
    this.db
      .prepare('INSERT INTO participants (meeting_id, person_id, name, source) VALUES (?, ?, ?, ?)')
      .run(p.meetingId, p.personId ?? null, p.name, p.source ?? null)
  }

  listParticipants(meetingId: Id): Participant[] {
    return (
      this.db.prepare('SELECT * FROM participants WHERE meeting_id = ? ORDER BY rowid').all(meetingId) as Row[]
    ).map((r) => ({
      meetingId: str(r.meeting_id),
      personId: optStr(r.person_id),
      name: str(r.name),
      source: optStr(r.source) as Participant['source']
    }))
  }

  recordNotified(meetingId: Id, personId: Id, channel: NoticeChannel, note?: string): ParticipantNotice {
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO notices (meeting_id, person_id, notified_at, channel, biometric_consent, note)
         VALUES (?, ?, ?, ?, 'unknown', ?)
         ON CONFLICT (meeting_id, person_id) DO UPDATE SET notified_at = excluded.notified_at,
           channel = excluded.channel, note = COALESCE(excluded.note, notices.note)`
      )
      .run(meetingId, personId, now, channel, note ?? null)
    return this.getNotice(meetingId, personId) as ParticipantNotice
  }

  recordConsent(meetingId: Id, personId: Id, consent: ConsentState, note?: string): ParticipantNotice {
    const notice = this.#recordConsent(meetingId, personId, consent, note, true)
    if (!notice) throw new Error('Consent was not recorded')
    return notice
  }

  /** Ordinary API writes cannot override a person-wide opt-out. */
  recordApiConsent(meetingId: Id, personId: Id, consent: ConsentState, note?: string): ParticipantNotice | undefined {
    return this.#recordConsent(meetingId, personId, consent, note, false)
  }

  #recordConsent(meetingId: Id, personId: Id, consent: ConsentState, note: string | undefined, allowLift: boolean): ParticipantNotice | undefined {
    const optedOut = consent === 'refused' || consent === 'withdrawn'
    const notice = this.withWriteTransaction(() => {
      if (!allowLift && (consent === 'given' || consent === 'unknown') &&
        this.db.prepare('SELECT 1 FROM people WHERE id = ? AND biometric_opt_out_at IS NOT NULL').get(personId)) {
        return
      }
      const now = nowIso()
      this.db
        .prepare(
          `INSERT INTO notices (meeting_id, person_id, biometric_consent, consent_recorded_at, note)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (meeting_id, person_id) DO UPDATE SET biometric_consent = excluded.biometric_consent,
             consent_recorded_at = excluded.consent_recorded_at, note = COALESCE(excluded.note, notices.note)`
        )
        .run(meetingId, personId, consent, now, note ?? null)
      if (optedOut) {
        this.db
          .prepare('UPDATE people SET biometric_opt_out_at = COALESCE(biometric_opt_out_at, ?) WHERE id = ?')
          .run(now, personId)
        // Derived biometric results go with the opt-out, in every meeting.
        this.db.prepare('DELETE FROM face_appearances WHERE person_id = ?').run(personId)
        this.#forgetBiometricIdentity({ personId })
      } else if (consent === 'given') {
        // Explicit re-consent is the only thing that lifts an opt-out.
        this.db.prepare('UPDATE people SET biometric_opt_out_at = NULL WHERE id = ?').run(personId)
      }
      return this.getNotice(meetingId, personId)
    })
    if (optedOut) for (const listener of this.#optOutListeners) listener()
    return notice
  }

  getNotice(meetingId: Id, personId: Id): ParticipantNotice | undefined {
    const r = this.db
      .prepare('SELECT * FROM notices WHERE meeting_id = ? AND person_id = ?')
      .get(meetingId, personId) as Row | undefined
    return r ? rowToNotice(r) : undefined
  }

  listNotices(meetingId: Id): ParticipantNotice[] {
    return (this.db.prepare('SELECT * FROM notices WHERE meeting_id = ?').all(meetingId) as Row[]).map(rowToNotice)
  }

  // ---- biometric templates (encrypted) ------------------------------------

  #requireCipher(): TemplateCipher {
    if (!this.#cipher) throw new Error('TULSA_TEMPLATE_KEY is not configured; biometric templates are disabled')
    return this.#cipher
  }

  /** People who refused or withdrew biometric consent (person-level, survives meeting deletion). */
  biometricOptOuts(): Id[] {
    return (
      this.db
        .prepare(
          'SELECT id FROM people WHERE biometric_opt_out_at IS NOT NULL'
        )
        .all() as Row[]
    ).map((r) => str(r.id))
  }

  /**
   * Lifts a person's biometric opt-out. A human-only action (CLI or plugin):
   * it is deliberately not exposed over MCP.
   */
  liftBiometricOptOut(personId: Id): boolean {
    return Number(this.db.prepare('UPDATE people SET biometric_opt_out_at = NULL WHERE id = ?').run(personId).changes) > 0
  }

  saveTemplate(input: {
    personId: Id
    kind: BiometricKind
    model: string
    data: Uint8Array
    sourceMeetingId?: Id
  }): BiometricTemplateInfo {
    const cipher = this.#requireCipher()
    if (this.biometricOptOuts().includes(input.personId)) {
      throw new Error('This person refused or withdrew biometric consent; no template may be created')
    }
    const info: BiometricTemplateInfo = {
      id: newId(),
      personId: input.personId,
      kind: input.kind,
      model: input.model,
      createdAt: nowIso(),
      sourceMeetingId: input.sourceMeetingId
    }
    const blob = cipher.encrypt(input.data, templateAad(info))
    this.db
      .prepare(
        `INSERT INTO biometric_templates (id, person_id, kind, model, created_at, source_meeting_id, ciphertext)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(info.id, info.personId, info.kind, info.model, info.createdAt, info.sourceMeetingId ?? null, blob)
    return info
  }

  /** Metadata only. Template bytes are never listed. */
  listTemplates(personId?: Id): BiometricTemplateInfo[] {
    const rows = personId
      ? this.db
          .prepare(
            'SELECT id, person_id, kind, model, created_at, source_meeting_id FROM biometric_templates WHERE person_id = ? ORDER BY created_at'
          )
          .all(personId)
      : this.db
          .prepare(
            'SELECT id, person_id, kind, model, created_at, source_meeting_id FROM biometric_templates ORDER BY created_at'
          )
          .all()
    return (rows as Row[]).map(rowToTemplateInfo)
  }

  /** Decrypted template bytes, for the matcher only. */
  loadTemplateData(id: Id): Buffer {
    const cipher = this.#requireCipher()
    const r = this.db.prepare('SELECT * FROM biometric_templates WHERE id = ?').get(id) as Row | undefined
    if (!r) throw new Error(`Template ${id} not found`)
    return cipher.decrypt(r.ciphertext as Uint8Array, templateAad(rowToTemplateInfo(r)))
  }

  deleteTemplate(id: Id): boolean {
    return Number(this.db.prepare('DELETE FROM biometric_templates WHERE id = ?').run(id).changes) > 0
  }

  deleteTemplatesOf(personId: Id, kind?: BiometricKind): number {
    if (kind === undefined || kind === 'face') {
      this.db.prepare('DELETE FROM face_appearances WHERE person_id = ?').run(personId)
      this.#forgetBiometricIdentity({ personId, voice: false })
    }
    if (kind === undefined || kind === 'voiceprint') this.#forgetBiometricIdentity({ personId, face: false })
    const res = kind
      ? this.db.prepare('DELETE FROM biometric_templates WHERE person_id = ? AND kind = ?').run(personId, kind)
      : this.db.prepare('DELETE FROM biometric_templates WHERE person_id = ?').run(personId)
    return Number(res.changes)
  }

  // ---- transcripts and reports --------------------------------------------

  saveTranscript(t: Transcript): void {
    this.db
      .prepare(
        `INSERT INTO transcripts (meeting_id, body, produced_by, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (meeting_id) DO UPDATE SET body = excluded.body, produced_by = excluded.produced_by,
           created_at = excluded.created_at`
      )
      .run(t.meetingId, JSON.stringify(t), t.producedBy, t.createdAt)
  }

  getTranscript(meetingId: Id): Transcript | undefined {
    const r = this.db.prepare('SELECT body FROM transcripts WHERE meeting_id = ?').get(meetingId) as Row | undefined
    return r ? (JSON.parse(str(r.body)) as Transcript) : undefined
  }

  saveReport(r: Report): void {
    this.db
      .prepare(
        `INSERT INTO reports (meeting_id, body, created_at) VALUES (?, ?, ?)
         ON CONFLICT (meeting_id) DO UPDATE SET body = excluded.body, created_at = excluded.created_at`
      )
      .run(r.meetingId, JSON.stringify(r), r.createdAt)
  }

  getReport(meetingId: Id): Report | undefined {
    const r = this.db.prepare('SELECT body FROM reports WHERE meeting_id = ?').get(meetingId) as Row | undefined
    return r ? (JSON.parse(str(r.body)) as Report) : undefined
  }

  // ---- action items -------------------------------------------------------

  addActionItem(input: { meetingId: Id; text: string; owner?: string; due?: string }): ActionItem {
    const item: ActionItem = {
      id: newId(),
      meetingId: input.meetingId,
      text: input.text,
      owner: input.owner,
      due: input.due,
      status: 'proposed',
      updatedAt: nowIso()
    }
    this.db
      .prepare(
        'INSERT INTO action_items (id, meeting_id, text, owner, due, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(item.id, item.meetingId, item.text, item.owner ?? null, item.due ?? null, item.status, item.updatedAt)
    return item
  }

  listActionItems(filter: { meetingId?: Id; status?: ActionItemStatus } = {}): ActionItem[] {
    const where: string[] = []
    const args: string[] = []
    if (filter.meetingId) {
      where.push('meeting_id = ?')
      args.push(filter.meetingId)
    }
    if (filter.status) {
      where.push('status = ?')
      args.push(filter.status)
    }
    const sql = `SELECT * FROM action_items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC`
    return (this.db.prepare(sql).all(...args) as Row[]).map(rowToActionItem)
  }

  /**
   * Moves an action item through its lifecycle. Only `approved` items may become
   * `delivered`: nothing leaves Tulsa without the user's approval.
   */
  setActionItemStatus(id: Id, status: ActionItemStatus, proposalRef?: string): ActionItem {
    const r = this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(id) as Row | undefined
    if (!r) throw new Error(`Action item ${id} not found`)
    const item = rowToActionItem(r)
    if (status === 'delivered' && item.status !== 'approved') {
      throw new Error('Only approved action items can be delivered')
    }
    const updatedAt = nowIso()
    this.db
      .prepare('UPDATE action_items SET status = ?, proposal_ref = COALESCE(?, proposal_ref), updated_at = ? WHERE id = ?')
      .run(status, proposalRef ?? null, updatedAt, id)
    return { ...item, status, proposalRef: proposalRef ?? item.proposalRef, updatedAt }
  }

  /** Commits a direct human decision and invalidates any outstanding Orca approval reference. */
  decideActionItemAsHuman(id: Id, decision: 'approved' | 'rejected'): ActionItem | undefined {
    const row = this.db.prepare(
      "UPDATE action_items SET status = ?, approval_ref_hash = NULL, updated_at = ? WHERE id = ? AND status = 'proposed' RETURNING *"
    ).get(decision, nowIso(), id) as Row | undefined
    return row && rowToActionItem(row)
  }

  /**
   * F3. Records where a proposed item was surfaced to the user and issues its approval
   * reference: random, returned once, stored only as a hash. It is issued at most once per
   * item, so an agent that did not surface the item cannot obtain one later, and cannot
   * make one up.
   */
  issueApprovalRef(id: Id, surfacedAt: string): { item: ActionItem; approvalRef: string } {
    const r = this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(id) as Row | undefined
    if (!r) throw new Error(`Action item ${id} not found`)
    const item = rowToActionItem(r)
    if (item.status !== 'proposed') throw new Error(`Action item is already ${item.status}`)
    if (r.approval_ref_issued_at) throw new Error('Action item was already surfaced; its approval reference was issued then')
    const approvalRef = `tar_${randomBytes(24).toString('base64url')}`
    const at = nowIso()
    const updated = this.db
      .prepare("UPDATE action_items SET proposal_ref = ?, approval_ref_hash = ?, approval_ref_issued_at = ?, updated_at = ? WHERE id = ? AND status = 'proposed' AND approval_ref_issued_at IS NULL")
      .run(surfacedAt, hashRef(approvalRef), at, at, id)
    if (Number(updated.changes) !== 1) throw new Error('Action item is no longer available to surface')
    return { item: { ...item, proposalRef: surfacedAt, updatedAt: at }, approvalRef }
  }

  /**
   * F3. Approves or rejects a proposed item with its approval reference. The reference is
   * consumed: it can't be used again, for this item or any other.
   */
  decideActionItem(id: Id, decision: 'approved' | 'rejected', approvalRef: string): ActionItem {
    const r = this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(id) as Row | undefined
    if (!r) throw new Error(`Action item ${id} not found`)
    const item = rowToActionItem(r)
    if (item.status !== 'proposed') throw new Error(`Action item is already ${item.status}`)
    const stored = typeof r.approval_ref_hash === 'string' ? Buffer.from(r.approval_ref_hash, 'hex') : null
    const given = Buffer.from(hashRef(approvalRef), 'hex')
    if (!stored || stored.length !== given.length || !timingSafeEqual(stored, given)) {
      throw new Error('Invalid or already used approval reference')
    }
    const at = nowIso()
    // Conditional update: two concurrent calls with the same reference can't both succeed.
    const res = this.db
      .prepare("UPDATE action_items SET status = ?, approval_ref_hash = NULL, updated_at = ? WHERE id = ? AND status = 'proposed' AND approval_ref_hash = ?")
      .run(decision, at, id, hashRef(approvalRef))
    if (Number(res.changes) !== 1) throw new Error('Invalid or already used approval reference')
    return { ...item, status: decision, updatedAt: at }
  }

  // ---- face appearances -------------------------------------------------

  /** Replaces the meeting's appearances (re-running identification starts over). */
  saveFaceAppearances(meetingId: Id, rows: FaceAppearance[]): void {
    const replace = () => {
      this.db.prepare('DELETE FROM face_appearances WHERE meeting_id = ?').run(meetingId)
      this.addFaceAppearances(meetingId, rows)
    }
    if (this.db.isTransaction) replace()
    else this.withWriteTransaction(replace)
  }

  /** Live mode: appends a batch's appearances (identified, eligible people only). */
  addFaceAppearances(meetingId: Id, rows: FaceAppearance[]): void {
    const ins = this.db.prepare(
      'INSERT INTO face_appearances (meeting_id, person_id, track, start_sec, end_sec, score) VALUES (?, ?, ?, ?, ?, ?)'
    )
    for (const r of rows) ins.run(meetingId, r.personId, r.track, r.start, r.end, r.score)
  }

  listFaceAppearances(meetingId: Id): FaceAppearance[] {
    return (
      this.db
        .prepare(
          `SELECT f.* FROM face_appearances f JOIN people p ON p.id = f.person_id
           WHERE f.meeting_id = ? AND p.biometric_opt_out_at IS NULL ORDER BY f.start_sec`
        )
        .all(meetingId) as Row[]
    ).map((r) => ({
      personId: str(r.person_id),
      track: str(r.track),
      start: Number(r.start_sec),
      end: Number(r.end_sec),
      score: Number(r.score)
    }))
  }

  // ---- live pills (Mode B) -----------------------------------------------

  saveLivePill(meetingId: Id, p: { id: Id; kind: string; text: string; why: string; sources: string[]; at: number; latencyMs: number }): void {
    this.db
      .prepare(
        'INSERT INTO live_pills (id, meeting_id, kind, text, why, sources, at_ms, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(p.id, meetingId, p.kind, p.text, p.why, JSON.stringify(p.sources), Math.round(p.at), Math.round(p.latencyMs))
  }

  updateLivePill(meetingId: Id, id: Id, change: { dismissed?: boolean; useful?: boolean }): boolean {
    const res = this.db
      .prepare(
        'UPDATE live_pills SET dismissed = COALESCE(?, dismissed), useful = COALESCE(?, useful) WHERE id = ? AND meeting_id = ?'
      )
      .run(
        change.dismissed === undefined ? null : Number(change.dismissed),
        change.useful === undefined ? null : Number(change.useful),
        id,
        meetingId
      )
    return Number(res.changes) > 0
  }

  listLivePills(meetingId: Id): { id: Id; kind: string; text: string; why: string; sources: string[]; at: number; latencyMs: number; dismissed: boolean; useful: boolean | null }[] {
    return (this.db.prepare('SELECT * FROM live_pills WHERE meeting_id = ? ORDER BY at_ms').all(meetingId) as Row[]).map((r) => ({
      id: str(r.id),
      kind: str(r.kind),
      text: str(r.text),
      why: str(r.why),
      sources: JSON.parse(str(r.sources)) as string[],
      at: Number(r.at_ms),
      latencyMs: Number(r.latency_ms),
      dismissed: Number(r.dismissed) === 1,
      useful: r.useful === null || r.useful === undefined ? null : Number(r.useful) === 1
    }))
  }

  // ---- screen descriptions (Mode B) ---------------------------------------

  saveScreenDescription(meetingId: Id, atMs: number, text: string): void {
    this.db.prepare('INSERT INTO screen_descriptions (meeting_id, at_ms, text) VALUES (?, ?, ?)').run(meetingId, Math.round(atMs), text)
  }

  listScreenDescriptions(meetingId: Id): { at: number; text: string }[] {
    return (
      this.db.prepare('SELECT at_ms, text FROM screen_descriptions WHERE meeting_id = ? ORDER BY at_ms').all(meetingId) as Row[]
    ).map((r) => ({ at: Number(r.at_ms), text: str(r.text) }))
  }

  /**
   * Removes identities that came from biometrics: speaker names set by voice identification
   * (Transcript.voiceMatches) and participant links with a voiceprint/face source. Scoped to one
   * person (opt-out, template deletion) or one meeting (switch turned off).
   */
  #forgetBiometricIdentity(scope: { personId?: Id; meetingId?: Id; voice?: boolean; face?: boolean }): void {
    const voice = scope.voice ?? true
    const face = scope.face ?? true
    const sources = [...(voice ? ['voiceprint'] : []), ...(face ? ['face'] : [])]
    for (const src of sources) {
      if (scope.personId) this.db.prepare('DELETE FROM participants WHERE person_id = ? AND source = ?').run(scope.personId, src)
      if (scope.meetingId) this.db.prepare('DELETE FROM participants WHERE meeting_id = ? AND source = ?').run(scope.meetingId, src)
    }
    if (!voice) return
    const rows = (
      scope.meetingId
        ? this.db.prepare('SELECT meeting_id FROM transcripts WHERE meeting_id = ?').all(scope.meetingId)
        : this.db.prepare("SELECT meeting_id FROM transcripts WHERE body LIKE '%voiceMatches%'").all()
    ) as Row[]
    for (const r of rows) {
      const t = this.getTranscript(str(r.meeting_id))
      if (!t?.voiceMatches) continue
      const drop = new Set(Object.entries(t.voiceMatches).filter(([, pid]) => !scope.personId || pid === scope.personId).map(([label]) => label))
      if (drop.size === 0) continue
      const keep = <V>(o: Record<string, V>) => Object.fromEntries(Object.entries(o).filter(([label]) => !drop.has(label)))
      this.saveTranscript({ ...t, speakerNames: keep(t.speakerNames), voiceMatches: keep(t.voiceMatches) })
    }
  }

  // ---- search -------------------------------------------------------------

  /**
   * Plain substring search (case-insensitive) over titles, report summaries and
   * decisions, action items and transcript segments. Small data, no index needed.
   */
  search(query: string, opts: { clientTag?: string; limit?: number } = {}): SearchHit[] {
    const q = query.trim().toLowerCase()
    if (q.length < 2) return []
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100)
    const hits: SearchHit[] = []
    const meetings = this.listMeetings({ clientTag: opts.clientTag, limit: 500 })
    const snippet = (text: string): string => {
      const i = text.toLowerCase().indexOf(q)
      const start = Math.max(0, i - 60)
      return (start > 0 ? '...' : '') + text.slice(start, i + q.length + 60) + (i + q.length + 60 < text.length ? '...' : '')
    }
    const push = (m: Meeting, field: SearchHit['field'], text: string, extra: Partial<SearchHit> = {}) => {
      if (hits.length < limit && text.toLowerCase().includes(q)) {
        hits.push({ meetingId: m.id, title: m.title, clientTag: m.clientTag, occurredAt: m.occurredAt, field, snippet: snippet(text), ...extra })
      }
    }
    for (const m of meetings) {
      if (hits.length >= limit) break
      push(m, 'title', m.title)
      const report = this.getReport(m.id)
      if (report) {
        push(m, 'summary', report.summary)
        for (const d of report.decisions) push(m, 'decision', d.text)
      }
      for (const a of this.listActionItems({ meetingId: m.id })) push(m, 'action-item', a.text, { actionItemId: a.id })
      const t = this.getTranscript(m.id)
      for (const seg of t?.segments ?? []) push(m, 'transcript', seg.text, { at: seg.start, speaker: t?.speakerNames[seg.speaker] ?? seg.speaker })
    }
    return hits
  }

  getActionItem(id: Id): ActionItem | undefined {
    const r = this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(id) as Row | undefined
    return r ? rowToActionItem(r) : undefined
  }

  // ---- processing ledger --------------------------------------------------

  recordProcessing(e: Omit<ProcessingEvent, 'at'> & { at?: string }): ProcessingEvent {
    const ev: ProcessingEvent = { ...e, at: e.at ?? nowIso() }
    this.db
      .prepare('INSERT INTO processing_events (meeting_id, step, location, at, detail) VALUES (?, ?, ?, ?, ?)')
      .run(ev.meetingId, ev.step, ev.location, ev.at, ev.detail ?? null)
    return ev
  }

  listProcessing(meetingId: Id): ProcessingEvent[] {
    return (
      this.db.prepare('SELECT * FROM processing_events WHERE meeting_id = ? ORDER BY rowid').all(meetingId) as Row[]
    ).map((r) => ({
      meetingId: str(r.meeting_id),
      step: str(r.step) as ProcessingEvent['step'],
      location: str(r.location) as ProcessingEvent['location'],
      at: str(r.at),
      detail: optStr(r.detail)
    }))
  }
}

function templateAad(info: Pick<BiometricTemplateInfo, 'id' | 'personId' | 'kind'>): string {
  return `${info.id}|${info.personId}|${info.kind}`
}

function rowToMeeting(r: Row): Meeting {
  return {
    id: str(r.id),
    title: str(r.title),
    clientTag: str(r.client_tag),
    projectTag: optStr(r.project_tag),
    occurredAt: str(r.occurred_at),
    createdAt: str(r.created_at),
    status: str(r.status) as MeetingStatus,
    settings: {
      cloudProcessing: Number(r.cloud_processing) === 1,
      voiceprints: Number(r.voiceprints) === 1,
      faceTracking: Number(r.face_tracking) === 1,
      screenCapture: Number(r.screen_capture) === 1
    },
    source: optStr(r.source)
  }
}

function rowToPerson(r: Row): Person {
  return { id: str(r.id), displayName: str(r.display_name), email: optStr(r.email), createdAt: str(r.created_at) }
}

function rowToNotice(r: Row): ParticipantNotice {
  return {
    meetingId: str(r.meeting_id),
    personId: str(r.person_id),
    notifiedAt: optStr(r.notified_at),
    channel: optStr(r.channel) as NoticeChannel | undefined,
    biometricConsent: str(r.biometric_consent) as ConsentState,
    consentRecordedAt: optStr(r.consent_recorded_at),
    note: optStr(r.note)
  }
}

function rowToTemplateInfo(r: Row): BiometricTemplateInfo {
  return {
    id: str(r.id),
    personId: str(r.person_id),
    kind: str(r.kind) as BiometricKind,
    model: str(r.model),
    createdAt: str(r.created_at),
    sourceMeetingId: optStr(r.source_meeting_id)
  }
}

function rowToActionItem(r: Row): ActionItem {
  return {
    id: str(r.id),
    meetingId: str(r.meeting_id),
    text: str(r.text),
    owner: optStr(r.owner),
    due: optStr(r.due),
    status: str(r.status) as ActionItemStatus,
    proposalRef: optStr(r.proposal_ref),
    updatedAt: str(r.updated_at)
  }
}

function hashRef(ref: string): string {
  return createHash('sha256').update(ref).digest('hex')
}
