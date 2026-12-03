import type Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import type { ProcessingLocation } from '../domain/types.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import type { Secret } from '../util/secret.ts'
import type { OpenAIClient } from '../llm/openai.ts'
import { SCREEN_SYSTEM } from '../report/prompts.ts'

/** Turns a screenshot of the meeting window into a short text description. The image is not kept. */
export interface ScreenDescriber {
  readonly name: string
  readonly location: ProcessingLocation
  describe(auth: Authorization, jpeg: Buffer, signal: AbortSignal): Promise<string | null>
}

const Description = z.object({
  relevant: z.boolean().describe('false for video tiles, empty desktops, loading screens'),
  description: z.string().max(600).nullable().describe('What is shown: title, key numbers, dates, decisions visible')
})



export class ClaudeScreenDescriber implements ScreenDescriber {
  readonly name: string
  readonly location = 'cloud:anthropic' as const
  #client?: Anthropic
  readonly #apiKey?: Secret
  readonly #model: string

  constructor(opts: { apiKey?: Secret; model: string; client?: Anthropic }) {
    this.#client = opts.client
    this.#apiKey = opts.apiKey
    this.#model = opts.model
    this.name = `claude-vision:${opts.model}`
  }

  async describe(auth: Authorization, jpeg: Buffer, signal: AbortSignal): Promise<string | null> {
    requireStep(auth, 'screen-describe')
    const { default: SDK } = await import('@anthropic-ai/sdk')
    const { betaZodOutputFormat } = await import('@anthropic-ai/sdk/helpers/beta/zod')
    const client = this.#client ??= new SDK({ apiKey: this.#apiKey?.reveal(), maxRetries: 0 })
    const r = await client.beta.messages.parse(
      {
        model: this.#model,
        max_tokens: 1024,
        system: SCREEN_SYSTEM,
        output_config: { effort: 'low', format: betaZodOutputFormat(Description) },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } },
              { type: 'text', text: 'Describe this shared screen.' }
            ]
          }
        ]
      },
      { signal }
    )
    const out = r.stop_reason === 'refusal' ? null : r.parsed_output
    if (!out?.relevant || !out.description) return null
    return out.description.replace(/\s+/g, ' ').trim()
  }
}

const DESCRIPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['relevant', 'description'],
  properties: { relevant: { type: 'boolean' }, description: { type: ['string', 'null'] } }
}

/** The same describer on OpenAI (TULSA_SCREEN_PROVIDER=openai): same prompt, same output. */
export class OpenAIScreenDescriber implements ScreenDescriber {
  readonly name: string
  readonly location = 'cloud:openai' as const
  readonly #client: OpenAIClient
  readonly #model: string

  constructor(opts: { client: OpenAIClient; model: string }) {
    this.#client = opts.client
    this.#model = opts.model
    this.name = `openai-vision:${opts.model}`
  }

  async describe(auth: Authorization, jpeg: Buffer, signal: AbortSignal): Promise<string | null> {
    requireStep(auth, 'screen-describe')
    const r = await this.#client.json<{ relevant: boolean; description: string | null }>({
      model: this.#model,
      system: SCREEN_SYSTEM,
      user: 'Describe this shared screen.',
      images: [{ mimeType: 'image/jpeg', base64: jpeg.toString('base64') }],
      schemaName: 'screen_description',
      schema: DESCRIPTION_SCHEMA,
      effort: 'low',
      maxTokens: 1024,
      signal
    })
    const out = r.refusal ? null : r.value
    if (!out?.relevant || !out.description) return null
    return out.description.replace(/\s+/g, ' ').trim().slice(0, 600)
  }
}

/** Test/demo describer: the "JPEG" bytes are UTF-8 text describing the screen. */
export class FakeScreenDescriber implements ScreenDescriber {
  readonly name = 'fake-vision'
  readonly location = 'local' as const
  calls = 0
  async describe(auth: Authorization, jpeg: Buffer): Promise<string | null> {
    requireStep(auth, 'screen-describe')
    this.calls++
    const text = jpeg.subarray(isJpeg(jpeg) ? 3 : 0).toString('utf8').trim()
    return text ? text : null
  }
}

/** True when the bytes look like a JPEG (SOI marker); anything else is refused before any call. */
export function isJpeg(b: Buffer): boolean {
  return b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
}
