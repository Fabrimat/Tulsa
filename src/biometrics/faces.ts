import { readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { Id, Meeting } from '../domain/types.ts'
import { authorize, ProcessingNotAllowedError, type Authorization } from '../privacy/policy.ts'
import type { FaceAppearance, Store } from '../store/store.ts'
import { log } from '../util/log.ts'
import { assign, fromBytes, toBytes } from './embedding.ts'
import type { FaceAnalyzer, FaceTrack } from './face-analyzer.ts'

export class FaceError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'FaceError'
    this.status = status
  }
}

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm'])

export interface FaceIdentifyResult {
  /** Who was on camera and when (identified, eligible people only). */
  appearances: (FaceAppearance & { name: string })[]
  /** Tracks of faces that were not identified: labels and times only, no embeddings. */
  unidentified: { track: string; start: number; end: number }[]
}

/**
 * Face identification on recorded video, shaped like VoiceprintService so Mode B can reuse it.
 * Every call goes through `authorize('face-track')`: the meeting switch must be on, and only
 * people notified for the meeting who did not opt out are enrolled or matched. Embeddings of
 * faces that match nobody are dropped after the call; only appearances are stored.
 */
export class FaceService {
  readonly #store: Store
  readonly #analyzer: FaceAnalyzer
  readonly #threshold: number

  constructor(opts: { store: Store; analyzer: FaceAnalyzer; threshold?: number }) {
    this.#store = opts.store
    this.#analyzer = opts.analyzer
    this.#threshold = opts.threshold ?? 0.6
  }

  #authorize(meeting: Meeting): Authorization {
    return authorize({
      meeting,
      step: 'face-track',
      location: 'local',
      notices: this.#store.listNotices(meeting.id),
      optedOut: this.#store.biometricOptOuts()
    })
  }

  #meeting(id: Id): Meeting {
    const m = this.#store.getMeeting(id)
    if (!m) throw new FaceError(`Meeting ${id} not found`, 404)
    return m
  }

  #currentAuthorization(meetingId: Id): Authorization | null {
    try {
      return this.#authorize(this.#meeting(meetingId))
    } catch (err) {
      if (!(err instanceof ProcessingNotAllowedError)) throw err
      return null
    }
  }

  #authorizeEnrollment(meetingId: Id, personId: Id): Authorization {
    const auth = this.#authorize(this.#meeting(meetingId))
    if (!auth.eligiblePersonIds.includes(personId)) {
      throw new FaceError('This person is not eligible: record that they were notified, and they must not have opted out', 403)
    }
    return auth
  }

  async #tracks(auth: Authorization, meetingId: Id): Promise<FaceTrack[]> {
    const dir = join(this.#store.mediaDir, meetingId)
    const files = await readdir(dir).catch(() => [] as string[])
    const video = files.find((f) => VIDEO_EXTENSIONS.has(extname(f).toLowerCase()))
    if (!video) throw new FaceError('Face identification needs the meeting video', 409)
    return this.#analyzer.analyze(auth, { path: join(dir, video) })
  }

  /**
   * Creates a face template for `personId` from face track `track` of this meeting.
   * A human action ("F2 is Ada"); the video is analyzed again, nothing was kept from before.
   */
  async enroll(meetingId: Id, track: string, personId: Id) {
    const auth = this.#authorizeEnrollment(meetingId, personId)
    const t = (await this.#tracks(auth, meetingId)).find((x) => x.track === track)
    if (!t) throw new FaceError(`Unknown face track "${track}"`)
    const info = this.#store.withWriteTransaction(() => {
      this.#authorizeEnrollment(meetingId, personId)
      const template = this.#store.saveTemplate({
        personId,
        kind: 'face',
        model: this.#analyzer.model,
        data: toBytes(t.embedding),
        sourceMeetingId: meetingId
      })
      this.#store.recordProcessing({ meetingId, step: 'face-track', location: 'local', detail: `enrolled 1 face (${this.#analyzer.model})` })
      return template
    })
    log('info', 'face.enrolled', { meetingId, templateId: info.id })
    return info
  }

  /**
   * Live variant (Mode B): analyzes a directory of still frames (frame-<ms>.jpg) and returns who
   * was on camera, without saving. Unmatched faces are dropped, as in Mode A.
   */
  async matchLive(meeting: Meeting, framesDir: string): Promise<(FaceAppearance & { name: string })[]> {
    const auth = this.#authorize(meeting)
    const candidates = auth.eligiblePersonIds.flatMap((personId) =>
      this.#store
        .listTemplates(personId)
        .filter((t) => t.kind === 'face' && t.model === this.#analyzer.model)
        .map((t) => ({ personId, embedding: fromBytes(this.#store.loadTemplateData(t.id)) }))
    )
    if (candidates.length === 0) return []
    const tracks = await this.#analyzer.analyze(auth, { path: framesDir })
    const byTrack = new Map(tracks.map((t) => [t.track, t]))
    return assign(tracks.map((t) => ({ label: t.track, embedding: t.embedding })), candidates, this.#threshold).map((m) => {
      const t = byTrack.get(m.label)!
      return { personId: m.personId, track: m.label, start: t.start, end: t.end, score: m.score, name: this.#store.getPerson(m.personId)?.displayName ?? m.personId }
    })
  }

  /** Who is on camera when: matches every track against eligible people's face templates. */
  async identify(meetingId: Id): Promise<FaceIdentifyResult> {
    const meeting = this.#meeting(meetingId)
    const auth = this.#authorize(meeting)
    const tracks = await this.#tracks(auth, meetingId)
    const eligibleAfterAnalysis = new Set(this.#currentAuthorization(meetingId)?.eligiblePersonIds)
    const candidates = auth.eligiblePersonIds.filter((id) => eligibleAfterAnalysis.has(id)).flatMap((personId) =>
      this.#store
        .listTemplates(personId)
        .filter((t) => t.kind === 'face' && t.model === this.#analyzer.model)
        .map((t) => ({ personId, embedding: fromBytes(this.#store.loadTemplateData(t.id)) }))
    )
    const matches = assign(
      tracks.map((t) => ({ label: t.track, embedding: t.embedding })),
      candidates,
      this.#threshold
    )
    const byTrack = new Map(tracks.map((t) => [t.track, t]))
    const result = this.#store.withWriteTransaction(() => {
      const current = this.#currentAuthorization(meetingId)
      const eligible = new Set(current?.eligiblePersonIds)
      const appearances = matches.filter((m) => eligible.has(m.personId)).map((m) => {
        const t = byTrack.get(m.label)!
        const name = this.#store.getPerson(m.personId)?.displayName ?? m.personId
        return { personId: m.personId, name, track: m.label, start: t.start, end: t.end, score: m.score }
      })
      if (current) {
        this.#store.saveFaceAppearances(meetingId, appearances)
        const linked = new Set(this.#store.listParticipants(meetingId).map((p) => p.personId))
        for (const a of appearances) {
          if (!linked.has(a.personId)) this.#store.addParticipant({ meetingId, personId: a.personId, name: a.name, source: 'face' })
        }
      }
      this.#store.recordProcessing({
        meetingId,
        step: 'face-track',
        location: 'local',
        detail: `${appearances.length}/${tracks.length} faces identified (${this.#analyzer.model})`
      })
      const matched = new Set(appearances.map((a) => a.track))
      const unidentified = current ? tracks.filter((t) => !matched.has(t.track)).map((t) => ({ track: t.track, start: t.start, end: t.end })) : []
      return { appearances, unidentified }
    })
    log('info', 'face.identified', { meetingId, matched: result.appearances.length, tracks: tracks.length })
    return result
  }
}
