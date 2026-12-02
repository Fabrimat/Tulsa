import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config/config.ts'
import { checkBindHost, isLoopbackHost, isTailscaleIp, resolveTokens, tokenProblem } from '../src/config/tokens.ts'
import { AuthThrottle } from '../src/util/throttle.ts'

const strong = () => randomBytes(32).toString('hex')

describe('role tokens (F8, F16)', () => {
  it('a single legacy TULSA_API_TOKEN keeps working for every role', () => {
    const legacy = 'L'.repeat(16) // today's minimum still accepted until rotation
    const t = resolveTokens({ TULSA_API_TOKEN: legacy })!
    expect(t.legacy).toBe(true)
    for (const r of [t.api, t.live, t.mcp, t.admin]) expect(r.reveal()).toBe(legacy)
    expect(() => resolveTokens({ TULSA_API_TOKEN: 'short' })).toThrow(/16/)
    expect(() => resolveTokens({ TULSA_API_TOKEN: '<openssl rand -hex 32>' })).toThrow(/placeholder/)
    expect(resolveTokens({})).toBeUndefined()
  })

  it('role mode needs all four, strong and different, and never prints them', () => {
    const env = { TULSA_API_TOKEN: strong(), TULSA_LIVE_TOKEN: strong(), TULSA_MCP_TOKEN: strong(), TULSA_ADMIN_TOKEN: strong() }
    const t = resolveTokens(env)!
    expect(t.legacy).toBe(false)
    expect(t.live.reveal()).toBe(env.TULSA_LIVE_TOKEN)
    expect(() => resolveTokens({ ...env, TULSA_ADMIN_TOKEN: undefined })).toThrow(/TULSA_ADMIN_TOKEN is missing/)
    expect(() => resolveTokens({ ...env, TULSA_MCP_TOKEN: env.TULSA_API_TOKEN })).toThrow(/different/)
    expect(() => resolveTokens({ ...env, TULSA_LIVE_TOKEN: 'a'.repeat(40) })).toThrow(/TULSA_LIVE_TOKEN is not random enough/)
    // A weak legacy API token is not enough once role tokens are in use.
    try {
      resolveTokens({ ...env, TULSA_API_TOKEN: 'x'.repeat(20) })
      expect.unreachable()
    } catch (err) {
      expect((err as Error).message).toMatch(/TULSA_API_TOKEN must be at least 32/)
      expect((err as Error).message).not.toContain('xxxx')
    }
    const c = loadConfig(env)
    expect(c.apiToken?.reveal()).toBe(env.TULSA_API_TOKEN)
    expect(JSON.stringify(c)).not.toContain(env.TULSA_ADMIN_TOKEN)
  })

  it('the policy refuses short, placeholder and low-variety values', () => {
    expect(tokenProblem(strong())).toBeNull()
    expect(tokenProblem(randomBytes(32).toString('base64url'))).toBeNull()
    expect(tokenProblem('abc')).toMatch(/32/)
    expect(tokenProblem('<openssl-rand-hex-32>' + 'x'.repeat(20))).toMatch(/placeholder/)
    expect(tokenProblem('ab'.repeat(20))).toMatch(/random/)
  })
})

describe('plain HTTP only on loopback and Tailscale (F17)', () => {
  it('knows loopback and Tailscale addresses', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) expect(isLoopbackHost(h), h).toBe(true)
    for (const h of ['100.64.0.1', '100.100.100.100', '100.127.255.255', 'fd7a:115c:a1e0::1']) expect(isTailscaleIp(h), h).toBe(true)
    for (const h of ['100.63.255.255', '100.128.0.0', '10.0.0.1', '0.0.0.0', '::', 'tulsa', '300.64.0.1']) {
      expect(isLoopbackHost(h) || isTailscaleIp(h), h).toBe(false)
    }
    expect(() => checkBindHost('0.0.0.0', 'TULSA_MCP_BIND')).toThrow(/TULSA_MCP_BIND/)
  })
})

describe('AuthThrottle (F16)', () => {
  it('blocks an address after repeated failures, for a while, and only that address', () => {
    let now = 0
    const t = new AuthThrottle({ maxFailures: 3, windowMs: 1000, blockMs: 5000, now: () => now })
    t.failure('a')
    t.failure('a')
    expect(t.blocked('a')).toBe(false)
    t.failure('a')
    expect(t.blocked('a')).toBe(true)
    expect(t.blocked('b')).toBe(false)
    now = 5001
    expect(t.blocked('a')).toBe(false)
    // Failures outside the window don't add up; a success resets.
    t.failure('c')
    now += 2000
    t.failure('c')
    t.failure('c')
    expect(t.blocked('c')).toBe(false)
    t.success('c')
    t.failure('c')
    expect(t.blocked('c')).toBe(false)
  })
})
