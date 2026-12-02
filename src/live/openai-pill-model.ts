import type { OpenAIClient, Effort } from '../llm/openai.ts'
import { untrusted } from '../util/prompt.ts'
import { PILL_SYSTEM } from './claude-pill-model.ts'
import type { PillModel, PillModelResult, PillRequest } from './pill-model.ts'

/** Strict JSON schema: every field required, absent values as null. */
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['show', 'kind', 'text', 'why', 'sources'],
  properties: {
    show: { type: 'boolean', description: 'true only if this deserves interrupting the user right now' },
    kind: { type: ['string', 'null'], enum: ['decision', 'action', 'open-question', 'memory', 'screen', 'conflict', null] },
    text: { type: ['string', 'null'], description: 'One short line, max 120 characters, in the meeting language' },
    why: { type: ['string', 'null'], description: 'One sentence: why this matters now' },
    sources: { type: ['array', 'null'], items: { type: 'string' }, description: 'e.g. "transcript 12:03", a memory note path' }
  }
}

interface Out {
  show: boolean
  kind: string | null
  text: string | null
  why: string | null
  sources: string[] | null
}

/**
 * Pill decisions on OpenAI (the user's choice for live pills: GPT-6 Luna). Same instructions and
 * data tagging as the Claude model; the stable part (instructions, header, meeting so far) comes
 * first so OpenAI's automatic prefix caching can apply. No tools.
 */
export class OpenAIPillModel implements PillModel {
  readonly name: string
  readonly location = 'cloud:openai' as const
  readonly #client: OpenAIClient
  readonly #model: string
  readonly #effort: Effort

  constructor(opts: { client: OpenAIClient; model: string; effort?: Effort }) {
    this.#client = opts.client
    this.#model = opts.model
    this.#effort = opts.effort ?? 'none'
    this.name = `openai:${opts.model}`
  }

  async decide(req: PillRequest, signal: AbortSignal): Promise<PillModelResult> {
    const memory = req.memory.map((m) => `- (${untrusted(m.path)}) ${untrusted(m.snippet)}`).join('\n') || '(none)'
    const user =
      `${untrusted(req.header)}\n<meeting>\n${req.context.map(untrusted).join('\n')}\n</meeting>\n` +
      `<trigger>\n${untrusted(req.trigger)}\n</trigger>\nLocal signals: ${req.signals.join(', ') || 'none'}\n` +
      `<memory>\n${memory}\n</memory>\nAlready shown: ${req.shown.map(untrusted).join(' | ') || 'nothing'}`
    const r = await this.#client.json<Out>({
      model: this.#model,
      system: PILL_SYSTEM,
      user,
      schemaName: 'pill_decision',
      schema: SCHEMA,
      effort: this.#effort,
      maxTokens: 400,
      signal
    })
    const out = r.value
    if (!out) return { decision: { show: false }, latencyMs: r.latencyMs }
    return {
      decision: {
        show: out.show,
        kind: (out.kind ?? undefined) as PillModelResult['decision']['kind'],
        text: out.text ?? undefined,
        why: out.why ?? undefined,
        sources: out.sources ?? undefined
      },
      latencyMs: r.latencyMs
    }
  }
}
