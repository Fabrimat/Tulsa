// E2E against the real Rust server (see playwright.real.config.ts). Synthetic data only.
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import env from './real-env.json' with { type: 'json' }

const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.bench', 'web-screens')
const { api, live, admin } = env.tokens
const APP = '/app/'

async function watch(page: Page) {
  const problems: string[] = []
  const csp: string[] = []
  await page.exposeFunction('__reportCsp', (entry: string) => csp.push(entry))
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { __reportCsp: (s: string) => Promise<void> }).__reportCsp(`${e.violatedDirective} ${e.blockedURI}`)
    })
  })
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`) })
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  return { problems, csp }
}

async function shots(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true })
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    await expect(page.locator('html')).toHaveClass(scheme === 'light' ? /light/ : /^(?!.*light).*$/)
    await page.screenshot({ path: join(SHOTS, `real-${name}-${scheme}.png`), fullPage: true })
  }
}

async function signIn(page: Page) {
  await page.goto(APP)
  await page.getByLabel('API token (required)').fill(api)
  await page.getByLabel('Live token (optional)').fill(live)
  await page.getByLabel('Admin token (optional)').fill(admin)
  await page.getByLabel('Remember on this device').check()
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Meetings' })).toBeVisible()
}

test('real server: sign in, list, create, detail, approve, reject, record in the room', async ({ page }) => {
  const seen = await watch(page)
  const sockets: string[] = []
  page.on('websocket', (ws) => sockets.push(new URL(ws.url()).pathname + new URL(ws.url()).search))

  await page.goto(APP)
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await shots(page, 'signin')
  await signIn(page)
  await expect(page.getByRole('link', { name: /Seeded synthetic review/ })).toBeVisible()
  await expect(page.getByRole('link', { name: /Seeded room meeting/ })).toBeVisible()
  await shots(page, 'list')

  // Create (cloud choice explicit).
  await page.getByRole('button', { name: 'New meeting' }).click()
  await page.getByLabel('Title', { exact: true }).fill('E2E created meeting')
  await page.getByLabel('Client tag').fill('internal')
  await page.getByLabel('Local only').check()
  await shots(page, 'create')
  await page.getByRole('button', { name: 'Create meeting' }).click()
  await expect(page.getByRole('heading', { name: 'E2E created meeting' })).toBeVisible()
  await shots(page, 'detail-new')

  // Detail with a report and two proposed items: approve one, reject the other (admin token in memory).
  await page.goto(`${APP}#/`)
  await page.getByRole('link', { name: /Seeded synthetic review/ }).click()
  await expect(page.getByRole('heading', { name: 'Seeded synthetic review' })).toBeVisible()
  await expect(page.getByText('Pending approval')).toHaveCount(2)
  await shots(page, 'detail')
  await page.getByRole('button', { name: 'Approve', exact: true }).first().click()
  await shots(page, 'approve-confirm')
  await page.getByRole('button', { name: 'Confirm approve' }).click()
  await expect(page.getByText('Approved', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Reject', exact: true }).first().click()
  await page.getByRole('button', { name: 'Confirm reject' }).click()
  await expect(page.getByText('Rejected', { exact: true })).toBeVisible()
  await expect(page.getByText('Pending approval')).toHaveCount(0)

  // Room: record with the fake microphone until the server says ready, then stop.
  await page.goto(`${APP}#/`)
  await page.getByRole('link', { name: /Seeded room meeting/ }).click()
  await expect(page.getByRole('heading', { name: 'Seeded room meeting' }).first()).toBeVisible()
  await page.getByRole('button', { name: 'Open live room' }).click()
  const record = page.getByRole('button', { name: 'Record this room with this microphone' })
  await expect(record).toBeEnabled()
  await expect(page.getByRole('button', { name: /back to|leave the room/i })).toHaveCount(1)
  await shots(page, 'room-idle')
  await record.click()
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Voice 1').first()).toBeVisible({ timeout: 30_000 })
  await page.waitForTimeout(1500)
  // No stale observer error while our own recording is running.
  await expect(page.locator('.lr-alert:visible, [role="alert"]:visible')).toHaveCount(0)
  await shots(page, 'room-recording')
  await page.getByRole('button', { name: 'Stop recording' }).click()
  await expect(record).toBeVisible({ timeout: 20_000 })
  await shots(page, 'room-stopped')
  expect(sockets.some((s) => s === '/live')).toBe(true)
  expect(sockets.every((s) => !s.includes('?'))).toBe(true)

  // Sign out.
  await page.getByRole('button', { name: 'Sign out and forget tokens' }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage].map((s) => Object.entries(s))))).not.toContain(api)

  expect(seen.csp).toEqual([])
  expect(seen.problems).toEqual([])
})

test('real server: room demo rosters with 3, 8 and 20 voices', async ({ page }) => {
  const seen = await watch(page)
  await signIn(page)
  const id = await page.evaluate(async (token) => {
    const res = await fetch('/meetings?limit=50', { headers: { authorization: `Bearer ${token}` }, credentials: 'omit' })
    const rows = (await res.json()).meetings as { id: string; title: string }[]
    return rows.find((m) => m.title === 'Seeded room meeting')?.id ?? ''
  }, api)
  expect(id).not.toBe('')
  for (const voices of [3, 8, 20]) {
    await page.goto(`${APP}#/m/${id}/room/demo/${voices}`)
    await expect(page.locator('.lr-tile').first()).toBeVisible()
    await shots(page, `room-demo-${voices}`)
  }
  expect(seen.csp).toEqual([])
  expect(seen.problems).toEqual([])
})
