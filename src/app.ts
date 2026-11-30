import { loadConfig, type TulsaConfig } from './config/config.ts'
import { IngestService } from './ingest/service.ts'
import { TemplateCipher } from './privacy/template-cipher.ts'
import { createLlmProvider } from './report/index.ts'
import type { LlmProvider } from './report/llm.ts'
import { ReportService } from './report/service.ts'
import { Store } from './store/store.ts'
import { createSttProvider } from './stt/index.ts'
import type { SttProvider } from './stt/provider.ts'

export interface App {
  config: TulsaConfig
  store: Store
  stt: SttProvider
  llm: LlmProvider
  ingest: IngestService
  report: ReportService
  close(): void
}

/**
 * Wires the service from config. Providers are created lazily where keys may be
 * missing. The server never proposes action items to Orca itself (bot items can
 * only be written from a bot's chat), so the report service has no sink here.
 */
export function createApp(
  config: TulsaConfig = loadConfig(),
  overrides: { stt?: SttProvider; llm?: LlmProvider; store?: Store } = {}
): App {
  const cipher = config.templateKey ? TemplateCipher.fromBase64(config.templateKey.reveal()) : undefined
  const store = overrides.store ?? new Store({ dataDir: config.dataDir, cipher })
  const stt = overrides.stt ?? createSttProvider(config)
  const llm = overrides.llm ?? createLlmProvider(config)
  const ingest = new IngestService({ store, stt, ownerName: config.ownerName })
  const report = new ReportService({ store, llm, memoryRoot: config.memoryRoot })
  return { config, store, stt, llm, ingest, report, close: () => store.close() }
}
