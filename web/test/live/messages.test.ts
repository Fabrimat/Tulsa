import { describe, expect, it } from 'vitest'
import { classifyClose, defaultLiveUrl, helloMessage, isAuthError, observeMessage, parseServerMessage } from '../../src/live/messages.ts'
import { MEETING, TOKEN } from './fake-socket.ts'

describe('first frames', () => {
  it('observe carries the token in the frame', () => {
    expect(observeMessage(MEETING, TOKEN)).toEqual({ type: 'observe', meetingId: MEETING, token: TOKEN })
  })

  it('hello asks for the room layout with a roster', () => {
    expect(helloMessage(MEETING, TOKEN)).toEqual({ type: 'hello', meetingId: MEETING, token: TOKEN, layout: 'room', roomRoster: true })
  })

  it('the default URL is same-origin /live with no query', () => {
    expect(defaultLiveUrl({ protocol: 'https:', host: 'tulsa-host.example-tailnet.ts.net' })).toBe('wss://tulsa-host.example-tailnet.ts.net/live')
    expect(defaultLiveUrl({ protocol: 'http:', host: '100.64.0.10:8787' })).toBe('ws://100.64.0.10:8787/live')
  })
})

describe('parseServerMessage', () => {
  it('parses a roster and drops malformed voices', () => {
    const m = parseServerMessage(JSON.stringify({
      type: 'room-roster',
      voices: [
        { label: 'Voice 1', state: 'matched', name: 'Mara Chen', latest: true, share: 0.4, matchScore: 0.9, turns: 3, excerpt: 'hi' },
        { label: 'Voice 2', state: 'excluded', name: 'must not leak' },
        { label: 'Voice 3', state: 'unverified' },
        { label: 'Voice 4', state: 'matched' },
        { state: 'matched', name: 'x' },
        'junk'
      ]
    }))
    expect(m).toEqual({
      type: 'room-roster',
      voices: [
        { label: 'Voice 1', state: 'matched', name: 'Mara Chen', latest: true, share: 0.4, matchScore: 0.9, turns: 3, excerpt: 'hi' },
        { label: 'Voice 2', state: 'excluded' },
        { label: 'Voice 3', state: 'unverified' }
      ]
    })
  })

  it('ignores binary, bad JSON and unknown types', () => {
    expect(parseServerMessage(new ArrayBuffer(4))).toBeUndefined()
    expect(parseServerMessage('{')).toBeUndefined()
    expect(parseServerMessage('{"type":"nope"}')).toBeUndefined()
    expect(parseServerMessage('null')).toBeUndefined()
  })
})

describe('classifyClose', () => {
  it('separates credential failures from limits and network drops', () => {
    expect(classifyClose(4003, 'unauthorized')).toBe('auth')
    expect(classifyClose(4029, 'too many failed attempts')).toBe('auth')
    expect(classifyClose(4029, 'too many live sessions (limit 2)')).toBe('limit')
    expect(classifyClose(4029, 'too many room observers')).toBe('limit')
    expect(classifyClose(4004, 'no active room')).toBe('no-room')
    expect(classifyClose(4004, 'meeting not found')).toBe('not-found')
    expect(classifyClose(4009)).toBe('busy')
    expect(classifyClose(1006)).toBe('dropped')
    expect(classifyClose(1001)).toBe('dropped')
  })

  it('recognises authorization errors in error frames', () => {
    expect(isAuthError('unauthorized')).toBe(true)
    expect(isAuthError('HTTP 401')).toBe(true)
    expect(isAuthError('too many failed attempts')).toBe(true)
    expect(isAuthError('no active room')).toBe(false)
  })
})
