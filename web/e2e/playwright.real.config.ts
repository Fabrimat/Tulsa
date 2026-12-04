import { defineConfig } from '@playwright/test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import env from './real-env.json' with { type: 'json' }

const here = dirname(fileURLToPath(import.meta.url))

// Against the real Rust release binary. Start it first (it serves web/dist and seeds data):
//   node web/e2e/real-server.mjs        (prints READY, keep it running)
//   npx playwright test -c web/e2e/playwright.real.config.ts
// Chromium uses fake media devices, so microphone recording needs no hardware or prompt.
export default defineConfig({
  testDir: here,
  testMatch: 'real.spec.ts',
  outputDir: join(here, '..', '..', '.bench', 'web-e2e-real-results'),
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  timeout: 60_000,
  use: {
    baseURL: `http://127.0.0.1:${process.env.TULSA_E2E_PORT ?? env.port}`,
    viewport: { width: 1100, height: 900 },
    permissions: ['microphone'],
    launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] }
  }
})
