import type { Secret } from '../util/secret.ts'

/**
 * Minimal OpenAI Chat Completions client with Structured Outputs (json_schema, strict) and a
 * spend meter. Errors carry the HTTP status only: never the prompt, the key or the response body.
 */

/**
 * USD per 1M tokens (standard, context up to 272K), from OpenAI's pricing page (luna 2026-11-30,
 * the others 2026-12-03). Unknown models refuse to run, so spend is always metered.
 */
export const OPENAI_PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, output: 40 },
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, output: 5 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, output: 1.2 }
}

export class OpenAIError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'OpenAIError'
    this.status = status
  }
}

export class BudgetExceededError extends Error {
  constructor(spent: number, limit: number) {
    super(`OpenAI budget reached: spent ${spent.toFixed(4)} USD of ${limit.toFixed(2)} USD`)
    this.name = 'BudgetExceededError'
  }
}

export interface Usage {
  promptTokens: number
  cachedTokens: number
  completionTokens: number
}

/** Tracks spend across calls and refuses new calls once the limit is reached. */
export class CostMeter {
  spentUsd = 0
  calls = 0
  readonly usage: Usage = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 }
  readonly limitUsd: number

  constructor(limitUsd = Infinity) {
    this.limitUsd = limitUsd
  }

  check(): void {
    if (this.spentUsd >= this.limitUsd) throw new BudgetExceededError(this.spentUsd, this.limitUsd)
  }

  add(model: string, u: Usage): number {
    const p = OPENAI_PRICES[model]
    if (!p) throw new OpenAIError(`No price known for ${model}`)
    const usd = ((u.promptTokens - u.cachedTokens) * p.input + u.cachedTokens * p.cachedInput + u.completionTokens * p.output) / 1_000_000
    this.spentUsd += usd
    this.calls++
    this.usage.promptTokens += u.promptTokens
    this.usage.cachedTokens += u.cachedTokens
    this.usage.completionTokens += u.completionTokens
    return usd
  }
}

export type Effort = 'none' | 'low' | 'medium' | 'high'

export interface JsonCall {
  model: string
  system: string
  user: string
  schemaName: string
  schema: Record<string, unknown>
  effort?: Effort
  maxTokens?: number
  signal?: AbortSignal
  /** Images sent with the user text (screen understanding). */
  images?: { mimeType: 'image/jpeg' | 'image/png'; base64: string }[]
}

export class OpenAIClient {
  readonly #key: Secret
  readonly #base: string
  readonly #fetch: typeof fetch
  readonly meter: CostMeter

  constructor(opts: { apiKey: Secret; baseUrl?: string; fetchImpl?: typeof fetch; meter?: CostMeter }) {
    this.#key = opts.apiKey
    this.#base = (opts.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '')
    this.#fetch = opts.fetchImpl ?? fetch
    this.meter = opts.meter ?? new CostMeter()
  }

  /** Model ids available to this key (to confirm what "luna" is for this account). */
  async listModels(): Promise<string[]> {
    const res = await this.#fetch(`${this.#base}/v1/models`, { headers: { authorization: `Bearer ${this.#key.reveal()}` } })
    if (!res.ok) {
      await res.body?.cancel()
      throw new OpenAIError(`OpenAI returned HTTP ${res.status}`, res.status)
    }
    const body = (await res.json()) as { data?: { id?: string }[] }
    return (body.data ?? []).map((m) => m.id ?? '').filter(Boolean).sort()
  }

  async json<T>(call: JsonCall): Promise<{ value: T | null; usage: Usage; latencyMs: number; refusal: boolean }> {
    if (!OPENAI_PRICES[call.model]) throw new OpenAIError(`No price known for ${call.model}; add it to OPENAI_PRICES first`)
    this.meter.check()
    const started = Date.now()
    let res: Response
    try {
      res = await this.#fetch(`${this.#base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.#key.reveal()}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: call.model,
          messages: [
            { role: 'system', content: call.system },
            {
              role: 'user',
              content: call.images?.length
                ? [
                    ...call.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mimeType};base64,${i.base64}` } })),
                    { type: 'text', text: call.user }
                  ]
                : call.user
            }
          ],
          response_format: { type: 'json_schema', json_schema: { name: call.schemaName, schema: call.schema, strict: true } },
          reasoning_effort: call.effort ?? 'none',
          max_completion_tokens: call.maxTokens ?? 2048
        }),
        signal: call.signal
      })
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err
      throw new OpenAIError('OpenAI request failed')
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new OpenAIError(`OpenAI returned HTTP ${res.status}`, res.status)
    }
    const body = (await res.json()) as {
      choices?: { message?: { content?: string | null; refusal?: string | null } }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
    }
    const usage: Usage = {
      promptTokens: body.usage?.prompt_tokens ?? 0,
      cachedTokens: body.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      completionTokens: body.usage?.completion_tokens ?? 0
    }
    this.meter.add(call.model, usage)
    const msg = body.choices?.[0]?.message
    const latencyMs = Date.now() - started
    if (msg?.refusal) return { value: null, usage, latencyMs, refusal: true }
    try {
      return { value: msg?.content ? (JSON.parse(msg.content) as T) : null, usage, latencyMs, refusal: false }
    } catch {
      return { value: null, usage, latencyMs, refusal: false }
    }
  }
}
