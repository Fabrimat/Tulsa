import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config/config.ts'

describe('loadConfig', () => {
  it('defaults to a loopback bind', () => {
    const c = loadConfig({})
    expect(c.bind).toEqual({ host: '127.0.0.1', port: 8787 })
  })

  it('requires a token for non-loopback binds, and binds only to loopback or Tailscale (F17)', () => {
    expect(() => loadConfig({ TULSA_BIND: '100.64.0.1:8787' })).toThrow(/TULSA_API_TOKEN/)
    expect(loadConfig({ TULSA_BIND: '100.64.0.1:8787', TULSA_API_TOKEN: 'x'.repeat(32) }).bind.port).toBe(8787)
    for (const bad of ['0.0.0.0:8787', '[::]:8787', '192.168.1.10:8787', '100.128.0.1:8787', '8.8.8.8:8787']) {
      expect(() => loadConfig({ TULSA_BIND: bad, TULSA_API_TOKEN: 'x'.repeat(32) }), bad).toThrow(/loopback or Tailscale/)
    }
  })

  it('never prints secrets', () => {
    const c = loadConfig({ ANTHROPIC_API_KEY: 'sk-ant-super-secret', DEEPGRAM_API_KEY: 'dg-super-secret' })
    const dumped = JSON.stringify(c) + inspect(c, { depth: 10 }) + String(c.llm.anthropicKey)
    expect(dumped).not.toContain('super-secret')
    expect(c.llm.anthropicKey?.reveal()).toBe('sk-ant-super-secret')
  })
})
