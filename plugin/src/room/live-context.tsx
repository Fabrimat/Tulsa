import { atom, Badge, Button, Input, Row, Select, Stack, Text, read, set, Surface } from '../panel-renderer'
import { ScoreSection } from '../score-section'
import type { LiveRoomCorrection, LiveRoomVoice } from '../live-client'

type MatchedVoice = Extract<LiveRoomVoice, { state: 'matched' }>
type Correction = { session: string; label: string; kind: 'rename' | 'merge'; value: string }
const edit = atom<Correction | null>(null)

export function clearRoomEdit(): void {
  set(edit, null)
}

function MatchedDetails({ voice }: { voice: MatchedVoice }) {
  return <Stack gap="sm">
    <Row gap="xs" wrap>
      {voice.share === undefined ? null : <Surface variant="voice-ring" value={voice.share} label={`${Math.round(voice.share * 100)} percent of matched speech`}>
        <Text size="xs" weight="medium">{Math.round(voice.share * 100)}%</Text>
      </Surface>}
      {voice.turns === undefined ? null : <Text muted size="sm">{voice.turns} {voice.turns === 1 ? 'turn' : 'turns'}</Text>}
      {voice.overlappingStarts ? <Badge tone="warning">{voice.overlappingStarts} overlapping {voice.overlappingStarts === 1 ? 'start' : 'starts'}</Badge> : null}
    </Row>
    {voice.excerpt ? <Text size="sm">{voice.excerpt}</Text> : null}
  </Stack>
}

export function RoomLiveContext({ voices, session, working, correct }: {
  voices?: LiveRoomVoice[]
  session: string
  working: boolean
  correct: (correction: LiveRoomCorrection) => Promise<void>
}) {
  const draft = read(edit)
  const latest = voices?.find((voice) => voice.state === 'matched' && voice.latest)
  async function submit(correction: LiveRoomCorrection): Promise<void> {
    await correct(correction)
    set(edit, null)
  }
  return <Stack gap="sm">
    <ScoreSection title="Room voices" context="Talk share uses verified, matched speech." />
    {voices === undefined ? (
      <Text muted size="sm">Waiting for the room roster. Older Tulsa services may only support capture.</Text>
    ) : voices.length === 0 ? (
      <Text muted size="sm">Waiting for a detected voice.</Text>
    ) : (
      <Stack gap="sm">
        {latest?.state === 'matched' ? <Surface variant="latest-voice">
          <Text weight="medium">{latest.alias ?? latest.name}</Text><Text muted size="sm"> · Latest matched turn</Text>
        </Surface> : null}
        <Surface variant="room-grid"><Stack gap="xs">
        {voices.map((voice, index) => {
          if (voice.state !== 'matched') {
            return <Surface key={voice.label} variant="voice-private">
              <Row gap="sm">
                <Surface variant="voice-lock" />
                <Stack gap="xs">
                  <Text weight="medium">{voice.label}</Text>
                  <Text muted size="xs">{voice.state === 'excluded' ? 'Excluded' : 'Unverified'}</Text>
                </Stack>
              </Row>
            </Surface>
          }
          const targets = voices.filter((target): target is MatchedVoice =>
            target.state === 'matched' && (voice.mergeTargets?.includes(target.label) ?? false)
          )
          const current = draft?.session === session && draft.label === voice.label ? draft : null
          return <Surface key={voice.label} variant={voice.latest ? 'voice-latest' : 'voice'}>
            <Stack gap="sm">
              <Row gap="sm">
                <Surface variant="voice-orb" value={index} />
                <Stack gap="xs">
                  <Text weight="medium">{voice.alias ?? voice.name}</Text>
                  <Text muted size="xs">{voice.label}{voice.alias ? ` · ${voice.name}` : ''}{voice.matchScore === undefined ? '' : ` · Voice similarity ${voice.matchScore.toFixed(2)}`}</Text>
                </Stack>
              </Row>
              <MatchedDetails voice={voice} />
              {current?.kind === 'rename' ? (
                <Stack gap="xs">
                  <Input label="Display name" value={current.value} maxLength={80}
                    disabled={working} onChange={(value) => set(edit, { ...current, value })} />
                  <Row gap="xs" wrap>
                    <Button disabled={working || !current.value.trim()} onPress={() => submit({ type: 'room-rename', label: voice.label, name: current.value.trim() })}>Save name</Button>
                    <Button disabled={working} variant="ghost" onPress={() => set(edit, null)}>Cancel</Button>
                  </Row>
                </Stack>
              ) : current?.kind === 'merge' && targets.length ? (
                <Stack gap="xs">
                  <Select label="Merge into" placeholder="Choose a matching voice" value={current.value}
                    options={targets.map((target) => ({ value: target.label, label: (target.alias ?? target.name) + ' · ' + target.label }))}
                    disabled={working} onChange={(value) => set(edit, { ...current, value })} />
                  <Row gap="xs" wrap>
                    <Button disabled={working || !targets.some((target) => target.label === current.value)}
                      onPress={() => submit({ type: 'room-merge', from: voice.label, into: current.value })}>Merge voices</Button>
                    <Button disabled={working} variant="ghost" onPress={() => set(edit, null)}>Cancel</Button>
                  </Row>
                </Stack>
              ) : voice.turns !== undefined ? (
                <Surface variant="voice-actions"><Row gap="xs" wrap>
                  <Button size="sm" variant="ghost" icon="edit" disabled={working}
                    onPress={() => set(edit, { session, label: voice.label, kind: 'rename', value: voice.alias ?? voice.name })}>Rename {voice.label}</Button>
                  {targets.length ? <Button size="sm" variant="ghost" icon="branch" disabled={working}
                    onPress={() => set(edit, { session, label: voice.label, kind: 'merge', value: '' })}>Merge {voice.label}</Button> : null}
                </Row></Surface>
              ) : null}
            </Stack>
          </Surface>
        })}
        </Stack></Surface>
      </Stack>
    )}
  </Stack>
}
