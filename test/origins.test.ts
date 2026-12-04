import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { originAllowed, parseAppOrigin, parseAppOrigins } from '../src/config/origins.ts'

// Same vectors as server-rust/src/net.rs: keep both tables identical.
const VALID: [string, string][] = [
  ['https://tulsa-host.example-tailnet.ts.net', 'https://tulsa-host.example-tailnet.ts.net'],
  ['HTTPS://Tulsa-Host.Example-Tailnet.TS.NET', 'https://tulsa-host.example-tailnet.ts.net'],
  ['https://tulsa-host.example-tailnet.ts.net:443', 'https://tulsa-host.example-tailnet.ts.net'],
  ['https://tulsa-host.example-tailnet.ts.net:8443', 'https://tulsa-host.example-tailnet.ts.net:8443'],
  ['https://100.64.0.10', 'https://100.64.0.10'],
  ['http://127.0.0.1:5173', 'http://127.0.0.1:5173'],
  ['http://localhost:8080', 'http://localhost:8080'],
  ['http://[::1]:8080', 'http://[::1]:8080'],
  ['http://localhost:80', 'http://localhost']
]
const INVALID = [
  'null',
  'tulsa-host.example-tailnet.ts.net',
  'http://tulsa-host.example-tailnet.ts.net',
  'http://100.64.0.10:8787',
  'https://tulsa-host.example-tailnet.ts.net/',
  'https://tulsa-host.example-tailnet.ts.net/app/',
  'https://tulsa-host.example-tailnet.ts.net?x=1',
  'https://user@tulsa-host.example-tailnet.ts.net',
  'https://tulsa-host.example-tailnet.ts.net:0',
  'https://tulsa-host.example-tailnet.ts.net:99999',
  'https://tulsa-host.example-tailnet.ts.net:',
  'https://tulsa-host.example-tailnet.ts.net:08443',
  'https://',
  'https://-bad.example',
  'https://bad_host.example',
  'ws://localhost:8080',
  'file:///etc',
  'https://[::1',
  'https://1.2.3',
  'https://256.1.1.1',
  'https://010.0.0.1',
  'https://[::ffff:1.2.3.4]',
  'https://[::ffff:102:304]',
  'https://[0:0:0:0:0:ffff:6440:a]:8443',
  'https://\u212Aelvin.example',
  'https://tülsa.example'
]

describe('TULSA_APP_ORIGINS', () => {
  it('parses and normalizes like the Rust listener', () => {
    for (const [input, expected] of VALID) expect(parseAppOrigin(input), input).toBe(expected)
    for (const input of INVALID) expect(() => parseAppOrigin(input), input).toThrow(/TULSA_APP_ORIGINS/)
    // A Kelvin sign would lowercase to an ASCII 'k' in JavaScript: refused before folding.
    expect('\u212A'.toLowerCase()).toBe('k')
    expect(() => parseAppOrigin('https://\u212Aelvin.example')).toThrow(/TULSA_APP_ORIGINS/)
    expect(parseAppOrigin('https://[fd7a:115c:a1e0::5]')).toBe('https://[fd7a:115c:a1e0::5]')
    expect(parseAppOrigins(undefined)).toEqual([])
    expect(parseAppOrigins('  ')).toEqual([])
    expect(parseAppOrigins('https://a.example, http://127.0.0.1:3000,https://A.example')).toEqual(['https://a.example', 'http://127.0.0.1:3000'])
    expect(() => parseAppOrigins('https://a.example,,https://b.example')).toThrow()
    expect(() => parseAppOrigins('https://a.example,')).toThrow()
  })

  it('matches exactly one allowlisted Origin header', () => {
    const allowed = ['https://tulsa-host.example-tailnet.ts.net']
    const req = (origins: string[]) => ({ headersDistinct: origins.length ? { origin: origins } : {} }) as unknown as IncomingMessage
    expect(originAllowed(req([]), allowed)).toBe(true)
    expect(originAllowed(req(['https://tulsa-host.example-tailnet.ts.net']), allowed)).toBe(true)
    for (const origin of ['https://tulsa-host.example-tailnet.ts.net:443', 'https://tulsa-host.example-tailnet.ts.net/', 'https://evil.example', 'null']) {
      expect(originAllowed(req([origin]), allowed), origin).toBe(false)
    }
    expect(originAllowed(req(['https://tulsa-host.example-tailnet.ts.net', 'https://tulsa-host.example-tailnet.ts.net']), allowed)).toBe(false)
    expect(originAllowed(req(['https://tulsa-host.example-tailnet.ts.net']), [])).toBe(false)
  })
})
