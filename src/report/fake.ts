import { requireStep, type Authorization } from '../privacy/policy.ts'
import type { DraftActionItem, LlmProvider, ReportDraft, SummarizeInput } from './llm.ts'

/**
 * Deterministic, local report writer for tests and demos. Simple rules:
 * sentences with "decision"/"agree"/"decided" become decisions, sentences with
 * "I will"/"I'll"/"I can" become action items owned by the speaker.
 */
export class FakeLlmProvider implements LlmProvider {
  readonly name = 'fake'
  readonly location = 'local' as const

  async summarize(auth: Authorization, { meeting, transcript }: SummarizeInput): Promise<ReportDraft> {
    requireStep(auth, 'llm-report')
    const decisions: string[] = []
    const actionItems: DraftActionItem[] = []
    for (const seg of transcript.segments) {
      const who = transcript.speakerNames[seg.speaker]
      for (const sentence of seg.text.split(/(?<=[.!?])\s+/)) {
        const s = sentence.trim()
        if (/\b(decision|decided|agree|agreed)\b/i.test(s)) decisions.push(s.replace(/^decision:\s*/i, ''))
        if (/\b(I will|I'll|I can)\b/i.test(s)) {
          const due = /\bby (monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week)\b/i.exec(s)?.[1]
          actionItems.push({ text: s, owner: who, due })
        }
      }
    }
    const speakers = new Set(transcript.segments.map((s) => s.speaker)).size
    return {
      summary: `"${meeting.title}" with ${speakers} speaker(s) and ${transcript.segments.length} segments. ${decisions.length} decision(s), ${actionItems.length} action item(s).`,
      decisions,
      actionItems
    }
  }
}
