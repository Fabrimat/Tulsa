import { describe, expect, it } from 'vitest'
import { cacheName, isStaleCache, isStorable, precacheUrls, shouldServeFromCache } from '../src/sw-logic.ts'

const scope = 'https://tulsa-host.example-tailnet.ts.net/app/'
const urls = precacheUrls(scope, ['app.css', 'app.js', 'index.html', 'manifest.webmanifest', 'sw.js'])
const set = new Set(urls)
const req = (url: string, extra: Partial<{ method: string; hasAuthorization: boolean }> = {}) => ({ method: 'GET', hasAuthorization: false, url, ...extra })

describe('service worker logic', () => {
  it('precaches the scope root and built assets, but not the worker itself', () => {
    expect(urls).toEqual([`${scope}`, `${scope}app.css`, `${scope}app.js`, `${scope}index.html`, `${scope}manifest.webmanifest`])
  })

  it('serves exactly the precached URLs from the cache', () => {
    expect(shouldServeFromCache(req(`${scope}app.js`), set)).toBe(true)
    expect(shouldServeFromCache(req(scope), set)).toBe(true)
  })

  it.each([
    'https://tulsa-host.example-tailnet.ts.net/meetings?limit=50',
    'https://tulsa-host.example-tailnet.ts.net/meetings/m1/upload?filename=a.wav',
    'https://tulsa-host.example-tailnet.ts.net/live',
    'https://tulsa-host.example-tailnet.ts.net/health',
    'https://tulsa-host.example-tailnet.ts.net/mcp',
    'https://tulsa-host.example-tailnet.ts.net/app/other.js',
    'https://tulsa-host.example-tailnet.ts.net/app/app.js?token=x',
    'https://tulsa-host.example-tailnet.ts.net/app/sw.js',
    'https://other.example/app/app.js'
  ])('leaves %s to the network', (url) => {
    expect(shouldServeFromCache(req(url), set)).toBe(false)
  })

  it('never serves non-GET or Authorization requests from the cache', () => {
    expect(shouldServeFromCache(req(`${scope}app.js`, { method: 'POST' }), set)).toBe(false)
    expect(shouldServeFromCache(req(`${scope}app.js`, { hasAuthorization: true }), set)).toBe(false)
  })

  it('rejects malformed URLs', () => {
    expect(shouldServeFromCache(req('not a url'), set)).toBe(false)
  })

  it('versions the cache name and deletes only this app\'s stale caches', () => {
    const current = cacheName('abc')
    expect(current).toBe('tulsa-web-abc')
    expect(isStaleCache('tulsa-web-old', current)).toBe(true)
    expect(isStaleCache(current, current)).toBe(false)
    expect(isStaleCache('someone-else', current)).toBe(false)
  })

  it('stores only plain successful responses', () => {
    expect(isStorable({ ok: true, status: 200, type: 'basic' })).toBe(true)
    expect(isStorable({ ok: true, status: 206, type: 'basic' })).toBe(false)
    expect(isStorable({ ok: false, status: 404, type: 'basic' })).toBe(false)
    expect(isStorable({ ok: true, status: 200, type: 'opaque' })).toBe(false)
  })
})
