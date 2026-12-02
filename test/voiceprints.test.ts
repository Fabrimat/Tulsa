import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assign, cosine, fromBytes, toBytes } from '../src/biometrics/embedding.ts'
import { FakeVoiceEmbedder } from '../src/biometrics/voice-embedder.ts'
import { VoiceprintService } from '../src/biometrics/voiceprints.ts'
import { encodeWav, parseWav } from '../src/biometrics/wav.ts'
import type { TranscriptSegment } from '../src/domain/types.ts'
import { ProcessingNotAllowedError } from '../src/privacy/policy.ts'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'
import { Store } from '../src/store/store.ts'

const RATE = 16000

/** Synthetic "voices": a pure tone per speaker. Real voices are never used in tests. */
function tone(freq: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE))
  for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * freq * i) / RATE)
  return out
}

/** Two-channel laptop recording: `parts` say which channel holds which tone when. */
function recording(seconds: number, parts: { channel: 0 | 1; freq: number; start: number; end: number }[]): Buffer {
  const ch = [new Float32Array(seconds * RATE), new Float32Array(seconds * RATE)]
  for (const p of parts) ch[p.channel]!.set(tone(p.freq, p.end - p.start), p.start * RATE)
  return encodeWav({ sampleRate: RATE, channels: ch })
}

let dir: string
let store: Store
let svc: VoiceprintService
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-voice-'))
  store = new Store({ dataDir: dir, cipher: new TemplateCipher(randomBytes(32)) })
  svc = new VoiceprintService({ store, embedder: new FakeVoiceEmbedder(), threshold: 0.9 })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function meeting(opts: { voiceprints?: boolean; wav?: Buffer; segments: TranscriptSegment[] }) {
  const m = store.createMeeting({ title: 'Synthetic', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: opts.voiceprints ?? true } })
  if (opts.wav) {
    mkdirSync(join(store.mediaDir, m.id), { recursive: true })
    writeFileSync(join(store.mediaDir, m.id, 'meeting.wav'), opts.wav)
  }
  store.saveTranscript({ meetingId: m.id, segments: opts.segments, speakerNames: { M1: 'Organizer' }, producedBy: 'stt:fake', layout: 'mic-system', createdAt: 'now' })
  return m
}

// Meeting 1: organizer (400 Hz) on the mic; on the system channel S1 is 200 Hz, S2 is 800 Hz.
const SEG1: TranscriptSegment[] = [
  { speaker: 'M1', start: 0, end: 4, text: 'a' },
  { speaker: 'S1', start: 4, end: 8, text: 'b' },
  { speaker: 'S2', start: 8, end: 12, text: 'c' }
]
const WAV1 = recording(12, [
  { channel: 0, freq: 400, start: 0, end: 4 },
  { channel: 1, freq: 200, start: 4, end: 8 },
  { channel: 1, freq: 800, start: 8, end: 12 }
])
// Meeting 2: the 800 Hz voice now speaks first, as S1.
const SEG2: TranscriptSegment[] = [
  { speaker: 'S1', start: 0, end: 5, text: 'x' },
  { speaker: 'S2', start: 5, end: 10, text: 'y' }
]
const WAV2 = recording(10, [
  { channel: 1, freq: 800, start: 0, end: 5 },
  { channel: 1, freq: 1600, start: 5, end: 10 }
])

describe('wav and embeddings', () => {
  it('round-trips 16-bit PCM WAV', () => {
    const a = parseWav(WAV1)
    expect(a.sampleRate).toBe(RATE)
    expect(a.channels).toHaveLength(2)
    expect(a.channels[0]!.length).toBe(12 * RATE)
    expect(() => parseWav(Buffer.from('not a wav file at all'))).toThrow(/Not a WAV/)
  })

  it('serializes embeddings and assigns one person per label', () => {
    const v = Float32Array.from([1, 2, 3])
    expect(Array.from(fromBytes(toBytes(v)))).toEqual([1, 2, 3])
    expect(cosine(v, v)).toBeCloseTo(1)
    const a = Float32Array.from([1, 0])
    const b = Float32Array.from([0, 1])
    const out = assign(
      [{ label: 'S1', embedding: a }, { label: 'S2', embedding: Float32Array.from([0.9, 0.1]) }],
      [{ personId: 'p', embedding: a }, { personId: 'q', embedding: b }],
      0.5
    )
    expect(out).toEqual([{ label: 'S1', personId: 'p', score: expect.any(Number) }])
  })
})

describe('VoiceprintService', () => {
  it('enrolls from one meeting and identifies the same voice in another', async () => {
    const ada = store.createPerson('Ada Example')
    const m1 = meeting({ wav: WAV1, segments: SEG1 })
    store.recordNotified(m1.id, ada.id, 'email')
    const t = await svc.enroll(m1.id, 'S2', ada.id)
    expect(t.kind).toBe('voiceprint')
    expect(t.model).toBe('fake-voice@1')

    const m2 = meeting({ wav: WAV2, segments: SEG2 })
    store.recordNotified(m2.id, ada.id, 'email')
    const r = await svc.identify(m2.id)
    expect(r.matches.map((m) => [m.label, m.name])).toEqual([['S1', 'Ada Example']])
    expect(store.getTranscript(m2.id)?.speakerNames.S1).toBe('Ada Example')
    expect(store.listParticipants(m2.id).map((p) => p.personId)).toContain(ada.id)
    expect(store.listProcessing(m2.id).at(-1)).toMatchObject({ step: 'voiceprint-match', location: 'local' })
  })

  it('an opt-out while voices are being embedded writes no name, match or link', async () => {
    const ada = store.createPerson('Ada Example')
    const m1 = meeting({ wav: WAV1, segments: SEG1 })
    store.recordNotified(m1.id, ada.id, 'email')
    await svc.enroll(m1.id, 'S2', ada.id)
    const m2 = meeting({ wav: WAV2, segments: SEG2 })
    store.recordNotified(m2.id, ada.id, 'email')
    // The embedder is slow in real life: Ada withdraws while it runs.
    const real = new FakeVoiceEmbedder()
    const slow = new VoiceprintService({
      store,
      threshold: 0.9,
      embedder: {
        model: real.model,
        embed: async (samples, rate) => {
          store.recordConsent(m2.id, ada.id, 'withdrawn')
          return real.embed(samples, rate)
        }
      }
    })
    const r = await slow.identify(m2.id)
    expect(r.matches).toEqual([])
    const t = store.getTranscript(m2.id)!
    expect(t.speakerNames.S1).toBeUndefined()
    expect(t.voiceMatches?.S1).toBeUndefined()
    expect(store.listParticipants(m2.id).filter((p) => p.source === 'voiceprint')).toEqual([])
  })

  it('uses the mic channel for M1', async () => {
    const me = store.createPerson('Sam Organizer')
    const m1 = meeting({ wav: WAV1, segments: SEG1 })
    store.recordNotified(m1.id, me.id, 'in-person')
    await svc.enroll(m1.id, 'M1', me.id)
    // Same recording: M1 (400 Hz on channel 0) matches Sam, the system channel voices do not.
    const r = await svc.identify(m1.id)
    expect(r.matches.map((m) => m.label)).toEqual(['M1'])
  })

  it('does not match people who are not notified in this meeting', async () => {
    const ada = store.createPerson('Ada Example')
    const m1 = meeting({ wav: WAV1, segments: SEG1 })
    store.recordNotified(m1.id, ada.id, 'email')
    await svc.enroll(m1.id, 'S2', ada.id)
    const m2 = meeting({ wav: WAV2, segments: SEG2 })
    const bob = store.createPerson('Bob Example')
    store.recordNotified(m2.id, bob.id, 'email') // someone is notified, but not Ada
    expect((await svc.identify(m2.id)).matches).toEqual([])
  })

  it('never enrolls or matches someone who opted out', async () => {
    const ada = store.createPerson('Ada Example')
    const m1 = meeting({ wav: WAV1, segments: SEG1 })
    store.recordNotified(m1.id, ada.id, 'email')
    await svc.enroll(m1.id, 'S2', ada.id)
    store.recordConsent(m1.id, ada.id, 'withdrawn')
    // Ada was the only notified person, so nobody is eligible any more.
    await expect(svc.enroll(m1.id, 'S2', ada.id)).rejects.toBeInstanceOf(ProcessingNotAllowedError)
    const m2 = meeting({ wav: WAV2, segments: SEG2 })
    store.recordNotified(m2.id, ada.id, 'email')
    await expect(svc.identify(m2.id)).rejects.toBeInstanceOf(ProcessingNotAllowedError) // nobody eligible
  })

  it('respects the meeting switch and needs WAV audio', async () => {
    const ada = store.createPerson('Ada Example')
    const off = meeting({ voiceprints: false, wav: WAV1, segments: SEG1 })
    store.recordNotified(off.id, ada.id, 'email')
    await expect(svc.enroll(off.id, 'S2', ada.id)).rejects.toThrow(/voiceprints are off/)
    const noWav = meeting({ segments: SEG1 })
    store.recordNotified(noWav.id, ada.id, 'email')
    await expect(svc.enroll(noWav.id, 'S2', ada.id)).rejects.toThrow(/needs the meeting audio as WAV/)
  })

  it('skips speakers with too little speech', async () => {
    const ada = store.createPerson('Ada Example')
    const m1 = meeting({ wav: WAV1, segments: SEG1 })
    store.recordNotified(m1.id, ada.id, 'email')
    await expect(svc.enroll(m1.id, 'S2', ada.id).then(() => new VoiceprintService({ store, embedder: new FakeVoiceEmbedder(), minSeconds: 10 }).identify(m1.id))).resolves.toMatchObject({
      matches: [],
      skipped: ['M1', 'S1', 'S2']
    })
  })
})

describe('VoiceprintService eligibility details', () => {
  it('refuses to enroll a person who is not notified when others are', async () => {
    const ada = store.createPerson('Ada Example')
    const bob = store.createPerson('Bob Example')
    const m1 = meeting({ wav: WAV1, segments: SEG1 })
    store.recordNotified(m1.id, bob.id, 'email')
    await expect(svc.enroll(m1.id, 'S2', ada.id)).rejects.toMatchObject({ status: 403 })
  })
})

describe('readWavRange', () => {
  it('reads only the requested span of one channel', async () => {
    const { readWavRange } = await import('../src/biometrics/wav.ts')
    const p = join(dir, 'range.wav')
    writeFileSync(p, WAV1)
    const r = await readWavRange(p, 1, 8, 9)
    expect(r.sampleRate).toBe(RATE)
    expect(r.samples.length).toBe(RATE)
    const full = parseWav(WAV1).channels[1]!
    expect(r.samples[100]).toBeCloseTo(full[8 * RATE + 100]!, 4)
  })
})

describe('crafted WAV files', () => {
  it('channels=0, absurd rates and truncated headers are refused quickly, never hang', async () => {
    const { parseWav, readWavRange, wavInfo } = await import('../src/biometrics/wav.ts')
    const header = (channels: number, rate: number) => {
      const b = Buffer.alloc(60)
      b.write('RIFF', 0, 'ascii')
      b.writeUInt32LE(52, 4)
      b.write('WAVE', 8, 'ascii')
      b.write('fmt ', 12, 'ascii')
      b.writeUInt32LE(16, 16)
      b.writeUInt16LE(1, 20)
      b.writeUInt16LE(channels, 22)
      b.writeUInt32LE(rate, 24)
      b.writeUInt16LE(16, 34)
      b.write('data', 36, 'ascii')
      b.writeUInt32LE(16, 40)
      return b
    }
    const started = Date.now()
    expect(() => parseWav(header(0, 16000))).toThrow(/channel count/)
    expect(() => parseWav(header(2, 1))).toThrow(/sample rate/)
    const p = join(dir, 'evil.wav')
    writeFileSync(p, header(0, 16000))
    await expect(wavInfo(p)).rejects.toThrow(/channel count/)
    await expect(readWavRange(p, 0, 0, 1)).rejects.toThrow(/channel count/)
    const trunc = header(2, 16000).subarray(0, 30)
    expect(() => parseWav(trunc)).toThrow()
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
