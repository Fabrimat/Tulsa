// Worker thread for local speech-to-text: sherpa-onnx's diarization runs synchronously and can
// take minutes, so it never runs on the service's main thread.
import { createRequire } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'

export interface LocalModelPaths {
  whisperEncoder: string
  whisperDecoder: string
  whisperTokens: string
  /** Optional: pyannote segmentation model and speaker-embedding model, for diarization. */
  segmentation?: string
  embedding?: string
  language?: string
  threads: number
  /** Clustering threshold for diarization (higher: fewer speakers). */
  clusterThreshold?: number
}

interface Sherpa {
  OfflineRecognizer: new (c: unknown) => {
    createStream(): { acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void; setOption(key: string, value: string): void }
    decodeAsync(s: unknown): Promise<void>
    getResult(s: unknown): { text?: string }
  }
  OfflineSpeakerDiarization: new (c: unknown) => { process(s: Float32Array): { start: number; end: number; speaker: number }[] }
}

function start(paths: LocalModelPaths): void {
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as Sherpa
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      whisper: { encoder: paths.whisperEncoder, decoder: paths.whisperDecoder, language: paths.language ?? '', task: 'transcribe', tailPaddings: -1 },
      tokens: paths.whisperTokens,
      numThreads: paths.threads,
      provider: 'cpu',
      debug: 0
    }
  })
  const diarizer =
    paths.segmentation && paths.embedding
      ? new sherpa.OfflineSpeakerDiarization({
          segmentation: { pyannote: { model: paths.segmentation }, numThreads: paths.threads },
          embedding: { model: paths.embedding, numThreads: paths.threads },
          clustering: { numClusters: -1, threshold: paths.clusterThreshold ?? 0.5 },
          minDurationOn: 0.3,
          minDurationOff: 0.5
        })
      : null

  parentPort?.on('message', (msg: { id: number; op: 'diarize' | 'recognize'; samples: Float32Array }) => {
    void (async () => {
      try {
        if (msg.op === 'diarize') {
          parentPort?.postMessage({ id: msg.id, turns: diarizer ? diarizer.process(msg.samples) : null })
        } else {
          const stream = recognizer.createStream()
          // Fast talkers exceed Whisper's default budget of 6 tokens per second and get cut off.
          stream.setOption('max_tokens_per_second', '15')
          stream.acceptWaveform({ sampleRate: 16000, samples: msg.samples })
          await recognizer.decodeAsync(stream)
          parentPort?.postMessage({ id: msg.id, text: recognizer.getResult(stream).text ?? '' })
        }
      } catch (err) {
        parentPort?.postMessage({ id: msg.id, error: (err as Error).name })
      }
    })()
  })
}

// Only as a worker thread with model paths; importing this file elsewhere does nothing.
if (parentPort && workerData) start(workerData as LocalModelPaths)
