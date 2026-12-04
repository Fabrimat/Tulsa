import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Id, Meeting, Transcript } from '../domain/types.ts'
import { authorize, ProcessingNotAllowedError, type Authorization } from '../privacy/policy.ts'
import type { Store } from '../store/store.ts'
import { MIC_LABEL } from '../stt/provider.ts'
import { log } from '../util/log.ts'
import { assign, fromBytes, toBytes, type Assignment } from './embedding.ts'
import type { VoiceEmbedder } from './voice-embedder.ts'
import { readWavRange, wavInfo } from './wav.ts'

export class VoiceprintError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'VoiceprintError'
    this.status = status
  }
}

export interface VoiceprintOptions {
  store: Store
  embedder: VoiceEmbedder
  /** Cosine similarity needed to call it a match. Default 0.6. */
  threshold?: number
  /** Least speech per speaker label to try, in seconds. Default 3. */
  minSeconds?: number
  /** Most speech used per label, in seconds. Default 30. */
  maxSeconds?: number
}

export interface IdentifyResult {
  /** Labels that now carry a person's name. */
  matches: (Assignment & { name: string })[]
  /** Labels with too little speech to try. */
  skipped: string[]
}

/**
 * Speaker identification by voice, for Mode A (recorded audio) and, later, Mode B (live spans).
 * Every call goes through `authorize('voiceprint-match')`: the meeting switch must be on, and only
 * people recorded as notified who did not opt out can be enrolled or matched. Runs locally.
 */
export class VoiceprintService {
  readonly #o: Required<Omit<VoiceprintOptions, 'store' | 'embedder'>> & Pick<VoiceprintOptions, 'store' | 'embedder'>

  constructor(opts: VoiceprintOptions) {
    this.#o = { threshold: 0.6, minSeconds: 3, maxSeconds: 30, ...opts }
  }

  #authorize(meeting: Meeting): Authorization {
    const { store } = this.#o
    return authorize({
      meeting,
      step: 'voiceprint-match',
      location: 'local',
      notices: store.listNotices(meeting.id),
      optedOut: store.biometricOptOuts()
    })
  }

  #authorizeEnrollment(meeting: Meeting, personId: Id): void {
    if (!this.#authorize(meeting).eligiblePersonIds.includes(personId)) {
      throw new VoiceprintError('This person is not eligible: record that they were notified, and they must not have opted out', 403)
    }
  }

  #meeting(meetingId: Id): Meeting {
    const meeting = this.#o.store.getMeeting(meetingId)
    if (!meeting) throw new VoiceprintError(`Meeting ${meetingId} not found`, 404)
    return meeting
  }

  #load(meetingId: Id): { meeting: Meeting; transcript: Transcript } {
    const meeting = this.#meeting(meetingId)
    const transcript = this.#o.store.getTranscript(meetingId)
    if (!transcript) throw new VoiceprintError('The meeting has no transcript yet', 409)
    return { meeting, transcript }
  }

  /** The meeting's WAV and its format; samples are read per segment, never the whole file. */
  async #audio(meetingId: Id, transcript?: Transcript): Promise<{ path: string; channels: number; sampleRate: number }> {
    const dir = join(this.#o.store.mediaDir, meetingId)
    const files = await readdir(dir).catch(() => [] as string[])
    // The transcript names its own audio; older transcripts fall back to the first WAV.
    const own = transcript?.audioFile && files.includes(transcript.audioFile) ? transcript.audioFile : undefined
    const wav = own ?? files.find((f) => f.toLowerCase().endsWith('.wav'))
    if (!wav) {
      throw new VoiceprintError('Voice identification needs the meeting audio as WAV (the laptop recorder writes it)', 409)
    }
    const path = join(dir, wav)
    return { path, ...(await wavInfo(path)) }
  }

  /** The label's speech, from the right channel, capped at maxSeconds. */
  async #speech(audio: { path: string; channels: number; sampleRate: number }, transcript: Transcript, label: string): Promise<Float32Array> {
    const twoChannel =
      audio.channels >= 2 &&
      (transcript.layout === 'mic-system' || (transcript.layout === undefined && transcript.segments.some((s) => s.speaker === MIC_LABEL)))
    const channel = twoChannel && label !== MIC_LABEL ? 1 : 0
    const rate = audio.sampleRate
    const max = Math.floor(this.#o.maxSeconds * rate)
    const parts: Float32Array[] = []
    let total = 0
    for (const s of transcript.segments) {
      if (s.speaker !== label || total >= max) continue
      const want = Math.min(s.end - s.start, (max - total) / rate)
      if (want <= 0) continue
      const r = await readWavRange(audio.path, channel, s.start, s.start + want)
      if (r.samples.length > 0) {
        parts.push(r.samples)
        total += r.samples.length
      }
    }
    const out = new Float32Array(total)
    let at = 0
    for (const p of parts) {
      out.set(p, at)
      at += p.length
    }
    return out
  }

  /**
   * Creates a voice template for `personId` from what speaker `label` said in this meeting.
   * A human action (the user says "S2 is Ada"); never triggered by meeting content.
   */
  async enroll(meetingId: Id, label: string, personId: Id) {
    const { store, embedder } = this.#o
    const { meeting, transcript } = this.#load(meetingId)
    this.#authorizeEnrollment(meeting, personId)
    if (!transcript.segments.some((s) => s.speaker === label)) throw new VoiceprintError(`Unknown speaker label "${label}"`)
    const audio = await this.#audio(meetingId, transcript)
    const speech = await this.#speech(audio, transcript, label)
    if (speech.length < this.#o.minSeconds * audio.sampleRate) {
      throw new VoiceprintError(`Speaker ${label} says too little (needs ${this.#o.minSeconds}s)`)
    }
    const embedding = await embedder.embed(speech, audio.sampleRate)
    const info = store.withWriteTransaction(() => {
      this.#authorizeEnrollment(this.#meeting(meetingId), personId)
      const template = store.saveTemplate({ personId, kind: 'voiceprint', model: embedder.model, data: toBytes(embedding), sourceMeetingId: meetingId })
      store.recordProcessing({ meetingId, step: 'voiceprint-match', location: 'local', detail: `enrolled 1 voiceprint (${embedder.model})` })
      return template
    })
    log('info', 'voiceprint.enrolled', { meetingId, templateId: info.id })
    return info
  }

  /** Matches every speaker label against eligible people's templates and names the matches. */
  /**
   * Live variant (Mode B): matches the given labels against eligible people's templates using
   * audio read so far, without saving anything. The caller decides what to do with the names.
   * Ledger: the caller records one row per session.
   */
  async matchLive(
    meeting: Meeting,
    segments: Transcript['segments'],
    wavPath: string,
    labels: string[],
    layout: 'mic-system' | 'room' = 'mic-system'
  ): Promise<{ matches: (Assignment & { name: string })[]; tried: string[] }> {
    const { store, embedder } = this.#o
    const auth = this.#authorize(meeting)
    const candidates = auth.eligiblePersonIds.flatMap((personId) =>
      store
        .listTemplates(personId)
        .filter((t) => t.kind === 'voiceprint' && t.model === embedder.model)
        .map((t) => ({ personId, embedding: fromBytes(store.loadTemplateData(t.id)) }))
    )
    if (candidates.length === 0 || labels.length === 0) return { matches: [], tried: [] }
    const embedded: { label: string; embedding: Float32Array }[] = []
    for (const label of labels) {
      // Only the label's own speech is read from disk (up to maxSeconds), never the whole WAV.
      const parts: Float32Array[] = []
      let rate = 16000
      let total = 0
      for (const s of segments) {
        if (s.speaker !== label || total >= this.#o.maxSeconds) continue
        const end = Math.min(s.end, s.start + (this.#o.maxSeconds - total))
        // Room: one channel for everyone. Laptop: the mic (M1) on 0, everyone else on 1.
        const r = await readWavRange(wavPath, layout === 'room' || label === MIC_LABEL ? 0 : 1, s.start, end)
        rate = r.sampleRate
        parts.push(r.samples)
        total += r.samples.length / r.sampleRate
      }
      if (total < this.#o.minSeconds) continue
      const speech = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
      let at = 0
      for (const p of parts) {
        speech.set(p, at)
        at += p.length
      }
      embedded.push({ label, embedding: await embedder.embed(speech, rate) })
    }
    return {
      matches: assign(embedded, candidates, this.#o.threshold).map((a) => ({ ...a, name: store.getPerson(a.personId)?.displayName ?? a.personId })),
      tried: embedded.map((e) => e.label)
    }
  }

  async identify(meetingId: Id): Promise<IdentifyResult> {
    const { store, embedder } = this.#o
    const { meeting, transcript } = this.#load(meetingId)
    const auth = this.#authorize(meeting)
    const candidates = auth.eligiblePersonIds.flatMap((personId) =>
      store
        .listTemplates(personId)
        .filter((t) => t.kind === 'voiceprint' && t.model === embedder.model)
        .map((t) => ({ personId, embedding: fromBytes(store.loadTemplateData(t.id)) }))
    )
    const labels = [...new Set(transcript.segments.map((s) => s.speaker))]
    if (candidates.length === 0) return { matches: [], skipped: labels }

    const audio = await this.#audio(meetingId, transcript)
    const embedded: { label: string; embedding: Float32Array }[] = []
    const skipped: string[] = []
    for (const label of labels) {
      const speech = await this.#speech(audio, transcript, label)
      if (speech.length < this.#o.minSeconds * audio.sampleRate) skipped.push(label)
      else embedded.push({ label, embedding: await embedder.embed(speech, audio.sampleRate) })
    }
    const assignments = assign(embedded, candidates, this.#o.threshold)
    const matches = store.withWriteTransaction(() => {
      let currentAuth: Authorization | null
      try {
        currentAuth = this.#authorize(this.#meeting(meetingId))
      } catch (err) {
        if (!(err instanceof ProcessingNotAllowedError)) throw err
        currentAuth = null
      }
      const eligible = new Set(currentAuth?.eligiblePersonIds)
      const matches = assignments.filter((a) => eligible.has(a.personId)).map((a) => ({
        ...a, name: store.getPerson(a.personId)?.displayName ?? a.personId
      }))
      if (matches.length > 0) {
        const current = store.getTranscript(meetingId)
        if (!current) throw new VoiceprintError('The meeting has no transcript yet', 409)
        const speakerNames = { ...current.speakerNames }
        const voiceMatches = { ...(current.voiceMatches ?? {}) }
        for (const m of matches) {
          speakerNames[m.label] = m.name
          voiceMatches[m.label] = m.personId
        }
        store.saveTranscript({ ...current, speakerNames, voiceMatches })
        const linked = new Set(store.listParticipants(meetingId).map((p) => p.personId).filter(Boolean))
        for (const m of matches) {
          if (!linked.has(m.personId)) store.addParticipant({ meetingId, personId: m.personId, name: m.name, source: 'voiceprint' })
        }
      }
      store.recordProcessing({
        meetingId,
        step: 'voiceprint-match',
        location: 'local',
        detail: `${matches.length}/${labels.length} speakers identified (${embedder.model})`
      })
      return matches
    })
    log('info', 'voiceprint.identified', { meetingId, matched: matches.length, labels: labels.length })
    return { matches, skipped }
  }
}
