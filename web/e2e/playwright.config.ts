import { defineConfig } from '@playwright/test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

// Run from the repo root after `pnpm build:web`:
//   huginn-browser run npx playwright test -c web/e2e/playwright.config.ts
export default defineConfig({
  testDir: here,
  testMatch: '*.spec.ts',
  outputDir: join(here, '..', '..', '.bench', 'web-e2e-results'),
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:4173', viewport: { width: 1100, height: 900 } },
  webServer: { command: 'node web/e2e/serve.mjs', url: 'http://127.0.0.1:4173/app/', reuseExistingServer: true, cwd: join(here, '..', '..') }
})
