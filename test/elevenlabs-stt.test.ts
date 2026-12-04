// ElevenLabs Scribe, files and live, against local fakes (no network, no key).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { encodeWav, parseWav } from '../src/biometrics/wav.ts'
import { ElevenLabsStreaming } from '../src/live/elevenlabs-streaming.ts'
import type { LiveUtterance } from '../src/live/streaming-stt.ts'
import { authorize } from '../src/privacy/policy.ts'
import { ElevenLabsSttProvider, speakerLabel, wordsToSegments, type ScribeWord } from '../src/stt/elevenlabs.ts'
import { Secret } from '../src/util/secret.ts'
import { memoryStore } from './helpers.ts'

const dir = mkdtempSync(join(tmpdir(), 'tulsa-scribe-test-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const RATE = 16000
const auth = () => authorize({ meeting: memoryStore().createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: true } }), step: 'stt', location: 'cloud:elevenlabs' })

const w = (text: string, start: number, end: number, speaker = 'speaker_0'): ScribeWord[] => [
  { text, start, end, type: 'word', speaker_id: speaker },
  { text: ' ', start: end, end, type: 'spacing', speaker_id: speaker }
]

describe('Scribe words to segments', () => {
  it('splits on speaker change and long pauses, skips audio events', () => {
    const words = [...w('Hello', 0, 0.4), ...w('all.', 0.5, 0.8), ...w('Hi!', 1, 1.3, 'speaker_1'), { text: '(laughter)', type: 'audio_event' as const }, ...w('Later', 4, 4.5, 'speaker_1')]
    expect(wordsToSegments(words, speakerLabel)).toEqual([
      { speaker: 'S1', start: 0, end: 0.8, text: 'Hello all.' },
      { speaker: 'S2', start: 1, end: 1.3, text: 'Hi!' },
      { speaker: 'S2', start: 4, end: 4.5, text: 'Later' }
    ])
    expect(speakerLabel(undefined)).toBe('S1')
  })
})

describe('ElevenLabsSttProvider (files)', () => {
  /** `words` gets the request's diarize flag: the two laptop requests run in parallel, in any order. */
  function fake(calls: { url: string; key?: string; form: FormData; audio?: Buffer }[], words: (diarize: boolean) => ScribeWord[]) {
    return (async (url: URL, init: RequestInit) => {
      const form = init.body as FormData
      const file = form.get('file') as Blob
      calls.push({ url: String(url), key: (init.headers as Record<string, string>)['xi-api-key'], form, audio: Buffer.from(await file.arrayBuffer()) })
      return new Response(JSON.stringify({ language_code: 'ita', words: words(form.get('diarize') === 'true') }), { status: 200 })
    }) as unknown as typeof fetch
  }

  it('sends a room recording whole, diarized, with word timestamps', async () => {
    const path = join(dir, 'room.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [new Float32Array(RATE)] }))
    const calls: { url: string; key?: string; form: FormData }[] = []
    const p = new ElevenLabsSttProvider({ apiKey: new Secret('xi-test'), baseUrl: 'https://api.eu.residency.elevenlabs.io', zeroRetention: true, fetchImpl: fake(calls, () => [...w('Ciao', 0, 0.5), ...w('Hoi', 1, 1.4, 'speaker_1')]) })
    expect(p.location).toBe('cloud:elevenlabs-eu')
    const r = await p.transcribe(auth(), { path, mimeType: 'audio/wav', layout: 'room' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://api.eu.residency.elevenlabs.io/v1/speech-to-text?enable_logging=false')
    expect(calls[0]!.key).toBe('xi-test')
    expect([calls[0]!.form.get('model_id'), calls[0]!.form.get('diarize'), calls[0]!.form.get('timestamps_granularity')]).toEqual(['scribe_v3', 'true', 'word'])
    expect(r.segments.map((s) => s.speaker)).toEqual(['S1', 'S2'])
    expect(r.language).toBe('ita')
  })

  it('laptop recordings: mic and system audio as two mono files, the mic not diarized (M1)', async () => {
    const path = join(dir, 'laptop.wav')
    const mic = new Float32Array(RATE).fill(0.25)
    const sys = new Float32Array(RATE).fill(-0.25)
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [mic, sys] }))
    const calls: { url: string; form: FormData; audio?: Buffer }[] = []
    const p = new ElevenLabsSttProvider({ apiKey: new Secret('k'), fetchImpl: fake(calls, (diarize) => (diarize ? [...w('Them', 0.5, 0.8, 'speaker_0'), ...w('Too', 0.9, 1, 'speaker_1')] : w('Me', 0.1, 0.4))) })
    const r = await p.transcribe(auth(), { path, mimeType: 'audio/wav', layout: 'mic-system' })
    const byDiarize = Object.fromEntries(calls.map((c) => [String(c.form.get('diarize')), parseWav(c.audio!)]))
    expect(byDiarize.false!.channels).toHaveLength(1)
    expect(byDiarize.false!.channels[0]![10]).toBeCloseTo(0.25, 2) // the mic channel
    expect(byDiarize.true!.channels[0]![10]).toBeCloseTo(-0.25, 2) // the system channel
    expect(r.segments.map((s) => [s.speaker, s.text])).toContainEqual(['M1', 'Me'])
    expect(r.segments.map((s) => s.speaker).sort()).toEqual(['M1', 'S1', 'S2'])
  })

  it('reports HTTP errors without the body', async () => {
    const path = join(dir, 'x.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [new Float32Array(100)] }))
    const p = new ElevenLabsSttProvider({ apiKey: new Secret('k'), fetchImpl: (async () => new Response('echo', { status: 401 })) as unknown as typeof fetch })
    await expect(p.transcribe(auth(), { path, mimeType: 'audio/wav' })).rejects.toThrow(/^ElevenLabs returned HTTP 401$/)
  })
})

describe('ElevenLabsStreaming (live) against a fake Scribe Realtime server', () => {
  async function fakeScribe(delayedFinal = false) {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    const sessions: { url: string; key?: string; bytes: number; commits: number }[] = []
    wss.on('connection', (ws, req) => {
      const s = { url: req.url ?? '', key: req.headers['xi-api-key'] as string | undefined, bytes: 0, commits: 0 }
      sessions.push(s)
      const diarize = s.url.includes('diarize=true')
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as { message_type: string; audio_base_64: string; commit: boolean; sample_rate: number }
        s.bytes += Buffer.from(m.audio_base_64, 'base64').length
        if (m.commit) {
          s.commits++
          const words = diarize ? [...w('Uno', 1, 1.5, 'speaker_0'), ...w('Due', 1.6, 2, 'speaker_1')] : w('Mine', 0.5, 1)
          if (delayedFinal) ws.send(JSON.stringify({ message_type: 'committed_transcript_with_timestamps', words: w('Earlier', 0, 0.2) }))
          const final = JSON.stringify({ message_type: 'committed_transcript_with_timestamps', text: 'x', words })
          setTimeout(() => ws.send(final), delayedFinal ? 1800 : 0)
        }
      })
    })
    await new Promise((r) => wss.once('listening', r))
    return { wss, sessions, base: `http://127.0.0.1:${(wss.address() as AddressInfo).port}` }
  }

  it('laptop layout: two sessions, the mic undiarized as M1, the system diarized', async () => {
    const { wss, sessions, base } = await fakeScribe()
    const out: LiveUtterance[] = []
    const stt = new ElevenLabsStreaming({ apiKey: new Secret('xi-live'), baseUrl: base, language: 'it' })
    const s = await stt.open(auth(), { onUtterance: (u) => out.push(u), onError: () => undefined })
    s.send(Buffer.alloc(RATE * 4))
    await s.close()
    wss.close()
    expect(sessions).toHaveLength(2)
    const mic = sessions.find((x) => x.url.includes('diarize=false'))!
    const sys = sessions.find((x) => x.url.includes('diarize=true'))!
    expect(mic.url).toContain('/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=vad&include_timestamps=true')
    expect(mic.url).toContain('language_code=it')
    expect(mic.key).toBe('xi-live')
    expect([mic.bytes, sys.bytes]).toEqual([RATE * 2, RATE * 2]) // each channel as mono
    expect(out.map((u) => u.speaker).sort()).toEqual(['M1', 'S1', 'S2'])
  })

  it('drains a delayed room final even when an earlier VAD result arrives first', async () => {
    const { wss, sessions, base } = await fakeScribe(true)
    const out: LiveUtterance[] = []
    const s = await new ElevenLabsStreaming({ apiKey: new Secret('k'), baseUrl: base }).open(auth(), { onUtterance: (u) => out.push(u), onError: () => undefined }, { layout: 'room' })
    s.send(Buffer.alloc(RATE * 2))
    await s.close()
    wss.close()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.url).toContain('diarize=true')
    expect(sessions[0]!.url).not.toContain('language_code')
    expect(out.map((u) => [u.speaker, u.text])).toEqual([
      ['S1', 'Earlier'],
      ['S1', 'Uno'],
      ['S2', 'Due']
    ])
    expect(out.every((utterance) => utterance.speakerAttributed === true)).toBe(true)
  })

  it('is chosen with TULSA_STT_PROVIDER=elevenlabs', async () => {
    const { createApp } = await import('../src/app.ts')
    const { loadConfig } = await import('../src/config/config.ts')
    const app = createApp(loadConfig({ TULSA_LLM_PROVIDER: 'fake', TULSA_STT_PROVIDER: 'elevenlabs', ELEVENLABS_API_KEY: 'xi' }), { store: memoryStore() })
    expect([app.stt.name, app.live.stt.name, app.live.stt.location]).toEqual(['elevenlabs:scribe_v3', 'elevenlabs-live:scribe_v3_live', 'cloud:elevenlabs'])
  })
})
