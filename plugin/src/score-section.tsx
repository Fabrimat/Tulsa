import { Heading, Stack, Text } from './panel-renderer'

/** A section heading and its relevant context, in the same reading order everywhere. */
export function ScoreSection(props: { title: string; context?: string }) {
  return <Stack gap="xs">
    <Heading level={2}>{props.title}</Heading>
    {props.context ? <Text muted size="sm">{props.context}</Text> : null}
  </Stack>
}
