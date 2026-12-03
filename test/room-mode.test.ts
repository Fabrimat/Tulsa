// Room mode: an in-person meeting recorded with ONE microphone, everyone on one channel and told
// apart by diarization only. Synthetic audio and text only.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { buildFfmpegArgs, buildLiveFfmpegArgs } from '../plugin/src/recorder.ts'
import { toBytes } from '../src/biometrics/embedding.ts'
import { FakeVoiceEmbedder } from '../src/biometrics/voice-embedder.ts'
import { VoiceprintService } from '../src/biometrics/voiceprints.ts'
import { parseWav } from '../src/biometrics/wav.ts'
import { FakePillModel } from '../src/live/pill-model.ts'
import { FRAME_AUDIO } from '../src/live/protocol.ts'
import { LiveSessions } from '../src/live/session.ts'
import { WavWriter } from '../src/live/wav-writer.ts'
import { DeepgramStreaming, FakeStreamingStt, firstChannel, UtteranceBuilder, type LiveUtterance } from '../src/live/streaming-stt.ts'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'
import { Store } from '../src/store/store.ts'
import { parseDeepgramResponse } from '../src/stt/deepgram.ts'
import { Secret } from '../src/util/secret.ts'
import { readFileSync } from 'node:fs'

const TOKEN = 'R'.repeat(32)
const RATE = 16000

describe('room capture on the laptop', () => {
  it('records one device as mono; live keeps the 2-channel wire format with silence on channel 1', () => {
    const rec = buildFfmpegArgs('linux', { mic: 'usb-speakerphone', system: '' }, '/tmp/room.wav', 'room')
    expect(rec.filter((a) => a === '-i')).toHaveLength(1)
    expect(rec).toEqual(expect.arrayContaining(['pulse', 'usb-speakerphone', '/tmp/room.wav']))
    expect(rec[rec.indexOf('-filter_complex') + 1]).toBe('[0:a]aformat=channel_layouts=mono,aresample=16000[out]')
    const live = buildLiveFfmpegArgs('win32', { mic: 'Jabra Speak', system: '' }, 'room')
    expect(live).toEqual(expect.arrayContaining(['dshow', 'audio=Jabra Speak', 'pipe:1']))
    expect(live[live.indexOf('-filter_complex') + 1]).toContain('pan=stereo|c0=c0|c1=0*c0')
    expect(() => buildFfmpegArgs('linux', { mic: ' ', system: '' }, 'x.wav', 'room')).toThrow(/room microphone/)
    // The laptop mode is unchanged: two inputs.
    expect(buildFfmpegArgs('linux', { mic: 'default', system: 'sink.monitor' }, 'x.wav').filter((a) => a === '-i')).toHaveLength(2)
  })
})

describe('room transcription', () => {
  it('splits the one room channel by speaker, with no "M1 = organizer"', () => {
    const out: LiveUtterance[] = []
    const b = new UtteranceBuilder((u) => out.push(u), { room: true })
    const w = (spk: number, word: string, t: number) => ({ word, punctuated_word: word, start: t, end: t + 0.5, speaker: spk })
    b.results({ type: 'Results', channel_index: [0, 1], is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'good morning hi', words: [w(0, 'good', 0), w(0, 'morning', 1), w(1, 'hi', 2)] }] } })
    expect(out.map((u) => [u.speaker, u.text])).toEqual([
      ['S1', 'good morning'],
      ['S2', 'hi']
    ])
    expect(out.every((utterance) => utterance.speakerAttributed === true)).toBe(true)
    b.results({ type: 'Results', channel_index: [0, 1], is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'fallback', words: [{ word: 'fallback', start: 3, end: 4 }] }] } })
    expect(out.at(-1)?.speakerAttributed).toBeUndefined()
  })

  it('opens Deepgram live with one diarized channel in room mode', () => {
    const dg = new DeepgramStreaming({ apiKey: new Secret('k'.repeat(20)) })
    const room = new URL(dg.url('room')).searchParams
    expect(room.get('channels')).toBe('1')
    expect(room.has('multichannel')).toBe(false)
    expect(new URL(dg.url()).searchParams.get('multichannel')).toBe('true')
  })

  it('uploaded room recordings are diarized without an organizer channel', () => {
    const body = { results: { utterances: [{ channel: 0, speaker: 0, start: 0, end: 1, transcript: 'one' }, { channel: 0, speaker: 1, start: 1, end: 2, transcript: 'two' }] } }
    expect(parseDeepgramResponse(body, 'room').segments.map((s) => s.speaker)).toEqual(['S1', 'S2'])
  })

  it('takes channel 0 out of interleaved stereo', () => {
    const stereo = Buffer.alloc(8)
    stereo.writeInt16LE(100, 0)
    stereo.writeInt16LE(-5, 2)
    stereo.writeInt16LE(200, 4)
    stereo.writeInt16LE(-6, 6)
    const mono = firstChannel(stereo)
    expect([mono.readInt16LE(0), mono.readInt16LE(2)]).toEqual([100, 200])
  })
})

describe('room live session', () => {
  let dir: string
  let store: Store
  let server: Server
  let live: LiveSessions
  let url: string
  let stt: FakeStreamingStt
  const embedder = new FakeVoiceEmbedder()

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tulsa-room-'))
    store = new Store({ dataDir: dir, cipher: new TemplateCipher(randomBytes(32)) })
    // Mono after the server takes channel 0: 32000 bytes per second.
    stt = new FakeStreamingStt([{ afterBytes: 32000 * 5, speaker: 'S1', start: 0, end: 5, text: 'Someone in the room talking for a while.', speakerAttributed: true }])
    live = new LiveSessions({
      store,
      stt,
      pillModel: new FakePillModel(),
      voiceprints: new VoiceprintService({ store, embedder, threshold: 0.9 }),
      identifyEveryMs: 100,
      policyCheckMs: 100,
      ownerName: 'Sam Organizer',
      token: new Secret(TOKEN)
    })
    server = createServer()
    server.on('upgrade', (req, socket, head) => {
      if (!live.handleUpgrade(req, socket, head)) socket.destroy()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`
  })
  afterEach(async () => {
    await live.close()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function connect(meetingId: string, layout?: 'room' | 'mic-system', roomRoster?: true, type: 'hello' | 'observe' = 'hello') {
    const ws = new WebSocket(url)
    const msgs: { type: string; names?: Record<string, string>; message?: string; voices?: unknown[] }[] = []
    ws.on('message', (d) => msgs.push(JSON.parse(String(d))))
    await new Promise((r) => ws.once('open', r))
    ws.send(JSON.stringify({ type, token: TOKEN, meetingId, layout, roomRoster }))
    const closed = new Promise((r) => ws.once('close', r))
    return { ws, msgs, closed }
  }
  async function until(cond: () => boolean, ms = 3000) {
    const t0 = Date.now()
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout')
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  /** A synthetic "voice" (800 Hz tone) on channel 0, silence on channel 1: what the laptop sends in room mode. */
  function roomTone(seconds: number): Buffer {
    const b = Buffer.alloc(seconds * RATE * 4)
    for (let i = 0; i < seconds * RATE; i++) b.writeInt16LE(Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 800 * i) / RATE)), i * 4)
    return b
  }

  it('keeps a mono WAV, diarized speakers, voice names for notified people, no organizer name', async () => {
    const ada = store.createPerson('Ada Example')
    const tone = new Float32Array(5 * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 800 * i) / RATE))
    store.saveTemplate({ personId: ada.id, kind: 'voiceprint', model: embedder.model, data: toBytes(await embedder.embed(tone, RATE)) })
    const m = store.createMeeting({ title: 'In person', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    store.recordNotified(m.id, ada.id, 'in-person')
    const { ws, msgs, closed } = await connect(m.id, 'room', true)
    await until(() => msgs.some((x) => x.type === 'ready'))
    const pcm = roomTone(5)
    for (let i = 0; i < pcm.length; i += 32000) ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), pcm.subarray(i, i + 32000)]))
    await until(() => msgs.some((x) => x.type === 'room-roster' && JSON.stringify(x.voices).includes('Ada Example')))
    ws.send(JSON.stringify({ type: 'stop' }))
    await closed
    expect(stt.lastLayout).toBe('room')
    const t = store.getTranscript(m.id)!
    expect(t.layout).toBe('room')
    expect(t.speakerNames).toEqual({ S1: 'Ada Example' }) // no "M1 = Sam Organizer"
    const wav = parseWav(readFileSync(join(store.mediaDir, m.id, 'live.wav')))
    expect(wav.channels).toHaveLength(1)
    expect(wav.channels[0]!.length).toBe(5 * RATE)
  })

  it('a reconnect must keep the same audio mode', async () => {
    const m = store.createMeeting({ title: 'In person', clientTag: 'internal', settings: { cloudProcessing: false } })
    const first = await connect(m.id, 'room')
    await until(() => first.msgs.some((x) => x.type === 'ready'))
    const pcm = roomTone(5)
    for (let i = 0; i < pcm.length; i += 32000) first.ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), pcm.subarray(i, i + 32000)]))
    first.ws.send(JSON.stringify({ type: 'stop' }))
    await first.closed
    expect(first.msgs.map((message) => message.type)).toEqual(['ready', 'room-ended'])
    expect(first.msgs.at(-1)).toEqual({ type: 'room-ended' })
    expect(store.getTranscript(m.id)?.layout).toBe('room')
    const second = await connect(m.id, 'mic-system')
    await second.closed
    expect(second.msgs.some((x) => x.type === 'error' && /same audio mode/.test(x.message ?? ''))).toBe(true)
  })

  it('redacts a roster after an external withdrawal while the recording is being finalized', async () => {
    const person = store.createPerson('Ada Example')
    const tone = new Float32Array(5 * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 800 * i) / RATE))
    store.saveTemplate({ personId: person.id, kind: 'voiceprint', model: embedder.model, data: toBytes(await embedder.embed(tone, RATE)) })
    const meeting = store.createMeeting({ title: 'In person', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    store.recordNotified(meeting.id, person.id, 'in-person')
    const { ws, msgs, closed } = await connect(meeting.id, 'room', true)
    await until(() => msgs.some((message) => message.type === 'room-roster'))
    expect(msgs.find((message) => message.type === 'room-roster')?.voices).toEqual([])
    const pcm = roomTone(5)
    for (let i = 0; i < pcm.length; i += 32000) ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), pcm.subarray(i, i + 32000)]))
    const projected = () => msgs.filter((message) => message.type === 'room-roster').at(-1)?.voices
    await until(() => JSON.stringify(projected()).includes('matched'))
    expect(msgs.some((message) => JSON.stringify(message.voices) === '[{"label":"Voice 1","state":"unverified"}]')).toBe(true)
    expect(projected()).toEqual([{
      label: 'Voice 1', state: 'matched', name: 'Ada Example', latest: true, matchScore: expect.any(Number),
      turns: 1, share: 1, overlappingStarts: 0, excerpt: 'Someone in the room talking for a while.'
    }])
    ws.send(JSON.stringify({ type: 'room-rename', label: 'Voice 1', name: 'Ada (session)' }))
    await until(() => JSON.stringify(projected()).includes('Ada (session)'))
    ws.send(JSON.stringify({ type: 'room-merge', from: 'Voice 1', into: 'Voice 2' }))
    await until(() => msgs.some((message) => message.message === 'Room speaker correction is unavailable for those voices.'))

    const observer = await connect(meeting.id, undefined, undefined, 'observe')
    await until(() => observer.msgs.some((message) => message.type === 'room-roster'))
    expect(observer.msgs[0]).toMatchObject({ type: 'room-state', names: {}, onCamera: [] })
    expect(observer.msgs[1]?.voices).toEqual(projected())

    let finishWrite = () => {}
    let markWriting = () => {}
    const writing = new Promise<void>((resolve) => { markWriting = resolve })
    const write = new Promise<void>((resolve) => { finishWrite = resolve })
    const close = WavWriter.prototype.close
    const writer = vi.spyOn(WavWriter.prototype, 'close').mockImplementationOnce(async function (this: WavWriter) {
      markWriting()
      await write
      await close.call(this)
    })
    ws.send(JSON.stringify({ type: 'stop' }))
    const otherStore = new Store({ dataDir: dir })
    try {
      await writing
      otherStore.recordConsent(meeting.id, person.id, 'withdrawn')
      await until(() => JSON.stringify(projected()).includes('excluded'))
      expect(projected()).toEqual([{ label: 'Voice 1', state: 'excluded' }])
      await until(() => JSON.stringify(observer.msgs.at(-1)?.voices).includes('excluded'))
      expect(observer.msgs.at(-1)?.voices).toEqual(projected())
    } finally {
      otherStore.close()
      finishWrite()
      writer.mockRestore()
    }
    await closed
    expect(msgs.map((message) => message.type)).not.toContain('utterance')
    expect(msgs.map((message) => message.type)).not.toContain('pill')
    expect(msgs.at(-1)).toEqual({ type: 'room-ended' })
    await observer.closed
    expect(observer.msgs.map((message) => message.type)).toEqual(['room-state', 'room-roster', 'room-roster', 'room-ended'])
    expect(store.getTranscript(meeting.id)?.segments).toHaveLength(1)
  })

  it('clears live room state and closes safely when the privacy refresh cannot read SQLite', async () => {
    const meeting = store.createMeeting({ title: 'Synthetic room', clientTag: 'internal', settings: { cloudProcessing: false } })
    const recorder = await connect(meeting.id, 'room', true)
    await until(() => recorder.msgs.some((message) => message.type === 'room-roster'))
    const observer = await connect(meeting.id, undefined, undefined, 'observe')
    await until(() => observer.msgs.some((message) => message.type === 'room-roster'))
    const optedOut = vi.spyOn(store, 'biometricOptOuts').mockImplementationOnce(() => { throw new Error('Synthetic SQLite read failure') })
    try {
      await observer.closed
      await recorder.closed
      for (const client of [recorder, observer]) {
        expect(client.msgs.slice(-2)).toEqual([
          { type: 'room-roster', voices: [] },
          { type: 'error', message: 'could not verify live participant privacy' }
        ])
      }
    } finally {
      optedOut.mockRestore()
    }
  })

  it('drops a room identity when a later turn reuses its label without attribution', async () => {
    stt.script.push({ afterBytes: 32000 * 6, speaker: 'S1', start: 5, end: 6, text: 'Synthetic unattributed turn.' })
    const person = store.createPerson('Ada Example')
    const tone = new Float32Array(5 * RATE).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 800 * i) / RATE))
    store.saveTemplate({ personId: person.id, kind: 'voiceprint', model: embedder.model, data: toBytes(await embedder.embed(tone, RATE)) })
    const meeting = store.createMeeting({ title: 'Synthetic room', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: true } })
    store.recordNotified(meeting.id, person.id, 'in-person')
    const { ws, msgs, closed } = await connect(meeting.id, 'room', true)
    const roster = () => msgs.filter((message) => message.type === 'room-roster').at(-1)?.voices
    await until(() => msgs.some((message) => message.type === 'ready'))
    const pcm = roomTone(6)
    for (let i = 0; i < 5 * RATE * 4; i += 32000) {
      ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), pcm.subarray(i, i + 32000)]))
    }
    await until(() => JSON.stringify(roster()).includes('Ada Example'))
    for (let i = 5 * RATE * 4; i < pcm.length; i += 32000) {
      ws.send(Buffer.concat([Buffer.from([FRAME_AUDIO]), pcm.subarray(i, i + 32000)]))
    }
    await until(() => JSON.stringify(roster()) === '[{"label":"Voice 1","state":"unverified"}]')
    ws.send(JSON.stringify({ type: 'stop' }))
    await closed
    const transcript = store.getTranscript(meeting.id)
    expect(transcript?.segments).toHaveLength(2)
    expect(transcript?.speakerNames).toEqual({})
    expect(transcript?.voiceMatches ?? {}).toEqual({})
  })

})
