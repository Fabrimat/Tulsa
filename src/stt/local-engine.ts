import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fork, type ChildProcess } from 'node:child_process'
import type { LocalEngine } from './local.ts'
import type { LocalModelPaths } from './local-worker.ts'

/**
 * sherpa-onnx in a child process: Whisper for text, pyannote + speaker embeddings for who spoke
 * when. Started on first use; a missing model fails the first transcription, not startup.
 */
export class SherpaLocalEngine implements LocalEngine {
  readonly model: string
  readonly #paths: LocalModelPaths
  #worker: ChildProcess | null = null
  #idle?: NodeJS.Timeout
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
    clearTimeout(this.#idle)
    if (!this.#worker) {
      const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
      const child = fork(new URL(`./local-worker${ext}`, import.meta.url), [], {
        serialization: 'advanced',
        execArgv: [],
        // Native diagnostics can contain paths and other details.
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { PATH: process.env.PATH }
      })
      const failed = () => {
        if (this.#worker !== child) return
        this.#worker = null
        clearTimeout(this.#idle)
        for (const p of this.#pending.values()) p.reject(new Error('local speech-to-text process stopped'))
        this.#pending.clear()
        child.kill()
      }
      child.once('error', failed)
      child.once('exit', failed)
      child.once('disconnect', failed)
      child.on('message', (m: { id: number; error?: string }) => {
        if (this.#worker !== child) return
        const p = this.#pending.get(m.id)
        if (!p) return
        this.#pending.delete(m.id)
        if (this.#pending.size === 0) {
          child.unref()
          child.channel?.unref()
          this.#idle = setTimeout(() => {
            this.#worker = null
            child.kill()
          }, 15000).unref()
        }
        if (m.error) p.reject(new Error(`local speech-to-text failed: ${m.error}`))
        else p.resolve(m)
      })
      this.#worker = child
      child.send(this.#paths, (error) => { if (error) failed() })
    }
    const child = this.#worker
    const id = ++this.#next
    child.ref()
    child.channel?.ref()
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      child.send({ id, op, samples }, (error) => {
        if (error && this.#pending.delete(id)) reject(new Error('could not send audio to local speech-to-text process'))
      })
    })
  }

  async diarize(samples: Float32Array): Promise<{ start: number; end: number; speaker: number }[] | null> {
    return (await this.#call<{ turns: { start: number; end: number; speaker: number }[] | null }>('diarize', samples)).turns
  }

  async recognize(samples: Float32Array): Promise<string> {
    return (await this.#call<{ text: string }>('recognize', samples)).text
  }

  async close(): Promise<void> {
    clearTimeout(this.#idle)
    const child = this.#worker
    if (!child) return
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
      child.kill()
    })
  }
}
