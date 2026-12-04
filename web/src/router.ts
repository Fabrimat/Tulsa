// Hash routes. The hash carries a route only, never a token.
export type Route =
  | { name: 'list' }
  | { name: 'new' }
  | { name: 'meeting'; id: string }
  | { name: 'room'; id: string }

const ID = /^[A-Za-z0-9_-]{1,64}$/

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean)
  if (parts[0] === 'new' && parts.length === 1) return { name: 'new' }
  const id = parts[1]
  if (parts[0] === 'm' && id && ID.test(id)) {
    if (parts.length === 2) return { name: 'meeting', id }
    if (parts.length === 3 && parts[2] === 'room') return { name: 'room', id }
  }
  return { name: 'list' }
}

export function routeHref(route: Route): string {
  switch (route.name) {
    case 'new': return '#/new'
    case 'meeting': return `#/m/${route.id}`
    case 'room': return `#/m/${route.id}/room`
    default: return '#/'
  }
}
