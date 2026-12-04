// Measures local speech-to-text on this machine: real-time factor (processing time / audio
// time) for Whisper with and without diarization. Public-domain or synthetic audio only.
//   node scripts/local-stt-bench.ts <whisper-dir> <file.wav> [segmentation.onnx embedding.onnx] [--threads N] [--layout room|mixed]
import { performance } from 'node:perf_hooks'
import { wavInfo } from '../src/biometrics/wav.ts'
import { authorize } from '../src/privacy/policy.ts'
import { LocalSttProvider } from '../src/stt/local.ts'
import { SherpaLocalEngine } from '../src/stt/local-engine.ts'

const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}
const threads = Number(flag('--threads') ?? 4)
const layout = (flag('--layout') ?? 'room') as 'room' | 'mixed'
const language = flag('--language')
const outFile = flag('--out')
const thr = flag('--threshold')
const clusterThreshold = thr ? Number(thr) : undefined
const [whisperDir, wav, segmentation, embedding] = args
if (!whisperDir || !wav) throw new Error('usage: node scripts/local-stt-bench.ts <whisper-dir> <file.wav> [segmentation embedding] [--threads N]')
const engine = SherpaLocalEngine.fromDir(whisperDir, { segmentation, embedding, threads, language, clusterThreshold })
const meeting = { id: 'bench', title: 'bench', clientTag: 'internal', occurredAt: '', createdAt: '', status: 'created' as const, settings: { cloudProcessing: false, voiceprints: false, faceTracking: false, screenCapture: false } }
const auth = authorize({ meeting, step: 'stt', location: 'local' })
const audioSec = (await wavInfo(wav)).durationSec
const t0 = performance.now()
const r = await new LocalSttProvider(engine).transcribe(auth, { path: wav, mimeType: 'audio/wav', layout })
const sec = (performance.now() - t0) / 1000
await engine.close()
const speakers = new Set(r.segments.map((s) => s.speaker))
console.log(JSON.stringify({ model: engine.model, threads, audioSec: Math.round(audioSec), processingSec: Math.round(sec * 10) / 10, rtf: Math.round((sec / audioSec) * 1000) / 1000, segments: r.segments.length, speakers: [...speakers] }))
if (outFile) (await import('node:fs')).writeFileSync(outFile, JSON.stringify(r.segments, null, 1))
for (const s of r.segments.slice(0, 6)) console.log(`  [${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.speaker}: ${s.text.slice(0, 90)}`)
