import type { LiveStatus } from './protocol'

export function captureStatusBar(live: LiveStatus, recordingMode?: LiveStatus['mode']) {
  const source = (recordingMode ?? live.mode) === 'room' ? 'room microphone' : 'microphone and system audio'
  const pill = live.live && live.mode === 'laptop' && live.pillPrivacy === 'allowed'
    ? [...live.pills].reverse().find((item) => !item.dismissed)
    : undefined
  const prefix = 'Tulsa live: '
  const suggestion = pill?.text.replace(/\s+/g, ' ').trim() ?? ''
  const maxLength = 64 - prefix.length
  const short = suggestion.length > maxLength
    ? suggestion.slice(0, maxLength - 3).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '...'
    : suggestion

  return {
    id: 'tulsa',
    text: short ? prefix + short : live.live ? 'Tulsa: live' : recordingMode ? 'Tulsa: recording' : 'Tulsa',
    icon: short ? 'lightbulb' as const : 'activity' as const,
    tone: short ? 'accent' as const : live.live ? 'success' as const : recordingMode ? 'danger' as const : 'neutral' as const,
    tooltip: live.live || recordingMode
      ? `${live.live ? 'Live listening' : 'Recording'}: ${source}.`
      : 'Tulsa: status'
  }
}
