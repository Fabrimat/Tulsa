import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import { Semaphore } from '../util/limits.ts'

/**
 * Speech -> speaker embedding. Runs locally on the Tulsa host: no biometric data goes to a
 * cloud service. Implementations must be deterministic for the same input.
 */
export interface VoiceEmbedder {
  /** Stored with each template; templates from another model are never compared. */
  readonly model: string
  embed(samples: Float32Array, sampleRate: number): Promise<Float32Array>
}

interface SherpaStream {
  acceptWaveform(obj: { samples: Float32Array; sampleRate: number }): void
  inputFinished(): void
}
interface SherpaExtractor {
  dim: number
  createStream(): SherpaStream
  compute(stream: SherpaStream, enableExternalBuffer?: boolean): Float32Array
}
interface SherpaModule {
  SpeakerEmbeddingExtractor: new (config: { model: string; numThreads?: number; debug?: boolean; provider?: string }) => SherpaExtractor
}

/**
 * sherpa-onnx speaker embedding (CPU, prebuilt native addon, optional dependency). The model is
 * an ONNX speaker-verification model chosen by the operator (TULSA_VOICE_MODEL), e.g. a
 * 3D-Speaker ERes2Net or WeSpeaker ResNet34 export from the sherpa-onnx releases.
 */
export class SherpaVoiceEmbedder implements VoiceEmbedder {
  readonly model: string
  readonly #extractor: SherpaExtractor

  constructor(modelPath: string, opts: { numThreads?: number } = {}) {
    let sherpa: SherpaModule
    try {
      sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as SherpaModule
    } catch {
      throw new Error('sherpa-onnx-node is not installed (pnpm install includes it as an optional dependency)')
    }
    this.#extractor = new sherpa.SpeakerEmbeddingExtractor({ model: modelPath, numThreads: opts.numThreads ?? 2, debug: false })
    this.model = `sherpa-onnx:${modelPath.split('/').pop() ?? modelPath}`
  }

  async embed(samples: Float32Array, sampleRate: number): Promise<Float32Array> {
    const stream = this.#extractor.createStream()
    stream.acceptWaveform({ samples, sampleRate })
    stream.inputFinished()
    // Copy out of the native buffer before it can be reused.
    return Float32Array.from(this.#extractor.compute(stream, false))
  }
}

/**
 * Releases the native runtime and embedding model after each embedding. The parent
 * retains the existing fetch, authorization and matching flow in VoiceprintService.
 */
export class ProcessVoiceEmbedder implements VoiceEmbedder {
  readonly model: string

  readonly #modelPath: string
  readonly #jobs = new Semaphore(1)

  constructor(modelPath: string) {
    this.#modelPath = modelPath
    this.model = `sherpa-onnx:${modelPath.split('/').pop() ?? modelPath}`
  }

  embed(samples: Float32Array, sampleRate: number): Promise<Float32Array> {
    return this.#jobs.run(() => this.#embed(samples, sampleRate))
  }

  #embed(samples: Float32Array, sampleRate: number): Promise<Float32Array> {
    const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
    const child = fork(new URL(`./voice-worker${ext}`, import.meta.url), [], {
      serialization: 'advanced',
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: process.env.PATH }
    })
    return new Promise((resolve, reject) => {
      let embedding: Float32Array | undefined
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
      child.once('error', () => {
        clearTimeout(timer)
        reject(new Error('local voice embedding process failed to start'))
      })
      child.once('exit', () => {
        clearTimeout(timer)
        if (embedding) resolve(embedding)
        else reject(new Error('local voice embedding process failed'))
      })
      child.once('message', (result: { embedding?: Float32Array }) => {
        embedding = result.embedding
        child.kill()
      })
      child.send({ modelPath: this.#modelPath, samples, sampleRate }, (error) => {
        if (error) child.kill()
      })
    })
  }
}

/**
 * Test/demo embedder: a tiny deterministic "voice" signature from signal statistics (energy,
 * zero-crossing rate and a few band energies). Good enough to tell synthetic tones apart.
 */
export class FakeVoiceEmbedder implements VoiceEmbedder {
  readonly model = 'fake-voice@1'

  async embed(samples: Float32Array, sampleRate: number): Promise<Float32Array> {
    if (samples.length === 0) return new Float32Array(4)
    let zc = 0
    let energy = 0
    for (let i = 0; i < samples.length; i++) {
      energy += samples[i]! * samples[i]!
      if (i > 0 && (samples[i - 1]! < 0) !== (samples[i]! < 0)) zc++
    }
    const zcr = (zc / samples.length) * sampleRate // ~ 2 * dominant frequency
    // Soft "frequency bins": a voice at f lights up the bin near it.
    const bins = [200, 400, 800, 1600].map((f) => Math.exp(-(((zcr / 2 - f) / (f / 2)) ** 2)))
    return Float32Array.from([...bins, Math.sqrt(energy / samples.length) * 0.01])
  }
}
