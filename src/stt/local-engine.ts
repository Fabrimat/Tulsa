import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { LocalEngine } from './local.ts'
import type { LocalModelPaths } from './local-worker.ts'

/**
 * sherpa-onnx in a worker thread: Whisper for text, pyannote + speaker embeddings for who spoke
 * when. Started on first use; a missing model fails the first transcription, not startup.
 */
export class SherpaLocalEngine implements LocalEngine {
  readonly model: string
  readonly #paths: LocalModelPaths
  #worker: Worker | null = null
  #broken: string | null = null
  #next = 0
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  constructor(paths: LocalModelPaths) {
    this.#paths = paths
    this.model = `sherpa-whisper:${paths.whisperEncoder.split('/').slice(-2, -1)[0] ?? 'whisper'}${paths.segmentation ? '+diarization' : ''}`
  }

  /**
   * Model paths from a sherpa-onnx Whisper folder (e.g. sherpa-onnx-whisper-small), with
   * `<name>-encoder.int8.onnx`, `<name>-decoder.int8.onnx` and `<name>-tokens.txt`.
   */
  static fromDir(whisperDir: string, opts: { segmentation?: string; embedding?: string; language?: string; threads?: number; clusterThreshold?: number }): SherpaLocalEngine {
    const name = whisperDir.replace(/\/+$/, '').split('/').pop()?.replace(/^sherpa-onnx-whisper-/, '') ?? ''
    const pick = (suffix: string) => {
      const int8 = join(whisperDir, `${name}-${suffix}.int8.onnx`)
      return existsSync(int8) ? int8 : join(whisperDir, `${name}-${suffix}.onnx`)
    }
    return new SherpaLocalEngine({
      whisperEncoder: pick('encoder'),
      whisperDecoder: pick('decoder'),
      whisperTokens: join(whisperDir, `${name}-tokens.txt`),
      segmentation: opts.segmentation,
      embedding: opts.embedding,
      language: opts.language && opts.language !== 'multi' ? opts.language : undefined,
      threads: opts.threads ?? 4,
      clusterThreshold: opts.clusterThreshold
    })
  }

  #call<T>(op: 'diarize' | 'recognize', samples: Float32Array): Promise<T> {
    if (this.#broken) return Promise.reject(new Error(this.#broken))
    if (!this.#worker) {
      const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
      const w = new Worker(new URL(`./local-worker${ext}`, import.meta.url), { workerData: this.#paths })
      w.on('message', (m: { id: number; error?: string } & Record<string, unknown>) => {
        const p = this.#pending.get(m.id)
        this.#pending.delete(m.id)
        // Idle workers never keep the process alive; busy ones do.
        if (this.#pending.size === 0) this.#worker?.unref()
        if (!p) return
        if (m.error) p.reject(new Error(`local speech-to-text failed: ${m.error}`))
        else p.resolve(m)
      })
      w.on('error', (err) => {
        // sherpa-onnx's native addon loads once per process: a second worker can't load it again,
        // so a crashed engine stays down until Tulsa restarts, and says so.
        this.#broken = `local speech-to-text stopped (${err.name}); restart Tulsa to use it again`
        for (const p of this.#pending.values()) p.reject(new Error(this.#broken))
        this.#pending.clear()
        this.#worker = null
      })
      w.unref()
      this.#worker = w
    }
    const id = ++this.#next
    this.#worker.ref()
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.#worker?.postMessage({ id, op, samples })
    })
  }

  async diarize(samples: Float32Array): Promise<{ start: number; end: number; speaker: number }[] | null> {
    return (await this.#call<{ turns: { start: number; end: number; speaker: number }[] | null }>('diarize', samples)).turns
  }

  async recognize(samples: Float32Array): Promise<string> {
    return (await this.#call<{ text: string }>('recognize', samples)).text
  }

  async close(): Promise<void> {
    await this.#worker?.terminate()
    this.#worker = null
  }
}
