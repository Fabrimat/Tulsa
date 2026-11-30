import { createRequire } from 'node:module'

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
