/// <reference lib="webworker" />
// Service worker for /app/. Precaches the built static files and serves exactly those from the
// cache. Everything else (meetings API, live socket, health, MCP, anything with Authorization)
// is left to the network: no respondWith, no caching, no token or content ever stored here.
import { cacheName, isStaleCache, isStorable, precacheUrls, shouldServeFromCache } from './sw-logic.ts'

declare const __ASSETS__: string[]
declare const __VERSION__: string

const sw = self as unknown as ServiceWorkerGlobalScope
const current = cacheName(__VERSION__)
const urls = precacheUrls(sw.registration.scope, __ASSETS__)
const precached = new Set(urls)

sw.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(current)
      for (const url of urls) {
        const response = await fetch(new Request(url, { cache: 'reload', credentials: 'omit' }))
        if (!isStorable(response)) throw new Error(`Precache failed: HTTP ${response.status}`)
        await cache.put(url, response)
      }
      await sw.skipWaiting()
    })()
  )
})

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (isStaleCache(name, current)) await caches.delete(name)
      await sw.clients.claim()
    })()
  )
})

sw.addEventListener('fetch', (event) => {
  const { request } = event
  if (!shouldServeFromCache({ method: request.method, url: request.url, hasAuthorization: request.headers.has('authorization') }, precached)) return
  event.respondWith(
    (async () => {
      const cache = await caches.open(current)
      return (await cache.match(request.url)) ?? fetch(request)
    })()
  )
})
