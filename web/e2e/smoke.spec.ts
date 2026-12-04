// E2E smoke against the built app (web/dist) with a mocked API and synthetic data only.
// Asserts: the main flows work, zero CSP violations and console errors, tokens stay out of URLs
// and out of the service worker's reach, and screenshots of each screen in both themes.
import { expect, test, type Page, type Route } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.bench', 'web-screens')
const API = 'api-secret-token'
const LIVE = 'live-secret-token'
const ADMIN = 'admin-secret-token'
const APP = '/app/'

const settings = { cloudProcessing: false, voiceprints: false, faceTracking: false }
const meetings = [
  { id: 'm-1', title: 'Synthetic planning sync', clientTag: 'internal', occurredAt: '2026-03-02T09:00:00Z', status: 'ready', settings },
  { id: 'm-2', title: 'Synthetic design review', clientTag: 'studio', occurredAt: '2026-03-04T14:30:00Z', status: 'created', settings: { ...settings, cloudProcessing: true } }
]
const detail = (id: string, items: { id: string; text: string; status: string }[], transcript: boolean) => ({
  meeting: meetings.find((m) => m.id === id) ?? { id, title: 'Synthetic new meeting', clientTag: 'internal', occurredAt: '2026-03-05T08:00:00Z', status: 'created', settings },
  notices: [],
  report: transcript ? { summary: 'The team agreed on the next two milestones.', decisions: [{ text: 'Ship the beta in April.' }] } : null,
  actionItems: items.map((i) => ({ ...i, owner: 'Alex', due: '2026-04-01' })),
  processing: transcript ? [{ step: 'stt-local', location: 'local', at: '2026-03-02T09:30:00Z' }, { step: 'llm-report', location: 'cloud:provider', at: '2026-03-02T09:31:00Z' }] : [],
  transcript: transcript ? { segments: [], producedBy: 'stt-local' } : null,
  participation: transcript ? { durationSeconds: 600, speakers: [{ speaker: 'Speaker 1', name: 'Alex', share: 0.62, turns: 14, longestTurnSeconds: 48, questions: 3, interruptions: 1 }, { speaker: 'Speaker 2', share: 0.38, turns: 9, longestTurnSeconds: 31, questions: 2, interruptions: 0 }] } : null
})

interface Mock {
  items: { id: string; text: string; status: string }[]
  requests: { method: string; url: string; auth: string | null }[]
  uploaded: boolean
}

async function mockApi(page: Page): Promise<Mock> {
  const mock: Mock = { items: [{ id: 'i-1', text: 'Send the milestone plan', status: 'proposed' }, { id: 'i-2', text: 'Book the review room', status: 'proposed' }], requests: [], uploaded: false }
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route((url) => url.pathname.startsWith('/meetings') || url.pathname === '/people', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const auth = req.headers().authorization ?? null
    mock.requests.push({ method: req.method(), url: req.url(), auth })
    const decision = /\/action-items\/([^/]+)\/(approve|reject)$/.exec(url.pathname)
    if (decision) {
      if (auth !== `Bearer ${ADMIN}`) return json(route, { error: 'Admin token required.' }, 403)
      const item = mock.items.find((i) => i.id === decision[1])
      if (!item) return json(route, { error: 'Action item not found.' }, 404)
      if (item.status !== 'proposed') return json(route, { error: 'Already decided.' }, 409)
      item.status = decision[2] === 'approve' ? 'approved' : 'rejected'
      return json(route, { actionItem: { ...item } })
    }
    if (auth !== `Bearer ${API}`) return json(route, { error: 'Unauthorized' }, 401)
    if (url.pathname === '/people') return json(route, { people: [] })
    if (url.pathname === '/meetings' && req.method() === 'GET') return json(route, { meetings: url.searchParams.get('client') === 'none' ? [] : meetings })
    if (url.pathname === '/meetings' && req.method() === 'POST') return json(route, { meeting: { id: 'm-new', title: 'Synthetic new meeting', clientTag: 'internal', occurredAt: '2026-03-05T08:00:00Z', status: 'created', settings } }, 201)
    if (url.pathname === '/meetings/m-new/upload') {
      mock.uploaded = true
      return json(route, { producedBy: 'transcript-import', segments: 3 })
    }
    const one = /^\/meetings\/([^/]+)$/.exec(url.pathname)
    if (one && req.method() === 'GET') return json(route, detail(one[1] ?? '', one[1] === 'm-1' ? mock.items : [], one[1] === 'm-1' || (one[1] === 'm-new' && mock.uploaded)))
    return json(route, { error: 'Not found' }, 404)
  })
  return mock
}

async function watch(page: Page) {
  const problems: string[] = []
  const csp: string[] = []
  // Reported from every document, so reloads and navigations cannot hide a violation.
  await page.exposeFunction('__reportCsp', (entry: string) => csp.push(entry))
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { __reportCsp: (s: string) => Promise<void> }).__reportCsp(`${e.violatedDirective} ${e.blockedURI}`)
    })
  })
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`) })
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  return { problems, csp: async () => csp }
}

async function shots(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true })
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    await expect(page.locator('html')).toHaveClass(scheme === 'light' ? /light/ : /^(?!.*light).*$/)
    await page.screenshot({ path: join(SHOTS, `${name}-${scheme}.png`), fullPage: true })
  }
}

async function signIn(page: Page, remember = true) {
  await page.goto(APP)
  await page.getByLabel('API token (required)').fill(API)
  await page.getByLabel('Live token (optional)').fill(LIVE)
  await page.getByLabel('Admin token (optional)').fill(ADMIN)
  if (remember) await page.getByLabel('Remember on this device').check()
  await page.getByRole('button', { name: 'Sign in' }).click()
}

test('main flows: sign in, list, create, upload, detail, approve, sign out', async ({ page }) => {
  const mock = await mockApi(page)
  const seen = await watch(page)
  await page.goto(APP)
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await shots(page, '01-signin')

  await signIn(page)
  await expect(page.getByRole('heading', { name: 'Meetings' })).toBeVisible()
  await expect(page.getByRole('link', { name: /Synthetic planning sync/ })).toBeVisible()
  await expect(page.getByText('Cloud allowed').first()).toBeVisible()
  await shots(page, '02-list')

  // Tokens: API and live in localStorage (remember on), admin nowhere; never in any URL.
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage].map((s) => Object.entries(s))))
  expect(stored).toContain(API)
  expect(stored).toContain(LIVE)
  expect(stored).not.toContain(ADMIN)
  expect(page.url()).not.toContain('secret')

  // Filter by client uses the server query.
  await page.getByLabel('Filter by client').fill('none')
  await page.getByRole('button', { name: 'Apply client filter' }).click()
  await expect(page.getByText('No meetings for this client')).toBeVisible()
  await shots(page, '03-list-empty')
  await page.getByLabel('Filter by client').fill('')
  await page.getByRole('button', { name: 'Apply client filter' }).click()

  // Create: cloud choice is explicit.
  await page.getByRole('button', { name: 'New meeting' }).click()
  await expect(page.getByRole('heading', { name: 'New meeting' })).toBeVisible()
  await page.getByLabel('Title', { exact: true }).fill('Synthetic new meeting')
  await page.getByLabel('Client tag').fill('internal')
  const create = page.getByRole('button', { name: 'Create meeting' })
  await expect(create).toBeDisabled()
  await shots(page, '04-create')
  await page.getByLabel('Local only').check()
  await expect(create).toBeEnabled()
  await create.click()
  await expect(page.getByRole('heading', { name: 'Synthetic new meeting' })).toBeVisible()
  const post = mock.requests.find((r) => r.method === 'POST' && r.url.endsWith('/meetings'))
  expect(post?.auth).toBe(`Bearer ${API}`)

  // Upload a synthetic transcript.
  await expect(page.getByRole('button', { name: 'Open live room' })).toBeEnabled()
  await page.getByLabel('File', { exact: true }).setInputFiles({ name: 'synthetic.vtt', mimeType: 'text/vtt', buffer: Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHello.\n') })
  await shots(page, '05-detail-upload')
  await page.getByRole('button', { name: 'Upload', exact: true }).click()
  await expect(page.getByText('Upload processed')).toBeVisible()
  expect(mock.requests.find((r) => r.url.includes('/upload'))?.url).toContain('filename=synthetic.vtt')

  // Detail with report, participation, ledger and approvals.
  await page.goto(`${APP}#/m/m-1`)
  await expect(page.getByRole('heading', { name: 'Synthetic planning sync' })).toBeVisible()
  await expect(page.getByText('Ship the beta in April.')).toBeVisible()
  await expect(page.getByText('Some content left the Tulsa host')).toBeVisible()
  await expect(page.getByText('only the microphone')).toBeVisible()
  await shots(page, '06-detail')

  // Approvals: the admin token was entered at sign in (memory only), so the buttons work after confirmation.
  const approve = page.getByRole('button', { name: 'Approve', exact: true }).first()
  await expect(approve).toBeEnabled()
  await approve.click()
  await expect(page.getByText('This only marks it approved in Tulsa')).toBeVisible()
  await shots(page, '07-approve-confirm')
  await page.getByRole('button', { name: 'Confirm approve' }).click()
  await expect(page.getByText('Approved', { exact: true })).toBeVisible()
  expect(mock.requests.find((r) => r.url.endsWith('/i-1/approve'))?.auth).toBe(`Bearer ${ADMIN}`)
  await page.getByRole('button', { name: 'Reject', exact: true }).first().click()
  await page.getByRole('button', { name: 'Confirm reject' }).click()
  await expect(page.getByText('Rejected', { exact: true })).toBeVisible()

  // After a reload the admin token is gone: approvals stay locked.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Synthetic planning sync' })).toBeVisible()
  await expect(page.getByText('Approvals unlocked')).toHaveCount(0)

  // Room entry reaches the room view with the live token; the observer socket is answered by a stub.
  await page.routeWebSocket(/\/live$/, (ws) => ws.onMessage(() => ws.send(JSON.stringify({ type: 'error', message: 'no active room' }))))
  await page.getByRole('button', { name: 'Open live room' }).click()
  await expect(page.getByRole('region', { name: 'Live room' })).toBeVisible()
  await shots(page, '08-room')

  // Sign out clears every token.
  await page.getByRole('button', { name: 'Sign out and forget tokens' }).click()
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  const after = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage].map((s) => Object.entries(s))))
  expect(after).not.toContain(API)
  expect(after).not.toContain(LIVE)

  expect(await seen.csp()).toEqual([])
  expect(seen.problems).toEqual([])
  for (const r of mock.requests) expect(r.url).not.toContain('secret')
})

test('sign in shows 401 and 429 states distinctly and does not retry', async ({ page }) => {
  let calls = 0
  let status = 401
  await page.route((url) => url.pathname.startsWith('/meetings'), (route) => {
    calls += 1
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: 'x' }) })
  })
  await page.goto(APP)
  await page.getByLabel('API token (required)').fill('wrong')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByText('Token rejected')).toBeVisible()
  await shots(page, '09-signin-401')
  status = 429
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByText('Too many failed attempts', { exact: false }).first()).toBeVisible()
  await shots(page, '10-signin-429')
  await page.waitForTimeout(500)
  expect(calls).toBe(2)
})

test('approval errors: 409 conflict is explained and the list reloads', async ({ page }) => {
  const mock = await mockApi(page)
  await signIn(page, false)
  await expect(page.getByRole('heading', { name: 'Meetings' })).toBeVisible()
  await page.goto(`${APP}#/m/m-1`)
  await expect(page.getByRole('heading', { name: 'Synthetic planning sync' })).toBeVisible()
  // Another admin decides first: the next attempt conflicts, and the list reloads.
  mock.items[0]!.status = 'approved'
  await page.getByRole('button', { name: 'Approve', exact: true }).first().click()
  await page.getByRole('button', { name: 'Confirm approve' }).click()
  await expect(page.getByText('Already decided or blocked')).toBeVisible()
})

test('approval errors: 403 without an admin token and 404 for a missing item', async ({ page }) => {
  await mockApi(page)
  const seen = await watch(page)
  // Entering an API token as the admin token: the server answers 403.
  await page.goto(APP)
  await page.getByLabel('API token (required)').fill(API)
  await page.getByLabel('Admin token (optional)').fill(API)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('heading', { name: 'Meetings' })).toBeVisible()
  await page.goto(`${APP}#/m/m-1`)
  await page.getByRole('button', { name: 'Approve', exact: true }).first().click()
  await page.getByRole('button', { name: 'Confirm approve' }).click()
  await expect(page.getByText('This token cannot decide action items')).toBeVisible()
  // Focus returns to the decided item instead of the page body.
  await expect(page.locator('li[data-focus="item-i-1"]')).toBeFocused()
  expect(await seen.csp()).toEqual([])

  // A missing item: remove it from the mock's list while the page still shows it.
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.route((url) => url.pathname.startsWith('/meetings') || url.pathname === '/people', (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/approve')) return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Action item not found.' }) })
    if (url.pathname === '/people') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ people: [] }) })
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(detail('m-1', [{ id: 'i-1', text: 'Send the milestone plan', status: 'proposed' }], true)) })
  })
  await page.getByRole('button', { name: 'Approve', exact: true }).first().click()
  await page.getByRole('button', { name: 'Confirm approve' }).click()
  await expect(page.getByText('That action item was not found in this meeting.')).toBeVisible()
})

test('service worker: caches only the shell, never API traffic, and the shell loads offline', async ({ page, context }) => {
  const mock = await mockApi(page)
  const fromSw: string[] = []
  page.on('response', (r) => { if (r.fromServiceWorker()) fromSw.push(new URL(r.url()).pathname) })
  await signIn(page)
  await expect(page.getByRole('heading', { name: 'Meetings' })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Meetings' })).toBeVisible()

  const cached = await page.evaluate(async () => {
    const out: string[] = []
    for (const name of await caches.keys()) for (const req of await (await caches.open(name)).keys()) out.push(new URL(req.url).pathname)
    return out.sort()
  })
  expect(cached.length).toBeGreaterThan(3)
  for (const path of cached) expect(path.startsWith('/app/')).toBe(true)
  expect(cached).toContain('/app/app.js')
  expect(cached).not.toContain('/app/sw.js')
  expect(mock.requests.length).toBeGreaterThan(0)
  for (const path of fromSw) expect(path.startsWith('/app/')).toBe(true)
  expect(fromSw.length).toBeGreaterThan(0)

  // A fresh page without Playwright routing (routing bypasses the worker for navigations).
  await context.setOffline(true)
  const offline = await context.newPage()
  await offline.goto(APP)
  await expect(offline.getByRole('link', { name: 'Tulsa meetings' })).toBeVisible()
  await expect(offline.getByText('Offline').first()).toBeVisible()
  await shots(offline, '11-offline')
  await context.setOffline(false)
})
