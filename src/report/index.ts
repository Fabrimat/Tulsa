import type { LlmFunction, TulsaConfig } from '../config/config.ts'
import { ClaudeScreenDescriber, FakeScreenDescriber, OpenAIScreenDescriber, type ScreenDescriber } from '../live/screen-describer.ts'
import { OpenAIClient } from '../llm/openai.ts'
import { AnthropicProvider, DEFAULT_MODEL } from './anthropic.ts'
import { FakeLlmProvider } from './fake.ts'
import { LlmError, type LlmProvider } from './llm.ts'
import { OpenAIReportProvider } from './openai.ts'

/**
 * OpenAI default model per function (chosen 2026-12-03 from OpenAI's model pages):
 * - report and questions: GPT-6.2 Sol, "balance intelligence and cost". Astra (the flagship) costs
 *   4x for a task that is summarizing a transcript;
 * - screen: GPT-6.1 Terra, "fast, efficient model for visual reasoning";
 * - live pills (configured separately): GPT-6 Luna, tuned on the bench.
 */
export const OPENAI_DEFAULT_MODELS: Record<LlmFunction, string> = {
  report: 'gpt-6.2-sol',
  ask: 'gpt-6.2-sol',
  screen: 'gpt-6.1-terra'
}

/** The model a function uses: its own key, else the provider default. */
export function modelFor(config: TulsaConfig, fn: LlmFunction): string {
  const f = config.functions[fn]
  if (f.model) return f.model
  return f.provider === 'openai' ? OPENAI_DEFAULT_MODELS[fn] : (config.llm.model ?? DEFAULT_MODEL)
}

/**
 * The report writer (fn "report") or question answerer (fn "ask"). Both providers implement the
 * same interfaces with the same prompts. A missing key fails the first call, not startup.
 */
export function createLlmProvider(config: TulsaConfig, fn: 'report' | 'ask' = 'report'): LlmProvider {
  const provider = config.functions[fn].provider
  if (provider === 'fake') return new FakeLlmProvider()
  if (provider === 'openai') {
    if (!config.openai.apiKey) return missingKey('openai', 'cloud:openai', 'OPENAI_API_KEY is not set')
    return new OpenAIReportProvider({ client: new OpenAIClient({ apiKey: config.openai.apiKey }), model: modelFor(config, fn) })
  }
  if (!config.llm.anthropicKey) return missingKey('anthropic', 'cloud:anthropic', 'ANTHROPIC_API_KEY is not set (or use TULSA_LLM_PROVIDER=fake)')
  return new AnthropicProvider({ apiKey: config.llm.anthropicKey, model: modelFor(config, fn) })
}

/** No answer(): without a key, questions still get their passages, just no model answer. */
function missingKey(name: string, location: LlmProvider['location'], message: string): LlmProvider {
  return { name, location, summarize: () => Promise.reject(new LlmError(message)) }
}

/** Screen understanding (Mode B). Without the provider's key it stays the fake (local, no calls). */
export function createScreenDescriber(config: TulsaConfig): ScreenDescriber {
  const provider = config.functions.screen.provider
  if (provider === 'openai' && config.openai.apiKey) {
    return new OpenAIScreenDescriber({ client: new OpenAIClient({ apiKey: config.openai.apiKey }), model: modelFor(config, 'screen') })
  }
  if (provider === 'anthropic' && config.llm.anthropicKey) {
    return new ClaudeScreenDescriber({ apiKey: config.llm.anthropicKey, model: modelFor(config, 'screen') })
  }
  return new FakeScreenDescriber()
}

export type { LlmProvider, ReportDraft } from './llm.ts'
