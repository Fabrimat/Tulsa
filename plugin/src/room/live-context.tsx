import { Badge, List, ListItem, Row, Stack, Text } from 'orca'
import { ScoreSection } from '../score-section'
import type { LiveRoomVoice } from '../live-client'

export function RoomLiveContext({ voices }: { voices?: LiveRoomVoice[] }) {
  const latest = voices?.find((voice) => voice.state === 'matched' && voice.latest)
  return <Stack gap="sm">
    <ScoreSection title="Room voices" context="Live room mode shows voice matches and anonymous labels. The roster hides transcript text and suggestions. Overlap and speaker corrections are available in Tulsa room demo." />
    {voices === undefined ? (
      <Text muted size="sm">Waiting for the room roster. Older Tulsa services may only support capture.</Text>
    ) : voices.length === 0 ? (
      <Text muted size="sm">Waiting for a detected voice.</Text>
    ) : (
      <Stack gap="xs">
        {latest?.state === 'matched' ? <Text size="sm">Latest matched turn · {latest.name}</Text> : null}
        <List label="Live room roster">
          {voices.map((voice) => <ListItem key={voice.label} title={voice.state === 'matched' ? voice.name : voice.label}>
            <Row gap="xs" wrap>
              {voice.state === 'matched' ? <Text muted size="sm">{voice.label}</Text> : null}
              <Badge tone={voice.state === 'matched' ? 'accent' : 'neutral'}>
                {voice.state === 'matched' ? 'Voice match' : voice.state === 'excluded' ? 'Excluded' : 'Unverified'}
              </Badge>
            </Row>
          </ListItem>)}
        </List>
      </Stack>
    )}
  </Stack>
}
