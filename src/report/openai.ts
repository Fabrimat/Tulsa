import type { Effort, OpenAIClient } from '../llm/openai.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { untrusted } from '../util/prompt.ts'
import { ANSWER_SYSTEM, renderPassages, type AnswerInput, type AnswerProvider } from './ask.ts'
import { REPORT_SYSTEM, reportUserMessage } from './prompts.ts'
import { LlmError, type LlmProvider, type ReportDraft, type SummarizeInput } from './llm.ts'

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'decisions', 'actionItems'],
  properties: {
    summary: { type: 'string' },
    decisions: { type: 'array', items: { type: 'string' } },
    actionItems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'owner', 'due'],
        properties: { text: { type: 'string' }, owner: { type: ['string', 'null'] }, due: { type: ['string', 'null'] } }
      }
    }
  }
}

const ANSWER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'cited'],
  properties: { answer: { type: 'string' }, cited: { type: 'array', items: { type: 'integer' } } }
}



/** Report and question answering on OpenAI (TULSA_REPORT_PROVIDER / TULSA_ASK_PROVIDER=openai). The default stays Claude. */
export class OpenAIReportProvider implements LlmProvider, AnswerProvider {
  readonly name: string
  readonly location = 'cloud:openai' as const
  readonly #client: OpenAIClient
  readonly #model: string
  readonly #effort: Effort

  constructor(opts: { client: OpenAIClient; model: string; effort?: Effort }) {
    // Effort `medium` by default: gpt-6.2-sol and gpt-6.2-astra reject `none`.
    this.#client = opts.client
    this.#model = opts.model
    this.#effort = opts.effort ?? 'medium'
    this.name = `openai:${opts.model}`
  }

  async summarize(auth: Authorization, input: SummarizeInput): Promise<ReportDraft> {
    requireStep(auth, 'llm-report')
    const { meeting, transcript } = input
    const r = await this.#client.json<{ summary: string; decisions: string[]; actionItems: { text: string; owner: string | null; due: string | null }[] }>({
      model: this.#model,
      system: REPORT_SYSTEM,
      user: reportUserMessage(meeting, transcript),
      schemaName: 'meeting_report',
      schema: SCHEMA,
      effort: this.#effort,
      maxTokens: 16000
    })
    if (r.refusal) throw new LlmError('The model declined to write this report')
    if (!r.value) throw new LlmError('The model returned no parseable report')
    return {
      summary: r.value.summary,
      decisions: r.value.decisions,
      actionItems: r.value.actionItems.map((a) => ({ text: a.text, owner: a.owner ?? undefined, due: a.due ?? undefined }))
    }
  }

  async answer(auths: Authorization[], input: AnswerInput): Promise<{ answer: string; cited: number[] }> {
    for (const a of auths) requireStep(a, 'llm-answer')
    const r = await this.#client.json<{ answer: string; cited: number[] }>({
      model: this.#model,
      system: ANSWER_SYSTEM,
      user: renderPassages(input, untrusted),
      schemaName: 'meeting_answer',
      schema: ANSWER_SCHEMA,
      effort: 'low',
      maxTokens: 4000
    })
    if (r.refusal) throw new LlmError('The model declined to answer')
    if (!r.value) throw new LlmError('The model returned no parseable answer')
    return r.value
  }
}
