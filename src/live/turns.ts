/**
 * Turn detection for streaming engines without server-side turns (OpenAI gpt-live-transcribe,
 * local Whisper): an energy VAD over 20 ms frames of mono 16 kHz audio.
 */
const IN_RATE = 16000
/** Mean absolute amplitude (0..1) above which a 20 ms frame counts as speech. */
const SPEECH_LEVEL = 0.01
const SILENCE_COMMIT_SEC = 0.7
const MAX_TURN_SEC = 15
export const MIN_TURN_SEC = 0.3


/** Turn state of one channel: where the current turn started and how long it has been quiet. */
export class Turn {
  speaking = false
  start = 0
  lastSpeech = 0
  /** Seconds of audio sent so far on this channel. */
  t = 0

  /** Feeds mono 16 kHz samples; returns the [start, end] of a turn to commit, if one just ended. */
  feed(samples: Float32Array): [number, number] | null {
    const frame = 320 // 20 ms
    let ended: [number, number] | null = null
    for (let i = 0; i < samples.length; i += frame) {
      const end = Math.min(samples.length, i + frame)
      let sum = 0
      for (let j = i; j < end; j++) sum += Math.abs(samples[j] ?? 0)
      const loud = sum / Math.max(1, end - i) > SPEECH_LEVEL
      const now = this.t + end / IN_RATE
      if (loud) {
        if (!this.speaking) {
          this.speaking = true
          this.start = this.t + i / IN_RATE
        }
        this.lastSpeech = now
      }
      if (this.speaking && (now - this.lastSpeech >= SILENCE_COMMIT_SEC || now - this.start >= MAX_TURN_SEC)) {
        if (this.lastSpeech - this.start >= MIN_TURN_SEC) ended = [this.start, this.lastSpeech]
        this.speaking = false
      }
    }
    this.t += samples.length / IN_RATE
    return ended
  }
}

