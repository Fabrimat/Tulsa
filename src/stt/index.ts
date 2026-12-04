import type { TulsaConfig } from '../config/config.ts'
import { DeepgramProvider } from './deepgram.ts'
import { FakeSttProvider } from './fake.ts'
import { ElevenLabsSttProvider } from './elevenlabs.ts'
import { LocalSttProvider } from './local.ts'
import { SherpaLocalEngine } from './local-engine.ts'
import { OpenAISttProvider } from './openai.ts'
import { SttError, type SttProvider } from './provider.ts'

/**
 * Creates the configured provider. A missing key does not fail startup (imports
 * and reads still work); it fails the first transcription with a clear message.
 */
export function createSttProvider(config: TulsaConfig): SttProvider {
  if (config.stt.provider === 'fake') return new FakeSttProvider()
  if (config.stt.provider === 'openai') {
    if (!config.openai.apiKey) return missing('openai', 'cloud:openai', 'OPENAI_API_KEY is not set')
    return new OpenAISttProvider({ apiKey: config.openai.apiKey, model: config.stt.openaiModel })
  }
  if (config.stt.provider === 'local') {
    const engine = createLocalEngine(config)
    if (!engine) return missing('local', 'local', 'TULSA_LOCAL_WHISPER_DIR is not set (a sherpa-onnx Whisper folder)')
    return new LocalSttProvider(engine, config.stt.local.windowSec)
  }
  if (config.stt.provider === 'elevenlabs') {
    const el = config.stt.elevenlabs
    if (!el.apiKey) return missing('elevenlabs', 'cloud:elevenlabs', 'ELEVENLABS_API_KEY is not set')
    return new ElevenLabsSttProvider({ apiKey: el.apiKey, baseUrl: el.baseUrl, zeroRetention: el.zeroRetention, model: el.model, language: config.liveLanguage })
  }
  if (!config.stt.deepgramKey) {
    return {
      name: 'deepgram',
      location: 'cloud:deepgram',
      transcribe: () => Promise.reject(new SttError('DEEPGRAM_API_KEY is not set (or use TULSA_STT_PROVIDER=fake)'))
    }
  }
  return new DeepgramProvider({ apiKey: config.stt.deepgramKey, baseUrl: config.stt.deepgramBaseUrl })
}

/** The sherpa-onnx engine, shared by files and live; undefined without a Whisper folder. */
const localEngines = new Map<string, SherpaLocalEngine>()
export function createLocalEngine(config: TulsaConfig): SherpaLocalEngine | undefined {
  const l = config.stt.local
  if (!l.whisperDir) return undefined
  const key = JSON.stringify([l.whisperDir, l.segmentation, l.embedding, l.threads, l.clusterThreshold, config.liveLanguage])
  let engine = localEngines.get(key)
  if (!engine) {
    engine = SherpaLocalEngine.fromDir(l.whisperDir, { segmentation: l.segmentation, embedding: l.embedding, language: config.liveLanguage, threads: l.threads, clusterThreshold: l.clusterThreshold })
    localEngines.set(key, engine)
  }
  return engine
}

function missing(name: string, location: SttProvider['location'], message: string): SttProvider {
  return { name, location, transcribe: () => Promise.reject(new SttError(message)) }
}

export type { SttProvider, SttInput, SttResult } from './provider.ts'
