import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { timingSafeEqual, createHash } from 'node:crypto'
import { z } from 'zod'
import { excludedPeople, ProcessingNotAllowedError } from '../privacy/policy.ts'
import type { Transcript } from '../domain/types.ts'
import type { Store } from '../store/store.ts'
import type { IngestService } from '../ingest/service.ts'
import { UploadError } from '../ingest/service.ts'
import { ImportError } from '../ingest/importers.ts'
import type { Secret } from '../util/secret.ts'
import { log } from '../util/log.ts'
import { ReportError, type ReportService } from '../report/service.ts'
import { VoiceprintError, type VoiceprintService } from '../biometrics/voiceprints.ts'
import { WavError } from '../biometrics/wav.ts'
import { FaceError, type FaceService } from '../biometrics/faces.ts'
import { meetingBrief } from '../report/brief.ts'
import { commitmentUpdates } from '../report/commitments.ts'
import { participation } from '../report/participation.ts'
import { QuotaExceededError } from '../util/limits.ts'
import { AuthThrottle } from '../util/throttle.ts'

export interface HttpDeps {
  store: Store
  ingest: IngestService
  /**
   * Always required, even on loopback: a bearer token is what stops DNS
   * rebinding and cross-site requests from a browser on the same host.
   */
  token: Secret
  /** Enables POST /meetings/:id/report. */
  report?: ReportService
  /** Enables /meetings/:id/voiceprints/{identify,enroll}. */
  voiceprints?: VoiceprintService
  /** Enables /meetings/:id/faces/{identify,enroll}. */
  faces?: FaceService
  /**
   * TULSA_ADMIN_TOKEN (F8): needed to delete a meeting. Unset: the API token may (tests, and
   * the legacy single-token setup passes the same token here).
   */
  adminToken?: Secret
  /** Brute-force throttle; a default one is created when omitted. */
  throttle?: AuthThrottle
  /** True while a live session runs for the meeting (deleting it then is refused). */
  isLive?: (meetingId: string) => boolean
  mcp?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  healthRss?: boolean
  humanApprovals?: boolean
  trackRequest?: (request: Promise<void>) => void
}

const SettingsSchema = z.object({
  cloudProcessing: z.boolean(),
  voiceprints: z.boolean().optional(),
  faceTracking: z.boolean().optional(),
  screenCapture: z.boolean().optional()
})

const CreateMeetingSchema = z.object({
  title: z.string().min(1).max(200),
  clientTag: z.string().min(1).max(64),
  projectTag: z.string().max(64).optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  settings: SettingsSchema
})

const UpdateSettingsSchema = SettingsSchema.partial()
const PersonSchema = z.object({ displayName: z.string().min(1).max(120), email: z.string().email().optional() })
const NoticeSchema = z.object({
  personId: z.string().uuid(),
  /** true: record that the person was notified (channel). false: record a consent answer. */
  notified: z.boolean(),
  channel: z.enum(['email', 'chat', 'in-person', 'calendar-invite', 'other']).optional(),
  consent: z.enum(['unknown', 'given', 'refused', 'withdrawn']).optional(),
  note: z.string().max(500).optional()
})
const FaceEnrollSchema = z.object({ track: z.string().min(1).max(16), personId: z.string().uuid() })
const EnrollSchema = z.object({ label: z.string().min(1).max(16), personId: z.string().uuid() })
const SpeakerNamesSchema = z.record(z.string().max(16), z.string().min(1).max(120))

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest()
}

const matches = (given: string, token: Secret) => timingSafeEqual(digest(given), digest(token.reveal()))

/**
 * Which role the bearer token grants: `admin` (TULSA_ADMIN_TOKEN) or `api` (TULSA_API_TOKEN).
 * Repeated failures from one address are throttled (F16).
 */
function checkAuth(req: IncomingMessage, deps: Pick<HttpDeps, 'token' | 'adminToken'>, throttle: AuthThrottle): 'admin' | 'api' {
  const from = req.socket.remoteAddress ?? 'unknown'
  if (throttle.blocked(from)) throw new HttpError(429, 'Too many failed attempts, try again later')
  const header = req.headers.authorization ?? ''
  const given = header.startsWith('Bearer ') ? header.slice(7) : ''
  // No credential at all (browsers and CORS preflights send these on their own): refused,
  // but not counted as a guess and not clearing earlier failures.
  if (given === '') throw new HttpError(401, 'Unauthorized')
  // Both compares always run, so timing doesn't tell which token was close.
  const admin = deps.adminToken ? matches(given, deps.adminToken) : false
  const api = matches(given, deps.token)
  if (!admin && !api) {
    throttle.failure(from)
    throw new HttpError(401, 'Unauthorized')
  }
  throttle.success(from)
  return admin ? 'admin' : 'api'
}

/** A whole-number query parameter in [min, max]; anything else is a 400, never a 500. */
function intParam(raw: string | null, fallback: number, min: number, max: number, name: string): number {
  if (raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`)
  return n
}

async function readJson(req: IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new HttpError(413, 'Body too large')
    chunks.push(chunk as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(json)
}

/**
 * Small JSON API used by the Orca plugin (and curl). Uploads are raw bodies with
 * the file name in `?filename=`, streamed to disk.
 */
export function createHttpServer(deps: HttpDeps): Server {
  const { store, ingest } = deps
  if (!deps.token || deps.token.reveal().length < 16) throw new Error('The HTTP API needs TULSA_API_TOKEN (16+ chars)')
  const throttle = deps.throttle ?? new AuthThrottle()

  function exclusions(id: string): Set<string> {
    return excludedPeople(store.listNotices(id), store.biometricOptOuts())
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean)
    const method = req.method ?? 'GET'

    if (url.pathname === '/mcp' && deps.mcp) return deps.mcp(req, res)
    if (method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, ...(deps.healthRss ? { rssBytes: process.memoryUsage.rss() } : {}) })
    }
    const role = checkAuth(req, deps, throttle)

    if (parts[0] === 'people' && parts.length === 1) {
      if (method === 'GET') {
        const optedOut = new Set(store.biometricOptOuts())
        return send(res, 200, {
          people: store.listPeople().map((p) => ({ ...p, biometricOptOut: optedOut.has(p.id), templates: store.listTemplates(p.id) }))
        })
      }
      if (method === 'POST') {
        const body = PersonSchema.parse(await readJson(req))
        return send(res, 201, { person: store.createPerson(body.displayName, body.email) })
      }
    }
    if (parts[0] !== 'meetings') throw new HttpError(404, 'Not found')

    if (parts.length === 1) {
      if (method === 'GET') {
        const client = url.searchParams.get('client') ?? undefined
        const limit = intParam(url.searchParams.get('limit'), 50, 1, 500, 'limit')
        return send(res, 200, { meetings: store.listMeetings({ clientTag: client, limit }) })
      }
      if (method === 'POST') {
        const input = CreateMeetingSchema.parse(await readJson(req))
        return send(res, 201, { meeting: store.createMeeting(input) })
      }
    }

    const id = parts[1] ?? ''
    const meeting = store.getMeeting(id)
    if (!meeting) throw new HttpError(404, 'Meeting not found')

    if (parts.length === 2) {
      if (method === 'GET') {
        const storedTranscript = store.getTranscript(id) ?? null
        const notices = store.listNotices(id)
        const excluded = excludedPeople(notices, store.biometricOptOuts())
        // Stored results may quote speech from earlier revisions of this transcript.
        const speakerExposureRestricted = excluded.size > 0
        const transcript = storedTranscript ? projectTranscript(storedTranscript, excluded) : null
        return send(res, 200, {
          meeting,
          participants: store.listParticipants(id),
          transcript,
          speakerExposureRestricted,
          participation: transcript?.segments.length ? participation(transcript) : null,
          // Open items of earlier meetings with this client that this one talks about (proposals only).
          commitments: transcript && !speakerExposureRestricted ? commitmentUpdates(store, id) : [],
          // Before the meeting has a transcript: what's open with this client (store only).
          brief: transcript || speakerExposureRestricted ? null : meetingBrief(store, { clientTag: meeting.clientTag, projectTag: meeting.projectTag, excludeMeetingId: id }),
          report: speakerExposureRestricted ? null : store.getReport(id) ?? null,
          actionItems: speakerExposureRestricted ? [] : store.listActionItems({ meetingId: id }),
          processing: store.listProcessing(id),
          faceAppearances: store.listFaceAppearances(id),
          notices
        })
      }
      if (method === 'DELETE') {
        if (deps.adminToken && role !== 'admin') throw new HttpError(403, 'Deleting a meeting needs the admin token')
        if (deps.isLive?.(id)) throw new HttpError(409, 'A live session is running for this meeting: stop it first')
        await ingest.deleteMeeting(id)
        return send(res, 200, { deleted: id })
      }
    }

    const sub = parts.slice(2).join('/')
    const decision = parts[4] === 'approve' ? 'approved' : parts[4] === 'reject' ? 'rejected' : undefined
    if (deps.humanApprovals && deps.report && method === 'POST' && parts.length === 5 && parts[2] === 'action-items' && decision) {
      if (role !== 'admin') throw new HttpError(403, `${decision === 'approved' ? 'Approving' : 'Rejecting'} an action item needs the admin token`)
      const actionItem = await deps.report.decide(z.uuid().parse(parts[3]), decision, id)
      return send(res, 200, { actionItem })
    }
    if (sub === 'settings' && method === 'PATCH') {
      const patch = UpdateSettingsSchema.parse(await readJson(req))
      return send(res, 200, { meeting: store.updateSettings(id, patch) })
    }
    if (sub === 'upload' && method === 'POST') {
      const fileName = url.searchParams.get('filename')
      if (!fileName) throw new HttpError(400, 'filename query parameter is required')
      const layoutParam = url.searchParams.get('layout') ?? 'mixed'
      if (layoutParam !== 'mixed' && layoutParam !== 'mic-system' && layoutParam !== 'room') throw new HttpError(400, 'layout must be mixed, mic-system or room')
      const transcript = await ingest.ingestUpload(id, fileName, req, { layout: layoutParam })
      return send(res, 201, {
        meetingId: id,
        producedBy: transcript.producedBy,
        segments: transcript.segments.length,
        speakers: Object.keys(transcript.speakerNames).length
      })
    }
    if (sub === 'report' && method === 'POST' && deps.report) {
      if (exclusions(id).size) throw new HttpError(409, 'Report unavailable while Tulsa cannot verify participant exclusions')
      const r = await deps.report.generate(id)
      if (exclusions(id).size) throw new HttpError(409, 'Report unavailable while Tulsa cannot verify participant exclusions')
      return send(res, 201, { report: r.report, actionItems: r.actionItems, notePath: r.notePath ?? null })
    }
    if (sub === 'voiceprints/identify' && method === 'POST' && deps.voiceprints) {
      return send(res, 200, await deps.voiceprints.identify(id))
    }
    if (sub === 'voiceprints/enroll' && method === 'POST' && deps.voiceprints) {
      const body = EnrollSchema.parse(await readJson(req))
      return send(res, 201, { template: await deps.voiceprints.enroll(id, body.label, body.personId) })
    }
    if (sub === 'faces/identify' && method === 'POST' && deps.faces) {
      return send(res, 200, await deps.faces.identify(id))
    }
    if (sub === 'faces/enroll' && method === 'POST' && deps.faces) {
      const body = FaceEnrollSchema.parse(await readJson(req))
      return send(res, 201, { template: await deps.faces.enroll(id, body.track, body.personId) })
    }
    if (sub === 'notices' && method === 'POST') {
      const body = NoticeSchema.parse(await readJson(req))
      if (!store.getPerson(body.personId)) throw new HttpError(404, 'Person not found')
      const notice = body.notified
        ? store.recordNotified(id, body.personId, body.channel ?? 'other', body.note)
        : store.recordApiConsent(id, body.personId, body.consent ?? 'unknown', body.note)
      if (!notice) throw new HttpError(409, 'This person has opted out of biometric identification. An explicit opt-out lift is required.')
      return send(res, 200, { notice })
    }
    if (sub === 'speakers' && method === 'PUT') {
      const names = SpeakerNamesSchema.parse(await readJson(req))
      const transcript = ingest.nameSpeakers(id, names)
      return send(res, 200, { transcript: projectTranscript(transcript, exclusions(id)) })
    }
    throw new HttpError(404, 'Not found')
  }

  return createServer((req, res) => {
    const started = Date.now()
    const request = route(req, res)
      .catch((err: unknown) => {
        const status = errorStatus(err)
        // Messages here never contain content: ids, step names and validation paths only.
        const message =
          err instanceof z.ZodError ? 'Invalid request: ' + err.issues.map((i) => i.path.join('.')).join(', ') : (err as Error).message
        // A used-up quota (507) is expected and says so; other 5xx stay opaque.
        const opaque = status >= 500 && !(err instanceof QuotaExceededError)
        if (opaque) log('error', 'http.error', { method: req.method, error: (err as Error).name })
        if (!res.headersSent) send(res, status, { error: opaque ? 'Internal error' : message })
        else res.destroy()
      })
      .finally(() => {
        log('debug', 'http.request', { method: req.method, status: res.statusCode, ms: Date.now() - started })
      })
    deps.trackRequest?.(request)
  })
}

function projectTranscript(transcript: Transcript, excluded: ReadonlySet<string>): Transcript {
  if (!excluded.size) return transcript
  // Opt-out cleanup erases voice links, so unknown labels must be withheld.
  const matches = transcript.voiceMatches ?? {}
  const segments = transcript.segments.filter(({ speaker }) => {
    const person = Object.hasOwn(matches, speaker) ? matches[speaker] : undefined
    return person && !excluded.has(person)
  })
  const labels = new Set(segments.map(({ speaker }) => speaker))
  return {
    ...transcript,
    segments,
    speakerNames: Object.fromEntries(Object.entries(transcript.speakerNames).filter(([label]) => labels.has(label))),
    voiceMatches: Object.fromEntries(Object.entries(matches).filter(([label]) => labels.has(label)))
  }
}

function errorStatus(err: unknown): number {
  if (err instanceof HttpError) return err.status
  if (err instanceof UploadError) return err.status
  if (err instanceof QuotaExceededError) return err.status
  if (err instanceof ReportError) return err.status
  if (err instanceof VoiceprintError) return err.status
  if (err instanceof FaceError) return err.status
  if (err instanceof WavError) return 400
  if (err instanceof z.ZodError || err instanceof ImportError) return 400
  if (err instanceof ProcessingNotAllowedError) return 409
  return 500
}
