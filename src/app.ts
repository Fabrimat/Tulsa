import { loadConfig, type TulsaConfig } from './config/config.ts'
import { IngestService } from './ingest/service.ts'
import { TemplateCipher } from './privacy/template-cipher.ts'
import { Store } from './store/store.ts'
import { createSttProvider } from './stt/index.ts'
import type { SttProvider } from './stt/provider.ts'

export interface App {
  config: TulsaConfig
  store: Store
  stt: SttProvider
  ingest: IngestService
  close(): void
}

/** Wires the service from config. Providers are created lazily where keys may be missing. */
export function createApp(config: TulsaConfig = loadConfig(), overrides: { stt?: SttProvider } = {}): App {
  const cipher = config.templateKey ? TemplateCipher.fromBase64(config.templateKey.reveal()) : undefined
  const store = new Store({ dataDir: config.dataDir, cipher })
  const stt = overrides.stt ?? createSttProvider(config)
  const ingest = new IngestService({ store, stt })
  return { config, store, stt, ingest, close: () => store.close() }
}
