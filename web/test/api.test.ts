import { describe, expect, it } from 'vitest'
import { Api, ApiError, kindForStatus, uploadKind } from '../src/api.ts'
import { fakeFetch } from './helpers.ts'

const tokens = (api: string | null = 'api-secret', admin: string | null = null) => ({ api: () => api, admin: () => admin })

describe('api client', () => {
  it('sends a bearer header, omits credentials, disables caching, uses relative URLs and keeps tokens out of the URL', async () => {
    const f = fakeFetch(() => ({ body: { meetings: [] } }))
    await new Api(tokens(), f.impl).listMeetings(50, 'acme & co')
    const call = f.calls[0]!
    expect(call.url).toBe('/meetings?limit=50&client=acme%20%26%20co')
    expect(call.url).not.toContain('api-secret')
    expect((call.init.headers as Record<string, string>).authorization).toBe('Bearer api-secret')
    expect(call.init.credentials).toBe('omit')
    expect(call.init.cache).toBe('no-store')
  })

  it('does not call the network without a token', async () => {
    const f = fakeFetch(() => ({ body: {} }))
    await expect(new Api(tokens(null), f.impl).listMeetings()).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(f.calls).toHaveLength(0)
  })

  it('creates meetings with an explicit JSON body', async () => {
    const f = fakeFetch(() => ({ status: 201, body: { meeting: { id: 'm1' } } }))
    const meeting = await new Api(tokens(), f.impl).createMeeting({ title: 'T', clientTag: 'c', settings: { cloudProcessing: false, voiceprints: false, faceTracking: true } })
    expect(meeting.id).toBe('m1')
    const call = f.calls[0]!
    expect(call.init.method).toBe('POST')
    expect(JSON.parse(call.init.body as string)).toEqual({ title: 'T', clientTag: 'c', settings: { cloudProcessing: false, voiceprints: false, faceTracking: true } })
  })

  it('uploads the File as the raw body with filename and layout in the query', async () => {
    const f = fakeFetch(() => ({ body: { segments: 2 } }))
    const file = new File(['abc'], 'weekly sync.wav')
    await new Api(tokens(), f.impl).upload('m/1', file, 'room')
    const call = f.calls[0]!
    expect(call.url).toBe('/meetings/m%2F1/upload?filename=weekly%20sync.wav&layout=room')
    expect(call.init.body).toBe(file)
    expect((call.init.headers as Record<string, string>)['content-type']).toBe('application/octet-stream')
  })

  it('omits layout for transcripts', async () => {
    const f = fakeFetch(() => ({ body: {} }))
    await new Api(tokens(), f.impl).upload('m1', new File(['x'], 'a.vtt'), undefined)
    expect(f.calls[0]!.url).toBe('/meetings/m1/upload?filename=a.vtt')
  })

  it('approves and rejects with the admin bearer and no body', async () => {
    const f = fakeFetch(() => ({ body: { actionItem: { id: 'i1', status: 'approved' } } }))
    const api = new Api(tokens('api-secret', 'admin-secret'), f.impl)
    await api.decide('m1', 'i1', 'approve')
    await api.decide('m1', 'i1', 'reject')
    expect(f.calls.map((c) => c.url)).toEqual(['/meetings/m1/action-items/i1/approve', '/meetings/m1/action-items/i1/reject'])
    for (const call of f.calls) {
      expect((call.init.headers as Record<string, string>).authorization).toBe('Bearer admin-secret')
      expect(call.init.body).toBeUndefined()
      expect(call.url).not.toContain('secret')
    }
  })

  it('refuses to decide without an admin token, without calling the network', async () => {
    const f = fakeFetch(() => ({ body: {} }))
    await expect(new Api(tokens('api-secret', null), f.impl).decide('m1', 'i1', 'approve')).rejects.toBeInstanceOf(ApiError)
    expect(f.calls).toHaveLength(0)
  })

  it.each([
    [401, 'unauthorized', 'The server rejected this token.'],
    [429, 'throttled', 'Too many failed attempts. Try again later.'],
    [403, 'forbidden', 'server says no'],
    [404, 'not-found', 'server says no'],
    [409, 'conflict', 'server says no'],
    [500, 'server', 'server says no']
  ])('maps HTTP %i to %s', async (status, kind, message) => {
    const f = fakeFetch(() => ({ status, body: { error: 'server says no' } }))
    const err = await new Api(tokens(), f.impl).getMeeting('m1').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({ status, kind, message })
    expect(String((err as Error).message)).not.toContain('api-secret')
  })

  it('maps a network failure and never echoes the token', async () => {
    const impl = (async () => { throw new TypeError('Failed to fetch https://x/?t=api-secret') }) as unknown as typeof fetch
    const err = await new Api(tokens(), impl).getMeeting('m1').catch((e: unknown) => e)
    expect(err).toMatchObject({ kind: 'network', status: 0 })
    expect((err as Error).message).not.toContain('api-secret')
  })

  it('classifies statuses', () => {
    expect(kindForStatus(418)).toBe('rejected')
  })

  it('classifies upload file types like the server', () => {
    expect(uploadKind('a.VTT')).toBe('transcript')
    expect(uploadKind('talk.mkv')).toBe('media')
    expect(uploadKind('notes.pdf')).toBeNull()
    expect(uploadKind('noext')).toBeNull()
  })
})
