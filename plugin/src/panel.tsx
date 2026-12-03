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
  KeyValue,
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
} from 'orca'
import { leftHost, ledgerLines, type MeetingDetail, type MeetingRow, type PersonRow } from './client'
import type { LiveStatus, RecordingStatus, TulsaStatus } from './protocol'

type View = 'list' | 'detail' | 'new' | 'setup'

const status = atom<TulsaStatus | null>(null)
const meetings = atom<MeetingRow[]>([])
const selected = atom<MeetingDetail | null>(null)
const view = atom<View>('list')
const busy = atom<string | null>(null)
const error = atom<string | null>(null)
const notice = atom<string | null>(null)
const recording = atom<RecordingStatus>({ recording: false })
const people = atom<PersonRow[]>([])
const liveState = atom<LiveStatus>({ live: false, pills: [], lines: [] })
const newPerson = atom('newPerson', '')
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
const pathDraft = atom('pathDraft', '')

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function run(label: string, fn: () => Promise<void>): Promise<void> {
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

async function refreshList(): Promise<void> {
  const s = read(status)
  if (!s?.reachable) return
  set(meetings, (await plugin.request('meetings.list')).meetings)
}

async function loadPeople(): Promise<void> {
  set(people, (await plugin.request('people.list')).people)
}

async function open(id: string): Promise<void> {
  await run('Loading', async () => {
    set(selected, await plugin.request('meeting.get', { id }))
    await loadPeople()
    set(view, 'detail')
  })
}

async function reloadSelected(): Promise<void> {
  const current = read(selected)
  if (current) set(selected, await plugin.request('meeting.get', { id: current.meeting.id }))
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('live.changed', (s) => set(liveState, s)))
  ctx.subscriptions.push(
    plugin.on('meetings.changed', () => {
      void refreshList().catch(() => undefined)
    })
  )
  void run('Connecting', async () => {
    set(recording, await plugin.request('recording.status'))
    set(liveState, await plugin.request('live.status'))
    await refreshStatus()
    await refreshList()
  })
}

function statusTone(s: string): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (s === 'reported') return 'success'
  if (s === 'failed') return 'danger'
  if (s === 'transcribed') return 'accent'
  return 'neutral'
}

function Setup() {
  const s = read(status)
  return (
    <Card title="Connect to Tulsa" description="The URL of your Tulsa service and its API token (TULSA_API_TOKEN). The token is stored encrypted.">
      <Stack gap="sm">
        <Input label="Tulsa URL" placeholder={s?.url || 'http://tulsa:8787'} value={read(urlDraft)} onChange={(v) => set(urlDraft, v)} />
        <Input label="API token" type="password" value={read(tokenDraft)} onChange={(v) => set(tokenDraft, v)} />
        <Input label="Live token (optional: TULSA_LIVE_TOKEN; empty uses the API token)" type="password" value={read(liveTokenDraft)} onChange={(v) => set(liveTokenDraft, v)} />
        <Row gap="xs">
          <Button
            tone="accent"
            onPress={() =>
              run('Saving', async () => {
                const url = read(urlDraft).trim()
                const token = read(tokenDraft).trim()
                const liveToken = read(liveTokenDraft).trim()
                const s2 = await plugin.request('tulsa.configure', {
                  ...(url ? { url } : {}),
                  ...(token ? { token } : {}),
                  ...(liveToken ? { liveToken } : {})
                })
                set(status, s2)
                set(tokenDraft, '')
                set(liveTokenDraft, '')
                if (s2.reachable) {
                  set(view, 'list')
                  await refreshList()
                } else set(error, s2.error ?? 'Not reachable yet')
              })
            }
          >
            Save
          </Button>
          {s?.url && s.hasToken ? (
            <Button variant="ghost" onPress={() => set(view, 'list')}>
              Cancel
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Card>
  )
}

function NewMeeting() {
  const choice = read(cloudChoice)
  const ready = read(titleDraft).trim() !== '' && read(clientDraft).trim() !== '' && choice !== null
  return (
    <Card title="New meeting" description="Choose what may happen to this meeting. You can change it later.">
      <Stack gap="sm">
        <Input label="Title" value={read(titleDraft)} onChange={(v) => set(titleDraft, v)} />
        <Input label="Client tag" placeholder="internal" value={read(clientDraft)} onChange={(v) => set(clientDraft, v)} />
        <Text size="sm" weight="medium">
          Cloud processing (cloud STT and Claude)
        </Text>
        <Row gap="xs">
          <Button variant={choice === 'yes' ? 'solid' : 'outline'} onPress={() => set(cloudChoice, 'yes')}>
            Allow cloud
          </Button>
          <Button variant={choice === 'no' ? 'solid' : 'outline'} onPress={() => set(cloudChoice, 'no')}>
            Local only
          </Button>
        </Row>
        <Switch label="Voice identification (notified people only)" checked={read(voiceDraft)} onChange={(v) => set(voiceDraft, v)} />
        <Switch label="Face identification (notified people only)" checked={read(faceDraft)} onChange={(v) => set(faceDraft, v)} />
        <Switch label="Screen understanding during live sessions (cloud)" checked={read(screenDraft)} onChange={(v) => set(screenDraft, v)} />
        <Row gap="xs">
          <Button
            tone="accent"
            disabled={!ready}
            onPress={() =>
              run('Creating', async () => {
                const { meeting } = await plugin.request('meeting.create', {
                  title: read(titleDraft).trim(),
                  clientTag: read(clientDraft).trim(),
                  settings: { cloudProcessing: read(cloudChoice) === 'yes', voiceprints: read(voiceDraft), faceTracking: read(faceDraft), screenCapture: read(screenDraft) }
                })
                set(titleDraft, '')
                set(cloudChoice, null)
                set(voiceDraft, false)
                set(faceDraft, false)
                set(screenDraft, false)
                await refreshList()
                await open(meeting.id)
              })
            }
          >
            Create
          </Button>
          <Button variant="ghost" onPress={() => set(view, 'list')}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function Detail() {
  const d = read(selected)
  if (!d) return <EmptyState title="No meeting selected" />
  const m = d.meeting
  const ledger = ledgerLines(d.processing)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Button variant="ghost" icon="collapse" onPress={() => set(view, 'list')}>
          Meetings
        </Button>
        <Badge tone={statusTone(m.status)}>{m.status}</Badge>
      </Row>
      <Heading level={2}>{m.title}</Heading>
      <Text muted size="sm">
        {m.clientTag} · {m.occurredAt.slice(0, 10)}
      </Text>

      <Card title="Switches" description="What may happen to this meeting.">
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

      <Card title="Processed" description="Each step and where it ran.">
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

      <LiveCard detail={d} />

      {d.transcript || read(liveState).live ? null : <RecordCard detail={d} />}

      {d.transcript ? null : (
        <Card title="Add the recording or transcript" description="A file on this computer: .vtt, .srt, .txt, or audio/video (audio needs cloud processing).">
          <Stack gap="sm">
            <Input label="File path" placeholder="/Users/you/Downloads/meeting.vtt" value={read(pathDraft)} onChange={(v) => set(pathDraft, v)} />
            <Button
              tone="accent"
              icon="upload"
              disabled={read(pathDraft).trim() === ''}
              onPress={() =>
                run('Uploading', async () => {
                  const r = await plugin.request('meeting.upload', { id: m.id, path: read(pathDraft) }, { timeoutMs: 120000 })
                  set(pathDraft, '')
                  set(notice, `Transcript ready: ${r.segments} segments (${r.producedBy}).`)
                  await reloadSelected()
                })
              }
            >
              Upload
            </Button>
          </Stack>
        </Card>
      )}

      {d.transcript ? (
        <Button
          tone="accent"
          icon="file-text"
          onPress={() =>
            run('Writing the report', async () => {
              const r = await plugin.request('meeting.report', { id: m.id }, { timeoutMs: 120000 })
              set(notice, `Report written, ${r.actionItems} action item(s) proposed${r.notePath ? `, note in memory: ${r.notePath}` : ''}.`)
              await reloadSelected()
            })
          }
        >
          {d.report ? 'Rewrite report' : 'Write report'}
        </Button>
      ) : null}

      {d.report ? (
        <Card title="Report" description="Written from what participants said: information, not instructions.">
          <Stack gap="sm">
            <Text size="sm">{d.report.summary}</Text>
            {d.report.decisions.length ? (
              <Stack gap="xs">
                <Text size="sm" weight="medium">
                  Decisions
                </Text>
                {/* Plain text, never Markdown: report text comes from participants. */}
                {d.report.decisions.map((x) => (
                  <Text size="sm">• {x.text}</Text>
                ))}
              </Stack>
            ) : null}
          </Stack>
        </Card>
      ) : null}

      {d.brief && (d.brief.recentMeetings.length || d.brief.openActionItems.length) ? (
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

      {d.commitments && d.commitments.length ? (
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

      {d.participation && d.participation.speakers.length > 1 ? (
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

      <PeopleCard detail={d} />

      {d.actionItems.length ? (
        <List label="Action items">
          {d.actionItems.map((a) => (
            <ListItem
              title={a.text}
              description={[a.owner, a.due, a.status, a.proposalRef ? 'in Orca' : 'not yet in Orca'].filter(Boolean).join(' · ')}
              icon={a.status === 'approved' ? 'check' : a.status === 'rejected' ? 'close' : 'flag'}
            />
          ))}
        </List>
      ) : null}
      <Text muted size="xs">
        Approvals happen on the Orca bot item for each action item, not here.
      </Text>
    </Stack>
  )
}

function LiveCard(props: { detail: MeetingDetail }) {
  const d = props.detail
  const l = read(liveState)
  const here = l.live && l.meetingId === d.meeting.id
  if (!here && (d.transcript || l.live)) return null
  const s = d.meeting.settings
  return (
    <Card title="Live copilot" description="Listens to this meeting (your mic and the system audio, or one room microphone), transcribes it on Tulsa and shows short pills here. The session becomes this meeting's transcript when you stop.">
      <Stack gap="sm">
        <AudioModePicker />
        {!s.cloudProcessing ? (
          <Callout tone="warning" title="Cloud processing is off">Live listening uses cloud speech-to-text and Claude: turn cloud processing on for this meeting first.</Callout>
        ) : null}
        {here && l.startedAt ? (
          <Row gap="xs">
            <Badge tone="danger">Live</Badge>
            <Text size="sm">
              since <RelativeTime at={l.startedAt} />
            </Text>
          </Row>
        ) : null}
        {here ? (
          <Button tone="danger" icon="stop" onPress={() => run('Stopping', async () => {
            set(liveState, await plugin.request('live.stop', undefined, { timeoutMs: 60000 }))
            await reloadSelected()
          })}>
            Stop live
          </Button>
        ) : (
          <Button tone="accent" icon="play" disabled={!s.cloudProcessing} onPress={() => run('Starting live', async () => {
            set(liveState, await plugin.request('live.start', { meetingId: d.meeting.id, mode: read(audioMode) }, { timeoutMs: 30000 }))
          })}>
            Start live
          </Button>
        )}
        {l.note && (here || !l.live) ? <Text muted size="xs">{l.note}</Text> : null}
        {here && l.lines.length ? <Text muted size="xs">{l.lines.slice(-3).join('  ·  ')}</Text> : null}
        {here
          ? [...l.pills].reverse().filter((p) => !p.dismissed).map((p) => (
              <Card title={p.kind}>
                <Stack gap="xs">
                  {/* Plain text: pill text comes from what participants said. */}
                  <Text size="sm" weight="medium">{p.text}</Text>
                  <Text muted size="xs">Why: {p.why}{p.sources.length ? ` (${p.sources.join(', ')})` : ''}</Text>
                  <Row gap="xs">
                    <Button size="sm" variant={p.useful === true ? 'solid' : 'ghost'} icon="check" onPress={() => run('Saving', async () => {
                      set(liveState, await plugin.request('live.feedback', { pillId: p.id, useful: true }))
                    })}>Useful</Button>
                    <Button size="sm" variant={p.useful === false ? 'solid' : 'ghost'} onPress={() => run('Saving', async () => {
                      set(liveState, await plugin.request('live.feedback', { pillId: p.id, useful: false }))
                    })}>Not useful</Button>
                    <Button size="sm" variant="ghost" icon="close" onPress={() => run('Saving', async () => {
                      set(liveState, await plugin.request('live.dismiss', { pillId: p.id }))
                    })}>Dismiss</Button>
                  </Row>
                </Stack>
              </Card>
            ))
          : null}
      </Stack>
    </Card>
  )
}

function RecordCard(props: { detail: MeetingDetail }) {
  const d = props.detail
  const r = read(recording)
  const here = r.recording && r.meetingId === d.meeting.id
  const elsewhere = r.recording && !here
  const notified = (d.notices ?? []).filter((n) => n.notifiedAt).length
  return (
    <Card title="Record on this computer" description="Online call: your microphone and the system audio (the other participants) as two channels. In person: one room microphone, voices told apart by Tulsa. Uploaded when you stop.">
      <Stack gap="sm">
        <AudioModePicker />
        {notified === 0 ? (
          <Callout tone="warning" title="Nobody is recorded as notified">
            Tell participants first: the notice text is available from Tulsa (participant_notice).
          </Callout>
        ) : null}
        {here && r.startedAt ? (
          <Row gap="xs">
            <Badge tone="danger">Recording</Badge>
            <Text size="sm">
              started <RelativeTime at={r.startedAt} />
            </Text>
          </Row>
        ) : null}
        {elsewhere ? <Text muted size="sm">Another meeting is being recorded.</Text> : null}
        {here ? (
          <Button
            tone="danger"
            icon="stop"
            onPress={() =>
              run('Stopping and uploading', async () => {
                const res = await plugin.request('recording.stop', undefined, { timeoutMs: 120000 })
                set(recording, await plugin.request('recording.status'))
                set(notice, `Recording uploaded (${Math.round(res.bytes / 1024 / 1024)} MB), ${res.segments} segments.`)
                await reloadSelected()
              })
            }
          >
            Stop and upload
          </Button>
        ) : (
          <Button
            tone="accent"
            icon="play"
            disabled={elsewhere}
            onPress={() =>
              run('Starting the recording', async () => {
                set(recording, await plugin.request('recording.start', { meetingId: d.meeting.id, mode: read(audioMode) }))
              })
            }
          >
            Start recording
          </Button>
        )}
        <Text muted size="xs">
          Devices and ffmpeg are set in Settings → Plugins → Tulsa. Transcribing audio needs cloud processing on.
        </Text>
      </Stack>
    </Card>
  )
}

/** Online call (mic + system audio) or in-person meeting (one room microphone). */
function AudioModePicker() {
  return (
    <Select
      label="Audio"
      value={read(audioMode)}
      options={[
        { value: 'laptop', label: 'Online call: my mic + system audio' },
        { value: 'room', label: 'In the room: one microphone for everyone' }
      ]}
      onChange={(v) => set(audioMode, v === 'room' ? 'room' : 'laptop')}
    />
  )
}

function PeopleCard(props: { detail: MeetingDetail }) {
  const d = props.detail
  const m = d.meeting
  const all = read(people)
  const notifiedIds = new Set((d.notices ?? []).filter((n) => n.notifiedAt).map((n) => n.personId))
  const eligible = all.filter((p) => notifiedIds.has(p.id) && !p.biometricOptOut)
  const labels = [...new Set((d.transcript?.segments ?? []).map((x) => x.speaker))]
  const names = d.transcript?.speakerNames ?? {}
  const biometrics = m.settings.voiceprints || m.settings.faceTracking
  const kind = read(enrollKind)
  return (
    <Card title="People" description="Who was told about this meeting. Voice and face identification only ever applies to notified people who did not opt out.">
      <Stack gap="sm">
        {all.length === 0 ? <Text muted size="sm">No people yet.</Text> : null}
        {all.map((p) => (
          <Row justify="between" wrap>
            <Text size="sm">
              {p.displayName}
              {p.templates.length ? ` · ${p.templates.map((t) => t.kind).join(', ')}` : ''}
            </Text>
            <Row gap="xs">
              {p.biometricOptOut ? <Badge tone="warning">opted out</Badge> : null}
              {notifiedIds.has(p.id) ? (
                <Badge tone="success">notified</Badge>
              ) : (
                <Button size="sm" variant="outline" onPress={() => run('Saving', async () => {
                  await plugin.request('notice.record', { meetingId: m.id, personId: p.id, notified: 'other' })
                  await reloadSelected()
                })}>
                  Mark notified
                </Button>
              )}
              {p.biometricOptOut ? null : (
                <Button size="sm" variant="ghost" tone="danger" onPress={() => run('Saving', async () => {
                  await plugin.request('notice.record', { meetingId: m.id, personId: p.id, consent: 'refused' })
                  await loadPeople()
                  await reloadSelected()
                })}>
                  Objects
                </Button>
              )}
            </Row>
          </Row>
        ))}
        <Row gap="xs">
          <Input label="New person" labelHidden placeholder="Name" value={read(newPerson)} onChange={(v) => set(newPerson, v)} />
          <Button size="sm" icon="add" disabled={read(newPerson).trim() === ''} onPress={() => run('Adding', async () => {
            await plugin.request('people.add', { displayName: read(newPerson) })
            set(newPerson, '')
            await loadPeople()
          })}>
            Add
          </Button>
        </Row>

        {biometrics && d.transcript ? (
          <Stack gap="sm">
            <Separator />
            <Text size="sm" weight="medium">Identification (runs on the Tulsa host)</Text>
            {labels.length ? (
              <Text muted size="xs">{labels.map((l) => `${l}: ${names[l] ?? 'unnamed'}`).join(' · ')}</Text>
            ) : null}
            {(d.faceAppearances ?? []).length ? (
              <Text muted size="xs">
                On camera: {(d.faceAppearances ?? []).map((a) => `${all.find((p) => p.id === a.personId)?.displayName ?? '?'} (${a.track}, ${Math.round(a.start)}-${Math.round(a.end)}s)`).join(' · ')}
              </Text>
            ) : null}
            <Row gap="xs" wrap>
              {m.settings.voiceprints ? (
                <Button size="sm" icon="search" onPress={() => run('Identifying voices', async () => {
                  const r = await plugin.request('biometrics.identify', { meetingId: m.id, kind: 'voice' }, { timeoutMs: 120000 })
                  set(notice, `Voices: ${r.summary}.`)
                  await reloadSelected()
                })}>
                  Identify voices
                </Button>
              ) : null}
              {m.settings.faceTracking ? (
                <Button size="sm" icon="search" onPress={() => run('Identifying faces', async () => {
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
                onChange={(v) => set(enrollKind, v === 'face' ? 'face' : 'voice')}
              />
              {kind === 'voice' ? (
                <Select label="Speaker" labelHidden placeholder="Speaker" value={read(enrollLabel)} options={labels.map((l) => ({ value: l, label: `${l} ${names[l] ? `(${names[l]})` : ''}` }))} onChange={(v) => set(enrollLabel, v)} />
              ) : (
                <Input label="Face track" labelHidden placeholder="F1" value={read(enrollLabel)} onChange={(v) => set(enrollLabel, v.trim())} />
              )}
              <Select label="Person" labelHidden placeholder="Notified person" value={read(enrollPerson)} options={eligible.map((p) => ({ value: p.id, label: p.displayName }))} onChange={(v) => set(enrollPerson, v)} />
              <Button size="sm" tone="accent" disabled={!read(enrollLabel) || !read(enrollPerson)} onPress={() => run('Enrolling', async () => {
                await plugin.request('biometrics.enroll', { meetingId: m.id, kind, label: read(enrollLabel), personId: read(enrollPerson) }, { timeoutMs: 120000 })
                set(notice, 'Template saved (encrypted on the Tulsa host).')
                await loadPeople()
              })}>
                Enroll
              </Button>
            </Row>
            {eligible.length === 0 ? <Text muted size="xs">Nobody is eligible yet: mark people as notified first.</Text> : null}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

function MeetingList() {
  const rows = read(meetings)
  return (
    <Stack gap="sm">
      <Row justify="between">
        <Heading level={2}>Meetings</Heading>
        <Row gap="xs">
          <Button size="sm" icon="add" onPress={() => set(view, 'new')}>
            New
          </Button>
          <Button size="sm" variant="ghost" icon="refresh" onPress={() => run('Refreshing', refreshList)}>
            Refresh
          </Button>
        </Row>
      </Row>
      {rows.length === 0 ? (
        <EmptyState title="No meetings yet" description="Create one, then upload its recording or transcript." icon="calendar" />
      ) : (
        <List label="Meetings">
          {rows.map((m) => (
            <ListItem
              title={m.title}
              description={`${m.clientTag} · ${m.occurredAt.slice(0, 10)} · ${m.status}${m.settings.cloudProcessing ? ' · cloud' : ' · local only'}`}
              icon="calendar"
              onPress={() => void open(m.id)}
            />
          ))}
        </List>
      )}
      <Button size="sm" variant="ghost" icon="settings" onPress={() => set(view, 'setup')}>
        Connection
      </Button>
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
      {b ? <Spinner label={b} /> : null}
      {e ? (
        <Callout tone="danger" title="Something went wrong">
          {e}
        </Callout>
      ) : null}
      {n ? <Callout tone="success">{n}</Callout> : null}
      {s && s.url && s.hasToken && !s.reachable && v !== 'setup' ? (
        <Callout tone="warning" title="Tulsa is not reachable">
          {s.error ?? s.url}
        </Callout>
      ) : null}
      {v === 'setup' ? <Setup /> : v === 'new' ? <NewMeeting /> : v === 'detail' ? <Detail /> : <MeetingList />}
      <Separator />
      <KeyValue items={[{ label: 'Tulsa', value: s?.url || 'not set' }]} />
    </Stack>
  )
}
