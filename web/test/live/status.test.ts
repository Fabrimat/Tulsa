import { describe, expect, it } from 'vitest'
import { classifyClose } from '../../src/live/messages.ts'
import type { ObserveState } from '../../src/live/observe.ts'
import { observerAlert, observerBadge, resumesObserving } from '../../src/live/status.ts'

const noRoom: ObserveState = { kind: 'failed', reason: 'no-room', message: 'No room recording is running for this meeting yet.' }

describe('resumesObserving', () => {
  it('never resumes after an auth failure, whatever the close code', () => {
    expect(resumesObserving(classifyClose(4003, 'unauthorized'))).toBe(false)
    expect(resumesObserving(classifyClose(4029, 'too many failed attempts'))).toBe(false)
    expect(resumesObserving('auth')).toBe(false)
  })

  it('resumes after other failures and after a normal stop', () => {
    for (const code of [1006, 4008, 4009, 4005]) expect(resumesObserving(classifyClose(code))).toBe(true)
    expect(resumesObserving(classifyClose(4029, 'too many live sessions (limit 1)'))).toBe(true)
    expect(resumesObserving(undefined)).toBe(true)
  })
})

describe('after our own stop', () => {
  it('a 4004 no-active-room is quiet: no alert, badge says Ended', () => {
    expect(observerAlert(noRoom, true)).toBe('')
    expect(observerBadge(noRoom, true)).toBe('Ended')
    expect(observerBadge({ kind: 'connecting' }, true)).toBe('Ended')
  })

  it('without our stop it stays a waiting state with its message', () => {
    expect(observerAlert(noRoom, false)).toBe(noRoom.kind === 'failed' ? noRoom.message : '')
    expect(observerBadge(noRoom, false)).toBe('Waiting')
  })

  it('other failures still alert even right after a stop', () => {
    const lost: ObserveState = { kind: 'failed', reason: 'dropped', message: 'The connection was lost.' }
    expect(observerAlert(lost, true)).toBe('The connection was lost.')
    expect(observerBadge(lost, true)).toBe('Offline')
  })

  it('a live room found again after the stop shows Live', () => {
    expect(observerBadge({ kind: 'open' }, true)).toBe('Live')
  })
})
