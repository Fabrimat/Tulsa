// The plugin's worker: the only part that talks to Tulsa (panels have no network). It runs on the
// computer with Orca's desktop app, so uploads read local files and stream them to Tulsa.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { TulsaApiError, TulsaClient } from './client'
import type { RecordingStatus, TulsaStatus } from './protocol'
import { defaultDevices, Recorder, type Platform } from './recorder'

const recorder = new Recorder()

function platform(): Platform {
  return process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux'
}

/**
 * The status bar item does two jobs: it shows when Tulsa is recording, and declaring it keeps
 * this worker resident. Orca stops a worker after 5 idle minutes otherwise, which would kill a
 * long, quiet recording (deactivate() stops ffmpeg).
 */
async function showRecording(orca: OrcaWorkerApi, recording: boolean): Promise<void> {
  try {
    await orca.host.call('statusBar.update', {
      id: 'tulsa',
      text: recording ? 'Tulsa: recording' : 'Tulsa',
      icon: recording ? 'activity' : 'calendar',
      tone: recording ? 'danger' : 'neutral',
      tooltip: recording ? 'Tulsa is recording this meeting (mic and system audio)' : 'Tulsa: status'
    })
  } catch {
    // The status bar is a nicety; recording works without it.
  }
}

function recordingStatus(): RecordingStatus {
  const s = recorder.state
  return s ? { recording: true, meetingId: s.meetingId, startedAt: s.startedAt } : { recording: false }
}

const TOKEN = 'apiToken'
const URL_SETTING = 'url'

async function config(orca: OrcaWorkerApi): Promise<{ url: string; token: string | null }> {
  const url = String((await orca.settings.get(URL_SETTING)) ?? '')
  const token = await orca.secrets.get(TOKEN)
  return { url, token }
}

async function client(orca: OrcaWorkerApi): Promise<TulsaClient> {
  const { url, token } = await config(orca)
  if (!url) throw codeError('not_configured', 'Set the Tulsa URL first')
  if (!token) throw codeError('not_configured', 'Set the Tulsa API token first')
  return new TulsaClient({ url, token })
}

function codeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/** Errors to the panel carry a code and Tulsa's message (ids and step names, never content). */
function toPanelError(err: unknown): Error & { code: string } {
  if (err instanceof TulsaApiError) {
    const code = err.status === 401 ? 'unauthorized' : err.status === 409 ? 'not_allowed' : 'tulsa_error'
    return codeError(code, err.message)
  }
  if ((err as { code?: string }).code) return err as Error & { code: string }
  return codeError('unreachable', 'Tulsa is not reachable')
}

async function status(orca: OrcaWorkerApi): Promise<TulsaStatus> {
  const { url, token } = await config(orca)
  if (!url || !token) return { url, hasToken: Boolean(token), reachable: false }
  try {
    const c = new TulsaClient({ url, token })
    await c.listMeetings(1)
    return { url, hasToken: true, reachable: true }
  } catch (err) {
    return { url, hasToken: true, reachable: false, error: toPanelError(err).message }
  }
}

function guard<I, O>(fn: (input: I) => Promise<O>): (input: I) => Promise<O> {
  return async (input) => {
    try {
      return await fn(input)
    } catch (err) {
      throw toPanelError(err)
    }
  }
}

/** A stopping worker must never leave ffmpeg recording in the background. */
export function deactivate(): void {
  recorder.abort()
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('tulsa.status', () => status(orca))

  orca.panels.handle('tulsa.configure', async ({ url, token }) => {
    if (url !== undefined) {
      const parsed = new URL(url) // throws on garbage
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw codeError('invalid', 'URL must be http(s)')
      await orca.settings.set(URL_SETTING, parsed.toString().replace(/\/+$/, ''))
    }
    if (token !== undefined && token.trim()) await orca.secrets.set(TOKEN, token.trim())
    return status(orca)
  })

  orca.panels.handle(
    'meetings.list',
    guard(async () => ({ meetings: await (await client(orca)).listMeetings() }))
  )

  orca.panels.handle(
    'meeting.get',
    guard(async ({ id }) => (await client(orca)).getMeeting(id))
  )

  orca.panels.handle(
    'meeting.create',
    guard(async (input) => {
      const meeting = await (await client(orca)).createMeeting(input)
      orca.panels.post('meetings.changed', { id: meeting.id })
      return { meeting }
    })
  )

  orca.panels.handle(
    'meeting.settings',
    guard(async ({ id, settings }) => {
      const meeting = await (await client(orca)).updateSettings(id, settings)
      orca.panels.post('meetings.changed', { id })
      return { meeting }
    })
  )

  orca.panels.handle(
    'meeting.upload',
    guard(async ({ id, path }) => {
      const result = await (await client(orca)).upload(id, path.trim())
      orca.panels.post('meetings.changed', { id })
      return result
    })
  )

  orca.panels.handle(
    'meeting.report',
    guard(async ({ id }) => {
      const r = await (await client(orca)).report(id)
      orca.panels.post('meetings.changed', { id })
      return { notePath: r.notePath, actionItems: r.actionItems.length }
    })
  )

  orca.panels.handle('people.list', guard(async () => ({ people: await (await client(orca)).listPeople() })))

  orca.panels.handle(
    'people.add',
    guard(async ({ displayName }) => ({ id: (await (await client(orca)).addPerson(displayName.trim())).id }))
  )

  orca.panels.handle(
    'notice.record',
    guard(async ({ meetingId, personId, notified, consent }) => {
      const c = await client(orca)
      if (notified) await c.recordNotified(meetingId, personId, notified)
      if (consent) await c.recordConsent(meetingId, personId, consent)
      return { ok: true as const }
    })
  )

  orca.panels.handle(
    'biometrics.identify',
    guard(async ({ meetingId, kind }) => {
      const r = (await (await client(orca)).identify(meetingId, kind)) as {
        matches?: unknown[]
        appearances?: unknown[]
        skipped?: unknown[]
        unidentified?: unknown[]
      }
      orca.panels.post('meetings.changed', { id: meetingId })
      const found = (r.matches ?? r.appearances ?? []).length
      const rest = (r.skipped ?? r.unidentified ?? []).length
      return { summary: `${found} identified, ${rest} not identified` }
    })
  )

  orca.panels.handle(
    'biometrics.enroll',
    guard(async ({ meetingId, kind, label, personId }) => {
      await (await client(orca)).enroll(meetingId, kind, label, personId)
      return { ok: true as const }
    })
  )

  orca.panels.handle('recording.status', async () => recordingStatus())

  orca.panels.handle(
    'recording.start',
    guard(async ({ meetingId }) => {
      // Fail before recording if Tulsa or the meeting is not there.
      await (await client(orca)).getMeeting(meetingId)
      const defaults = defaultDevices(platform())
      const setting = async (key: string, fallback: string) => {
        const v = await orca.settings.get(key)
        return typeof v === 'string' && v.trim() ? v.trim() : fallback
      }
      // A fresh private directory per recording (mkdtemp creates it atomically, mode 0700).
      const dir = await mkdtemp(join(tmpdir(), 'tulsa-rec-'))
      try {
        await recorder.start({
          ffmpeg: await setting('ffmpegPath', 'ffmpeg'),
          platform: platform(),
          devices: { mic: await setting('micDevice', defaults.mic), system: await setting('systemDevice', defaults.system) },
          meetingId,
          path: join(dir, 'meeting.wav')
        })
      } catch (err) {
        await rm(dir, { recursive: true, force: true })
        throw err
      }
      await showRecording(orca, true)
      orca.log(`recording started for ${meetingId}`)
      return recordingStatus()
    })
  )

  orca.panels.handle(
    'recording.stop',
    guard(async () => {
      const done = await recorder.stop()
      await showRecording(orca, false)
      // Upload first; delete the local copy only once Tulsa has it. On failure the file stays
      // in the temp folder and the error names it, so nothing is lost.
      let result
      try {
        result = await (await client(orca)).upload(done.meetingId, done.path, { layout: 'mic-system' })
      } catch (err) {
        throw codeError('upload_failed', `${toPanelError(err).message}. The recording is kept at ${done.path}`)
      }
      await rm(dirname(done.path), { recursive: true, force: true })
      orca.panels.post('meetings.changed', { id: done.meetingId })
      return { ...result, bytes: done.bytes }
    })
  )

  // Palette: "Tulsa: Status". A string result is shown as-is in Orca.
  orca.commands.register('tulsa.status', async () => {
    const s = await status(orca)
    if (!s.url || !s.hasToken) return 'Tulsa is not set up yet: open the Tulsa panel to set the URL and token.'
    if (!s.reachable) return `Tulsa at ${s.url} is not reachable: ${s.error ?? 'unknown error'}`
    const c = await client(orca)
    const meetings = await c.listMeetings(200)
    const waiting = meetings.filter((m) => m.status === 'transcribed').length
    return `Tulsa: ${meetings.length} meeting(s), ${waiting} transcribed and waiting for a report. Open the Tulsa panel to upload or report.`
  })
}
