// Plain HTTP client for Tulsa's API. Used by the worker; no Orca imports, so the main repo's
// vitest suite tests it directly (test/plugin-client.test.ts).
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { Readable } from 'node:stream'

export interface MeetingSettings {
  cloudProcessing: boolean
  voiceprints: boolean
  faceTracking: boolean
  screenCapture?: boolean
}

export interface MeetingRow {
  id: string
  title: string
  clientTag: string
  occurredAt: string
  status: string
  settings: MeetingSettings
}

export interface ProcessingRow {
  step: string
  location: string
  at: string
  detail?: string
}

export interface ActionItemRow {
  id: string
  text: string
  owner?: string
  due?: string
  status: 'proposed' | 'approved' | 'rejected' | 'delivered'
  proposalRef?: string
}

export interface PersonRow {
  id: string
  displayName: string
  biometricOptOut: boolean
  templates: { id: string; kind: 'voiceprint' | 'face' }[]
}

export interface MeetingDetail {
  meeting: MeetingRow
  notices?: { personId: string; notifiedAt?: string; biometricConsent?: string }[]
  participants?: { name: string; personId?: string }[]
  faceAppearances?: { personId: string; track: string; start: number; end: number }[]
  report: { summary: string; decisions: { text: string }[] } | null
  actionItems: ActionItemRow[]
  processing: ProcessingRow[]
  transcript: { segments: { speaker: string; start: number; end: number; text: string }[]; speakerNames?: Record<string, string>; excludedSpeakers?: string[]; producedBy: string } | null
  /** Before the meeting has a transcript: what's open with this client. */
  brief?: {
    recentMeetings: { id: string; title: string; date: string }[]
    openActionItems: { id: string; meetingTitle: string; text: string; owner?: string; due?: string; status: string }[]
    recentDecisions: { meetingTitle: string; date: string; text: string }[]
  } | null
  /** Open items of earlier meetings this meeting talks about (Tulsa proposes, you decide). */
  commitments?: {
    actionItemId: string
    itemText: string
    owner?: string
    from: { title: string; date: string }
    signal: 'maybe-done' | 'slipping' | 'mentioned'
    evidence: { at: number; speaker: string; text: string }
  }[]
  /** Talk time per speaker, from the transcript (computed by Tulsa on each request). */
  participation?: {
    durationSeconds: number
    speakers: { speaker: string; name?: string; share: number; turns: number; longestTurnSeconds: number; questions: number; interruptions: number }[]
  } | null
}

export class TulsaApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'TulsaApiError'
    this.status = status
  }
}

/** Biggest file the panel may upload, matching the service's default limit. */
export const MAX_UPLOAD_BYTES = 2 * 1024 ** 3

/**
 * F17: Tulsa speaks plain HTTP, so `http://` is allowed only to hosts where the network itself
 * protects the traffic: loopback, Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48),
 * MagicDNS names (`*.ts.net`, or a bare name such as `server`). Anything else needs https.
 */
export function plainHttpAllowed(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h)) return true
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)
  if (v4) return Number(v4[1]) === 100 && Number(v4[2]) >= 64 && Number(v4[2]) <= 127
  if (h.includes(':')) return h.startsWith('fd7a:115c:a1e0:')
  // MagicDNS: the tailnet's own domain, or a single-label name resolved by it.
  return h.endsWith('.ts.net') || !h.includes('.')
}

/** Throws when `url` is not https and not to a host where plain http is allowed. */
export function checkTulsaUrl(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Tulsa URL must be http(s)')
  if (url.protocol === 'http:' && !plainHttpAllowed(url.hostname)) {
    throw new Error('Plain http is only allowed to loopback or Tailscale (MagicDNS) addresses; use https for this host')
  }
}

export class TulsaClient {
  readonly #base: string
  readonly #token: string
  readonly #fetch: typeof fetch

  constructor(opts: { url: string; token: string; fetchImpl?: typeof fetch }) {
    const url = new URL(opts.url)
    checkTulsaUrl(url)
    this.#base = url.toString().replace(/\/+$/, '')
    this.#token = opts.token
    this.#fetch = opts.fetchImpl ?? fetch
  }

  async #call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.#fetch(`${this.#base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.#token}`, ...(init.headers as Record<string, string> | undefined) }
    })
    const text = await res.text()
    let body: unknown = undefined
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      // Not JSON: keep the status only.
    }
    if (!res.ok) {
      const message = (body as { error?: string } | undefined)?.error ?? `HTTP ${res.status}`
      throw new TulsaApiError(res.status, message)
    }
    return body as T
  }

  #json(method: string, value: unknown): RequestInit {
    return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }
  }

  async health(): Promise<boolean> {
    const res = await this.#fetch(`${this.#base}/health`)
    return res.ok
  }

  async listMeetings(limit = 50): Promise<MeetingRow[]> {
    return (await this.#call<{ meetings: MeetingRow[] }>(`/meetings?limit=${limit}`)).meetings
  }

  async getMeeting(id: string): Promise<MeetingDetail> {
    return this.#call<MeetingDetail>(`/meetings/${encodeURIComponent(id)}`)
  }

  async createMeeting(input: {
    title: string
    clientTag: string
    settings: MeetingSettings
  }): Promise<MeetingRow> {
    return (await this.#call<{ meeting: MeetingRow }>('/meetings', this.#json('POST', input))).meeting
  }

  async updateSettings(id: string, settings: Partial<MeetingSettings>): Promise<MeetingRow> {
    return (await this.#call<{ meeting: MeetingRow }>(`/meetings/${encodeURIComponent(id)}/settings`, this.#json('PATCH', settings))).meeting
  }

  /** Streams a local file (on this computer) to Tulsa. */
  async upload(
    id: string,
    path: string,
    opts: { layout?: 'mixed' | 'mic-system' | 'room' } = {}
  ): Promise<{ producedBy: string; segments: number }> {
    const info = await stat(path)
    if (!info.isFile()) throw new Error('Not a file')
    if (info.size > MAX_UPLOAD_BYTES) throw new Error('File is larger than 2 GiB')
    const name = basename(path)
    const layout = opts.layout ? `&layout=${opts.layout}` : ''
    return this.#call(`/meetings/${encodeURIComponent(id)}/upload?filename=${encodeURIComponent(name)}${layout}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(info.size) },
      body: Readable.toWeb(createReadStream(path)) as ReadableStream,
      duplex: 'half'
    } as RequestInit)
  }

  async listPeople(): Promise<PersonRow[]> {
    return (await this.#call<{ people: PersonRow[] }>('/people')).people
  }

  async addPerson(displayName: string): Promise<{ id: string; displayName: string }> {
    return (await this.#call<{ person: { id: string; displayName: string } }>('/people', this.#json('POST', { displayName }))).person
  }

  /** Records that a person was notified about this meeting (Tulsa never contacts anyone). */
  async recordNotified(id: string, personId: string, channel: string): Promise<void> {
    await this.#call(`/meetings/${encodeURIComponent(id)}/notices`, this.#json('POST', { personId, notified: true, channel }))
  }

  async recordConsent(id: string, personId: string, consent: string): Promise<void> {
    await this.#call(`/meetings/${encodeURIComponent(id)}/notices`, this.#json('POST', { personId, notified: false, consent }))
  }

  async identify(id: string, kind: 'voice' | 'face'): Promise<unknown> {
    return this.#call(`/meetings/${encodeURIComponent(id)}/${kind === 'voice' ? 'voiceprints' : 'faces'}/identify`, { method: 'POST' })
  }

  async enroll(id: string, kind: 'voice' | 'face', label: string, personId: string): Promise<unknown> {
    const body = kind === 'voice' ? { label, personId } : { track: label, personId }
    return this.#call(`/meetings/${encodeURIComponent(id)}/${kind === 'voice' ? 'voiceprints' : 'faces'}/enroll`, this.#json('POST', body))
  }

  async report(id: string): Promise<{ notePath: string | null; actionItems: unknown[] }> {
    return this.#call(`/meetings/${encodeURIComponent(id)}/report`, { method: 'POST' })
  }
}

/** One line per processing step, for the panel: "llm-report · cloud:anthropic". */
export function ledgerLines(rows: ProcessingRow[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of rows) {
    const line = `${r.step} · ${r.location}`
    if (!seen.has(line)) out.push(line)
    seen.add(line)
  }
  return out
}

/** True when any step ran outside the Tulsa host. */
export function leftHost(rows: ProcessingRow[]): boolean {
  return rows.some((r) => r.location !== 'local')
}
