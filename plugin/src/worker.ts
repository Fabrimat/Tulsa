// The plugin's worker: the only part that talks to Tulsa (panels have no network). It runs on the
// computer with Orca's desktop app, so uploads read local files and stream them to Tulsa.
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { checkTulsaUrl, TulsaApiError, TulsaClient } from './client'
import type { RecordingStatus, TulsaStatus } from './protocol'
import { buildLiveFfmpegArgs, cleanPath, defaultDevices, listDshowAudioDevices, Recorder, type AudioMode, type Platform } from './recorder'
import { LiveCapture, LiveConnection, type LiveServerMessage } from './live-client'
import { buildScreenFfmpegArgs, parseRegion, ScreenCapture, type ScreenTarget } from './screen-capture'
import { findMeetingWindow, MEETING_APPS, type MeetingApp } from './window-finder'
import type { LiveStatus } from './protocol'
import { captureStatusBar } from './capture-status-bar'

const recorder = new Recorder()
const pendingRecordings = new Map<string, Awaited<ReturnType<Recorder['stop']>>>()
const uploadingRecordings = new Set<string>()
let stoppingRecording = false
const capture = new LiveCapture()
const screen = new ScreenCapture()
let lastWatched = ''
const faceFrames = new ScreenCapture(undefined, 9000)
let live: { conn: LiveConnection; meetingId: string; startedAt: number } | null = null
let liveState: LiveStatus = { live: false, pills: [] }
let statusBarUpdate = Promise.resolve()

function platform(): Platform {
  return process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux'
}

/**
 * The status bar item does two jobs: it shows when Tulsa is recording, and declaring it keeps
 * this worker resident. Orca stops a worker after 5 idle minutes otherwise, which would kill a
 * long, quiet recording (deactivate() stops ffmpeg).
 */
function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  // Apply newer privacy state after any older host call still in flight.
  statusBarUpdate = statusBarUpdate.then(async () => {
    try {
      await orca.host.call('statusBar.update', captureStatusBar(liveState, recorder.state?.mode))
    } catch {
      // Capture also works on hosts without a status bar.
    }
  })
  return statusBarUpdate
}

/** The meeting window (Windows) or region (macOS/Linux) from settings; never the whole desktop. */
async function screenTarget(orca: OrcaWorkerApi): Promise<ScreenTarget | null> {
  const get = async (k: string) => {
    const v = await orca.settings.get(k)
    return typeof v === 'string' ? v.trim() : ''
  }
  const p = platform()
  const region = parseRegion(await get('screenRegion'))
  if (p === 'win32') {
    // A region wins over the title: titles must match exactly, which meeting apps make hard.
    if (region) return { platform: 'win32', region }
    const title = await get('screenWindow')
    if (title) return { platform: 'win32', windowTitle: title }
  }
  if (p === 'linux' && region) return { platform: 'linux', display: (await get('screenDisplay')) || ':0.0', region }
  // Otherwise find the open Teams, Meet or Discord window (setting "Meeting app").
  const app = await get('meetingApp')
  if ((p === 'win32' || p === 'linux') && app !== 'off') {
    const apps: readonly MeetingApp[] = (MEETING_APPS as readonly string[]).includes(app) ? [app as MeetingApp] : MEETING_APPS
    const found = await findMeetingWindow(p, apps)
    if (!found) return null
    // Say exactly which window is watched, so a wrong match is visible at once.
    lastWatched = `Watching "${found.title}" (${found.owner})`
    if (found.platform === 'win32') return { platform: 'win32', windowTitle: found.title }
    // The window itself (followed when it moves); the region is the fallback for older ffmpeg.
    return { platform: 'linux', display: (await get('screenDisplay')) || ':0.0', region: found.region, windowId: found.windowId }
  }
  if (!region) return null
  if (p === 'darwin') return { platform: 'darwin', screen: Number((await get('screenDisplay')) || '1'), region }
  return { platform: 'linux', display: (await get('screenDisplay')) || ':0.0', region }
}

/**
 * Starts a capture of `target`. On Linux, ffmpeg older than 5.1 has no x11grab -window_id: it
 * then exits at once, and the capture retries on the window's region (fixed at start).
 */
export async function startCapture(
  cap: ScreenCapture,
  opts: { ffmpeg: string; target: ScreenTarget; mode: 'changes' | 'faces'; sink: { sendScreen(j: Uint8Array): void }; onExit: (message: string) => void }
): Promise<'window' | 'region' | 'other'> {
  const start = (t: ScreenTarget) => cap.start({ ffmpeg: opts.ffmpeg, args: buildScreenFfmpegArgs(t, opts.mode), sink: opts.sink, onExit: opts.onExit })
  const t = opts.target
  if (t.platform !== 'linux' || t.windowId === undefined) {
    await start(t)
    return 'other'
  }
  try {
    await start(t)
    return 'window'
  } catch {
    await start({ platform: 'linux', display: t.display, region: t.region })
    return 'region'
  }
}

/**
 * Devices for a capture. Room: the "Room microphone" setting (falls back to the microphone
 * setting); no system audio. Laptop: microphone plus system audio.
 */
async function devicesFor(
  mode: AudioMode,
  setting: (key: string, fallback: string) => Promise<string>,
  defaults: { mic: string; system: string }
): Promise<{ mic: string; system: string }> {
  if (mode === 'room') return { mic: await setting('roomDevice', await setting('micDevice', defaults.mic)), system: '' }
  return { mic: await setting('micDevice', defaults.mic), system: await setting('systemDevice', defaults.system) }
}

/** The ffmpeg setting, without the quotes "Copy as path" adds on Windows; "ffmpeg" (on PATH) when empty. */
async function ffmpegPath(orca: OrcaWorkerApi): Promise<string> {
  const v = await orca.settings.get('ffmpegPath')
  return (typeof v === 'string' && cleanPath(v)) || 'ffmpeg'
}

/**
 * An ffmpeg start failure, shown to the person as is (code "capture_failed"), not as "Tulsa is not
 * reachable". On Windows a wrong DirectShow device name is the usual first-run error (the defaults
 * "Microphone" and "Stereo Mix" rarely match exactly): the message lists the names this PC has.
 */
async function captureError(err: unknown, ffmpeg: string): Promise<unknown> {
  if (!(err instanceof Error) || (err as { code?: string }).code) return err
  if (platform() === 'win32' && /^ffmpeg stopped right away/.test(err.message) && !/ffmpeg was not found/.test(err.message)) {
    const names = await listDshowAudioDevices(ffmpeg)
    if (names.length) err.message += `. Audio devices on this PC: ${names.map((n) => `"${n}"`).join(', ')}. Copy the exact names into the plugin's device settings`
  }
  return codeError('capture_failed', err.message)
}

function recordingStatus(): RecordingStatus {
  const s = recorder.state
  const recoveries = [...pendingRecordings.values()].map(({ meetingId, path }) => ({ meetingId, path }))
  const active = s ? { recording: true, meetingId: s.meetingId, startedAt: s.startedAt, mode: s.mode } : { recording: false }
  return recoveries.length ? { ...active, recoveries } : active
}

const TOKEN = 'apiToken'
/** TULSA_LIVE_TOKEN (F8). Unset: the API token is used, as with a single-token Tulsa. */
const LIVE_TOKEN = 'liveToken'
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
  capture.abort()
  screen.abort()
  faceFrames.abort()
  void live?.conn.stop(2000)
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('tulsa.status', () => status(orca))

  orca.panels.handle('tulsa.configure', async ({ url, token, liveToken }) => {
    if (url !== undefined) {
      const parsed = new URL(url) // throws on garbage
      try {
        checkTulsaUrl(parsed)
      } catch (err) {
        throw codeError('invalid', (err as Error).message)
      }
      await orca.settings.set(URL_SETTING, parsed.toString().replace(/\/+$/, ''))
    }
    if (token !== undefined && token.trim()) await orca.secrets.set(TOKEN, token.trim())
    if (liveToken !== undefined && liveToken.trim()) await orca.secrets.set(LIVE_TOKEN, liveToken.trim())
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
      const result = await (await client(orca)).upload(id, cleanPath(path))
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

  const pushLive = (patch: Partial<LiveStatus>) => {
    liveState = { ...liveState, ...patch }
    orca.panels.post('live.changed', liveState)
  }

  let latestPrivacyChange: string = randomUUID()
  orca.panels.handle('privacy.status', async () => ({ revision: latestPrivacyChange }))
  let pendingRoomPrivacy: string | undefined

  function invalidateLivePrivacy(revision: string): void {
    const room = liveState.mode === 'room'
    pendingRoomPrivacy = room ? revision : undefined
    pushLive({ pills: [], pillPrivacy: room ? undefined : 'paused', roomVoices: undefined })
    // Only a snapshot produced in response to this fence can reopen the display.
    if (room) live?.conn.send({ type: 'room-privacy-sync', revision })
  }

  orca.panels.handle(
    'notice.record',
    guard(async ({ meetingId, personId, notified, consent }) => {
      const c = await client(orca)
      if (notified) await c.recordNotified(meetingId, personId, notified)
      if (consent !== 'refused' && consent !== 'withdrawn') {
        if (consent) await c.recordConsent(meetingId, personId, consent)
        return { ok: true as const }
      }
      const revision = randomUUID()
      try {
        await c.recordConsent(meetingId, personId, consent)
      } finally {
        // A lost HTTP response can follow a committed withdrawal.
        latestPrivacyChange = revision
        orca.panels.post('privacy.changed', { revision })
        if (liveState.live) {
          invalidateLivePrivacy(revision)
          await updateStatusBar(orca)
        }
      }
      return { ok: true as const, privacyRevision: revision }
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
    guard(async ({ meetingId, mode }) => {
      if (live) throw codeError('busy', 'Stop the live session first')
      if (pendingRecordings.has(meetingId)) throw codeError('busy', 'Retry the saved recording first')
      // Fail before recording if Tulsa or the meeting is not there.
      await (await client(orca)).getMeeting(meetingId)
      const defaults = defaultDevices(platform())
      const setting = async (key: string, fallback: string) => {
        const v = await orca.settings.get(key)
        return typeof v === 'string' && v.trim() ? v.trim() : fallback
      }
      // A fresh private directory per recording (mkdtemp creates it atomically, mode 0700).
      const dir = await mkdtemp(join(tmpdir(), 'tulsa-rec-'))
      const ffmpeg = await ffmpegPath(orca)
      try {
        await recorder.start({
          ffmpeg,
          platform: platform(),
          devices: await devicesFor(mode ?? 'laptop', setting, defaults),
          meetingId,
          path: join(dir, 'meeting.wav'),
          mode: mode ?? 'laptop'
        })
      } catch (err) {
        await rm(dir, { recursive: true, force: true })
        throw await captureError(err, ffmpeg)
      }
      await updateStatusBar(orca)
      orca.log(`recording started for ${meetingId}`)
      return recordingStatus()
    })
  )

  async function uploadRecording(meetingId: string) {
    const done = pendingRecordings.get(meetingId)
    if (!done) throw codeError('invalid', 'No saved recording for this meeting')
    if (uploadingRecordings.has(meetingId)) throw codeError('busy', 'This recording is already uploading')
    uploadingRecordings.add(meetingId)
    try {
      let result
      try {
        result = await (await client(orca)).upload(meetingId, done.path, { layout: done.mode === 'room' ? 'room' : 'mic-system' })
      } catch (err) {
        throw codeError('upload_failed', `${toPanelError(err).message}. The recording is kept at ${done.path}`)
      }
      pendingRecordings.delete(meetingId)
      await rm(dirname(done.path), { recursive: true, force: true }).catch(() => undefined)
      orca.panels.post('meetings.changed', { id: meetingId })
      return { ...result, bytes: done.bytes }
    } finally {
      uploadingRecordings.delete(meetingId)
    }
  }

  orca.panels.handle(
    'recording.stop',
    guard(async () => {
      if (stoppingRecording) throw codeError('busy', 'A recording is already stopping')
      stoppingRecording = true
      let done
      try {
        done = await recorder.stop()
        pendingRecordings.set(done.meetingId, done)
      } finally {
        stoppingRecording = false
      }
      await updateStatusBar(orca)
      return uploadRecording(done.meetingId)
    })
  )

  orca.panels.handle('recording.retry', guard(async ({ meetingId }) => uploadRecording(meetingId)))

  const onLiveMessage = async (m: LiveServerMessage) => {
    if (m.type === 'ready' && liveState.mode === 'laptop' && liveState.pillPrivacy !== 'paused') {
      pushLive({ pillPrivacy: m.pillPrivacy ?? 'unverified' })
    } else if (m.type === 'pills-paused' && liveState.mode === 'laptop') {
      pushLive({ pills: [], pillPrivacy: 'paused' })
      await updateStatusBar(orca)
    } else if (m.type === 'pill' && liveState.mode === 'laptop' && liveState.pillPrivacy === 'allowed') {
      pushLive({ pills: [...liveState.pills, m.pill].slice(-20) })
      await updateStatusBar(orca)
      // No OS notifications (the user, 2026-11-30): they would also show on a shared screen.
    } else if (m.type === 'room-roster' && liveState.mode === 'room' && Array.isArray(m.voices)) {
      if (pendingRoomPrivacy !== undefined && m.privacyRevision !== pendingRoomPrivacy) return
      pendingRoomPrivacy = undefined
      pushLive({ roomVoices: m.voices.slice(0, 64).filter((voice) => voice && /^Voice [1-9]\d?$/.test(voice.label)).map((voice) => voice.state === 'matched' && typeof voice.name === 'string'
        ? {
          label: voice.label, state: voice.state, name: voice.name.slice(0, 160), latest: voice.latest === true,
          ...(typeof voice.alias === 'string' ? { alias: voice.alias.slice(0, 80) } : {}),
          ...(Number.isFinite(voice.matchScore) ? { matchScore: voice.matchScore } : {}),
          ...(Number.isInteger(voice.turns) ? { turns: voice.turns } : {}),
          ...(Number.isFinite(voice.share) ? { share: voice.share } : {}),
          ...(Number.isInteger(voice.overlappingStarts) ? { overlappingStarts: voice.overlappingStarts } : {}),
          ...(typeof voice.excerpt === 'string' ? { excerpt: voice.excerpt.slice(0, 360) } : {}),
          ...(Array.isArray(voice.mergeTargets) ? { mergeTargets: voice.mergeTargets.filter((label) => /^Voice [1-9]\d?$/.test(label)) } : {})
        }
        : { label: voice.label, state: voice.state === 'excluded' ? 'excluded' : 'unverified' }) })
    } else if (m.type === 'room-ended') {
      pushLive({ note: 'Room session ended.', roomVoices: undefined })
    } else if (m.type === 'ended') {
      pushLive({ note: liveState.mode === 'room' ? 'Room session ended.' : `Ended: ${m.segments} segments, ${m.pills} pill(s), ${Math.round(m.seconds / 60)} min.` })
    } else if (m.type === 'error' || m.type === 'status') {
      pushLive({ note: m.message })
    }
  }

  orca.panels.handle('live.status', async () => liveState)

  orca.panels.handle('live.room-correct', async ({ meetingId, startedAt, correction }) => {
    if (!live || live.meetingId !== meetingId || live.startedAt !== startedAt ||
      liveState.mode !== 'room' || !liveState.roomVoices) {
      throw codeError('unavailable', 'Start a room session with roster support first.')
    }
    live.conn.send(correction)
    return { ok: true as const }
  })

  orca.panels.handle(
    'live.start',
    guard(async ({ meetingId, mode }) => {
      const startingPrivacy = latestPrivacyChange
      if (live) throw codeError('busy', 'A live session is already running')
      if (recorder.state) throw codeError('busy', 'Stop the recording first')
      const { url, token } = await config(orca)
      if (!url || !token) throw codeError('not_configured', 'Set the Tulsa URL and token first')
      try {
        checkTulsaUrl(new URL(url)) // F17: plain ws:// only to loopback or Tailscale
      } catch (err) {
        throw codeError('invalid', (err as Error).message)
      }
      // ffmpeg can stream before it passes the startup check. Keep those signals for this session.
      let pending: LiveServerMessage[] | null = []
      const conn = await LiveConnection.connect({
        url,
        token: (await orca.secrets.get(LIVE_TOKEN)) ?? token,
        meetingId,
        layout: mode === 'room' ? 'room' : 'mic-system',
        handlers: {
          onMessage: (m) => {
            // Live utterances carry no verified participant exclusion state.
            if (m.type === 'utterance' || (mode === 'room' && m.type === 'pill')) return
            if (pending) pending.push(m)
            else void onLiveMessage(m)
          },
          onClose: () => {
            capture.abort()
            screen.abort()
            faceFrames.abort()
            live = null
            pendingRoomPrivacy = undefined
            pushLive({ live: false, pills: [], pillPrivacy: undefined, roomVoices: undefined })
            void updateStatusBar(orca)
            orca.panels.post('meetings.changed', { id: meetingId })
          }
        }
      })
      const defaults = defaultDevices(platform())
      const setting = async (key: string, fallback: string) => {
        const v = await orca.settings.get(key)
        return typeof v === 'string' && v.trim() ? v.trim() : fallback
      }
      const ffmpeg = await ffmpegPath(orca)
      try {
        await capture.start({
          ffmpeg,
          args: buildLiveFfmpegArgs(platform(), await devicesFor(mode ?? 'laptop', setting, defaults), mode ?? 'laptop'),
          connection: conn,
          // ffmpeg died later (device unplugged, crash): say so, and end the session cleanly so
          // Tulsa writes the transcript instead of the panel showing "live" with no audio.
          onExit: (message) => {
            pushLive({ note: `${message}. Live session ended; the transcript so far is saved.` })
            void (async () => {
              await screen.stop()
              await faceFrames.stop()
              await conn.stop()
            })()
          }
        })
        if (conn.closed) throw codeError('unavailable', 'Tulsa disconnected during live startup')
      } catch (err) {
        await conn.stop(2000)
        throw await captureError(err, ffmpeg)
      }
      live = { conn, meetingId, startedAt: Date.now() }
      liveState = { live: true, meetingId, startedAt: live.startedAt, mode: mode ?? 'laptop', pills: [] }
      const initialMessages = pending
      pending = null
      if (latestPrivacyChange !== startingPrivacy) {
        // The socket may have queued suggestions or a roster before the opt-out.
        invalidateLivePrivacy(latestPrivacyChange)
      } else {
        for (const message of initialMessages) void onLiveMessage(message)
      }
      await updateStatusBar(orca)
      // Screen understanding: only when the meeting allows it and a window or region is set.
      const meeting = (await (await client(orca)).getMeeting(meetingId)).meeting
      if (meeting.settings.screenCapture) {
        const target = await screenTarget(orca).catch((err: unknown) => {
          liveState.note = (err as Error).message
          return null
        })
        if (target) {
          try {
            const how = await startCapture(screen, {
              ffmpeg,
              target,
              mode: 'changes',
              sink: conn,
              onExit: (message) => pushLive({ note: message })
            })
            const fallback = how === 'region' ? ' This ffmpeg cannot follow a window (needs 5.1+): its screen area is captured, so keep the window in place and uncovered.' : ''
            liveState.note = `Listening, and watching the meeting window for screen changes. ${lastWatched}${fallback}`.trim()
          } catch (err) {
            liveState.note = `Screen capture not started: ${(err as Error).message}`
          }
        } else liveState.note = 'Screen understanding is on, but no meeting window or region is set in the plugin settings.'
      }
      // Live face identification: one frame of the meeting window every 10 s, when the meeting allows it.
      if (meeting.settings.faceTracking) {
        const target = await screenTarget(orca).catch((err: unknown) => {
          liveState.note = (err as Error).message
          return null
        })
        if (target) {
          try {
            await startCapture(faceFrames, {
              ffmpeg,
              target,
              mode: 'faces',
              sink: { sendScreen: (j) => conn.sendFace(j) },
              onExit: (message) => pushLive({ note: `face frames: ${message}` })
            })
          } catch (err) {
            // Optional: the session runs without it, and says so.
            liveState.note = `Face frames not started: ${(err as Error).message}`
          }
        }
      }
      orca.panels.post('live.changed', liveState)
      return liveState
    })
  )

  orca.panels.handle(
    'live.stop',
    guard(async () => {
      const current = live
      if (!current) return liveState
      await screen.stop()
      await faceFrames.stop()
      await capture.stop()
      await current.conn.stop()
      return liveState
    })
  )

  orca.panels.handle('live.dismiss', async ({ pillId }) => {
    live?.conn.send({ type: 'dismiss', pillId })
    pushLive({ pills: liveState.pills.map((p) => (p.id === pillId ? { ...p, dismissed: true } : p)) })
    await updateStatusBar(orca)
    return liveState
  })

  orca.panels.handle('live.feedback', async ({ pillId, useful }) => {
    live?.conn.send({ type: 'feedback', pillId, useful })
    pushLive({ pills: liveState.pills.map((p) => (p.id === pillId ? { ...p, useful } : p)) })
    return liveState
  })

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
