import { loadConfig, type TulsaConfig } from './config/config.ts'
import { IngestService } from './ingest/service.ts'
import { FakeVoiceEmbedder, SherpaVoiceEmbedder, type VoiceEmbedder } from './biometrics/voice-embedder.ts'
import { VoiceprintService } from './biometrics/voiceprints.ts'
import { FaceService } from './biometrics/faces.ts'
import { FakeFaceAnalyzer, type FaceAnalyzer } from './biometrics/face-analyzer.ts'
import { DockerFaceAnalyzer } from './biometrics/docker-face-analyzer.ts'
import { TemplateCipher } from './privacy/template-cipher.ts'
import { createLlmProvider, createScreenDescriber, modelFor } from './report/index.ts'
import type { LlmProvider } from './report/llm.ts'
import { AskService } from './report/ask.ts'
import { ReportService } from './report/service.ts'
import { DEFAULT_MODEL } from './report/anthropic.ts'
import { ClaudePillModel } from './live/claude-pill-model.ts'
import { FakePillModel, type PillModel } from './live/pill-model.ts'
import { OpenAIPillModel } from './live/openai-pill-model.ts'
import { OpenAIClient } from './llm/openai.ts'
import { DeepgramStreaming, FakeStreamingStt, type StreamingStt } from './live/streaming-stt.ts'
import { OpenAIStreaming } from './live/openai-streaming.ts'
import { ElevenLabsStreaming } from './live/elevenlabs-streaming.ts'
import { LocalStreaming } from './live/local-streaming.ts'
import { type ScreenDescriber } from './live/screen-describer.ts'
import { Store } from './store/store.ts'
import { createSttProvider, createLocalEngine } from './stt/index.ts'
import type { SttProvider } from './stt/provider.ts'
import { DiskQuota, limitFaceAnalyzer, limitStt, Semaphore } from './util/limits.ts'

export interface App {
  config: TulsaConfig
  store: Store
  stt: SttProvider
  llm: LlmProvider
  ingest: IngestService
  report: ReportService
  ask: AskService
  quota: DiskQuota
  /** Present when a template key and a voice model are configured. */
  voiceprints?: VoiceprintService
  /** Present when a template key and a face analyzer are configured. */
  faces?: FaceService
  /** Mode B: streaming STT and pill model (fakes when providers are fake or keys are missing). */
  live: { stt: StreamingStt; pillModel: PillModel; screen: ScreenDescriber }
  close(): void
}

/**
 * Wires the service from config. Providers are created lazily where keys may be
 * missing. The server never proposes action items to Orca itself (bot items can
 * only be written from a bot's chat), so the report service has no sink here.
 */
export function createApp(
  config: TulsaConfig = loadConfig(),
  overrides: { stt?: SttProvider; llm?: LlmProvider; store?: Store; voiceEmbedder?: VoiceEmbedder; faceAnalyzer?: FaceAnalyzer } = {}
): App {
  const cipher = config.templateKey ? TemplateCipher.fromBase64(config.templateKey.reveal()) : undefined
  const store = overrides.store ?? new Store({ dataDir: config.dataDir, cipher })
  // Limits are off by default (0): the wrappers then return the provider unchanged.
  const stt = limitStt(overrides.stt ?? createSttProvider(config), new Semaphore(config.limits.sttJobs))
  const llm = overrides.llm ?? createLlmProvider(config)
  const quota = new DiskQuota({ mediaDir: store.mediaDir, meetingBytes: config.limits.meetingMediaBytes, totalBytes: config.limits.totalMediaBytes })
  const ingest = new IngestService({ store, stt, ownerName: config.ownerName, maxUploadBytes: config.limits.maxUploadBytes, quota })
  const report = new ReportService({ store, llm, memoryRoot: config.memoryRoot })
  // Questions may use another provider than reports (TULSA_ASK_PROVIDER); same instance when equal.
  const askLlm = overrides.llm ?? (config.functions.ask.provider === config.functions.report.provider && modelFor(config, 'ask') === modelFor(config, 'report') ? llm : createLlmProvider(config, 'ask'))
  const ask = new AskService({ store, llm: askLlm })
  const embedder =
    overrides.voiceEmbedder ??
    (config.voice.model === 'fake' ? new FakeVoiceEmbedder() : config.voice.model ? lazySherpa(config.voice.model) : undefined)
  const voiceprints =
    cipher && embedder ? new VoiceprintService({ store, embedder, threshold: config.voice.threshold }) : undefined
  const analyzer =
    overrides.faceAnalyzer ??
    (config.face.analyzer === 'fake'
      ? new FakeFaceAnalyzer()
      : config.face.analyzer === 'docker'
        ? new DockerFaceAnalyzer({ image: config.face.image, fps: config.face.fps })
        : undefined)
  const faces =
    cipher && analyzer ? new FaceService({ store, analyzer: limitFaceAnalyzer(analyzer, new Semaphore(config.limits.faceJobs)), threshold: config.face.threshold }) : undefined
  const live = {
    stt: createLiveStt(config) ?? (config.stt.liveProvider === 'deepgram' && config.stt.deepgramKey
        ? new DeepgramStreaming({
            apiKey: config.stt.deepgramKey,
            language: config.liveLanguage,
            // Same region as file transcription: https://api.eu.deepgram.com -> wss://api.eu.deepgram.com
            baseUrl: config.stt.deepgramBaseUrl.replace(/^http/, 'ws')
          })
        : new FakeStreamingStt()),
    pillModel: createPillModel(config),
    screen: createScreenDescriber(config)
  }
  return { config, store, stt, llm, ingest, report, ask, voiceprints, faces, live, quota, close: () => store.close() }
}

/** Live speech-to-text on OpenAI when chosen; undefined leaves the Deepgram/fake choice. */
function createLiveStt(config: TulsaConfig): StreamingStt | undefined {
  if (config.stt.liveProvider === 'local') {
    const engine = createLocalEngine(config)
    return engine ? new LocalStreaming(engine) : undefined
  }
  const el = config.stt.elevenlabs
  if (config.stt.liveProvider === 'elevenlabs' && el.apiKey) {
    return new ElevenLabsStreaming({ apiKey: el.apiKey, baseUrl: el.baseUrl, zeroRetention: el.zeroRetention, model: el.liveModel, language: config.liveLanguage })
  }
  if (config.stt.liveProvider !== 'openai' || !config.openai.apiKey) return undefined
  return new OpenAIStreaming({ apiKey: config.openai.apiKey, model: config.stt.openaiLiveModel, language: config.liveLanguage })
}

/** Loads the native model only on first use, so startup never fails on it. */
function lazySherpa(modelPath: string): VoiceEmbedder {
  let real: SherpaVoiceEmbedder | undefined
  return {
    get model() {
      return `sherpa-onnx:${modelPath.split('/').pop() ?? modelPath}`
    },
    embed(samples, rate) {
      real ??= new SherpaVoiceEmbedder(modelPath)
      return real.embed(samples, rate)
    }
  }
}

/**
 * Live pill model. "auto": OpenAI (GPT-6 Luna, the user's choice) when its key is set, else
 * Claude when its key is set, else the fake. The report model is chosen separately.
 */
export function createPillModel(config: TulsaConfig): PillModel {
  const p = config.pills.provider
  const openai = config.openai.apiKey
  if ((p === 'openai' || p === 'auto') && openai) {
    return new OpenAIPillModel({ client: new OpenAIClient({ apiKey: openai }), model: config.pills.model ?? config.openai.model, effort: 'none' })
  }
  if ((p === 'anthropic' || p === 'auto') && config.llm.anthropicKey) {
    return new ClaudePillModel({ apiKey: config.llm.anthropicKey, model: config.pills.model ?? config.llm.model ?? DEFAULT_MODEL, effort: config.pills.effort })
  }
  return new FakePillModel()
}
