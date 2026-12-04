// Local speech-to-text: the pipeline with a fake engine (CI has no models), and an optional run
// with real sherpa-onnx models when TULSA_LOCAL_STT_TEST_MODELS points at them.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { encodeWav } from '../src/biometrics/wav.ts'
import { LocalStreaming } from '../src/live/local-streaming.ts'
import type { LiveUtterance } from '../src/live/streaming-stt.ts'
import { authorize } from '../src/privacy/policy.ts'
import { LocalSttProvider, mergeTurns, speechTurns, type LocalEngine } from '../src/stt/local.ts'
import { memoryStore } from './helpers.ts'

const RATE = 16000
const dir = mkdtempSync(join(tmpdir(), 'tulsa-local-stt-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A meeting with cloud processing OFF: local speech-to-text is still allowed. */
function localAuth() {
  const m = memoryStore().createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
  return authorize({ meeting: m, step: 'stt', location: 'local' })
}

function speech(seconds: number, parts: [number, number][]): Float32Array {
  const s = new Float32Array(seconds * RATE)
  for (const [a, b] of parts) for (let i = a * RATE; i < b * RATE; i++) s[i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / RATE)
  return s
}

class FakeEngine implements LocalEngine {
  readonly model = 'fake-whisper'
  calls: number[] = []
  turns: { start: number; end: number; speaker: number }[] | null
  constructor(turns: { start: number; end: number; speaker: number }[] | null = null) {
    this.turns = turns
  }
  async diarize(): Promise<{ start: number; end: number; speaker: number }[] | null> {
    return this.turns
  }
  async recognize(samples: Float32Array): Promise<string> {
    this.calls.push(samples.length / RATE)
    return `text ${this.calls.length}`
  }
}

describe('local speech-to-text (files)', () => {
  it('diarized turns become S1, S2...; long turns are cut into Whisper-sized pieces', async () => {
    const path = join(dir, 'room.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [speech(70, [[0, 70]])] }))
    const engine = new FakeEngine([
      { start: 0, end: 10, speaker: 3 },
      { start: 10.2, end: 15, speaker: 3 }, // same speaker, short gap: merged
      { start: 16, end: 70, speaker: 1 } // 54 s: two pieces
    ])
    const p = new LocalSttProvider(engine)
    expect([p.name, p.location]).toEqual(['local:fake-whisper', 'local'])
    const r = await p.transcribe(localAuth(), { path, mimeType: 'audio/wav', layout: 'room' })
    expect(r.segments.map((s) => [s.speaker, s.start, s.end])).toEqual([
      ['S1', 0, 15],
      ['S2', 16, 44],
      ['S2', 44, 70]
    ])
    expect(engine.calls.every((sec) => sec <= 28)).toBe(true)
  })

  it('streams bounded windows and keeps their times and speaker labels separate', async () => {
    const path = join(dir, 'windowed.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [speech(6, [[0, 6]])] }))
    const engine = new FakeEngine([{ start: 0.5, end: 2, speaker: 0 }])
    const r = await new LocalSttProvider(engine, 3).transcribe(localAuth(), { path, mimeType: 'audio/wav', layout: 'room' })
    expect(r.segments.map((s) => [s.speaker, s.start, s.end])).toEqual([['S1', 0.5, 2], ['S2', 3.5, 5]])
  })

  it('laptop layout: the mic is M1 (no diarization), the system channel diarized', async () => {
    const path = join(dir, 'laptop.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [speech(10, [[1, 3]]), speech(10, [[5, 8]])] }))
    const r = await new LocalSttProvider(new FakeEngine([{ start: 5, end: 8, speaker: 0 }])).transcribe(localAuth(), { path, mimeType: 'audio/wav', layout: 'mic-system' })
    expect(r.segments.map((s) => s.speaker)).toEqual(['M1', 'S1'])
    expect(r.segments[0]!.start).toBeCloseTo(0.8, 1)
  })

  it('without a diarization model, a VAD cuts turns; non-WAV files are refused', async () => {
    const turns = speechTurns(speech(10, [[1, 3], [6, 7]]))
    expect(turns.map((t) => [Math.round(t.start * 10) / 10, Math.round(t.end * 10) / 10])).toEqual([
      [0.8, 3.2],
      [5.8, 7.2]
    ])
    expect(mergeTurns([{ start: 2, end: 3, speaker: 0 }, { start: 0, end: 1, speaker: 0 }, { start: 1.2, end: 1.5, speaker: 0 }])).toEqual([
      { start: 0, end: 1.5, speaker: 0 },
      { start: 2, end: 3, speaker: 0 }
    ])
    const mp3 = join(dir, 'x.mp3')
    writeFileSync(mp3, Buffer.alloc(10))
    await expect(new LocalSttProvider(new FakeEngine()).transcribe(localAuth(), { path: mp3, mimeType: 'audio/mpeg' })).rejects.toThrow(/WAV files only/)
  })

  it('is chosen with TULSA_STT_PROVIDER=local and needs no key', async () => {
    const { createApp } = await import('../src/app.ts')
    const { loadConfig } = await import('../src/config/config.ts')
    const app = createApp(loadConfig({ TULSA_LLM_PROVIDER: 'fake', TULSA_STT_PROVIDER: 'local', TULSA_LOCAL_WHISPER_DIR: '/models/sherpa-onnx-whisper-small' }), { store: memoryStore() })
    expect([app.stt.location, app.live.stt.location]).toEqual(['local', 'local'])
    expect(app.live.stt.name).toBe('local-live:sherpa-whisper:sherpa-onnx-whisper-small')
    const none = createApp(loadConfig({ TULSA_LLM_PROVIDER: 'fake', TULSA_STT_PROVIDER: 'local' }), { store: memoryStore() })
    await expect(none.stt.transcribe(localAuth(), { path: 'x.wav', mimeType: 'audio/wav' })).rejects.toThrow(/TULSA_LOCAL_WHISPER_DIR/)
  })
})

describe('local live transcription', () => {
  /** Interleaved stereo with speech on one channel at a time. */
  function stereo(seconds: number, parts: { ch: 0 | 1; from: number; to: number }[]): Buffer {
    const b = Buffer.alloc(seconds * RATE * 4)
    for (const p of parts) for (let i = p.from * RATE; i < p.to * RATE; i++) b.writeInt16LE(Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 300 * i) / RATE)), i * 4 + p.ch * 2)
    return b
  }

  it('laptop layout: a turn per channel, transcribed when it ends (M1, S1)', async () => {
    const engine = new FakeEngine()
    const out: LiveUtterance[] = []
    const s = await new LocalStreaming(engine).open(localAuth(), { onUtterance: (u) => out.push(u), onError: () => undefined })
    const pcm = stereo(8, [{ ch: 0, from: 1, to: 3 }, { ch: 1, from: 4, to: 6 }])
    for (let i = 0; i < pcm.length; i += 6400) s.send(pcm.subarray(i, i + 6400))
    await s.close()
    expect(out.map((u) => [u.speaker, Math.round(u.start), Math.round(u.end)])).toEqual([
      ['M1', 1, 3],
      ['S1', 4, 6]
    ])
    // Each turn is sent once, with a little padding, never the whole stream.
    expect(engine.calls.every((sec) => sec > 1.9 && sec < 3)).toBe(true)
  })

  it('caps waiting inference turns and drains accepted turns in order', async () => {
    const out: LiveUtterance[] = []
    const session = await new LocalStreaming(new FakeEngine()).open(localAuth(), { onUtterance: (u) => out.push(u), onError: () => undefined })
    const pcm = stereo(2, [{ ch: 0, from: 0, to: 1 }])
    const sendTurn = () => {
      for (let i = 0; i < pcm.length; i += 6400) session.send(pcm.subarray(i, i + 6400))
    }
    for (let i = 0; i < 4; i++) sendTurn()
    expect(sendTurn).toThrow(/queue full/)
    await session.close()
    expect(out.map((u) => Math.round(u.start))).toEqual([0, 2, 4, 6])
  })

  it('room layout: one channel, everyone S1', async () => {
    const out: LiveUtterance[] = []
    const s = await new LocalStreaming(new FakeEngine()).open(localAuth(), { onUtterance: (u) => out.push(u), onError: () => undefined }, { layout: 'room' })
    const mono = Buffer.alloc(5 * RATE * 2)
    for (let i = RATE; i < 3 * RATE; i++) mono.writeInt16LE(Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 300 * i) / RATE)), i * 2)
    s.send(mono)
    await s.close()
    expect(out.map((u) => u.speaker)).toEqual(['S1'])
  })
})

// Real models: TULSA_LOCAL_STT_TEST_MODELS=<dir with sherpa-onnx-whisper-tiny, the pyannote
// segmentation folder and the 3D-Speaker embedding model>. Skipped in CI.
const models = process.env.TULSA_LOCAL_STT_TEST_MODELS
describe.skipIf(!models || !existsSync(join(models, 'sherpa-onnx-whisper-tiny')))('local speech-to-text with real models', () => {
  it('transcribes and diarizes a synthetic file without crashing', async () => {
    const { SherpaLocalEngine } = await import('../src/stt/local-engine.ts')
    const engine = SherpaLocalEngine.fromDir(join(models!, 'sherpa-onnx-whisper-tiny'), {
      segmentation: join(models!, 'sherpa-onnx-pyannote-segmentation-3-0', 'model.onnx'),
      embedding: join(models!, '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx'),
      clusterThreshold: 0.9,
      threads: 2
    })
    const path = join(dir, 'real.wav')
    writeFileSync(path, encodeWav({ sampleRate: RATE, channels: [speech(6, [[1, 4]])] }))
    const r = await new LocalSttProvider(engine).transcribe(localAuth(), { path, mimeType: 'audio/wav', layout: 'room' })
    expect(Array.isArray(r.segments)).toBe(true)
    await engine.close()
  }, 120_000)
})
