// Small pure decisions the room view makes after a recording ends or an observer fails.
import type { CloseKind } from './messages.ts'
import type { ObserveState } from './observe.ts'

/**
 * Failed tokens are throttled per IP, so a recording that ended on an auth failure must not
 * immediately open an observer with the same token. Everything else resumes observing.
 */
export function resumesObserving(reason: CloseKind | undefined): boolean {
  return reason !== 'auth'
}

/**
 * Alert text for the observer's state. After the user's own normal stop, "no active room" is the
 * expected outcome and stays quiet (the badge shows Ended instead).
 */
export function observerAlert(state: ObserveState, stoppedByUser: boolean): string {
  if (state.kind !== 'failed') return ''
  if (state.reason === 'no-room' && stoppedByUser) return ''
  return state.message
}

export function observerBadge(state: ObserveState, stoppedByUser: boolean): string {
  switch (state.kind) {
    case 'open': return 'Live'
    case 'reconnecting': return `Reconnecting ${state.attempt}/${state.max}`
    case 'connecting': return stoppedByUser ? 'Ended' : 'Connecting'
    case 'ended': return 'Ended'
    case 'failed':
      if (state.reason === 'no-room') return stoppedByUser ? 'Ended' : 'Waiting'
      return 'Offline'
    case 'idle': return ''
  }
}
