import { readFile } from 'node:fs/promises'
import { requireStep, type Authorization } from '../privacy/policy.ts'

/** One face followed through a video: when it is on camera, and one embedding for it. */
export interface FaceTrack {
  /** Per-video label, F1, F2, ... in order of first appearance. */
  track: string
  start: number
  end: number
  embedding: Float32Array
}

/**
 * Video -> face tracks. Must run without sending frames to the cloud. Embeddings it returns are
 * biometric data: callers keep only those of eligible people (as templates) and drop the rest.
 */
export interface FaceAnalyzer {
  /** Stored with templates; templates of another model are never compared. */
  readonly model: string
  analyze(auth: Authorization, input: { path: string }): Promise<FaceTrack[]>
}

/**
 * Test/demo analyzer: the "video" file actually holds JSON listing tracks and their embeddings, so tests
 * never touch real faces. `{ "tracks": [{ "track": "F1", "start": 0, "end": 5, "embedding": [..] }] }`
 */
export class FakeFaceAnalyzer implements FaceAnalyzer {
  readonly model = 'fake-face@1'
  calls = 0

  async analyze(auth: Authorization, input: { path: string }): Promise<FaceTrack[]> {
    requireStep(auth, 'face-track')
    this.calls++
    const json = JSON.parse(await readFile(input.path, 'utf8')) as {
      tracks: { track: string; start: number; end: number; embedding: number[] }[]
    }
    return json.tracks.map((t) => ({ ...t, embedding: Float32Array.from(t.embedding) }))
  }
}
