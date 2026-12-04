import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ledgerLines, leftHost, TulsaApiError, TulsaClient } from '../plugin/src/client.ts'
import { createApp, type App } from '../src/app.ts'
import { loadConfig } from '../src/config/config.ts'
import { createHttpServer } from '../src/http/server.ts'

const TOKEN = 'p'.repeat(32)
let dir: string
let app: App
let server: Server
let client: TulsaClient

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-plugin-'))
  app = createApp(
    loadConfig({
      TULSA_DATA_DIR: join(dir, 'data'),
      TULSA_MEMORY_ROOT: join(dir, 'memory'),
      TULSA_STT_PROVIDER: 'fake',
      TULSA_LLM_PROVIDER: 'fake',
      TULSA_API_TOKEN: TOKEN
    })
  )
  server = createHttpServer({ store: app.store, ingest: app.ingest, report: app.report, token: app.config.apiToken! })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  client = new TulsaClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, token: TOKEN })
})
afterEach(async () => {
  await new Promise((r) => server.close(r))
  app.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('plugin TulsaClient against the real HTTP API', () => {
  it('create -> upload a local file -> report -> detail with ledger', async () => {
    const m = await client.createMeeting({
      title: 'Synthetic plugin run',
      clientTag: 'internal',
      settings: { cloudProcessing: false, voiceprints: false, faceTracking: false }
    })
    const file = join(dir, 'teams.vtt')
    writeFileSync(file, readFileSync(join(import.meta.dirname, 'fixtures', 'teams.vtt')))
    expect(await client.upload(m.id, file)).toMatchObject({ producedBy: 'import:vtt', segments: 3 })

    const r = await client.report(m.id)
    expect(r.actionItems).toHaveLength(2)
    // The note path uses the server's separator (Windows runs this test too).
    expect(r.notePath).toMatch(/^meetings[\\/]internal[\\/]/)

    const d = await client.getMeeting(m.id)
    expect(d.report?.decisions).toHaveLength(1)
    expect(ledgerLines(d.processing)).toEqual(['import · local', 'llm-report · local', 'memory-note · local'])
    expect(leftHost(d.processing)).toBe(false)
    expect((await client.listMeetings()).map((x) => x.id)).toEqual([m.id])

    const updated = await client.updateSettings(m.id, { faceTracking: true })
    expect(updated.settings.faceTracking).toBe(true)
  })

  it('surfaces API errors with status and message', async () => {
    const bad = new TulsaClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'wrong' })
    await expect(bad.listMeetings()).rejects.toMatchObject({ status: 401 })
    const m = await client.createMeeting({
      title: 'x',
      clientTag: 'acme',
      settings: { cloudProcessing: false, voiceprints: false, faceTracking: false }
    })
    const err = await client.report(m.id).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TulsaApiError)
    expect((err as TulsaApiError).status).toBe(409)
  })

  it('refuses non-http URLs and directories', async () => {
    expect(() => new TulsaClient({ url: 'file:///etc/passwd', token: 'x' })).toThrow(/http/)
    await expect(client.upload('id', dir)).rejects.toThrow(/Not a file/)
  })

  it('flags cloud steps', () => {
    expect(leftHost([{ step: 'stt', location: 'cloud:deepgram', at: 'now' }])).toBe(true)
  })
})

describe('plain http only to loopback and Tailscale (F17)', () => {
  it('allows loopback, Tailscale and MagicDNS over http, anything over https', async () => {
    const { plainHttpAllowed } = await import('../plugin/src/client.ts')
    for (const h of ['127.0.0.1', 'localhost', '[::1]', '100.101.102.103', 'tulsa', 'tulsa.tail1234.ts.net', '[fd7a:115c:a1e0::5]']) {
      expect(plainHttpAllowed(h), h).toBe(true)
    }
    for (const h of ['192.168.1.20', '10.0.0.5', 'tulsa.example.com', '100.128.0.1', '8.8.8.8', '[2001:db8::1]']) {
      expect(plainHttpAllowed(h), h).toBe(false)
    }
    expect(() => new TulsaClient({ url: 'http://tulsa.example.com', token: TOKEN })).toThrow(/Plain http/)
    expect(() => new TulsaClient({ url: 'https://tulsa.example.com', token: TOKEN })).not.toThrow()
  })
})
