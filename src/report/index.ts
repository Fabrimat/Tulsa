import type { TulsaConfig } from '../config/config.ts'
import { AnthropicProvider } from './anthropic.ts'
import { OpenAIReportProvider } from './openai.ts'
import { OpenAIClient } from '../llm/openai.ts'
import { FakeLlmProvider } from './fake.ts'
import { LlmError, type LlmProvider } from './llm.ts'

/** A missing key fails the first report, not startup. */
export function createLlmProvider(config: TulsaConfig): LlmProvider {
  if (config.llm.provider === 'fake') return new FakeLlmProvider()
  if (config.llm.provider === 'openai') {
    if (!config.openai.apiKey) {
      return {
        name: 'openai',
        location: 'cloud:openai',
        summarize: () => Promise.reject(new LlmError('OPENAI_API_KEY is not set'))
      }
    }
    return new OpenAIReportProvider({ client: new OpenAIClient({ apiKey: config.openai.apiKey }), model: config.llm.model ?? config.openai.model })
  }
  if (!config.llm.anthropicKey) {
    return {
      name: 'anthropic',
      location: 'cloud:anthropic',
      summarize: () => Promise.reject(new LlmError('ANTHROPIC_API_KEY is not set (or use TULSA_LLM_PROVIDER=fake)'))
    }
  }
  return new AnthropicProvider({ apiKey: config.llm.anthropicKey, model: config.llm.model })
}

export type { LlmProvider, ReportDraft } from './llm.ts'
