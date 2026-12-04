import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { z } from 'zod'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import type { FaceAnalyzer, FaceTrack } from './face-analyzer.ts'

const Output = z.object({
  model: z.string(),
  tracks: z.array(
    z.object({
      track: z.string().regex(/^F\d+$/),
      start: z.number().min(0),
      end: z.number().min(0),
      embedding: z.array(z.number()).min(8).max(4096)
    })
  )
})

export type Runner = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; stderr: string }>

const defaultRunner: Runner = (cmd, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const max = 32 * 1024 * 1024
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
      if (stdout.length > max) child.kill('SIGKILL')
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-4000)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })

export interface DockerFaceOptions {
  /** Image built from face-analyzer/ (TULSA_FACE_IMAGE). */
  image: string
  docker?: string
  /** Frames analyzed per second of video. */
  fps?: number
  cpus?: string
  memory?: string
  timeoutMs?: number
  runner?: Runner
}

/**
 * Runs the face analyzer container once per video, on the server: no network, read-only root
 * filesystem, all capabilities dropped, the video mounted read-only. Nothing is installed on the
 * host and the video never leaves it. Only the tracks JSON comes back.
 */
export class DockerFaceAnalyzer implements FaceAnalyzer {
  readonly model = 'opencv-zoo:yunet-2023mar+sface-2021dec'
  readonly #o: Required<Omit<DockerFaceOptions, 'runner'>> & { runner: Runner }

  constructor(opts: DockerFaceOptions) {
    this.#o = {
      docker: 'docker',
      fps: 1,
      cpus: '2',
      memory: '2g',
      timeoutMs: 60 * 60_000,
      runner: defaultRunner,
      ...opts
    }
  }

  async analyze(auth: Authorization, input: { path: string }): Promise<FaceTrack[]> {
    requireStep(auth, 'face-track')
    const video = await realpath(input.path)
    if (video.includes(',')) throw new Error('Video path must not contain commas')
    // A directory holds live still frames (frame-<ms>.jpg); a file is a video.
    const frames = (await stat(video)).isDirectory()
    const o = this.#o
    const args = [
      'run',
      '--rm',
      '--network',
      'none',
      '--read-only',
      '--tmpfs',
      '/tmp:size=64m',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '256',
      '--cpus',
      o.cpus,
      '--memory',
      o.memory,
      '--mount',
      `type=bind,source=${video},target=/in/video,readonly`,
      o.image,
      '/in/video',
      ...(frames ? ['--frames'] : ['--fps', String(o.fps)])
    ]
    const res = await o.runner(o.docker, args, o.timeoutMs)
    if (res.code !== 0) {
      // stderr carries the analyzer's own short messages, never frames or embeddings.
      throw new Error(`Face analyzer failed (exit ${res.code ?? 'killed'}): ${res.stderr.trim().split('\n').pop() ?? ''}`.trim())
    }
    const out = Output.parse(JSON.parse(res.stdout))
    if (out.model !== this.model) throw new Error(`Face analyzer image reports model ${out.model}, expected ${this.model}`)
    return out.tracks.map((t) => ({ track: t.track, start: t.start, end: t.end, embedding: Float32Array.from(t.embedding) }))
  }
}
