// OpenAI speech-to-text, files and live, against local fakes of OpenAI's API (no network, no key).
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { encodeWav } from '../src/biometrics/wav.ts'
import { OpenAIStreaming } from '../src/live/openai-streaming.ts'
import type { LiveUtterance } from '../src/live/streaming-stt.ts'
import { authorize } from '../src/privacy/policy.ts'
import { OpenAISttProvider, relabel } from '../src/stt/openai.ts'
import { Secret } from '../src/util/secret.ts'
import { memoryStore } from './helpers.ts'

const dir = mkdtempSync(join(tmpdir(), 'tulsa-openai-stt-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const RATE = 16000

function sttAuth() {
  const m = memoryStore().createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: true } })
  return authorize({ meeting: m, step: 'stt', location: 'cloud:openai' })
}

function tone(seconds: number, freq = 440): Float32Array {
  return new Float32Array(seconds * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * freq * i) / RATE))
}

describe('relabel', () => {
  it('maps A, B to S1, S2, keeps known names, never reuses a taken label', () => {
    const r = relabel([{ speaker: 'A', start: 0, end: 1, text: 'hi' }, { speaker: 'S1', start: 1, end: 2, text: 'yes' }, { speaker: 'B', start: 2, end: 3, text: ' ' }, { speaker: 'B', start: 3, end: 4, text: 'ok' }], 600, new Set(['S1']), new Set(['S2']))
    expect(r).toEqual([
      { speaker: 'S3', start: 600, end: 601, text: 'hi' },
      { speaker: 'S1', start: 601, end: 602, text: 'yes' },
      { speaker: 'S4', start: 603, end: 604, text: 'ok' }
    ])
  })
})

describe('OpenAISttProvider (files)', () => {
  it('cuts a WAV into chunks, asks for diarized_json, and keeps labels stable with known speakers', async () => {
    const path = join(dir, 'room.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [tone(9)] }))
    const calls: FormData[] = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const form = init.body as FormData
      calls.push(form)
      const n = calls.length
      // Chunk 1: A then B. Chunk 2: the known S1 again, then a new voice C.
      const segments = n === 1 ? [{ speaker: 'A', start: 0, end: 2.5, text: 'First voice.' }, { speaker: 'B', start: 2.5, end: 4, text: 'Second.' }] : [{ speaker: 'S1', start: 0.5, end: 2, text: 'Back again.' }, { speaker: 'C', start: 2, end: 3, text: 'New.' }]
      return new Response(JSON.stringify({ segments }), { status: 200 })
    }) as unknown as typeof fetch
    const p = new OpenAISttProvider({ apiKey: new Secret('sk-test'), fetchImpl, chunkSec: 5 })
    const r = await p.transcribe(sttAuth(), { path, mimeType: 'audio/wav', layout: 'room' })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.get('model')).toBe('gpt-4o-transcribe-diarize')
    expect(calls[0]!.get('response_format')).toBe('diarized_json')
    expect(calls[0]!.get('chunking_strategy')).toBe('auto')
    expect(calls[0]!.getAll('known_speaker_names[]')).toEqual([])
    // Only S1 spoke long enough (2.5 s) for a reference clip; B's 1.5 s is too short.
    expect(calls[1]!.getAll('known_speaker_names[]')).toEqual(['S1'])
    expect(String(calls[1]!.get('known_speaker_references[]'))).toMatch(/^data:audio\/wav;base64,/)
    expect(r.segments.map((s) => [s.speaker, s.start, s.text])).toEqual([
      ['S1', 0, 'First voice.'],
      ['S2', 2.5, 'Second.'],
      ['S1', 5.5, 'Back again.'],
      ['S3', 7, 'New.']
    ])
  })

  it('laptop recordings: the mic channel is M1, the system channel is diarized', async () => {
    const path = join(dir, 'laptop.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [tone(3), tone(3, 800)] }))
    let n = 0
    const fetchImpl = (async () => {
      n++
      const segments = n === 1 ? [{ speaker: 'A', start: 0, end: 1, text: 'Me.' }] : [{ speaker: 'A', start: 1.5, end: 2, text: 'Them.' }]
      return new Response(JSON.stringify({ segments }), { status: 200 })
    }) as unknown as typeof fetch
    const r = await new OpenAISttProvider({ apiKey: new Secret('k'), fetchImpl }).transcribe(sttAuth(), { path, mimeType: 'audio/wav', layout: 'mic-system' })
    expect(r.segments.map((s) => [s.speaker, s.text])).toEqual([
      ['M1', 'Me.'],
      ['S1', 'Them.']
    ])
  })

  it('refuses a non-WAV file over 25 MB, and reports HTTP errors without the body', async () => {
    const big = join(dir, 'big.mp3')
    writeFileSync(big, '')
    truncateSync(big, 26 * 1024 * 1024)
    const p = new OpenAISttProvider({ apiKey: new Secret('k'), fetchImpl: (async () => new Response('echo of the request', { status: 400 })) as unknown as typeof fetch })
    await expect(p.transcribe(sttAuth(), { path: big, mimeType: 'audio/mpeg' })).rejects.toThrow(/25 MB/)
    const small = join(dir, 'small.mp3')
    writeFileSync(small, Buffer.alloc(100))
    await expect(p.transcribe(sttAuth(), { path: small, mimeType: 'audio/mpeg' })).rejects.toThrow(/^OpenAI returned HTTP 400$/)
  })
})

describe('OpenAIStreaming (live) against a fake Realtime server', () => {
  async function fakeRealtime(completionDelay: number | null = 0, compress = false) {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: compress })
    const sessions: { auth?: string; update?: Record<string, unknown>; appended: number }[] = []
    wss.on('connection', (ws, req) => {
      const s: { auth?: string; update?: Record<string, unknown>; appended: number } = { auth: req.headers.authorization, appended: 0 }
      sessions.push(s)
      let item = 0
      ws.on('message', (d) => {
        const msg = JSON.parse(String(d)) as { type: string; audio?: string }
        if (msg.type === 'session.update') s.update = msg
        if (msg.type === 'input_audio_buffer.append') s.appended += Buffer.from(msg.audio ?? '', 'base64').length
        if (msg.type === 'input_audio_buffer.commit') {
          const id = `item_${sessions.indexOf(s)}_${++item}`
          ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: id }))
          const completed = JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, content_index: 0, transcript: `turn ${item} on session ${sessions.indexOf(s)}` })
          if (completionDelay !== null) setTimeout(() => ws.send(completed), completionDelay)
        }
      })
    })
    await new Promise((r) => wss.once('listening', r))
    return { wss, sessions, url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/v1/realtime?intent=transcription` }
  }

  /** Interleaved stereo: speech (tone) on one channel at a time, separated by silence. */
  function stereo(parts: { ch: 0 | 1; from: number; to: number }[], seconds: number): Buffer {
    const b = Buffer.alloc(seconds * RATE * 4)
    for (const p of parts) for (let i = Math.floor(p.from * RATE); i < p.to * RATE; i++) b.writeInt16LE(Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 440 * i) / RATE)), i * 4 + p.ch * 2)
    return b
  }

  it('laptop layout: one session per channel (M1, S1), turns committed on silence, 24 kHz audio', async () => {
    const { wss, sessions, url } = await fakeRealtime()
    const out: LiveUtterance[] = []
    const stt = new OpenAIStreaming({ apiKey: new Secret('sk-live'), url, language: 'it' })
    const s = await stt.open(sttAuth(), { onUtterance: (u) => out.push(u), onError: () => undefined })
    const pcm = stereo([{ ch: 0, from: 0.5, to: 2 }, { ch: 1, from: 3, to: 4.5 }], 6)
    for (let i = 0; i < pcm.length; i += 6400) s.send(pcm.subarray(i, i + 6400))
    await s.close()
    wss.close()
    expect(sessions).toHaveLength(2)
    expect(sessions[0]!.auth).toBe('Bearer sk-live')
    expect(sessions[0]!.update).toMatchObject({
      type: 'session.update',
      session: { type: 'transcription', audio: { input: { format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-live-transcribe', languages: ['it'] }, turn_detection: null } } }
    })
    // 6 s at 24 kHz, 16-bit mono, per session.
    expect(sessions[0]!.appended).toBe(6 * 24000 * 2)
    const bySpeaker = Object.fromEntries(out.map((u) => [u.speaker, u]))
    expect(bySpeaker.M1).toMatchObject({ text: 'turn 1 on session 0' })
    expect(bySpeaker.M1!.start).toBeCloseTo(0.5, 1)
    expect(bySpeaker.M1!.end).toBeCloseTo(2, 1)
    expect(bySpeaker.S1).toMatchObject({ text: 'turn 1 on session 1' })
    expect(bySpeaker.S1!.start).toBeCloseTo(3, 1)
  })

  it('releases a stalled final transcript by the drain deadline', async () => {
    const { wss, url } = await fakeRealtime(null)
    const s = await new OpenAIStreaming({ apiKey: new Secret('synthetic'), url })
      .open(sttAuth(), { onUtterance: () => undefined, onError: () => undefined }, { layout: 'room' })
    try {
      s.send(Buffer.alloc(RATE * 2, 33))
      const start = Date.now()
      await s.close()
      expect(Date.now() - start).toBeGreaterThanOrEqual(4500)
      expect(Date.now() - start).toBeLessThan(7000)
    } finally { wss.close() }
  }, 8000)

  it('discards audio queued for compression and refuses further sends on abort', async () => {
    const { wss, url, sessions } = await fakeRealtime(null, true)
    const s = await new OpenAIStreaming({ apiKey: new Secret('synthetic'), url })
      .open(sttAuth(), { onUtterance: () => undefined, onError: () => undefined }, { layout: 'room' })
    try {
      // Compression runs asynchronously. Queue both messages in the same event-loop turn as abort.
      s.send(Buffer.alloc(6400, 7))
      s.send(Buffer.alloc(6400, 8))
      const closed = s.close(false)
      expect(() => s.send(Buffer.alloc(6400))).toThrow(/transport unavailable/)
      await closed
      expect(sessions[0]?.appended).toBe(0)
    } finally { wss.close() }
  })

  it('drains a final room transcription arriving 1.8 seconds after commit', async () => {
    const { wss, sessions, url } = await fakeRealtime(1800)
    const out: LiveUtterance[] = []
    const s = await new OpenAIStreaming({ apiKey: new Secret('k'), url }).open(sttAuth(), { onUtterance: (u) => out.push(u), onError: () => undefined }, { layout: 'room' })
    // The session sends mono in room mode.
    const mono = Buffer.alloc(3 * RATE * 2)
    for (let i = 0; i < RATE; i++) mono.writeInt16LE(Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 440 * i) / RATE)), i * 2)
    s.send(mono)
    await s.close()
    wss.close()
    expect(sessions).toHaveLength(1)
    expect((sessions[0]!.update as { session: { audio: { input: { transcription: Record<string, unknown> } } } }).session.audio.input.transcription.languages).toBeUndefined()
    expect(out.map((u) => u.speaker)).toEqual(['S1'])
  })
})

describe('choosing the speech-to-text provider', () => {
  it('files and live follow TULSA_STT_PROVIDER, live can differ, ElevenLabs is the default', async () => {
    const { createApp } = await import('../src/app.ts')
    const { loadConfig } = await import('../src/config/config.ts')
    const base = { TULSA_LLM_PROVIDER: 'fake', OPENAI_API_KEY: 'sk-test', DEEPGRAM_API_KEY: 'dg-test', ELEVENLABS_API_KEY: 'xi-test' }
    // Default since the user's choice of 2026-12-03: ElevenLabs for files and live.
    const def = createApp(loadConfig(base), { store: memoryStore() })
    expect([def.stt.name, def.live.stt.name]).toEqual(['elevenlabs:scribe_v3', 'elevenlabs-live:scribe_v3_live'])
    const dg = createApp(loadConfig({ ...base, TULSA_STT_PROVIDER: 'deepgram' }), { store: memoryStore() })
    expect([dg.stt.name, dg.live.stt.name]).toEqual(['deepgram', 'deepgram-live'])
    const oa = createApp(loadConfig({ ...base, TULSA_STT_PROVIDER: 'openai' }), { store: memoryStore() })
    expect([oa.stt.name, oa.live.stt.name, oa.live.stt.location]).toEqual(['openai:gpt-4o-transcribe-diarize', 'openai-live:gpt-live-transcribe', 'cloud:openai'])
    const mixed = createApp(loadConfig({ ...base, TULSA_LIVE_STT_PROVIDER: 'openai' }), { store: memoryStore() })
    expect([mixed.stt.name, mixed.live.stt.name]).toEqual(['elevenlabs:scribe_v3', 'openai-live:gpt-live-transcribe'])
  })
})
