import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config/config.ts'

describe('loadConfig', () => {
  it('defaults to a loopback bind', () => {
    const c = loadConfig({})
    expect(c.bind).toEqual({ host: '127.0.0.1', port: 8787 })
  })

  it('requires a token for non-loopback binds', () => {
    expect(() => loadConfig({ TULSA_BIND: '0.0.0.0:8787' })).toThrow(/TULSA_API_TOKEN/)
    expect(loadConfig({ TULSA_BIND: '100.64.0.1:8787', TULSA_API_TOKEN: 'x'.repeat(32) }).bind.port).toBe(8787)
  })

  it('never prints secrets', () => {
    const c = loadConfig({ ANTHROPIC_API_KEY: 'sk-ant-super-secret', DEEPGRAM_API_KEY: 'dg-super-secret' })
    const dumped = JSON.stringify(c) + inspect(c, { depth: 10 }) + String(c.llm.anthropicKey)
    expect(dumped).not.toContain('super-secret')
    expect(c.llm.anthropicKey?.reveal()).toBe('sk-ant-super-secret')
  })
})
