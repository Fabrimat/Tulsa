import type { Meeting, ProcessingLocation, Transcript } from '../domain/types.ts'
import type { Authorization } from '../privacy/policy.ts'

export interface DraftActionItem {
  text: string
  owner?: string
  due?: string
}

export interface ReportDraft {
  summary: string
  decisions: string[]
  actionItems: DraftActionItem[]
}

export interface SummarizeInput {
  meeting: Meeting
  transcript: Transcript
}

/** Writes the report. Implementations must call `requireStep(auth, 'llm-report')`. */
export interface LlmProvider {
  readonly name: string
  readonly location: ProcessingLocation
  summarize(auth: Authorization, input: SummarizeInput): Promise<ReportDraft>
}

export class LlmError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LlmError'
  }
}

function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`
}

/** "[00:05] Blake Example: text", unnamed speakers as "Speaker 2". */
export function renderTranscript(t: Transcript): string {
  return t.segments
    .map((s) => {
      const name = t.speakerNames[s.speaker] ?? `Speaker ${s.speaker.replace(/^S/, '')}`
      return `[${clock(s.start)}] ${name}: ${s.text}`
    })
    .join('\n')
}
