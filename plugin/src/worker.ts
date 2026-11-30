// The plugin's worker: the only part that talks to Tulsa (panels have no network). It runs on the
// computer with Orca's desktop app, so uploads read local files and stream them to Tulsa.
import type { OrcaWorkerApi } from 'orca/worker'
import { TulsaApiError, TulsaClient } from './client'
import type { TulsaStatus } from './protocol'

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
