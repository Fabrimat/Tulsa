// REST client. Same-origin relative URLs, bearer header only: tokens never appear in URLs,
// bodies, cookies, logs or error messages. Failures are mapped to a kind plus a plain message.
import type { ActionItemRow, MeetingDetail, MeetingRow, MeetingSettings, PersonRow } from '../../plugin/src/client.ts'
import type { TokenSource } from './session.ts'

export type { ActionItemRow, MeetingDetail, MeetingRow, MeetingSettings, PersonRow }

/** Matches the server's default upload limit. */
export const MAX_UPLOAD_BYTES = 2 * 1024 ** 3
export type Layout = 'room' | 'mic-system' | 'mixed'
export const TRANSCRIPT_EXTENSIONS = ['.vtt', '.srt', '.txt']
export const MEDIA_EXTENSIONS = ['.mp3', '.m4a', '.wav', '.ogg', '.opus', '.flac', '.webm', '.mp4', '.mov', '.mkv']

export type ErrorKind = 'unauthorized' | 'throttled' | 'forbidden' | 'not-found' | 'conflict' | 'rejected' | 'server' | 'network'

export class ApiError extends Error {
  readonly status: number
  readonly kind: ErrorKind
  constructor(status: number, kind: ErrorKind, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.kind = kind
  }
}

export function kindForStatus(status: number): ErrorKind {
  if (status === 401) return 'unauthorized'
  if (status === 429) return 'throttled'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not-found'
  if (status === 409) return 'conflict'
  if (status >= 500) return 'server'
  return 'rejected'
}

const DEFAULT_MESSAGES: Record<ErrorKind, string> = {
  unauthorized: 'The server rejected this token.',
  throttled: 'Too many failed attempts. Try again later.',
  forbidden: 'This token is not allowed to do that.',
  'not-found': 'Not found.',
  conflict: 'This conflicts with the current state.',
  rejected: 'The server rejected the request.',
  server: 'The server had a problem. Try again.',
  network: 'Cannot reach the server. Are you offline?'
}

export interface RequestOptions {
  method?: string
  role?: 'api' | 'admin'
  json?: unknown
  body?: Blob
  contentType?: string
  signal?: AbortSignal
}

/** Percent-encoded query string (spaces as %20, like the plugin; safe for any server decoder). */
export function queryString(params: Record<string, string>): string {
  return Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
}

export class Api {
  readonly #tokens: TokenSource
  readonly #fetch: typeof fetch

  constructor(tokens: TokenSource, fetchImpl?: typeof fetch) {
    this.#tokens = tokens
    this.#fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const token = options.role === 'admin' ? this.#tokens.admin() : this.#tokens.api()
    if (!token) throw new ApiError(401, 'unauthorized', options.role === 'admin' ? 'Approvals are locked. Enter the admin token first.' : 'Sign in first.')
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' }
    let body: BodyInit | undefined
    if (options.json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.json)
    } else if (options.body) {
      headers['content-type'] = options.contentType ?? 'application/octet-stream'
      body = options.body
    }
    let res: Response
    try {
      res = await this.#fetch(path, { method: options.method ?? 'GET', headers, body, credentials: 'omit', cache: 'no-store', redirect: 'error', signal: options.signal })
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err
      throw new ApiError(0, 'network', DEFAULT_MESSAGES.network)
    }
    const text = await res.text().catch(() => '')
    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = undefined
    }
    if (!res.ok) {
      const kind = kindForStatus(res.status)
      const server = typeof (parsed as { error?: unknown } | undefined)?.error === 'string' ? (parsed as { error: string }).error : ''
      // 401/429 keep the fixed wording so the states stay distinct; other errors show the server text.
      const message = kind === 'unauthorized' || kind === 'throttled' ? DEFAULT_MESSAGES[kind] : server.slice(0, 300) || DEFAULT_MESSAGES[kind]
      throw new ApiError(res.status, kind, message)
    }
    return parsed as T
  }

  async listMeetings(limit = 50, client = ''): Promise<MeetingRow[]> {
    const query: Record<string, string> = { limit: String(limit) }
    if (client.trim()) query.client = client.trim()
    return (await this.request<{ meetings: MeetingRow[] }>(`/meetings?${queryString(query)}`)).meetings
  }

  getMeeting(id: string, signal?: AbortSignal): Promise<MeetingDetail> {
    return this.request(`/meetings/${encodeURIComponent(id)}`, { signal })
  }

  async createMeeting(input: { title: string; clientTag: string; settings: Pick<MeetingSettings, 'cloudProcessing' | 'voiceprints' | 'faceTracking'> }): Promise<MeetingRow> {
    return (await this.request<{ meeting: MeetingRow }>('/meetings', { method: 'POST', json: input })).meeting
  }

  async listPeople(signal?: AbortSignal): Promise<PersonRow[]> {
    return (await this.request<{ people: PersonRow[] }>('/people', { signal })).people
  }

  report(id: string, signal?: AbortSignal): Promise<{ notePath: string | null; actionItems: unknown[] }> {
    return this.request(`/meetings/${encodeURIComponent(id)}/report`, { method: 'POST', signal })
  }

  /** The File itself is the body; `layout` only applies to audio and video. */
  upload(id: string, file: File, layout: Layout | undefined, signal?: AbortSignal): Promise<{ producedBy?: string; segments?: number }> {
    const query: Record<string, string> = { filename: file.name }
    if (layout) query.layout = layout
    return this.request(`/meetings/${encodeURIComponent(id)}/upload?${queryString(query)}`, { method: 'POST', body: file, contentType: 'application/octet-stream', signal })
  }

  decide(meetingId: string, itemId: string, decision: 'approve' | 'reject', signal?: AbortSignal): Promise<{ actionItem: ActionItemRow }> {
    return this.request(`/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}/${decision}`, { method: 'POST', role: 'admin', signal })
  }
}

export function uploadKind(fileName: string): 'transcript' | 'media' | null {
  const dot = fileName.lastIndexOf('.')
  const ext = dot < 0 ? '' : fileName.slice(dot).toLowerCase()
  if (TRANSCRIPT_EXTENSIONS.includes(ext)) return 'transcript'
  if (MEDIA_EXTENSIONS.includes(ext)) return 'media'
  return null
}
