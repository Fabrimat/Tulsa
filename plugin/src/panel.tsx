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
import { leftHost, ledgerLines, type MeetingDetail, type MeetingRow } from './client'
import type { RecordingStatus, TulsaStatus } from './protocol'

type View = 'list' | 'detail' | 'new' | 'setup'

const status = atom<TulsaStatus | null>(null)
const meetings = atom<MeetingRow[]>([])
const selected = atom<MeetingDetail | null>(null)
const view = atom<View>('list')
const busy = atom<string | null>(null)
const error = atom<string | null>(null)
const notice = atom<string | null>(null)
const recording = atom<RecordingStatus>({ recording: false })

// Form state (keyed so a hot reload keeps a half-filled form).
const urlDraft = atom('urlDraft', '')
const tokenDraft = atom('tokenDraft', '')
const titleDraft = atom('titleDraft', '')
const clientDraft = atom('clientDraft', 'internal')
/** Cloud processing has no default: the person must pick one. */
const cloudChoice = atom<'yes' | 'no' | null>('cloudChoice', null)
const voiceDraft = atom('voiceDraft', false)
const faceDraft = atom('faceDraft', false)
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

async function open(id: string): Promise<void> {
  await run('Loading', async () => {
    set(selected, await plugin.request('meeting.get', { id }))
    set(view, 'detail')
  })
}

async function reloadSelected(): Promise<void> {
  const current = read(selected)
  if (current) set(selected, await plugin.request('meeting.get', { id: current.meeting.id }))
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('meetings.changed', () => {
      void refreshList().catch(() => undefined)
    })
  )
  void run('Connecting', async () => {
    set(recording, await plugin.request('recording.status'))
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
        <Row gap="xs">
          <Button
            tone="accent"
            onPress={() =>
              run('Saving', async () => {
                const url = read(urlDraft).trim()
                const token = read(tokenDraft).trim()
                const s2 = await plugin.request('tulsa.configure', {
                  ...(url ? { url } : {}),
                  ...(token ? { token } : {})
                })
                set(status, s2)
                set(tokenDraft, '')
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
        <Row gap="xs">
          <Button
            tone="accent"
            disabled={!ready}
            onPress={() =>
              run('Creating', async () => {
                const { meeting } = await plugin.request('meeting.create', {
                  title: read(titleDraft).trim(),
                  clientTag: read(clientDraft).trim(),
                  settings: { cloudProcessing: read(cloudChoice) === 'yes', voiceprints: read(voiceDraft), faceTracking: read(faceDraft) }
                })
                set(titleDraft, '')
                set(cloudChoice, null)
                set(voiceDraft, false)
                set(faceDraft, false)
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

      {d.transcript ? null : <RecordCard detail={d} />}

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

function RecordCard(props: { detail: MeetingDetail }) {
  const d = props.detail
  const r = read(recording)
  const here = r.recording && r.meetingId === d.meeting.id
  const elsewhere = r.recording && !here
  const notified = (d.notices ?? []).filter((n) => n.notifiedAt).length
  return (
    <Card title="Record on this computer" description="Your microphone and the system audio (the other participants) as two channels. Uploaded to Tulsa when you stop.">
      <Stack gap="sm">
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
                set(recording, await plugin.request('recording.start', { meetingId: d.meeting.id }))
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
