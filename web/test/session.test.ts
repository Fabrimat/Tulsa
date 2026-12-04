import { describe, expect, it } from 'vitest'
import { KEYS, Session, THEME_KEY } from '../src/session.ts'
import { MemoryStorage } from './helpers.ts'

const make = () => {
  const local = new MemoryStorage()
  const session = new MemoryStorage()
  return { local, session, create: () => new Session({ local, session }) }
}

describe('session store', () => {
  it('remember on writes the API and live tokens to localStorage only', () => {
    const { local, session, create } = make()
    create().signIn({ api: 'api-secret', live: 'live-secret', remember: true })
    expect(local.getItem(KEYS.api)).toBe('api-secret')
    expect(local.getItem(KEYS.live)).toBe('live-secret')
    expect(session.length).toBe(0)
  })

  it('remember off writes to sessionStorage only', () => {
    const { local, session, create } = make()
    create().signIn({ api: 'api-secret', remember: false })
    expect(session.getItem(KEYS.api)).toBe('api-secret')
    expect(local.length).toBe(0)
  })

  it('never persists the admin token in either mode', () => {
    for (const remember of [true, false]) {
      const { local, session, create } = make()
      const s = create()
      s.signIn({ api: 'a', live: 'l', admin: 'admin-secret', remember })
      s.setAdmin('admin-secret-2')
      expect(s.admin()).toBe('admin-secret-2')
      expect(local.dump() + session.dump()).not.toContain('admin-secret')
    }
  })

  it('restores API and live tokens on reload but not the admin token', () => {
    const { create } = make()
    create().signIn({ api: 'a', live: 'l', admin: 'x', remember: true })
    const again = create()
    expect(again.api()).toBe('a')
    expect(again.live()).toBe('l')
    expect(again.admin()).toBeNull()
    expect(again.remember).toBe(true)
  })

  it('sign-out clears memory and both storages, keeping only the theme choice', () => {
    const { local, session, create } = make()
    const s = create()
    s.signIn({ api: 'a', live: 'l', admin: 'x', remember: true })
    session.setItem(KEYS.api, 'stale')
    local.setItem(THEME_KEY, 'light')
    local.setItem('tulsa.other', 'cached')
    let notified = 0
    s.subscribe(() => notified++)
    s.signOut()
    expect(s.api()).toBeNull()
    expect(s.live()).toBeNull()
    expect(s.admin()).toBeNull()
    expect(s.signedIn).toBe(false)
    expect(session.length).toBe(0)
    expect(local.length).toBe(1)
    expect(local.getItem(THEME_KEY)).toBe('light')
    expect(notified).toBe(1)
  })

  it('signing in again in another mode removes the old copy', () => {
    const { local, session, create } = make()
    const s = create()
    s.signIn({ api: 'a', remember: true })
    s.signIn({ api: 'b', remember: false })
    expect(local.length).toBe(0)
    expect(session.getItem(KEYS.api)).toBe('b')
  })

  it('works without any storage', () => {
    const s = new Session({ local: null, session: null })
    s.signIn({ api: 'a', remember: true })
    expect(s.api()).toBe('a')
  })
})
