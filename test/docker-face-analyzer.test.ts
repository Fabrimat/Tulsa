import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { DockerFaceAnalyzer, type Runner } from '../src/biometrics/docker-face-analyzer.ts'
import { authorize } from '../src/privacy/policy.ts'
import { memoryStore } from './helpers.ts'

const dir = mkdtempSync(join(tmpdir(), 'tulsa-dfa-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const video = join(dir, 'call.mp4')
writeFileSync(video, 'not really a video')

function faceAuth() {
  const s = memoryStore()
  const m = s.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false, faceTracking: true } })
  const p = s.createPerson('Ada Example')
  s.recordNotified(m.id, p.id, 'email')
  return authorize({ meeting: m, step: 'face-track', location: 'local', notices: s.listNotices(m.id), optedOut: [] })
}

const MODEL = 'opencv-zoo:yunet-2023mar+sface-2021dec'
const emb = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0))

describe('DockerFaceAnalyzer', () => {
  it('runs the container locked down and parses the tracks', async () => {
    let seen: { cmd: string; args: string[] } | undefined
    const runner: Runner = async (cmd, args) => {
      seen = { cmd, args }
      return { code: 0, stderr: '', stdout: JSON.stringify({ model: MODEL, tracks: [{ track: 'F1', start: 1, end: 9, embedding: emb, frames: 8 }] }) }
    }
    const a = new DockerFaceAnalyzer({ image: 'tulsa-face-analyzer:test', runner })
    const tracks = await a.analyze(faceAuth(), { path: video })
    expect(tracks).toHaveLength(1)
    expect(tracks[0]!.embedding).toBeInstanceOf(Float32Array)
    expect(seen?.cmd).toBe('docker')
    const args = seen!.args
    for (const flag of ['--rm', '--read-only']) expect(args).toContain(flag)
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual(['--network', 'none'])
    expect(args.slice(args.indexOf('--cap-drop'), args.indexOf('--cap-drop') + 2)).toEqual(['--cap-drop', 'ALL'])
    expect(args).toContain(`type=bind,source=${video},target=/in/video,readonly`)
    expect(args.indexOf('tulsa-face-analyzer:test')).toBeLessThan(args.indexOf('/in/video'))
  })

  it('surfaces failures and refuses unexpected output', async () => {
    const fail: Runner = async () => ({ code: 2, stdout: '', stderr: 'face-analyzer: cannot open video' })
    await expect(new DockerFaceAnalyzer({ image: 'i', runner: fail }).analyze(faceAuth(), { path: video })).rejects.toThrow(/exit 2\): face-analyzer: cannot open video/)
    const other: Runner = async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ model: 'something-else', tracks: [] }) })
    await expect(new DockerFaceAnalyzer({ image: 'i', runner: other }).analyze(faceAuth(), { path: video })).rejects.toThrow(/expected/)
    const garbage: Runner = async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ model: MODEL, tracks: [{ track: '../x', start: 0, end: 1, embedding: emb }] }) })
    await expect(new DockerFaceAnalyzer({ image: 'i', runner: garbage }).analyze(faceAuth(), { path: video })).rejects.toThrow()
  })

  it('refuses an authorization for another step', async () => {
    const s = memoryStore()
    const m = s.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false } })
    const wrong = authorize({ meeting: m, step: 'import', location: 'local' })
    await expect(new DockerFaceAnalyzer({ image: 'i', runner: async () => ({ code: 0, stdout: '', stderr: '' }) }).analyze(wrong, { path: video })).rejects.toThrow(/Authorization is for/)
  })
})

// Opt-in: runs the real image (build it first: docker build -t tulsa-face-analyzer:dev face-analyzer).
const image = process.env.TULSA_FACE_IMAGE_TEST
describe.skipIf(!image)('DockerFaceAnalyzer with the real image', () => {
  it('analyzes a synthetic no-face video to zero tracks, offline', async () => {
    const out = join(dir, 'synthetic.mp4')
    execFileSync('docker', [
      'run', '--rm', '--network', 'none', '--mount', `type=bind,source=${dir},target=/out`, '--user', `${process.getuid?.() ?? 0}`,
      '--entrypoint', 'python', image!, '-c',
      "import cv2,numpy as np\nw=cv2.VideoWriter('/out/synthetic.mp4',cv2.VideoWriter_fourcc(*'mp4v'),10,(320,240))\nfor i in range(30):\n  f=np.full((240,320,3),i*7%255,np.uint8);w.write(f)\nw.release()"
    ])
    const tracks = await new DockerFaceAnalyzer({ image: image!, fps: 5 }).analyze(faceAuth(), { path: out })
    expect(tracks).toEqual([])
  }, 120_000)
})
