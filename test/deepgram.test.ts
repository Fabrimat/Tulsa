import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { authorize } from '../src/privacy/policy.ts'
import { DeepgramProvider, parseDeepgramResponse } from '../src/stt/deepgram.ts'
import { Secret } from '../src/util/secret.ts'
import { memoryStore } from './helpers.ts'

const SAMPLE = {
  metadata: { duration: 12.5 },
  results: {
    channels: [{ detected_language: 'en', alternatives: [{ transcript: 'hello there general' }] }],
    utterances: [
      { speaker: 0, start: 0.1, end: 2.0, transcript: 'Hello there.' },
      { speaker: 1, start: 2.2, end: 5.0, transcript: 'General update from the synthetic team.' },
      { speaker: 0, start: 5.1, end: 6.0, transcript: '  ' }
    ]
  }
}

const dir = mkdtempSync(join(tmpdir(), 'tulsa-dg-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function cloudAuth() {
  const s = memoryStore()
  const m = s.createMeeting({ title: 't', clientTag: 'internal', settings: { cloudProcessing: true } })
  return authorize({ meeting: m, step: 'stt', location: 'cloud:deepgram' })
}

describe('parseDeepgramResponse', () => {
  it('maps utterances to segments with 1-based labels', () => {
    const r = parseDeepgramResponse(SAMPLE)
    expect(r.language).toBe('en')
    expect(r.durationSec).toBe(12.5)
    expect(r.segments).toEqual([
      { speaker: 'S1', start: 0.1, end: 2.0, text: 'Hello there.' },
      { speaker: 'S2', start: 2.2, end: 5.0, text: 'General update from the synthetic team.' }
    ])
  })

  it('falls back to the plain transcript without utterances', () => {
    const r = parseDeepgramResponse({ metadata: { duration: 3 }, results: { channels: [{ alternatives: [{ transcript: 'x y' }] }] } })
    expect(r.segments).toEqual([{ speaker: 'S1', start: 0, end: 3, text: 'x y' }])
  })
})

describe('DeepgramProvider', () => {
  const audio = join(dir, 'a.wav')
  writeFileSync(audio, Buffer.alloc(64))

  it('posts the file with diarization and the key header', async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), headers: init.headers as Record<string, string> }
      return new Response(JSON.stringify(SAMPLE), { status: 200 })
    }) as unknown as typeof fetch
    const p = new DeepgramProvider({ apiKey: new Secret('dg-test-key'), baseUrl: 'https://api.eu.deepgram.com', fetchImpl })
    expect(p.location).toBe('cloud:deepgram-eu')
    const r = await p.transcribe(cloudAuth(), { path: audio, mimeType: 'audio/wav' })
    expect(r.segments).toHaveLength(2)
    expect(seen?.url).toContain('diarize=true')
    expect(seen?.url).toContain('api.eu.deepgram.com/v1/listen')
    expect(seen?.headers.Authorization).toBe('Token dg-test-key')
  })

  it('reports HTTP errors without echoing the body', async () => {
    const fetchImpl = (async () => new Response('secret echo of request', { status: 401 })) as unknown as typeof fetch
    const p = new DeepgramProvider({ apiKey: new Secret('k'), baseUrl: 'https://api.deepgram.com', fetchImpl })
    await expect(p.transcribe(cloudAuth(), { path: audio, mimeType: 'audio/wav' })).rejects.toThrow(/^Deepgram returned HTTP 401$/)
  })

  it('refuses an authorization for another step', async () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 't', clientTag: 'internal', settings: { cloudProcessing: true } })
    const wrong = authorize({ meeting: m, step: 'llm-report', location: 'cloud:anthropic' })
    const p = new DeepgramProvider({ apiKey: new Secret('k'), baseUrl: 'https://api.deepgram.com', fetchImpl: fetch })
    await expect(p.transcribe(wrong, { path: audio, mimeType: 'audio/wav' })).rejects.toThrow(/Authorization is for/)
  })
})
