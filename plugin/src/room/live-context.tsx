import { atom, Badge, Button, Card, Input, Row, Select, Stack, Text, read, set } from 'orca'
import { ScoreSection } from '../score-section'
import type { LiveRoomCorrection, LiveRoomVoice } from '../live-client'

type MatchedVoice = Extract<LiveRoomVoice, { state: 'matched' }>
type Correction = { session: string; label: string; kind: 'rename' | 'merge'; value: string }
const edit = atom<Correction | null>(null)

function MatchedDetails({ voice }: { voice: MatchedVoice }) {
  return <Stack gap="xs">
    <Row gap="xs" wrap>
      {voice.turns === undefined ? null : <Text size="sm">{voice.turns} {voice.turns === 1 ? 'turn' : 'turns'}</Text>}
      {voice.share === undefined ? null : <Text size="sm">{Math.round(voice.share * 100)}% of matched speech</Text>}
      {voice.matchScore === undefined ? null : <Text muted size="sm">Voice similarity {voice.matchScore.toFixed(2)}</Text>}
      {voice.overlappingStarts ? <Badge tone="warning">{voice.overlappingStarts} overlapping {voice.overlappingStarts === 1 ? 'start' : 'starts'}</Badge> : null}
    </Row>
    {voice.excerpt ? <Text size="sm">Latest excerpt · {voice.excerpt}</Text> : null}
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
    <ScoreSection title="Room voices" context="Turn counts and overlapping starts use completed diarized timestamps. Excerpts appear only when all known participants and detected voices have a current match. Tulsa does not attribute live topics or action items to speakers." />
    {voices === undefined ? (
      <Text muted size="sm">Waiting for the room roster. Older Tulsa services may only support capture.</Text>
    ) : voices.length === 0 ? (
      <Text muted size="sm">Waiting for a detected voice.</Text>
    ) : (
      <Stack gap="xs">
        {latest?.state === 'matched' ? <Text size="sm" weight="medium">Latest matched turn · {latest.alias ?? latest.name}</Text> : null}
        {voices.map((voice) => {
          if (voice.state !== 'matched') {
            return <Row key={voice.label} gap="xs" justify="between" wrap>
              <Text muted size="sm">{voice.label}</Text>
              <Badge tone="neutral">{voice.state === 'excluded' ? 'Excluded' : 'Unverified'}</Badge>
            </Row>
          }
          const targets = voices.filter((target): target is MatchedVoice =>
            target.state === 'matched' && (voice.mergeTargets?.includes(target.label) ?? false)
          )
          const current = draft?.session === session && draft.label === voice.label ? draft : null
          return <Card key={voice.label}>
            <Stack gap="xs">
              <Row gap="xs" justify="between" wrap>
                <Text weight="medium">{voice.alias ?? voice.name}</Text>
                <Text muted size="sm">{voice.label}</Text>
              </Row>
              {voice.alias ? <Text muted size="sm">Voice match · {voice.name}</Text> : null}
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
                <Row gap="xs" wrap>
                  <Button size="sm" variant="ghost" disabled={working}
                    onPress={() => set(edit, { session, label: voice.label, kind: 'rename', value: voice.alias ?? voice.name })}>Rename {voice.label}</Button>
                  {targets.length ? <Button size="sm" variant="ghost" disabled={working}
                    onPress={() => set(edit, { session, label: voice.label, kind: 'merge', value: '' })}>Merge {voice.label}</Button> : null}
                </Row>
              ) : null}
            </Stack>
          </Card>
        })}
      </Stack>
    )}
  </Stack>
}
