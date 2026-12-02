import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, extname, join } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Id, Meeting, Transcript } from '../domain/types.ts'
import { authorize } from '../privacy/policy.ts'
import type { Store } from '../store/store.ts'
import { MIC_LABEL, type ChannelLayout, type SttProvider } from '../stt/provider.ts'
import { nowIso } from '../util/ids.ts'
import { log } from '../util/log.ts'
import { importTranscript } from './importers.ts'
import { QuotaExceededError, type DiskQuota } from '../util/limits.ts'

export const TRANSCRIPT_EXTENSIONS = new Set(['.vtt', '.srt', '.txt'])
export const MEDIA_EXTENSIONS: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska'
}

/** Names Tulsa writes itself in a meeting's media folder; uploads never take them. */
export const RESERVED_MEDIA_NAMES = new Set(['live.wav'])

/** A free file name in `dir`: `name`, else `name-2`, `name-3`... before the extension. Reserved names are renamed too. */
export async function freePath(dir: string, name: string): Promise<string> {
  const taken = new Set(await readdir(dir).catch(() => [] as string[]))
  for (const n of RESERVED_MEDIA_NAMES) taken.add(n)
  if (!taken.has(name)) return join(dir, name)
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem}-${i}${ext}`
    if (!taken.has(candidate)) return join(dir, candidate)
  }
  throw new UploadError('Too many files with this name in the meeting', 409)
}

export class UploadError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'UploadError'
    this.status = status
  }
}

export type UploadKind = 'transcript' | 'media'

export function classifyUpload(fileName: string): UploadKind {
  const ext = extname(fileName).toLowerCase()
  if (TRANSCRIPT_EXTENSIONS.has(ext)) return 'transcript'
  if (ext in MEDIA_EXTENSIONS) return 'media'
  throw new UploadError(`Unsupported file type "${ext || fileName}"`, 415)
}

/** Keeps only a safe base name: no paths, no hidden files, limited charset. */
export function safeFileName(fileName: string): string {
  const base = basename(fileName.replace(/\\/g, '/'))
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '')
  return cleaned.slice(-120) || 'upload'
}

export interface IngestDeps {
  store: Store
  stt: SttProvider
  /** Default 2 GiB. */
  maxUploadBytes?: number
  /** Disk quota for meeting media (off by default). */
  quota?: DiskQuota
  /** Name for the mic channel of laptop recordings (TULSA_OWNER_NAME). */
  ownerName?: string
}

/**
 * Turns an upload into a stored transcript. Every path goes through
 * `authorize()` and appends to the processing ledger.
 */
export class IngestService {
  readonly #deps: IngestDeps

  constructor(deps: IngestDeps) {
    this.#deps = deps
  }

  #meeting(id: Id): Meeting {
    const m = this.#deps.store.getMeeting(id)
    if (!m) throw new UploadError(`Meeting ${id} not found`, 404)
    return m
  }

  mediaDirOf(meetingId: Id): string {
    return join(this.#deps.store.mediaDir, meetingId)
  }

  /** Streams an upload into the meeting's media folder, enforcing a size limit. */
  async saveUpload(meetingId: Id, fileName: string, body: Readable): Promise<string> {
    this.#meeting(meetingId)
    const dir = this.mediaDirOf(meetingId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = await freePath(dir, safeFileName(fileName))
    // Written under a temporary name and renamed only when complete: a failed or partial
    // upload never replaces or deletes a file that is already there.
    const part = join(dir, `.${randomUUID()}.part`)
    const max = this.#deps.maxUploadBytes ?? 2 * 1024 ** 3
    // The quota is checked before writing and enforced while streaming (no partial file kept).
    const quota = this.#deps.quota
    const room = quota?.enabled ? quota.remaining(meetingId) : Infinity
    if (room <= 0) throw new QuotaExceededError('Disk quota for meeting media is used up')
    const limit = Math.min(max, room)
    let seen = 0
    const guard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length
        if (seen > limit) cb(limit < max ? new QuotaExceededError('Upload would exceed the disk quota for meeting media') : new UploadError('Upload too large', 413))
        else cb(null, chunk)
      }
    })
    try {
      await pipeline(body, guard, createWriteStream(part, { mode: 0o600, flags: 'wx' }))
      await rename(part, path)
    } catch (err) {
      await rm(part, { force: true })
      throw err
    }
    return path
  }

  /** Imports a Teams/Meet/Zoom transcript. Always local, no STT. */
  importTranscript(meetingId: Id, fileName: string, content: string): Transcript {
    const { store } = this.#deps
    const meeting = this.#meeting(meetingId)
    const auth = authorize({ meeting, step: 'import', location: 'local' })
    const imported = importTranscript(fileName, content)
    const transcript: Transcript = {
      meetingId,
      segments: imported.segments,
      speakerNames: imported.speakerNames,
      producedBy: `import:${imported.format}`,
      createdAt: nowIso()
    }
    store.saveTranscript(transcript)
    this.#addParticipantsFromNames(meetingId, Object.values(imported.speakerNames))
    store.recordProcessing({
      meetingId,
      step: auth.step,
      location: auth.location,
      detail: `${imported.format}, ${imported.segments.length} segments`
    })
    store.setMeetingStatus(meetingId, 'transcribed')
    log('info', 'ingest.imported', { meetingId, format: imported.format, segments: imported.segments.length })
    return transcript
  }

  /**
   * Transcribes stored media with the configured STT provider. Throws
   * ProcessingNotAllowedError when the provider is cloud and the meeting has
   * cloud processing off; the meeting is left as is so the user can change the
   * switch or import a transcript instead.
   */
  async transcribe(meetingId: Id, path: string, opts: { layout?: ChannelLayout } = {}): Promise<Transcript> {
    const { store, stt } = this.#deps
    const meeting = this.#meeting(meetingId)
    const auth = authorize({ meeting, step: 'stt', location: stt.location })
    const mimeType = MEDIA_EXTENSIONS[extname(path).toLowerCase()] ?? 'application/octet-stream'
    store.setMeetingStatus(meetingId, 'ingesting')
    const started = Date.now()
    try {
      const layout = opts.layout ?? 'mixed'
      const result = await stt.transcribe(auth, { path, mimeType, layout })
      const transcript: Transcript = {
        meetingId,
        language: result.language,
        segments: result.segments,
        // The mic channel is the organizer; other names come from participant lists later.
        speakerNames: layout === 'mic-system' && this.#deps.ownerName ? { [MIC_LABEL]: this.#deps.ownerName } : {},
        producedBy: `stt:${stt.name}`,
        layout,
        audioFile: basename(path),
        createdAt: nowIso()
      }
      store.saveTranscript(transcript)
      store.recordProcessing({
        meetingId,
        step: 'stt',
        location: stt.location,
        detail: `${stt.name}, ${layout}, ${result.segments.length} segments`
      })
      store.setMeetingStatus(meetingId, 'transcribed')
      log('info', 'ingest.transcribed', {
        meetingId,
        provider: stt.name,
        segments: result.segments.length,
        ms: Date.now() - started
      })
      return transcript
    } catch (err) {
      store.setMeetingStatus(meetingId, 'failed')
      log('error', 'ingest.transcribe_failed', { meetingId, provider: stt.name, error: (err as Error).name })
      throw err
    }
  }

  /** One call for an upload: save it, then import or transcribe by type. */
  async ingestUpload(
    meetingId: Id,
    fileName: string,
    body: Readable,
    opts: { layout?: ChannelLayout } = {}
  ): Promise<Transcript> {
    const kind = classifyUpload(fileName)
    if (kind === 'transcript') {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of body) {
        size += (chunk as Buffer).length
        if (size > 20 * 1024 ** 2) throw new UploadError('Transcript file too large', 413)
        chunks.push(chunk as Buffer)
      }
      return this.importTranscript(meetingId, fileName, Buffer.concat(chunks).toString('utf8'))
    }
    const path = await this.saveUpload(meetingId, fileName, body)
    return this.transcribe(meetingId, path, opts)
  }

  /** Sets transcript speaker names (label -> name), e.g. from a participant list. */
  nameSpeakers(meetingId: Id, names: Record<string, string>): Transcript {
    const { store } = this.#deps
    const t = store.getTranscript(meetingId)
    if (!t) throw new UploadError(`Meeting ${meetingId} has no transcript`, 404)
    const known = new Set(t.segments.map((s) => s.speaker))
    for (const label of Object.keys(names)) {
      if (!known.has(label)) throw new UploadError(`Unknown speaker label "${label}"`)
    }
    const next = { ...t, speakerNames: { ...t.speakerNames, ...names } }
    store.saveTranscript(next)
    this.#addParticipantsFromNames(meetingId, Object.values(names))
    return next
  }

  /** Deletes a meeting, its derived data and its media files. */
  async deleteMeeting(meetingId: Id): Promise<void> {
    this.#deps.store.deleteMeeting(meetingId)
    await rm(this.mediaDirOf(meetingId), { recursive: true, force: true })
  }

  #addParticipantsFromNames(meetingId: Id, names: string[]): void {
    const { store } = this.#deps
    const existing = new Set(store.listParticipants(meetingId).map((p) => p.name))
    for (const name of names) {
      if (!existing.has(name)) {
        store.addParticipant({ meetingId, name, source: 'transcript' })
        existing.add(name)
      }
    }
  }
}
