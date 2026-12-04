// Pure decisions for the service worker, kept apart so they can be unit tested.
// The worker only ever serves its own precached static files: API, live, health and MCP traffic
// never reaches respondWith(), so tokens and meeting content cannot be cached.

export const CACHE_PREFIX = 'tulsa-web-'

export function cacheName(version: string): string {
  return `${CACHE_PREFIX}${version}`
}

/** Absolute URLs to precache: every built asset except the worker, plus the scope root. */
export function precacheUrls(scope: string, assets: readonly string[]): string[] {
  const urls = new Set<string>([new URL('./', scope).href])
  for (const asset of assets) {
    if (asset === 'sw.js') continue
    urls.add(new URL(asset, scope).href)
  }
  return [...urls]
}

export interface RequestInfo {
  method: string
  url: string
  hasAuthorization: boolean
}

/** True only for GET requests, without Authorization, to exactly one of the precached URLs. */
export function shouldServeFromCache(request: RequestInfo, precached: ReadonlySet<string>): boolean {
  if (request.method !== 'GET' || request.hasAuthorization) return false
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return false
  }
  if (url.search || url.hash) return false
  return precached.has(url.href)
}

/** Old versions of this app's caches are deleted; foreign caches are left alone. */
export function isStaleCache(name: string, current: string): boolean {
  return name.startsWith(CACHE_PREFIX) && name !== current
}

/** A response is stored only when it is a plain success without credentials involved. */
export function isStorable(response: { ok: boolean; status: number; type: string }): boolean {
  return response.ok && response.status === 200 && response.type !== 'opaque' && response.type !== 'error'
}
