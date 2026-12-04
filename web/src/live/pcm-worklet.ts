// AudioWorklet module: mixes the input to mono and posts ~43 ms batches to the main thread, where
// capture.ts resamples to 16 kHz. Built to the flat file pcm-worklet.js and loaded from a real
// same-origin URL (CSP worker-src 'self'), never from a blob.
import { PCM_WORKLET_NAME } from './pcm.ts'

declare class AudioWorkletProcessor {
  readonly port: MessagePort
  constructor()
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void

const BATCH = 2048

class TulsaPcmProcessor extends AudioWorkletProcessor {
  #batch = new Float32Array(BATCH)
  #filled = 0

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0]
    const first = channels?.[0]
    if (!channels || !first) return true
    for (let i = 0; i < first.length; i++) {
      let sum = 0
      for (const channel of channels) sum += channel[i] ?? 0
      this.#batch[this.#filled++] = sum / channels.length
      if (this.#filled === BATCH) this.#flush()
    }
    return true
  }

  #flush(): void {
    let energy = 0
    for (let i = 0; i < BATCH; i++) energy += (this.#batch[i] ?? 0) ** 2
    const samples = this.#batch
    this.#batch = new Float32Array(BATCH)
    this.#filled = 0
    this.port.postMessage({ samples, rms: Math.sqrt(energy / BATCH) }, [samples.buffer])
  }
}

registerProcessor(PCM_WORKLET_NAME, TulsaPcmProcessor)
