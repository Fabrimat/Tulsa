import { isIPv4, isIPv6 } from 'node:net'
import type { IncomingMessage } from 'node:http'

/**
 * TULSA_APP_ORIGINS: comma-separated browser origins (`https://host[:port]`, http only for a
 * loopback host) allowed to open `/live`. Same rules as the Rust listener (server-rust/src/net.rs),
 * so both servers keep one client contract. Returns the lowercase serialization browsers send.
 */
export function parseAppOrigins(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') return []
  const origins: string[] = []
  for (const entry of raw.split(',')) {
    const origin = parseAppOrigin(entry.trim())
    if (!origins.includes(origin)) origins.push(origin)
  }
  return origins
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function parseAppOrigin(entry: string): string {
  const invalid = () => new Error(`TULSA_APP_ORIGINS entries must be https://host[:port] (http only for loopback), got ${JSON.stringify(entry)}`)
  // ASCII only, like Rust's to_ascii_lowercase: toLowerCase would fold a Kelvin sign into 'k'.
  if ([...entry].some((c) => c.charCodeAt(0) > 0x7f)) throw invalid()
  const lower = entry.toLowerCase()
  const split = lower.indexOf('://')
  if (split < 0) throw invalid()
  const scheme = lower.slice(0, split)
  const authority = lower.slice(split + 3)
  if ((scheme !== 'https' && scheme !== 'http') || authority === '' || /[/?#@\\%\s]/.test(authority)) throw invalid()
  let host: string
  let port: string | undefined
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close < 0) throw invalid()
    const address = authority.slice(1, close)
    // Embedded IPv4 forms serialize differently across implementations: refuse them.
    if (address.includes('.') || !isIPv6(address)) throw invalid()
    host = `[${new URL(`http://[${address}]`).hostname.slice(1, -1)}]`
    // IPv4-mapped (::ffff:a.b.c.d in any spelling): use the IPv4 form instead.
    if (/^\[::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}\]$/.test(host)) throw invalid()
    const after = authority.slice(close + 1)
    if (after !== '') {
      if (!after.startsWith(':')) throw invalid()
      port = after.slice(1)
    }
  } else {
    const colon = authority.lastIndexOf(':')
    host = colon < 0 ? authority : authority.slice(0, colon)
    port = colon < 0 ? undefined : authority.slice(colon + 1)
    if (host.length > 253 || !host.split('.').every((label) => LABEL.test(label))) throw invalid()
  }
  let portNumber: number | undefined
  if (port !== undefined) {
    portNumber = Number(port)
    if (!/^[1-9][0-9]*$/.test(port) || portNumber > 65535) throw invalid()
  }
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  if (scheme === 'http' && !loopback) {
    throw new Error(`TULSA_APP_ORIGINS entries must use https unless the host is loopback, got ${JSON.stringify(entry)}`)
  }
  if (!host.startsWith('[') && /^[0-9.]+$/.test(host) && !isIPv4(host)) throw invalid()
  // Browsers omit the default port when they serialize an origin.
  const defaultPort = scheme === 'https' ? 443 : 80
  return portNumber !== undefined && portNumber !== defaultPort ? `${scheme}://${host}:${portNumber}` : `${scheme}://${host}`
}

/**
 * Whether a `/live` upgrade may proceed: no Origin (a native client), or exactly one Origin
 * equal to an allowlisted origin. `null` and repeated Origin headers never match.
 */
export function originAllowed(req: IncomingMessage, allowed: readonly string[]): boolean {
  const values = req.headersDistinct.origin
  if (values === undefined || values.length === 0) return true
  const [origin] = values
  return values.length === 1 && origin !== undefined && allowed.includes(origin)
}
