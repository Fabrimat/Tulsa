import { SherpaVoiceEmbedder } from './voice-embedder.ts'

if (process.send) {
  process.once('disconnect', () => process.exit())
  process.once('message', (job: { modelPath: string; samples: Float32Array; sampleRate: number }) => {
    void Promise.resolve()
      .then(() => new SherpaVoiceEmbedder(job.modelPath).embed(job.samples, job.sampleRate))
      .then(
        (embedding) => process.send?.({ embedding }),
        () => process.send?.({})
      )
  })
}
