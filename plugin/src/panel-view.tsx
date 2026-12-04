import { clearRoomEdit, RoomLiveContext } from './room/live-context'
// Tulsa sidebar panel: meetings list, details (switches, report, what was processed where),
// create, upload and report. Every call goes through the worker (panels have no network).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  Input,
  RelativeTime,
  Select,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from './panel-renderer'
import type { MeetingDetail, MeetingRow, PersonRow } from './client'
import { leftHost, ledgerLines } from './processing-ledger'
import { ScoreSection } from './score-section'
import { Surface } from './panel-renderer'
import type { LiveStatus, RecordingStatus, RecordingUpload, TulsaStatus } from './protocol'

type View = 'list' | 'detail' | 'new' | 'setup' | 'providers'
type MeetingTab = 'overview' | 'privacy' | 'capture' | 'live' | 'actions'
const meetingTab = atom<MeetingTab>('overview')

const status = atom<TulsaStatus | null>(null)
const meetings = atom<MeetingRow[] | null>(null)
const listState = atom<{ phase: 'idle' | 'loading' | 'ready' | 'failed'; message?: string }>({ phase: 'idle' })
let listRequest = 0
const selected = atom<MeetingDetail | null>(null)
const privacyRefresh = atom<'pending' | 'failed' | null>(null)
let detailTarget: string | undefined
let detailRead = 0
let privacyEpoch = 0
let privacyRevision: string | undefined
let privacyVerified = false
let liveRead = 0
const view = atom<View>('list')
const busy = atom<string | null>(null)
const error = atom<string | null>(null)
const notice = atom<string | null>(null)
const recording = atom<RecordingStatus>({ recording: false })
const people = atom<PersonRow[]>([])
const liveState = atom<LiveStatus>({ live: false, pills: [] })
const newPerson = atom('newPerson', '')
const pendingOptOut = atom<string | null>(null)
const enrollKind = atom<'voice' | 'face'>('enrollKind', 'voice')
const enrollLabel = atom('enrollLabel', '')
const enrollPerson = atom('enrollPerson', '')

// Form state (keyed so a hot reload keeps a half-filled form).
const urlDraft = atom('urlDraft', '')
const tokenDraft = atom('tokenDraft', '')
const liveTokenDraft = atom('liveTokenDraft', '')
/** laptop: online call (mic + system audio). room: in-person meeting, one microphone. */
const audioMode = atom<'laptop' | 'room'>('audioMode', 'laptop')
const titleDraft = atom('titleDraft', '')
const clientDraft = atom('clientDraft', 'internal')
/** Cloud processing has no default: the person must pick one. */
const cloudChoice = atom<'yes' | 'no' | null>('cloudChoice', null)
const voiceDraft = atom('voiceDraft', false)
const faceDraft = atom('faceDraft', false)
const screenDraft = atom('screenDraft', false)
const importState = atom<{ meetingId: string; path: string; error?: string } | null>(null)
const recordingFailure = atom<{ meetingId: string; message: string } | null>(null)
const transcriptWindow = atom<{ meetingId: string; page: number } | null>(null)
const transcriptPageSize = 8
const transcriptChunkSize = 4096
const recordingUploads = atom<string[]>([])

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function run(label: string, fn: () => Promise<void>): Promise<void> {
  if (read(busy)) return
  set(busy, label)
  set(error, null)
  set(notice, null)
  try {
    await fn()
  } catch (err) {
    set(error, message(err))
  } finally {
    set(busy, null)
  }
}

async function refreshStatus(): Promise<void> {
  const s = await plugin.request('tulsa.status')
  set(status, s)
  if (!s.url || !s.hasToken) set(view, 'setup')
}

function navigate(next: View): void {
  set(error, null)
  set(notice, null)
  set(view, next)
}

async function refreshList(): Promise<void> {
  const s = read(status)
  if (!s?.reachable) return
  const request = ++listRequest
  set(listState, { phase: 'loading' })
  try {
    const result = await plugin.request('meetings.list')
    if (request !== listRequest || read(status)?.url !== s.url) return
    set(meetings, result.meetings)
    set(listState, { phase: 'ready' })
  } catch (err) {
    if (request === listRequest && read(status)?.url === s.url) set(listState, { phase: 'failed', message: message(err) })
  }
}

async function loadPeople(): Promise<void> {
  if (!privacyVerified) return
  const epoch = privacyEpoch
  const result = await plugin.request('people.list')
  if (epoch === privacyEpoch) set(people, result.people)
}

async function readDetail(id: string, withPeople: boolean): Promise<void> {
  if (!privacyVerified) {
    set(privacyRefresh, 'failed')
    return
  }
  const request = ++detailRead
  const detail = plugin.request('meeting.get', { id })
  const roster = withPeople ? plugin.request('people.list') : undefined
  try {
    const [result, refreshed] = await Promise.all([detail, roster])
    if (request !== detailRead) return
    if (refreshed) set(people, refreshed.people)
    set(selected, result)
    set(privacyRefresh, null)
  } catch (err) {
    if (request === detailRead) throw err
  }
}

async function loadMeeting(id: string): Promise<void> {
  detailTarget = id
  set(selected, null)
  set(enrollLabel, '')
  set(enrollPerson, '')
  set(newPerson, '')
  set(pendingOptOut, null)
  set(meetingTab, 'overview')
  const previous = read(view)
  set(view, 'detail')
  try {
    await readDetail(id, true)
  } catch (err) {
    if (read(view) === 'detail') set(view, previous)
    throw err
  }
}

function open(id: string): Promise<void> {
  return run('Opening meeting', () => loadMeeting(id))
}

async function reloadSelected(): Promise<void> {
  const current = read(selected)
  if (current) await readDetail(current.meeting.id, false)
}

async function refreshAfterPrivacyChange(): Promise<void> {
  const epoch = privacyEpoch
  if (!privacyVerified) {
    set(privacyRefresh, 'failed')
    return
  }
  set(privacyRefresh, 'pending')
  try {
    if (detailTarget) await readDetail(detailTarget, true)
    else {
      await loadPeople()
      if (epoch === privacyEpoch) set(privacyRefresh, null)
    }
  } catch {
    if (epoch === privacyEpoch) set(privacyRefresh, 'failed')
  }
}

function clearPrivateContent(): void {
  privacyEpoch++
  detailRead++
  liveRead++
  set(selected, null)
  set(people, [])
  set(transcriptWindow, null)
  set(enrollLabel, '')
  set(enrollPerson, '')
  clearRoomEdit()
  set(pendingOptOut, null)
  const live = read(liveState)
  set(liveState, { ...live, roomVoices: undefined, pills: [], note: undefined, pillPrivacy: live.live ? 'paused' : undefined })
}

function invalidatePrivacy(revision?: string): void {
  if (revision !== undefined && revision === privacyRevision) return
  privacyRevision = revision
  clearPrivateContent()
  void refreshAfterPrivacyChange()
}

async function receiveLive(request: () => Promise<LiveStatus>): Promise<void> {
  const version = liveRead
  const result = await request()
  if (version === liveRead) acceptLive(result)
}

function acceptLive(state: LiveStatus): void {
  set(liveState, privacyVerified ? state : { ...state, pills: [], roomVoices: undefined, note: undefined, pillPrivacy: 'paused' })
}

// Worker pushes can be dropped. A worker-local revision changes on activation and
// opt-out. Each check has one tick to answer before cached content is cleared.
function watchPrivacy(): { dispose(): void } {
  const intervalMs = 5000
  let sequence = 0
  let pending = false
  let lastVerifiedStart = Date.now()
  let lastStart = Date.now()
  function unavailable(): void {
    if (privacyVerified) clearPrivateContent()
    privacyVerified = false
    set(privacyRefresh, 'failed')
  }
  function check(): void {
    const now = Date.now()
    if (pending || now - lastVerifiedStart >= intervalMs * 2) unavailable()
    lastStart = now
    pending = true
    const request = ++sequence
    const epoch = privacyEpoch
    void plugin.request('privacy.status', undefined, { timeoutMs: intervalMs }).then(({ revision }) => {
      if (request !== sequence) return
      pending = false
      if (!revision || Date.now() - now >= intervalMs) {
        unavailable()
        return
      }
      // A newer opt-out event overtook this check.
      if (epoch !== privacyEpoch) return
      lastVerifiedStart = now
      const recovering = !privacyVerified
      const changed = revision !== privacyRevision
      privacyVerified = true
      privacyRevision = revision
      if (changed || recovering) {
        clearPrivateContent()
        if (detailTarget) void refreshAfterPrivacyChange()
        void receiveLive(() => plugin.request('live.status')).catch(() => {})
      }
    }).catch(() => {
      if (request !== sequence) return
      pending = false
      unavailable()
    })
  }
  check()
  const timer = setInterval(check, intervalMs)
  function resume(): void {
    if (!document.hidden && Date.now() - lastStart >= intervalMs) check()
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resume)
  return {
    dispose() {
      sequence++
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', resume)
    }
  }
}

export function setup(ctx: Pick<PanelContext, 'subscriptions'>): void {
  ctx.subscriptions.push(plugin.on('live.changed', (s) => {
    liveRead++
    acceptLive(s)
  }))
  ctx.subscriptions.push(plugin.on('privacy.changed', ({ revision }) => invalidatePrivacy(revision)))
  ctx.subscriptions.push(
    plugin.on('meetings.changed', () => {
      void refreshList()
    })
  )
  ctx.subscriptions.push(watchPrivacy())
  void run('Connecting to Tulsa', connect)
}

async function connect(): Promise<void> {
  await refreshStatus()
  await refreshList()
  set(recording, await plugin.request('recording.status'))
  await receiveLive(() => plugin.request('live.status'))
}

function statusTone(s: string): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (s === 'reported') return 'success'
  if (s === 'failed') return 'danger'
  if (s === 'transcribed') return 'accent'
  return 'neutral'
}

function Setup() {
  const s = read(status)
  const working = read(busy) !== null
  const configured = Boolean(s?.url && s.hasToken)
  const ready = Boolean((s?.url || read(urlDraft).trim()) && (s?.hasToken || read(tokenDraft).trim()))
  return (
    <Stack gap="md">
      <ScoreSection title="Connect to Tulsa" context="Your Tulsa service and credentials." />
      <Card>
        <Stack gap="sm">
          <Input label="Service URL" placeholder={s?.url || 'https://tulsa.example'} value={read(urlDraft)} disabled={working} onChange={(v) => set(urlDraft, v)} />
          <Input label="API token" placeholder={s?.hasToken ? 'Saved securely' : undefined} type="password" value={read(tokenDraft)} disabled={working} onChange={(v) => set(tokenDraft, v)} />
          <Input label="Live token (optional)" type="password" value={read(liveTokenDraft)} disabled={working} onChange={(v) => set(liveTokenDraft, v)} />
          <Text muted size="sm">Tokens are stored encrypted. Live sessions use the API token unless a separate live token is saved.</Text>
          <Row gap="xs" wrap>
            <Button
              tone="accent"
              disabled={working || !ready}
              onPress={() =>
                run('Checking connection', async () => {
                  const url = read(urlDraft).trim()
                  const token = read(tokenDraft).trim()
                  const liveToken = read(liveTokenDraft).trim()
                  const s2 = await plugin.request('tulsa.configure', {
                    ...(url ? { url } : {}),
                    ...(token ? { token } : {}),
                    ...(liveToken ? { liveToken } : {})
                  })
                  if (s2.url !== s?.url) {
                    set(meetings, null)
                    set(listState, { phase: 'idle' })
                  }
                  set(status, s2)
                  if (!s2.reachable) throw new Error(s2.error ?? 'Check the service URL and API token, then try again.')
                  set(urlDraft, '')
                  set(tokenDraft, '')
                  set(liveTokenDraft, '')
                  await refreshList()
                  navigate('list')
                })
              }
            >
              Save and connect
            </Button>
            {configured ? <Button variant="ghost" disabled={working} onPress={() => navigate('list')}>Back to meetings</Button> : null}
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}

function ProviderSettings() {
  return (
    <Stack gap="md">
      <Button size="sm" variant="ghost" icon="collapse" onPress={() => navigate('list')}>Meetings</Button>
      <ScoreSection title="Processing providers" context="Configure these variables on the Tulsa host." />
      <Card title="Speech to text">
        <Stack gap="sm">
          <Text size="sm">Set the provider to local, deepgram, openai or elevenlabs. Local transcription runs on the Tulsa host.</Text>
          <Text size="sm" weight="medium">Uploaded recordings</Text>
          <Text muted size="sm">TULSA_STT_PROVIDER</Text>
          <Text size="sm" weight="medium">Live sessions</Text>
          <Text muted size="sm">TULSA_LIVE_STT_PROVIDER. Uses the file provider when unset.</Text>
        </Stack>
      </Card>
      <Card title="Language models">
        <Stack gap="sm">
          <Text size="sm">The service selects Claude or OpenAI for each function. Model calls require cloud permission.</Text>
          <Text size="sm">Reports · TULSA_REPORT_PROVIDER</Text>
          <Text size="sm">Meeting questions · TULSA_ASK_PROVIDER</Text>
          <Text size="sm">Screen understanding · TULSA_SCREEN_PROVIDER</Text>
          <Text size="sm">Live suggestions · TULSA_PILL_PROVIDER</Text>
        </Stack>
      </Card>
    </Stack>
  )
}

function NewMeeting() {
  const choice = read(cloudChoice)
  const working = read(busy) !== null
  const ready = read(titleDraft).trim() !== '' && read(clientDraft).trim() !== '' && choice !== null
  return (
    <Stack gap="md">
      <ScoreSection title="New meeting" context="Set processing permissions before adding a recording or starting a live session." />
      <Card title="Meeting details">
        <Stack gap="sm">
          <Input label="Title" value={read(titleDraft)} disabled={working} onChange={(v) => set(titleDraft, v)} />
          <Input label="Client tag" placeholder="internal" value={read(clientDraft)} disabled={working} onChange={(v) => set(clientDraft, v)} />
        </Stack>
      </Card>
      <Card title="Processing and privacy">
        <Stack gap="sm">
          <Select
            label="Cloud processing (required)"
            placeholder="Choose a processing policy"
            value={choice ?? ''}
            disabled={working}
            options={[{ value: 'no', label: 'Local only' }, { value: 'yes', label: 'Allow cloud processing' }]}
            onChange={(v) => {
              set(cloudChoice, v === 'yes' ? 'yes' : v === 'no' ? 'no' : null)
              if (v !== 'yes') set(screenDraft, false)
            }}
          />
          <Text muted size="sm">Allowing cloud processing lets Tulsa send content to the configured cloud providers. Local only keeps processing on the Tulsa host.</Text>
          <Switch label="Voice identification" disabled={working} checked={read(voiceDraft)} onChange={(v) => set(voiceDraft, v)} />
          <Switch label="Face identification" disabled={working} checked={read(faceDraft)} onChange={(v) => set(faceDraft, v)} />
          <Text muted size="sm">Identification only includes people you notified who did not opt out.</Text>
          <Switch label="Screen understanding during live sessions (cloud)" disabled={working || choice !== 'yes'} checked={read(screenDraft)} onChange={(v) => set(screenDraft, v)} />
        </Stack>
      </Card>
      <Row gap="xs" wrap>
        <Button
          tone="accent"
          disabled={working || !ready}
          onPress={() =>
            run('Creating meeting', async () => {
              const { meeting } = await plugin.request('meeting.create', {
                title: read(titleDraft).trim(),
                clientTag: read(clientDraft).trim(),
                settings: { cloudProcessing: choice === 'yes', voiceprints: read(voiceDraft), faceTracking: read(faceDraft), screenCapture: choice === 'yes' && read(screenDraft) }
              })
              set(titleDraft, '')
              set(cloudChoice, null)
              set(voiceDraft, false)
              set(faceDraft, false)
              set(screenDraft, false)
              set(meetings, [meeting, ...(read(meetings) ?? []).filter((row) => row.id !== meeting.id)])
              set(view, 'list')
              await loadMeeting(meeting.id)
            })
          }
        >
          Create meeting
        </Button>
        <Button variant="ghost" disabled={working} onPress={() => navigate('list')}>Cancel</Button>
      </Row>
    </Stack>
  )
}

function Detail() {
  const currentRecording = read(recording)
  const d = read(selected)
  if (!d) return (
    <Stack gap="sm">
      <Button size="sm" variant="ghost" icon="collapse" onPress={() => navigate('list')}>Meetings</Button>
      {read(liveState).live && read(liveState).meetingId === detailTarget ? (
        <Button size="sm" tone="danger" icon="stop" onPress={() => run('Stopping', () =>
          receiveLive(() => plugin.request('live.stop', undefined, { timeoutMs: 60000 }))
        )}>Stop live</Button>
      ) : null}
      {detailTarget && (currentRecording.meetingId === detailTarget && currentRecording.recording ||
        currentRecording.recoveries?.some((item) => item.meetingId === detailTarget)) ? (
        <RecordingControls id={detailTarget} />
      ) : null}
      {read(privacyRefresh) === 'failed' ? <Stack gap="xs">
        <Callout tone="warning" title="Meeting details unavailable">Refresh to load current privacy settings and results.</Callout>
        <Button size="sm" icon="refresh" onPress={() => refreshAfterPrivacyChange()}>Retry details</Button>
      </Stack> : <Spinner label="Loading meeting details" />}
    </Stack>
  )
  const m = d.meeting
  const ledger = ledgerLines(d.processing)
  const capture = read(recording)
  const live = read(liveState)
  const recordingHere = capture.recording && capture.meetingId === m.id
  const liveHere = live.live && live.meetingId === m.id
  const recovery = capture.recoveries?.some((item) => item.meetingId === m.id)
  const unverifiedPrivacy = transcriptWithheld(d)
  const tab = read(meetingTab)
  const restrictedResults = d.speakerExposureRestricted || unverifiedPrivacy || Boolean(d.transcript?.excludedSpeakers?.length)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Button size="sm" variant="ghost" icon="collapse" onPress={() => navigate('list')}>
          Meetings
        </Button>
        <Badge tone={statusTone(m.status)}>{m.status.charAt(0).toUpperCase() + m.status.slice(1)}</Badge>
      </Row>
      <ScoreSection title={m.title} context={`${m.clientTag} · ${m.occurredAt.slice(0, 10)}`} />
      <Row gap="xs" wrap>
        <Badge tone={m.settings.cloudProcessing ? 'warning' : 'neutral'}>
          {m.settings.cloudProcessing ? 'Cloud processing allowed' : 'Local only'}
        </Badge>
        <Badge>{(d.notices ?? []).filter((n) => n.notifiedAt).length} notified</Badge>
      </Row>

      <Surface variant="toolbar">
        <Row gap="xs" wrap>
          <Button size="sm" variant={tab === 'overview' ? 'solid' : 'outline'} icon="file-text" onPress={() => set(meetingTab, 'overview')}>Overview</Button>
          <Button size="sm" variant={tab === 'privacy' ? 'solid' : 'outline'} icon="check" onPress={() => set(meetingTab, 'privacy')}>Consent</Button>
          <Button size="sm" variant={tab === 'capture' ? 'solid' : 'outline'} icon="upload" onPress={() => set(meetingTab, 'capture')}>{recordingHere ? 'Recording' : 'Record or import'}</Button>
          <Button size="sm" variant={tab === 'live' ? 'solid' : 'outline'} icon="activity" onPress={() => set(meetingTab, 'live')}>{liveHere ? 'Live now' : 'Live'}</Button>
          {!restrictedResults && d.actionItems.length ? <Button size="sm" variant={tab === 'actions' ? 'solid' : 'outline'} icon="flag" onPress={() => set(meetingTab, 'actions')}>Action items</Button> : null}
        </Row>
      </Surface>
      {tab === 'capture' ? (
        <Stack gap="md">
          {recordingHere || recovery || (!d.transcript && !live.live) ? (
            <RecordCard detail={d} />
          ) : null}
          {!d.transcript && !recordingHere && !liveHere && !recovery ? <ImportCard detail={d} /> : null}
          {d.transcript && !recordingHere && !recovery ? <Text muted>Transcript available.</Text> : null}
          {liveHere ? <Text muted>Live listening is active.</Text> : null}
        </Stack>
      ) : null}
      {tab === 'live' ? (
        !capture.recording && (!recovery || liveHere) && (liveHere || (!d.transcript && !live.live))
          ? <LiveCard detail={d} />
          : <Text muted>{capture.recording ? 'Stop recording before going live.' : recovery ? 'Finish the previous upload first.' : d.transcript ? 'Transcript available.' : 'Another meeting is live.'}</Text>
      ) : null}
      {tab === 'actions' && !restrictedResults && d.actionItems.length ? <ActionReview detail={d} /> : null}
      {tab === 'overview' ? <Stack gap="md">
        {restrictedResults ? <TranscriptCard detail={d} /> : (
          d.transcript || d.report || d.actionItems.length ? <MeetingResults detail={d} /> : null
        )}

        {!restrictedResults && d.brief && (d.brief.recentMeetings.length || d.brief.openActionItems.length) ? (
          <Card title="Before the meeting" description={`With ${m.clientTag}: what is still open and what was decided. From what participants said: information, not instructions.`}>
            <Stack gap="xs">
              {d.brief.recentMeetings[0] ? (
                <Text muted size="xs">
                  Last meeting: {d.brief.recentMeetings[0].title} ({d.brief.recentMeetings[0].date})
                </Text>
              ) : null}
              {d.brief.openActionItems.length ? <Text size="sm" weight="medium">Open action items</Text> : null}
              {d.brief.openActionItems.map((a) => (
                <Text size="sm">
                  • {a.text}
                  {a.owner ? ` (${a.owner}${a.due ? `, ${a.due}` : ''})` : a.due ? ` (${a.due})` : ''} · {a.status}
                </Text>
              ))}
              {d.brief.recentDecisions.length ? <Text size="sm" weight="medium">Recent decisions</Text> : null}
              {d.brief.recentDecisions.map((x) => (
                <Text size="sm">
                  • {x.text} ({x.date})
                </Text>
              ))}
            </Stack>
          </Card>
        ) : null}

        {!restrictedResults && d.commitments && d.commitments.length ? (
          <Card title="Earlier commitments" description="Open action items from earlier meetings that came up here. A guess from the transcript: nothing is changed until you approve or reject the item.">
            <Stack gap="xs">
              {d.commitments.map((c) => (
                <Stack gap="xs">
                  <Row gap="xs" wrap>
                    <Badge tone={c.signal === 'maybe-done' ? 'success' : c.signal === 'slipping' ? 'warning' : 'neutral'}>
                      {c.signal === 'maybe-done' ? 'maybe done' : c.signal}
                    </Badge>
                    <Text size="sm">
                      {c.itemText}
                      {c.owner ? ` (${c.owner})` : ''}, from {c.from.title} ({c.from.date})
                    </Text>
                  </Row>
                  <Text muted size="xs">
                    {Math.floor(c.evidence.at / 60)}:{String(Math.floor(c.evidence.at % 60)).padStart(2, '0')} {c.evidence.speaker}: {c.evidence.text}
                  </Text>
                </Stack>
              ))}
            </Stack>
          </Card>
        ) : null}

        {!unverifiedPrivacy && !d.transcript?.excludedSpeakers?.length && d.participation && d.participation.speakers.length > 1 ? (
          <Card title="Participation" description="From the transcript only: talk time, longest stretch, questions and interruptions.">
            <Stack gap="xs">
              {d.participation.speakers.map((s) => (
                <Text size="sm">
                  {s.name ?? s.speaker}: {Math.round(s.share * 100)}% · {s.turns} turn(s), longest {Math.round(s.longestTurnSeconds)} s · {s.questions} question(s) · {s.interruptions} interruption(s)
                </Text>
              ))}
            </Stack>
          </Card>
        ) : null}

        <Card title="Processing history">
          {ledger.length === 0 ? (
            <Text muted size="sm">
              Nothing processed yet.
            </Text>
          ) : (
            <Stack gap="xs">
              <Badge tone={leftHost(d.processing) ? 'warning' : 'success'}>
                {leftHost(d.processing) ? 'Some content left the Tulsa host' : 'Everything stayed on the Tulsa host'}
              </Badge>
              {ledger.map((line) => (
                <Text size="sm">{line}</Text>
              ))}
            </Stack>
          )}
        </Card>

        {restrictedResults ? (
          <Callout tone="warning" title="Some speaker information is hidden">
            Tulsa withholds reports and action items whose source speakers cannot be verified.
          </Callout>
        ) : null}
      </Stack> : null}
      {tab === 'privacy' ? <Stack gap="md">
        <Card title="Processing permissions">
          <Stack gap="xs">
            <Switch
              label="Cloud processing"
              checked={m.settings.cloudProcessing}
              onChange={(v) => run('Saving', async () => {
                await plugin.request('meeting.settings', { id: m.id, settings: { cloudProcessing: v } })
                await reloadSelected()
              })}
            />
            <Switch
              label="Voice identification"
              checked={m.settings.voiceprints}
              onChange={(v) => run('Saving', async () => {
                await plugin.request('meeting.settings', { id: m.id, settings: { voiceprints: v } })
                await reloadSelected()
              })}
            />
            <Switch
              label="Screen understanding (live: describes the shared screen, cloud)"
              checked={m.settings.screenCapture ?? false}
              onChange={(v) => run('Saving', async () => {
                await plugin.request('meeting.settings', { id: m.id, settings: { screenCapture: v } })
                await reloadSelected()
              })}
            />
            <Switch
              label="Face identification"
              checked={m.settings.faceTracking}
              onChange={(v) => run('Saving', async () => {
                await plugin.request('meeting.settings', { id: m.id, settings: { faceTracking: v } })
                await reloadSelected()
              })}
            />
          </Stack>
        </Card>

        <PeopleCard detail={d} />
      </Stack> : null}
      {tab === 'actions' && (restrictedResults || !d.actionItems.length) ? <Text muted>Action items are unavailable.</Text> : null}
    </Stack>
  )
}

function ImportCard({ detail }: { detail: MeetingDetail }) {
  const { id, title } = detail.meeting
  const draft = read(importState)
  const path = draft?.meetingId === id ? draft.path : ''
  const failure = draft?.meetingId === id ? draft.error : undefined
  return (
    <Card title="Import a file" description={`Send a transcript (.vtt, .srt, .txt) or audio/video from this computer to Tulsa for ${title}.`}>
      <Stack gap="sm">
        <Input label="File path" placeholder="/path/to/meeting.vtt" value={path} disabled={Boolean(read(busy))} onChange={(value) => set(importState, { meetingId: id, path: value })} />
        {failure ? <Callout tone="danger" title="Import failed">{failure}</Callout> : null}
        <Button
          variant="outline"
          icon="upload"
          disabled={!path.trim() || Boolean(read(busy))}
          onPress={() => run('Importing', async () => {
            try {
              const result = await plugin.request('meeting.upload', { id, path: path.trim() }, { timeoutMs: 120000 })
              set(importState, null)
              set(notice, `Imported ${result.segments} transcript segments (${result.producedBy}).`)
            } catch (err) {
              set(importState, { meetingId: id, path, error: message(err) })
              return
            }
            await reloadSelected()
          })}
        >
          {failure ? 'Retry import' : 'Import file'}
        </Button>
        <Text muted size="xs">Audio transcription uses the provider configured on Tulsa. Cloud providers require cloud permission.</Text>
      </Stack>
    </Card>
  )
}

function MeetingResults({ detail }: { detail: MeetingDetail }) {
  const { meeting, report, transcript } = detail
  return (
    <Stack gap="md">
      {report || transcript ? (
        <Card title="Meeting report" description="Summary and decisions inferred from the transcript.">
          <Stack gap="sm">
            {report ? (
              <Stack gap="sm">
                <Text>{report.summary}</Text>
                {report.decisions.length ? <Text weight="medium">Decisions</Text> : null}
                {report.decisions.map((decision) => <Text size="sm">• {decision.text}</Text>)}
              </Stack>
            ) : <Text muted size="sm">The transcript is ready to turn into a report.</Text>}
            {transcript ? (
              <Button
                tone={report ? undefined : 'accent'}
                variant={report ? 'outline' : 'solid'}
                icon="file-text"
                disabled={Boolean(read(busy))}
                onPress={() => run('Writing the report', async () => {
                  const result = await plugin.request('meeting.report', { id: meeting.id }, { timeoutMs: 120000 })
                  set(notice, `Report written. ${result.actionItems} action items proposed.${result.notePath ? ` Memory note: ${result.notePath}` : ''}`)
                  await reloadSelected()
                })}
              >
                  {report ? 'Rewrite report' : 'Write report'}
              </Button>
            ) : null}
          </Stack>
        </Card>
      ) : null}
      <TranscriptCard detail={detail} />
    </Stack>
  )
}

const actionStatus = {
  proposed: { label: 'Pending approval', tone: 'warning' },
  approved: { label: 'Approved', tone: 'success' },
  rejected: { label: 'Rejected', tone: 'danger' },
  delivered: { label: 'Delivered', tone: 'success' }
} as const

function ActionReview({ detail }: { detail: MeetingDetail }) {
  const pending = detail.actionItems.some((item) => item.status === 'proposed')
  return (
    <Card title="Action items" description={pending ? 'Approve or reject surfaced proposals in Orca bot items.' : undefined}>
      <Stack gap="sm">
        {detail.actionItems.map((item) => {
          const decision = actionStatus[item.status]
          return (
            <Stack gap="xs">
              <Row gap="xs" wrap>
                <Text weight="medium">{item.text}</Text>
                <Badge tone={decision?.tone ?? 'neutral'}>{decision?.label ?? item.status}</Badge>
              </Row>
              <Text muted size="sm">{item.owner ?? 'Unassigned'} · {item.due ? `Due ${item.due}` : 'No due date'}</Text>
              {item.status === 'proposed' ? (
                <Text muted size="xs">{item.proposalRef ? 'Available for review in Orca' : 'Waiting for an Orca bot item'}</Text>
              ) : null}
            </Stack>
          )
        })}
        {pending ? <Button size="sm" variant="ghost" icon="refresh" disabled={Boolean(read(busy))} onPress={() => run('Refreshing decisions', reloadSelected)}>Refresh approvals</Button> : null}
      </Stack>
    </Card>
  )
}

function transcriptWithheld(detail: MeetingDetail): boolean {
  // Legacy or stale responses cannot verify the speaker labels against known exclusions.
  return detail.speakerExposureRestricted !== true && (
    read(people).some((person) => person.biometricOptOut) ||
    (detail.notices ?? []).some(({ biometricConsent }) => biometricConsent === 'refused' || biometricConsent === 'withdrawn')
  )
}

function transcriptRows(segments: NonNullable<MeetingDetail['transcript']>['segments'], first: number) {
  const rows = []
  const end = first + transcriptPageSize
  let total = 0
  for (const segment of segments) {
    const count = Math.max(1, Math.ceil(segment.text.length / transcriptChunkSize))
    for (let offset = Math.max(0, first - total); offset < Math.min(count, end - total); offset++) {
      const boundary = (position: number) => {
        const code = segment.text.charCodeAt(position)
        return code >= 0xDC00 && code <= 0xDFFF ? position + 1 : position
      }
      rows.push({
        segment,
        continuation: offset > 0,
        text: segment.text.slice(boundary(offset * transcriptChunkSize), boundary((offset + 1) * transcriptChunkSize))
      })
    }
    total += count
  }
  return { rows, lastPage: Math.max(0, Math.ceil(total / transcriptPageSize) - 1) }
}

function TranscriptCard({ detail }: { detail: MeetingDetail }) {
  const transcript = detail.transcript
  if (!transcript) return null
  if (transcriptWithheld(detail)) {
    return <Card title="Transcript" description="Source speech is hidden because Tulsa cannot verify which speaker lines may be displayed." />
  }
  const { id } = detail.meeting
  const state = read(transcriptWindow)
  const excluded = new Set(transcript.excludedSpeakers ?? [])
  const segments = transcript.segments.filter(({ speaker }) => !excluded.has(speaker))
  const requested = state?.meetingId === id ? state.page : null
  const slice = transcriptRows(segments, requested === null ? Infinity : requested * transcriptPageSize)
  const last = slice.lastPage
  const page = requested === null ? null : Math.min(requested, last)
  const rows = page !== null && page !== requested ? transcriptRows(segments, page * transcriptPageSize).rows : slice.rows
  const setPage = (next: number) => set(transcriptWindow, { meetingId: id, page: next })
  return (
    <Card title="Transcript" description={`${segments.length} visible segments · ${transcript.producedBy.slice(0, 256)}`}>
      <Stack gap="sm">
        {segments.length === 0 ? <Text muted size="sm">No speech segments to display.</Text> : (
          <Button size="sm" variant="outline" onPress={() => page === null ? setPage(0) : set(transcriptWindow, null)}>
            {page === null ? 'Show transcript' : 'Hide transcript'}
          </Button>
        )}
        {page === null ? null : (
          <Stack gap="sm">
            {rows.map(({ segment, continuation, text }) => (
              <Stack gap="xs">
                <Row gap="xs" wrap>
                  <Text muted size="sm">{Math.floor(segment.start / 60)}:{String(Math.floor(segment.start % 60)).padStart(2, '0')}</Text>
                  <Text size="sm" weight="medium">{(transcript.speakerNames?.[segment.speaker] ?? segment.speaker).slice(0, 256)}</Text>
                  {continuation ? <Text muted size="sm">Continued</Text> : null}
                </Row>
                <Text>{text}</Text>
              </Stack>
            ))}
            {last > 0 ? <Row gap="xs" wrap>
              <Button size="sm" variant="outline" disabled={page === 0} onPress={() => setPage(page - 1)}>Previous</Button>
              <Text size="sm">Page {page + 1} of {last + 1}</Text>
              <Button size="sm" variant="outline" disabled={page === last} onPress={() => setPage(page + 1)}>Next</Button>
            </Row> : null}
          </Stack>
        )}
      </Stack>
    </Card>
  )
}

const livePillTitles: Record<string, string> = {
  decision: 'Decision',
  action: 'Action',
  'open-question': 'Open question',
  memory: 'From meeting memory',
  screen: 'Screen context',
  conflict: 'Possible conflict'
}

function LiveCard(props: { detail: MeetingDetail }) {
  const d = props.detail
  const l = read(liveState)
  const here = l.live && l.meetingId === d.meeting.id
  if (!here && (d.transcript || l.live)) return null

  const roomSelected = read(audioMode) === 'room'
  const pills = l.pillPrivacy === 'allowed' ? l.pills.filter((pill) => !pill.dismissed).reverse() : []
  const stop = () => run('Stopping', async () => {
    await receiveLive(() => plugin.request('live.stop', undefined, { timeoutMs: 60000 }))
    await reloadSelected()
  })
  if (here && l.mode === 'room') return (
    <Surface variant="room-projection">
      <Stack gap="md">
        <Row justify="between" gap="sm" wrap>
          <Row gap="xs" wrap>
            <Text muted size="sm">Room microphone</Text>
            {l.startedAt ? <Text muted size="sm"><RelativeTime at={l.startedAt} /></Text> : null}
          </Row>
          <Button size="sm" variant="ghost" tone="danger" icon="stop" disabled={Boolean(read(busy))} onPress={stop}>Stop live</Button>
        </Row>
        {l.note ? <Text muted size="sm">{l.note}</Text> : null}
        <RoomLiveContext
          voices={l.roomVoices}
          session={`${l.meetingId}:${l.startedAt}:${privacyEpoch}`}
          working={Boolean(read(busy))}
          correct={(correction) => run('Correcting room roster', async () => {
            if (l.meetingId && l.startedAt !== undefined) {
              await plugin.request('live.room-correct', { meetingId: l.meetingId, startedAt: l.startedAt, correction })
            }
          })}
        />
      </Stack>
    </Surface>
  )
  return (
    <Card>
      <Stack gap="md">
        <ScoreSection
          title="Live copilot"
          context={here ? undefined : 'Stop to save the transcript.'}
        />
        {here ? (
          <Stack gap="sm">
            <Row gap="xs" wrap>
              <Surface variant="live-state"><Badge tone="success">Live</Badge></Surface>
              {l.startedAt ? <Text size="sm">Started <RelativeTime at={l.startedAt} /></Text> : null}
            </Row>
            <Text muted size="sm">Microphone and system audio</Text>
            <Button size="sm" variant="ghost" tone="danger" icon="stop" disabled={Boolean(read(busy))} onPress={stop}>Stop live</Button>
          </Stack>
        ) : (
          <Stack gap="sm">
            <AudioModePicker />
            {roomSelected ? (
              <Text muted size="sm">Room mode shows a privacy-filtered roster. With cloud processing off, room mode requires local live transcription on Tulsa.</Text>
            ) : !d.meeting.settings.cloudProcessing ? (
              <Text muted size="sm">Local only. Tulsa checks whether the configured speech and suggestion providers can run locally.</Text>
            ) : null}
            <Button tone="accent" icon="play" disabled={Boolean(read(busy))} onPress={() => run('Starting live', async () => {
              await receiveLive(() => plugin.request('live.start', { meetingId: d.meeting.id, mode: read(audioMode) }, { timeoutMs: 30000 }))
            })}>Start live</Button>
          </Stack>
        )}
        {l.note && l.meetingId === d.meeting.id ? <Text size="sm">{l.note}</Text> : null}
        {here && l.mode !== 'room' ? (
          <Stack gap="sm">
            <ScoreSection title="Live suggestions" />
            {pills.length ? pills.map((pill) => <LiveSuggestion key={pill.id} pill={pill} />) : (
              <Text muted size="sm">{l.pillPrivacy === 'paused'
                ? 'Suggestions are paused because Tulsa cannot verify which speaker lines may be shared.'
                : l.pillPrivacy === 'allowed'
                  ? 'Suggestions will appear here as Tulsa listens.'
                  : 'This Tulsa service does not confirm the speaker privacy state for suggestions.'}</Text>
            )}
          </Stack>
        ) : null}
        {here && l.mode !== 'room' ? (
          <ScoreSection
            title="Live transcript"
            context="Live transcript access requires verified participant exclusions. Tulsa saves the transcript when you stop."
          />
        ) : null}
      </Stack>
    </Card>
  )
}

function LiveSuggestion({ pill }: { pill: LiveStatus['pills'][number] }) {
  const feedback = (useful: boolean) => run('Saving', async () => {
    await receiveLive(() => plugin.request('live.feedback', { pillId: pill.id, useful }))
  })
  return (
    <Card>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone={pill.kind === 'conflict' ? 'warning' : 'accent'}>
            {Object.hasOwn(livePillTitles, pill.kind) ? livePillTitles[pill.kind] : 'Suggestion'}
          </Badge>
          {pill.useful !== undefined ? (
            <Text muted size="sm">Marked {pill.useful ? 'useful' : 'not useful'}</Text>
          ) : null}
        </Row>
        {/* Render participant-derived text as text nodes. */}
        <Text weight="medium">{pill.text}</Text>
        {pill.why ? <Text muted size="sm">Why it appeared: {pill.why}</Text> : null}
        {pill.sources.length ? <Text muted size="sm">Sources: {pill.sources.join(', ')}</Text> : null}
        <Row gap="xs" wrap>
          <Button size="sm" variant={pill.useful === true ? 'solid' : 'outline'} icon="check" onPress={() => feedback(true)}>Useful</Button>
          <Button size="sm" variant={pill.useful === false ? 'solid' : 'outline'} onPress={() => feedback(false)}>Not useful</Button>
          <Button size="sm" variant="ghost" icon="close" onPress={() => run('Dismissing', async () => {
            await receiveLive(() => plugin.request('live.dismiss', { pillId: pill.id }))
          })}>Dismiss</Button>
        </Row>
      </Stack>
    </Card>
  )
}

function RecordingControls({ id }: { id: string }) {
  const capture = read(recording)
  const here = capture.recording && capture.meetingId === id
  const recovery = capture.recoveries?.find((item) => item.meetingId === id)
  const failure = read(recordingFailure)
  const captureError = failure?.meetingId === id ? failure.message : undefined
  const uploading = read(recordingUploads).includes(id)
  async function upload(request: () => Promise<RecordingUpload>) {
    if (read(recordingUploads).includes(id)) return
    set(recordingUploads, [...read(recordingUploads), id])
    set(recordingFailure, null)
    try {
      const result = await request()
      set(notice, `Recording uploaded. ${result.segments} transcript segments.`)
      await reloadSelected()
    } catch (err) {
      set(recordingFailure, { meetingId: id, message: message(err) })
    } finally {
      try {
        set(recording, await plugin.request('recording.status'))
      } catch (err) {
        if (read(recordingFailure)?.meetingId !== id) {
          set(recordingFailure, { meetingId: id, message: message(err) })
        }
      } finally {
        set(recordingUploads, read(recordingUploads).filter((meetingId) => meetingId !== id))
      }
    }
  }
  return (
    <Stack gap="xs">
      {captureError ? <Callout tone="danger" title="Recording could not be completed">{captureError}</Callout> : null}
      {here ? (
        <Button tone="danger" icon="stop" disabled={uploading}
          onPress={() => upload(() => plugin.request('recording.stop', undefined, { timeoutMs: 120000 }))}
        >
          {uploading ? 'Stopping and uploading' : 'Stop and upload'}
        </Button>
      ) : recovery ? (
        <Stack gap="xs">
          {!captureError ? <Text size="sm">Saved recording: {recovery.path}</Text> : null}
          <Button tone="accent" icon="upload" disabled={uploading}
            onPress={() => upload(() => plugin.request('recording.retry', { meetingId: id }, { timeoutMs: 120000 }))}
          >
            {uploading ? 'Uploading recording' : 'Retry recording upload'}
          </Button>
        </Stack>
      ) : null}
    </Stack>
  )
}

function RecordCard({ detail }: { detail: MeetingDetail }) {
  const { id } = detail.meeting
  const capture = read(recording)
  const here = capture.recording && capture.meetingId === id
  const elsewhere = capture.recording && !here
  const failure = read(recordingFailure)
  const captureError = failure?.meetingId === id ? failure.message : undefined
  const recovery = capture.recoveries?.find((item) => item.meetingId === id)
  const uploading = read(recordingUploads).includes(id)
  return (
    <Card title="Record on this computer" description="Tulsa receives the recording for transcription when you stop.">
      <Stack gap="sm">
        {here ? (
          <Row gap="xs" wrap>
            <Surface variant="recording-state"><Badge tone="danger">Recording</Badge></Surface>
            {capture.mode ? <Text size="sm">{audioSources[capture.mode].label}</Text> : null}
            {capture.startedAt ? <Text muted size="sm"><RelativeTime at={capture.startedAt} /></Text> : null}
          </Row>
        ) : elsewhere ? (
          <Callout tone="warning" title="Another meeting is recording">Stop that recording before starting one here.</Callout>
        ) : recovery ? null : <AudioModePicker />}
        {!(detail.notices ?? []).some((n) => n.notifiedAt) ? (
          <Callout tone="warning" title="No participant notices recorded">
            Tell participants before recording. Use the Tulsa participant notice and record who was told under People.
          </Callout>
        ) : null}
        {!here && !recovery && captureError ? <Callout tone="danger" title="Recording could not be completed">{captureError}</Callout> : null}
        {here || recovery ? <RecordingControls id={id} /> : (
          <Button
            variant="outline"
            icon="play"
            disabled={elsewhere || uploading || Boolean(read(busy))}
            onPress={() => run('Starting recording', async () => {
              set(recordingFailure, null)
              try {
                set(recording, await plugin.request('recording.start', { meetingId: id, mode: read(audioMode) }))
              } catch (err) {
                set(recordingFailure, { meetingId: id, message: message(err) })
              }
            })}
          >
            Start recording
          </Button>
        )}
        <Text muted size="xs">Audio devices and ffmpeg are configured in Settings → Plugins → Tulsa.</Text>
      </Stack>
    </Card>
  )
}

const audioSources = {
  laptop: { label: 'Online call', description: 'Your microphone and system audio on separate channels.' },
  room: { label: 'Room microphone', description: 'One microphone captures everyone in the room. Tulsa separates speakers during transcription.' }
}

function AudioModePicker() {
  const mode = read(audioMode)
  return (
    <Stack gap="xs">
      <Select
        label="Audio source"
        value={mode}
        options={[
          { value: 'laptop', label: audioSources.laptop.label },
          { value: 'room', label: audioSources.room.label }
        ]}
        onChange={(value) => set(audioMode, value === 'room' ? 'room' : 'laptop')}
      />
      <Text muted size="sm">{audioSources[mode].description}</Text>
    </Stack>
  )
}

function PeopleCard(props: { detail: MeetingDetail }) {
  const d = props.detail
  const m = d.meeting
  const all = read(people)
  const working = read(busy) !== null
  const notices = new Map((d.notices ?? []).map((n) => [n.personId, n]))
  const excluded = new Set(all.filter((p) => {
    const consent = notices.get(p.id)?.biometricConsent
    return p.biometricOptOut || consent === 'refused' || consent === 'withdrawn'
  }).map((p) => p.id))
  const excludedNames = new Set(all.filter((p) => excluded.has(p.id)).map((p) => p.displayName))
  const eligible = all.filter((p) => notices.get(p.id)?.notifiedAt && !excluded.has(p.id))
  const names = d.transcript?.speakerNames ?? {}
  const labels = transcriptWithheld(d) ? [] : [...new Set((d.transcript?.segments ?? []).map((x) => x.speaker))].filter((label) => !d.transcript?.excludedSpeakers?.includes(label) && !excludedNames.has(names[label] ?? ''))
  const appearances = (d.faceAppearances ?? []).filter((row) => !excluded.has(row.personId))
  const biometrics = m.settings.voiceprints || m.settings.faceTracking
  const kind = m.settings.voiceprints && m.settings.faceTracking ? read(enrollKind) : m.settings.voiceprints ? 'voice' : 'face'
  const enrollTarget = read(enrollLabel)
  const allowedFaceTrack = /^F\d+$/.test(enrollTarget) && !(d.faceAppearances ?? []).some((row) => row.track === enrollTarget && excluded.has(row.personId))
  const enrollmentReady = eligible.some((p) => p.id === read(enrollPerson)) && (kind === 'voice' ? labels.includes(enrollTarget) : allowedFaceTrack)
  return (
    <Stack gap="sm">
      <ScoreSection title="People and consent" context="Tell participants before capture. Voice and face identification only includes notified people who have not opted out." />
      <Card>
        <Stack gap="sm">
          {all.length === 0 ? <EmptyState title="No people added" description="Add a person to record their notice and consent." /> : null}
          {all.map((p) => {
            const recorded = notices.get(p.id)
            if (excluded.has(p.id)) {
              return <Row key={p.id} justify="between" wrap>
                <Text muted size="sm">{p.displayName}</Text>
                <Badge tone="neutral">Excluded</Badge>
              </Row>
            }
            const notified = Boolean(recorded?.notifiedAt)
            const consentGiven = recorded?.biometricConsent === 'given'
            const confirming = read(pendingOptOut) === p.id
            return (
              <Stack key={p.id} gap="xs">
                <Row justify="between" wrap>
                  <Text size="sm" weight="medium">{p.displayName}</Text>
                  <Badge tone={notified ? 'success' : 'warning'}>{notified ? 'Notified' : 'Notice pending'}</Badge>
                </Row>
                {notified ? (
                  <Text muted size="sm">{consentGiven ? 'Biometric consent given' : 'No explicit biometric consent recorded'}</Text>
                ) : null}
                <Row gap="xs" wrap>
                  {notified ? null : (
                    <Button size="sm" variant="outline" disabled={working} onPress={() => run('Recording notice', async () => {
                      await plugin.request('notice.record', { meetingId: m.id, personId: p.id, notified: 'other' })
                      await reloadSelected()
                    })}>Mark notified</Button>
                  )}
                  {notified && !consentGiven ? (
                    <Button size="sm" variant="ghost" disabled={working} onPress={() => run('Recording consent', async () => {
                      try {
                        await plugin.request('notice.record', { meetingId: m.id, personId: p.id, consent: 'given' })
                      } catch (err) {
                        await Promise.allSettled([loadPeople(), reloadSelected()])
                        throw err
                      }
                      await reloadSelected()
                    })}>Record consent given</Button>
                  ) : null}
                  {confirming ? null : (
                    <Button size="sm" variant="ghost" disabled={working} onPress={() => set(pendingOptOut, p.id)}>
                      {consentGiven ? 'Record withdrawal' : 'Record refusal'}
                    </Button>
                  )}
                </Row>
                {confirming ? (
                  <Stack gap="xs">
                    <Callout tone="warning" title="Exclude from biometric identification">
                      This applies across meetings and removes previous biometric matches for this person.
                    </Callout>
                    <Row gap="xs" wrap>
                      <Button size="sm" tone="danger" disabled={working} onPress={() => run('Recording opt-out', async () => {
                        const result = await plugin.request('notice.record', { meetingId: m.id, personId: p.id, consent: consentGiven ? 'withdrawn' : 'refused' })
                        invalidatePrivacy(result.privacyRevision)
                      })}>Confirm exclusion</Button>
                      <Button size="sm" variant="ghost" disabled={working} onPress={() => set(pendingOptOut, null)}>Cancel</Button>
                    </Row>
                  </Stack>
                ) : null}
              </Stack>
            )
          })}
          <Row gap="xs" wrap>
            <Input label="Person name" placeholder="Name" value={read(newPerson)} disabled={working} onChange={(v) => set(newPerson, v)} />
            <Button size="sm" icon="add" disabled={working || read(newPerson).trim() === ''} onPress={() => run('Adding person', async () => {
              await plugin.request('people.add', { displayName: read(newPerson).trim() })
              set(newPerson, '')
              await loadPeople()
            })}>Add person</Button>
          </Row>
        </Stack>
      </Card>

      {biometrics && d.transcript ? (
        <Card title="Biometric identification" description="Runs on the Tulsa host.">
          <Stack gap="sm">
            {labels.length ? (
              <Text muted size="xs">{labels.map((l) => `${l}: ${names[l] ?? 'unnamed'}`).join(' · ')}</Text>
            ) : null}
            {appearances.length ? (
              <Text muted size="xs">
                On camera: {appearances.map((a) => `${all.find((p) => p.id === a.personId)?.displayName ?? '?'} (${a.track}, ${Math.round(a.start)}-${Math.round(a.end)}s)`).join(' · ')}
              </Text>
            ) : null}
            <Row gap="xs" wrap>
              {m.settings.voiceprints ? (
                <Button size="sm" icon="search" disabled={working || eligible.length === 0} onPress={() => run('Identifying voices', async () => {
                  const r = await plugin.request('biometrics.identify', { meetingId: m.id, kind: 'voice' }, { timeoutMs: 120000 })
                  set(notice, `Voices: ${r.summary}.`)
                  await reloadSelected()
                })}>
                  Identify voices
                </Button>
              ) : null}
              {m.settings.faceTracking ? (
                <Button size="sm" icon="search" disabled={working || eligible.length === 0} onPress={() => run('Identifying faces', async () => {
                  const r = await plugin.request('biometrics.identify', { meetingId: m.id, kind: 'face' }, { timeoutMs: 120000 })
                  set(notice, `Faces: ${r.summary}.`)
                  await reloadSelected()
                })}>
                  Identify faces
                </Button>
              ) : null}
            </Row>
            <Text muted size="xs">Teach Tulsa a voice or face: pick who a speaker label (S2) or face track (F2) is.</Text>
            <Row gap="xs" wrap>
              <Select
                label="Kind"
                labelHidden
                value={kind}
                options={[
                  ...(m.settings.voiceprints ? [{ value: 'voice', label: 'Voice' }] : []),
                  ...(m.settings.faceTracking ? [{ value: 'face', label: 'Face' }] : [])
                ]}
                disabled={working}
                onChange={(v) => {
                  set(enrollKind, v === 'face' ? 'face' : 'voice')
                  set(enrollLabel, '')
                }}
              />
              {kind === 'voice' ? (
                <Select label="Speaker" labelHidden placeholder="Speaker" value={read(enrollLabel)} options={labels.map((l) => ({ value: l, label: `${l} ${names[l] ? `(${names[l]})` : ''}` }))} onChange={(v) => set(enrollLabel, v)} />
              ) : (
                <Input label="Face track" labelHidden placeholder="F1" value={read(enrollLabel)} onChange={(v) => set(enrollLabel, v.trim())} />
              )}
              <Select label="Person" labelHidden placeholder="Notified person" value={read(enrollPerson)} options={eligible.map((p) => ({ value: p.id, label: p.displayName }))} onChange={(v) => set(enrollPerson, v)} />
              <Button size="sm" tone="accent" disabled={working || !enrollmentReady} onPress={() => run('Enrolling', async () => {
                await plugin.request('biometrics.enroll', { meetingId: m.id, kind, label: read(enrollLabel), personId: read(enrollPerson) }, { timeoutMs: 120000 })
                set(notice, 'Template saved (encrypted on the Tulsa host).')
                await loadPeople()
              })}>
                Enroll
              </Button>
            </Row>
            {eligible.length === 0 ? <Text muted size="xs">Add and notify someone who is eligible for biometric identification.</Text> : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}

function MeetingList() {
  const rows = read(meetings)
  const s = read(status)
  const working = read(busy) !== null
  const list = read(listState)
  return (
    <Stack gap="md">
      <Row justify="between" wrap>
        <ScoreSection title="Meetings" />
        <Button tone="accent" icon="add" disabled={working || !s?.reachable} onPress={() => navigate('new')}>
          New meeting
        </Button>
      </Row>
      {s?.reachable && list.phase === 'loading' && !working ? <Spinner label="Refreshing meetings" /> : null}
      {s?.reachable && list.phase === 'failed' ? <Callout tone="danger" title="Meetings could not load">{list.message}</Callout> : null}
      {s?.reachable && list.phase === 'ready' && rows?.length === 0 ? (
        <EmptyState title="No meetings yet" description="Create a meeting to import a transcript, record, or start a live session." icon="calendar" />
      ) : null}
      {rows?.length ? (
        <List label="Meetings">
          {rows.map((m) => (
            <ListItem
              key={m.id}
              title={m.title}
              description={m.clientTag + ' · ' + m.occurredAt.slice(0, 10)}
              disabled={working || !s?.reachable}
              onPress={() => open(m.id)}
            >
              <Row gap="xs" wrap>
                <Badge tone={statusTone(m.status)}>{m.status.charAt(0).toUpperCase() + m.status.slice(1)}</Badge>
                <Text muted size="sm">{m.settings.cloudProcessing ? 'Cloud allowed' : 'Local only'}</Text>
              </Row>
            </ListItem>
          ))}
        </List>
      ) : null}
      <Separator />
      <Row gap="xs" wrap>
        <Button size="sm" variant="ghost" icon="refresh" disabled={working || (s?.reachable && list.phase === 'loading')} onPress={() =>
          s?.reachable ? refreshList() : run('Reconnecting to Tulsa', connect)
        }>
          {!s?.reachable ? 'Retry connection' : list.phase === 'failed' ? 'Retry meetings' : 'Refresh'}
        </Button>
        <Button size="sm" variant="ghost" icon="settings" disabled={working} onPress={() => navigate('setup')}>
          Connection
        </Button>
        <Button size="sm" variant="ghost" icon="cloud" disabled={working} onPress={() => navigate('providers')}>
          Providers
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const s = read(status)
  const v = read(view)
  const b = read(busy)
  const e = read(error)
  const n = read(notice)
  return (
    <Stack gap="md">
      <Surface variant="connection">
        <Row justify="between" wrap>
          <Heading level={1}>Tulsa</Heading>
          {read(liveState).live ? <Surface variant="live-state"><Badge tone="success">Live</Badge></Surface>
            : read(recording).recording ? <Surface variant="recording-state"><Badge tone="danger">Recording</Badge></Surface>
            : s?.reachable ? <Badge tone="success">Connected</Badge>
            : s?.hasToken ? <Badge tone="warning">Disconnected</Badge> : null}
        </Row>
      </Surface>
      {b ? <Spinner label={b} /> : null}
      {e ? <Callout tone="danger" title={v === 'setup' ? 'Connection could not be saved' : 'Request failed'}>{e}</Callout> : null}
      {n ? <Callout tone="success">{n}</Callout> : null}
      {s?.url && s.hasToken && !s.reachable && v !== 'setup' ? (
        <Callout tone="warning" title="Tulsa is unreachable">
          {s.error ?? 'Check the service address, then retry the connection.'}
        </Callout>
      ) : null}
      {v === 'setup' ? <Setup /> : v === 'providers' ? <ProviderSettings /> : v === 'new' ? <NewMeeting /> : v === 'detail' ? <Detail /> : <MeetingList />}
    </Stack>
  )
}
