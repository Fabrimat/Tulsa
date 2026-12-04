// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import { Api } from '../src/api.ts'
import { Session } from '../src/session.ts'
import type { AppContext } from '../src/ui.ts'
import { mountCreate } from '../src/views/create.ts'
import { mountDetail } from '../src/views/detail.ts'
import { mountList } from '../src/views/list.ts'
import { mountSignIn } from '../src/views/signin.ts'
import { fakeFetch, MemoryStorage } from './helpers.ts'

const EVIL = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>'
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function context(respond: Parameters<typeof fakeFetch>[0], admin?: string) {
  const f = fakeFetch(respond)
  const local = new MemoryStorage()
  const session = new Session({ local, session: new MemoryStorage() })
  session.signIn({ api: 'api-secret', live: 'live-secret', admin, remember: true })
  const routes: unknown[] = []
  const ctx: AppContext = { session, api: new Api(session, f.impl), navigate: (r) => routes.push(r), signOut: () => session.signOut() }
  return { ctx, calls: f.calls, routes, session, local }
}

const meeting = (extra = {}) => ({ id: 'm1', title: EVIL, clientTag: EVIL, occurredAt: '2026-01-02T10:00:00Z', status: 'ready', settings: { cloudProcessing: true, voiceprints: false, faceTracking: false }, ...extra })
const detailBody = (extra = {}) => ({
  meeting: meeting(),
  report: { summary: EVIL, decisions: [{ text: EVIL }] },
  actionItems: [{ id: 'i1', text: EVIL, owner: EVIL, status: 'proposed' }],
  processing: [{ step: EVIL, location: 'cloud:anthropic', at: 'x' }],
  transcript: { segments: [], producedBy: 'x' },
  participation: { durationSeconds: 60, speakers: [{ speaker: EVIL, share: 0.6, turns: 3, longestTurnSeconds: 20, questions: 1, interruptions: 0 }, { speaker: 'B', share: 0.4, turns: 2, longestTurnSeconds: 10, questions: 0, interruptions: 1 }] },
  ...extra
})

const noInjection = (root: HTMLElement) => {
  expect(root.querySelector('script, img')).toBeNull()
  // Only CSSOM custom properties (the share rings) may set styles; no inline style markup exists.
  for (const el of root.querySelectorAll('[style]')) expect(el.getAttribute('style')).toMatch(/^--share:\s*\d+%;?$/)
  expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
}

beforeEach(() => {
  document.body.replaceChildren()
})

describe('rendering server text safely', () => {
  it('shows a malicious meeting title as text in the list', async () => {
    const { ctx } = context(() => ({ body: { meetings: [meeting()] } }))
    const root = document.createElement('div')
    document.body.append(root)
    mountList(root, ctx)
    await flush()
    noInjection(root)
    expect(root.textContent).toContain(EVIL)
  })

  it('shows malicious report, action item, participation and ledger text as text in the detail', async () => {
    const { ctx } = context((url) => (url === '/people' ? { body: { people: [] } } : { body: detailBody() }))
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    noInjection(root)
    expect(root.textContent).toContain(EVIL)
    expect(root.querySelector('.voice-ring')).not.toBeNull()
  })
})

describe('meeting detail', () => {
  it('disables approve and reject without an admin token and the room without a live token', async () => {
    const { ctx, session } = context((url) => (url === '/people' ? { body: { people: [] } } : { body: detailBody() }))
    session.signIn({ api: 'api-secret', remember: false })
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    const buttons = [...root.querySelectorAll('button')]
    const named = (text: string) => buttons.find((b) => b.textContent?.trim() === text)
    expect(named('Approve')?.disabled).toBe(true)
    expect(named('Reject')?.disabled).toBe(true)
    expect(named('Open live room')?.disabled).toBe(true)
    expect(root.textContent).toContain('only the microphone')
  })

  it('asks for confirmation, then approves with the admin token and reloads (also on conflict)', async () => {
    let status = 200
    const { ctx, calls } = context((url, init) => {
      if (url === '/people') return { body: { people: [] } }
      if (init.method === 'POST') return status === 200 ? { body: { actionItem: { id: 'i1', status: 'approved' } } } : { status, body: { error: 'Already decided.' } }
      return { body: detailBody() }
    }, 'admin-secret')
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    const click = (text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)?.click()
    click('Approve')
    expect(calls.some((c) => c.url.endsWith('/approve'))).toBe(false)
    expect(root.textContent).toContain('This only marks it approved in Tulsa')
    const before = calls.filter((c) => c.url === '/meetings/m1').length
    click('Confirm approve')
    await flush()
    const post = calls.find((c) => c.url === '/meetings/m1/action-items/i1/approve')!
    expect((post.init.headers as Record<string, string>).authorization).toBe('Bearer admin-secret')
    expect(calls.filter((c) => c.url === '/meetings/m1').length).toBe(before + 1)

    status = 409
    click('Approve')
    click('Confirm approve')
    await flush()
    expect(root.textContent).toContain('Already decided')
    expect(calls.filter((c) => c.url === '/meetings/m1').length).toBe(before + 2)
  })

  it('locks approvals again when the admin token is rejected', async () => {
    const { ctx, session } = context((url, init) => (url === '/people' ? { body: { people: [] } } : init.method === 'POST' ? { status: 401, body: { error: 'bad' } } : { body: detailBody() }), 'admin-secret')
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    const click = (text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)?.click()
    click('Approve')
    click('Confirm approve')
    await flush()
    expect(session.admin()).toBeNull()
    expect(root.textContent).toContain('admin token was rejected')
  })

  it('withholds report, action items and participation when speaker data is restricted', async () => {
    const { ctx } = context((url) => (url === '/people' ? { body: { people: [] } } : { body: detailBody({ speakerExposureRestricted: true }) }))
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    expect(root.textContent).toContain('Some speaker information is hidden')
    expect(root.querySelector('.voice-ring')).toBeNull()
    expect(root.textContent).not.toContain('Action items')
    expect(root.textContent).not.toContain('Decisions')
  })
})

describe('meeting detail without the opt-out list', () => {
  it('withholds results and offers a retry when the people read fails', async () => {
    const { ctx, calls } = context((url) => (url === '/people' ? { status: 500, body: { error: 'boom' } } : { body: detailBody() }))
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    expect(root.textContent).toContain('Results hidden for now')
    expect(root.textContent).not.toContain('Decisions')
    expect(root.querySelector('.voice-ring')).toBeNull()
    expect(calls.map((c) => c.url)).toEqual(['/meetings/m1', '/people'])
  })

  it('does not read people when the meeting read fails', async () => {
    const { ctx, calls } = context(() => ({ status: 401, body: { error: 'x' } }))
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    expect(calls.map((c) => c.url)).toEqual(['/meetings/m1'])
  })

  it('does not reload after a rejected admin token', async () => {
    const { ctx, calls } = context((url, init) => (url === '/people' ? { body: { people: [] } } : init.method === 'POST' ? { status: 429, body: { error: 'slow down' } } : { body: detailBody() }), 'admin-secret')
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    const click = (text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)?.click()
    click('Approve')
    click('Confirm approve')
    await flush()
    expect(calls.filter((c) => c.url === '/meetings/m1')).toHaveLength(1)
    expect(root.textContent).toContain('Too many failed attempts')
  })
})

describe('detail lifecycle and upload', () => {
  it('has one h1 per screen', async () => {
    const { ctx } = context((url) => (url === '/people' ? { body: { people: [] } } : { body: detailBody() }))
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    expect(root.querySelectorAll('h1')).toHaveLength(1)
    const list = document.createElement('div')
    mountList(list, context(() => ({ body: { meetings: [] } })).ctx)
    mountCreate(document.createElement('div'), ctx)
    expect(list.querySelectorAll('h1')).toHaveLength(1)
  })

  it('offers another upload when a transcript already exists', async () => {
    const { ctx } = context((url) => (url === '/people' ? { body: { people: [] } } : { body: detailBody() }))
    const root = document.createElement('div')
    document.body.append(root)
    mountDetail(root, ctx, 'm1')
    await flush()
    expect(root.querySelector('input[type="file"]')).toBeNull()
    ;[...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Upload another file')?.click()
    expect(root.querySelector('input[type="file"]')).not.toBeNull()
  })

  it('aborts in-flight requests on destroy without showing an error', async () => {
    let signal: AbortSignal | undefined
    const { ctx } = context((_url, init) => {
      signal = init.signal ?? undefined
      return new Promise(() => {})
    })
    const root = document.createElement('div')
    document.body.append(root)
    const view = mountDetail(root, ctx, 'm1')
    await flush()
    expect(signal?.aborted).toBe(false)
    view.destroy()
    expect(signal?.aborted).toBe(true)
    await flush()
    expect(root.textContent).not.toContain('Could not')
  })
})

describe('create meeting', () => {
  it('requires an explicit cloud choice and sends it with the switches', async () => {
    const { ctx, calls, routes } = context(() => ({ status: 201, body: { meeting: meeting({ id: 'new1' }) } }))
    const root = document.createElement('div')
    document.body.append(root)
    mountCreate(root, ctx)
    const set = (name: string, value: string) => { const el = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!; el.value = value; el.dispatchEvent(new Event('input')) }
    set('title', 'Weekly')
    set('client', 'internal')
    const submit = root.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(submit.disabled).toBe(true)
    expect(root.querySelector<HTMLInputElement>('input[name="cloud"]:checked')).toBeNull()
    const yes = root.querySelector<HTMLInputElement>('input[name="cloud"][value="no"]')!
    yes.checked = true
    yes.dispatchEvent(new Event('input'))
    expect(submit.disabled).toBe(false)
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ title: 'Weekly', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: false, faceTracking: false } })
    expect(routes).toEqual([{ name: 'meeting', id: 'new1' }])
  })
})

describe('sign in', () => {
  it('validates only the API token, then stores tokens as chosen', async () => {
    const f = fakeFetch(() => ({ body: { meetings: [] } }))
    const local = new MemoryStorage()
    const sess = new MemoryStorage()
    const session = new Session({ local, session: sess })
    const routes: unknown[] = []
    const ctx: AppContext = { session, api: new Api(session, f.impl), navigate: (r) => routes.push(r), signOut: () => session.signOut() }
    const root = document.createElement('div')
    document.body.append(root)
    // The sign-in probe uses its own client against global fetch: stub it.
    const original = globalThis.fetch
    globalThis.fetch = f.impl
    try {
      mountSignIn(root, ctx)
      const fill = (name: string, value: string) => { root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value = value }
      fill('api', 'api-secret')
      fill('live', 'live-secret')
      fill('admin', 'admin-secret')
      root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
      await flush()
    } finally {
      globalThis.fetch = original
    }
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]!.url).toBe('/meetings?limit=1')
    expect(sess.dump()).toContain('api-secret')
    expect(sess.dump()).toContain('live-secret')
    expect(local.length + sess.dump().length).toBeGreaterThan(0)
    expect(sess.dump() + local.dump()).not.toContain('admin-secret')
    expect(session.admin()).toBe('admin-secret')
    expect(routes).toEqual([{ name: 'list' }])
  })

  it('shows 401 and 429 distinctly and does not retry', async () => {
    for (const [status, text] of [[401, 'Token rejected'], [429, 'Too many failed attempts']] as const) {
      const f = fakeFetch(() => ({ status, body: { error: 'x' } }))
      const session = new Session({ local: new MemoryStorage(), session: new MemoryStorage() })
      const ctx: AppContext = { session, api: new Api(session, f.impl), navigate: () => {}, signOut: () => {} }
      const root = document.createElement('div')
      document.body.append(root)
      const original = globalThis.fetch
      globalThis.fetch = f.impl
      try {
        mountSignIn(root, ctx)
        root.querySelector<HTMLInputElement>('input[name="api"]')!.value = 'bad'
        root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
        await flush()
      } finally {
        globalThis.fetch = original
      }
      expect(root.textContent).toContain(text)
      expect(f.calls).toHaveLength(1)
      expect(session.signedIn).toBe(false)
    }
  })
})
