import { Api } from './api.ts'
import { h, replace } from './dom.ts'
import { ico } from './icons.ts'
import { parseRoute, routeHref, type Route } from './router.ts'
import { Session, THEME_KEY } from './session.ts'
import { iconButton, type AppContext, type View } from './ui.ts'
import { mountCreate } from './views/create.ts'
import { mountDetail } from './views/detail.ts'
import { mountList } from './views/list.ts'
import { mountRoomView } from './views/room.ts'
import { mountSignIn } from './views/signin.ts'

type Theme = 'light' | 'dark'

export interface AppDeps {
  session: Session
  fetchImpl?: typeof fetch
  /** Called after sign-out to drop every in-memory trace; defaults to a page reload. */
  reload?: () => void
}

function storedTheme(): Theme | null {
  try {
    const value = localStorage.getItem(THEME_KEY)
    return value === 'light' || value === 'dark' ? value : null
  } catch {
    return null
  }
}

function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('light', theme === 'light')
  document.documentElement.classList.toggle('dark', theme === 'dark')
}

function currentTheme(): Theme {
  const stored = storedTheme()
  if (stored) return stored
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

export function createApp(root: HTMLElement, deps: AppDeps): { destroy(): void } {
  const { session } = deps
  const api = new Api(session, deps.fetchImpl)
  let view: View | null = null
  const ctx: AppContext = {
    session,
    api,
    navigate(route: Route) {
      const target = routeHref(route)
      if (location.hash === target) render()
      else location.hash = target
    },
    signOut() {
      view?.destroy()
      view = null
      session.signOut()
      if (deps.reload) deps.reload()
      else {
        location.hash = ''
        location.reload()
      }
    }
  }

  applyTheme(currentTheme())
  const scheme = window.matchMedia?.('(prefers-color-scheme: light)')
  const onScheme = (): void => { if (!storedTheme()) applyTheme(currentTheme()) }
  scheme?.addEventListener('change', onScheme)
  const main = h('main', { id: 'main', class: 'content', tabindex: '-1' })
  const offline = h('div', { class: 'offline-banner', role: 'status' })
  const nav = h('nav', { class: 'brand-actions row gap-xs', 'aria-label': 'App' })
  const header = h('header', { class: 'brand' },
    h('a', { class: 'brand-link', href: routeHref({ name: 'list' }), 'aria-label': 'Tulsa meetings' }, ico('activity'), h('strong', {}, 'Tulsa')),
    nav
  )
  const skip = h('a', { class: 'skip-link', href: '#main', onclick: (event: Event) => { event.preventDefault(); main.focus() } }, 'Skip to content')
  replace(root, skip, header, offline, main)

  const drawNav = (): void => {
    replace(
      nav,
      iconButton('theme', 'Switch between light and dark', () => {
        const next: Theme = currentTheme() === 'light' ? 'dark' : 'light'
        try { localStorage.setItem(THEME_KEY, next) } catch { /* theme is optional */ }
        applyTheme(next)
      }),
      session.signedIn ? iconButton('sign-out', 'Sign out and forget tokens', () => ctx.signOut()) : null
    )
  }

  const syncOnline = (): void => {
    replace(offline, navigator.onLine === false ? 'You are offline. Meetings and the room need a connection.' : null)
    offline.hidden = navigator.onLine !== false
  }

  let first = true
  const render = (): void => {
    view?.destroy()
    view = null
    drawNav()
    if (!session.signedIn) {
      view = mountSignIn(main, ctx)
      first = false
      return
    }
    const route = parseRoute(location.hash)
    switch (route.name) {
      case 'new': view = mountCreate(main, ctx); break
      case 'meeting': view = mountDetail(main, ctx, route.id); break
      case 'room': view = mountRoomView(main, ctx, route.id, route.demo); break
      default: view = mountList(main, ctx)
    }
    // Keyboard and screen reader users land on the new screen, not on whatever was removed.
    if (!first) main.focus({ preventScroll: true })
    first = false
  }

  const onHash = (): void => render()
  window.addEventListener('hashchange', onHash)
  window.addEventListener('online', syncOnline)
  window.addEventListener('offline', syncOnline)
  const unsubscribe = session.subscribe(drawNav)
  syncOnline()
  render()
  return {
    destroy() {
      window.removeEventListener('hashchange', onHash)
      window.removeEventListener('online', syncOnline)
      window.removeEventListener('offline', syncOnline)
      scheme?.removeEventListener('change', onScheme)
      unsubscribe()
      view?.destroy()
    }
  }
}
