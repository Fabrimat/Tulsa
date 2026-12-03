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
    // No retention for Deepgram's model improvement program.
    expect(new URL(seen!.url).searchParams.get('mip_opt_out')).toBe('true')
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

describe('DeepgramProvider upload over real HTTP', () => {
  it('streams the file bytes with the declared length', async () => {
    const { createServer } = await import('node:http')
    const { randomBytes } = await import('node:crypto')
    const bytes = randomBytes(256 * 1024)
    const file = join(dir, 'big.wav')
    writeFileSync(file, bytes)
    let received = Buffer.alloc(0)
    let headers: Record<string, string | string[] | undefined> = {}
    const server = createServer(async (req, res) => {
      headers = req.headers
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      received = Buffer.concat(chunks)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(SAMPLE))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as import('node:net').AddressInfo).port
    try {
      const p = new DeepgramProvider({ apiKey: new Secret('dg-local'), baseUrl: `http://127.0.0.1:${port}` })
      const r = await p.transcribe(cloudAuth(), { path: file, mimeType: 'audio/wav' })
      expect(r.segments).toHaveLength(2)
      expect(received.equals(bytes)).toBe(true)
      expect(headers['content-length']).toBe(String(bytes.length))
      expect(headers['content-type']).toBe('audio/wav')
      expect(headers.authorization).toBe('Token dg-local')
    } finally {
      await new Promise((r) => server.close(r))
    }
  })
})

describe('mic-system layout', () => {
  const MULTI = {
    metadata: { duration: 10 },
    results: {
      channels: [{ detected_language: 'en', alternatives: [{ transcript: 'a' }] }, { alternatives: [{ transcript: 'b' }] }],
      utterances: [
        { channel: 1, speaker: 0, start: 2, end: 4, transcript: 'Remote person speaking.' },
        { channel: 0, speaker: 1, start: 0, end: 1.5, transcript: 'Organizer on the mic.' },
        { channel: 1, speaker: 1, start: 5, end: 6, transcript: 'Second remote person.' }
      ]
    }
  }

  it('labels the mic channel M1 and diarizes the system channel, in time order', () => {
    const r = parseDeepgramResponse(MULTI, 'mic-system')
    expect(r.segments.map((s) => [s.speaker, s.text])).toEqual([
      ['M1', 'Organizer on the mic.'],
      ['S1', 'Remote person speaking.'],
      ['S2', 'Second remote person.']
    ])
  })

  it('asks Deepgram for multichannel only with that layout', async () => {
    const urls: string[] = []
    const fetchImpl = (async (url: URL) => {
      urls.push(String(url))
      return new Response(JSON.stringify(MULTI), { status: 200 })
    }) as unknown as typeof fetch
    const p = new DeepgramProvider({ apiKey: new Secret('k'), baseUrl: 'https://api.deepgram.com', fetchImpl })
    await p.transcribe(cloudAuth(), { path: audio(), mimeType: 'audio/wav', layout: 'mic-system' })
    await p.transcribe(cloudAuth(), { path: audio(), mimeType: 'audio/wav' })
    expect(urls[0]).toContain('multichannel=true')
    expect(urls[1]).not.toContain('multichannel')
  })
})

function audio(): string {
  const p = join(dir, 'mc.wav')
  writeFileSync(p, Buffer.alloc(64))
  return p
}

describe('Deepgram live: retention and region', () => {
  it('opts out of model improvement and follows DEEPGRAM_BASE_URL to the EU', async () => {
    const { DeepgramStreaming } = await import('../src/live/streaming-stt.ts')
    const { createApp } = await import('../src/app.ts')
    const { loadConfig } = await import('../src/config/config.ts')
    const dg = new DeepgramStreaming({ apiKey: new Secret('dg-live-key'), baseUrl: 'wss://api.eu.deepgram.com' })
    expect(dg.location).toBe('cloud:deepgram-eu')
    const u = new URL(dg.url())
    expect(u.host).toBe('api.eu.deepgram.com')
    expect(u.searchParams.get('mip_opt_out')).toBe('true')
    expect(new DeepgramStreaming({ apiKey: new Secret('k') }).location).toBe('cloud:deepgram')
    const app = createApp(
      loadConfig({ TULSA_DATA_DIR: join(dir, 'app-data'), TULSA_MEMORY_ROOT: join(dir, 'app-mem'), DEEPGRAM_API_KEY: 'dg-test', DEEPGRAM_BASE_URL: 'https://api.eu.deepgram.com', TULSA_LLM_PROVIDER: 'fake', TULSA_STT_PROVIDER: 'deepgram' })
    )
    expect(app.live.stt.location).toBe('cloud:deepgram-eu')
    app.close()
  })
})
