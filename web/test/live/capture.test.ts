import { describe, expect, it } from 'vitest'
import { captureSupport, mapMediaError } from '../../src/live/capture.ts'

describe('captureSupport', () => {
  it('reports an insecure context first, pointing to HTTPS', () => {
    const e = captureSupport({ isSecureContext: false, mediaDevices: {}, audioContext: {} })
    expect(e?.kind).toBe('insecure')
    expect(e?.message).toMatch(/HTTPS or localhost/)
  })

  it('reports a browser without media devices or AudioContext', () => {
    expect(captureSupport({ isSecureContext: true, mediaDevices: undefined, audioContext: {} })?.kind).toBe('unsupported')
    expect(captureSupport({ isSecureContext: true, mediaDevices: {}, audioContext: undefined })?.kind).toBe('unsupported')
  })

  it('accepts a secure context with both APIs', () => {
    expect(captureSupport({ isSecureContext: true, mediaDevices: {}, audioContext: {} })).toBeUndefined()
  })
})

describe('mapMediaError', () => {
  const named = (name: string) => Object.assign(new Error('x'), { name })

  it.each([
    ['NotAllowedError', 'denied'],
    ['PermissionDeniedError', 'denied'],
    ['NotFoundError', 'no-device'],
    ['OverconstrainedError', 'no-device'],
    ['NotReadableError', 'busy'],
    ['AbortError', 'busy'],
    ['SecurityError', 'insecure'],
    ['TypeError', 'failed']
  ] as const)('%s becomes %s', (name, kind) => {
    expect(mapMediaError(named(name)).kind).toBe(kind)
  })

  it('handles non-error values', () => {
    expect(mapMediaError(undefined).kind).toBe('failed')
    expect(mapMediaError('boom').kind).toBe('failed')
  })
})
