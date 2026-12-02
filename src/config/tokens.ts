import { Secret } from '../util/secret.ts'

/**
 * Access tokens, one per role (F8). the user's decision of 2026-12-02:
 * - api: the HTTP API (the Orca plugin's panel and worker);
 * - live: the /live WebSocket (the plugin's live client);
 * - mcp: MCP over HTTP for gateways, read-only, never cloud calls;
 * - admin: destructive HTTP calls (deleting a meeting) and the full MCP surface over HTTP
 *   (write tools, ask_meetings).
 *
 * Migration: with only TULSA_API_TOKEN set (today's env files), that one token keeps working
 * for every role, exactly as before, and Tulsa logs a warning until the four role tokens are set.
 */
export type TokenRole = 'api' | 'live' | 'mcp' | 'admin'

export interface TokenSet {
  api: Secret
  live: Secret
  mcp: Secret
  admin: Secret
  /** True when one legacy TULSA_API_TOKEN serves every role. */
  legacy: boolean
}

export const ROLE_ENV: Record<TokenRole, string> = {
  api: 'TULSA_API_TOKEN',
  live: 'TULSA_LIVE_TOKEN',
  mcp: 'TULSA_MCP_TOKEN',
  admin: 'TULSA_ADMIN_TOKEN'
}

/** Policy for role tokens (F16): long, varied, not a placeholder. `openssl rand -hex 32` passes. */
export function tokenProblem(value: string): string | null {
  if (value.length < 32) return 'must be at least 32 characters (use openssl rand -hex 32)'
  if (value.length > 512) return 'is too long'
  if (/\s/.test(value)) return 'must not contain spaces'
  if (/[<>]|openssl|changeme|example/i.test(value)) return 'looks like a placeholder'
  if (new Set(value).size < 10) return 'is not random enough (too few distinct characters)'
  return null
}

/**
 * Reads the tokens from the environment. Returns undefined when none is set (loopback-only
 * development without the HTTP API). Throws with the variable name, never the value.
 */
export function resolveTokens(env: Record<string, string | undefined>): TokenSet | undefined {
  const value = (role: TokenRole) => {
    const v = env[ROLE_ENV[role]]
    return v && v.length > 0 ? v : undefined
  }
  const roleTokens = (['live', 'mcp', 'admin'] as const).filter((r) => value(r) !== undefined)
  if (roleTokens.length === 0) {
    const api = value('api')
    if (!api) return undefined
    // Legacy: today's single token, today's rule (16+ characters).
    if (api.length < 16) throw new Error('TULSA_API_TOKEN must be at least 16 characters')
    // The .env.example placeholder copied as is would otherwise pass the length rule.
    if (/[<>\s]|openssl/i.test(api)) throw new Error('TULSA_API_TOKEN looks like a placeholder: generate one with openssl rand -hex 32')
    const s = new Secret(api)
    return { api: s, live: s, mcp: s, admin: s, legacy: true }
  }
  // Role mode: all four, each strong, all different. Half-configured is refused, so a
  // missing role never silently falls back to a more powerful token.
  const values = {} as Record<TokenRole, string>
  for (const role of ['api', 'live', 'mcp', 'admin'] as const) {
    const v = value(role)
    if (!v) throw new Error(`${ROLE_ENV[role]} is missing: once any role token is set, set all four (${Object.values(ROLE_ENV).join(', ')})`)
    const problem = tokenProblem(v)
    if (problem) throw new Error(`${ROLE_ENV[role]} ${problem}`)
    values[role] = v
  }
  if (new Set(Object.values(values)).size !== 4) throw new Error('The four role tokens must all be different')
  return { api: new Secret(values.api), live: new Secret(values.live), mcp: new Secret(values.mcp), admin: new Secret(values.admin), legacy: false }
}

/** IPv4 dotted quad -> 32-bit number, or null. */
function ipv4(host: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return null
  const [a = 0, b = 0, c = 0, d = 0] = m.slice(1).map(Number)
  if ([a, b, c, d].some((p) => p > 255)) return null
  return ((a << 24) >>> 0) + (b << 16) + (c << 8) + d
}

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (h === 'localhost' || h === '::1') return true
  const n = ipv4(h)
  return n !== null && n >>> 24 === 127
}

/** Tailscale addresses: 100.64.0.0/10 (CGNAT range Tailscale uses) and fd7a:115c:a1e0::/48. */
export function isTailscaleIp(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  const n = ipv4(h)
  if (n !== null) return n >>> 22 === (100 << 2) + 1 // 100.64.0.0/10
  return /^fd7a:115c:a1e0:/.test(h)
}

/**
 * F17: Tulsa speaks plain HTTP, so it may only listen on loopback or on the tailnet (which
 * encrypts). 0.0.0.0, :: and LAN or public addresses are refused.
 */
export function checkBindHost(host: string, variable: string): void {
  if (isLoopbackHost(host) || isTailscaleIp(host)) return
  throw new Error(`${variable} must be a loopback or Tailscale address (100.64.0.0/10), got "${host}": Tulsa speaks plain HTTP`)
}
