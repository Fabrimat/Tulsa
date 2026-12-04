// Browser microphone capture: getUserMedia, AudioContext + AudioWorklet, resample to 16 kHz and
// hand out 100 ms /live frames. The worklet is a real same-origin file (CSP worker-src 'self').
import { FrameBuilder, floatToS16, PCM_WORKLET_NAME, Resampler } from './pcm.ts'

export type CaptureErrorKind = 'insecure' | 'unsupported' | 'denied' | 'no-device' | 'busy' | 'failed'

export class CaptureError extends Error {
  readonly kind: CaptureErrorKind
  constructor(kind: CaptureErrorKind, message: string) {
    super(message)
    this.name = 'CaptureError'
    this.kind = kind
  }
}

export interface MicDevice { id: string; label: string }

export interface CaptureOptions {
  deviceId?: string
  onFrame: (frame: Uint8Array) => void
  /** RMS level 0 to 1 of each ~43 ms batch. */
  onLevel?: (level: number) => void
  /** The microphone stopped by itself (unplugged, permission revoked). */
  onEnded?: () => void
}

/** getUserMedia needs a secure context (HTTPS or localhost). */
export function captureSupport(env: { isSecureContext?: boolean; mediaDevices?: unknown; audioContext?: unknown } = browserEnv()): CaptureError | undefined {
  if (!env.isSecureContext) {
    return new CaptureError('insecure', 'Microphone access needs HTTPS or localhost. Open this page over HTTPS (see the Web client doc, Microphone section).')
  }
  if (!env.mediaDevices || !env.audioContext) return new CaptureError('unsupported', 'This browser cannot record from a microphone.')
  return undefined
}

function browserEnv() {
  return {
    isSecureContext: globalThis.isSecureContext,
    mediaDevices: typeof navigator === 'undefined' ? undefined : navigator.mediaDevices,
    audioContext: typeof AudioContext === 'undefined' ? undefined : AudioContext
  }
}

export function mapMediaError(error: unknown): CaptureError {
  const name = error instanceof DOMException || error instanceof Error ? error.name : ''
  switch (name) {
    case 'NotAllowedError': case 'PermissionDeniedError':
      return new CaptureError('denied', 'Microphone permission was denied. Allow it in the browser address bar and try again.')
    case 'NotFoundError': case 'DevicesNotFoundError': case 'OverconstrainedError':
      return new CaptureError('no-device', 'No microphone was found. Connect one or pick another input.')
    case 'NotReadableError': case 'AbortError':
      return new CaptureError('busy', 'The microphone is busy or unavailable. Close other apps using it and try again.')
    case 'SecurityError':
      return captureSupport({ isSecureContext: false }) ?? new CaptureError('failed', 'The browser blocked microphone access.')
    default:
      return new CaptureError('failed', 'Could not start the microphone.')
  }
}

/** Audio inputs. Labels are only filled in after the user has granted permission. */
export async function listMicrophones(): Promise<MicDevice[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return []
  const all = await navigator.mediaDevices.enumerateDevices()
  return all
    .filter((d) => d.kind === 'audioinput' && d.deviceId)
    .map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` }))
}

export class MicCapture {
  #stream: MediaStream | undefined
  #context: AudioContext | undefined
  #node: AudioWorkletNode | undefined
  #stopped = false

  get active(): boolean {
    return this.#stream !== undefined && !this.#stopped
  }

  async start(options: CaptureOptions): Promise<void> {
    const unsupported = captureSupport()
    if (unsupported) throw unsupported
    let stream: MediaStream
    try {
      // Raw speech for voice matching: no echo cancellation or noise suppression, mono.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
          channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true
        }
      })
    } catch (error) {
      throw mapMediaError(error)
    }
    this.#stream = stream
    this.#stopped = false
    try {
      // The context rate is whatever the device runs at; resampling uses the real value.
      const context = new AudioContext({ latencyHint: 'interactive' })
      this.#context = context
      await context.audioWorklet.addModule(new URL('./pcm-worklet.js', document.baseURI).href)
      if (context.state === 'suspended') await context.resume()
      const source = context.createMediaStreamSource(stream)
      const node = new AudioWorkletNode(context, PCM_WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
      const resampler = new Resampler(context.sampleRate)
      const frames = new FrameBuilder()
      node.port.onmessage = (ev: MessageEvent<{ samples: Float32Array; rms: number }>) => {
        if (this.#stopped) return
        const { samples, rms } = ev.data
        for (const frame of frames.push(floatToS16(resampler.process(samples)))) options.onFrame(frame)
        options.onLevel?.(Math.min(1, rms * 4))
      }
      // Some browsers only run a processor that reaches the destination; the gain keeps it silent.
      const mute = context.createGain()
      mute.gain.value = 0
      source.connect(node)
      node.connect(mute)
      mute.connect(context.destination)
      this.#node = node
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (!this.#stopped) options.onEnded?.()
        })
      }
    } catch (error) {
      await this.stop()
      throw error instanceof CaptureError ? error : new CaptureError('failed', 'Could not start audio processing in this browser.')
    }
  }

  /** Stops every track and closes the AudioContext. Safe to call twice. */
  async stop(): Promise<void> {
    this.#stopped = true
    if (this.#node) this.#node.port.onmessage = null
    this.#node?.disconnect()
    this.#node = undefined
    for (const track of this.#stream?.getTracks() ?? []) track.stop()
    this.#stream = undefined
    const context = this.#context
    this.#context = undefined
    if (context && context.state !== 'closed') {
      try {
        await context.close()
      } catch { /* already closed */ }
    }
  }
}
