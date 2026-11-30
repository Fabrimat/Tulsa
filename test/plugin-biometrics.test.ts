import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TulsaClient } from '../plugin/src/client.ts'
import { createApp, type App } from '../src/app.ts'
import { loadConfig } from '../src/config/config.ts'
import { createHttpServer } from '../src/http/server.ts'

const TOKEN = 'b'.repeat(32)
let dir: string
let app: App
let server: Server
let client: TulsaClient
let base: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tulsa-plugin-bio-'))
  app = createApp(
    loadConfig({
      TULSA_DATA_DIR: join(dir, 'data'),
      TULSA_MEMORY_ROOT: join(dir, 'memory'),
      TULSA_STT_PROVIDER: 'fake',
      TULSA_LLM_PROVIDER: 'fake',
      TULSA_API_TOKEN: TOKEN,
      TULSA_TEMPLATE_KEY: randomBytes(32).toString('base64'),
      TULSA_FACE_ANALYZER: 'fake'
    })
  )
  server = createHttpServer({ store: app.store, ingest: app.ingest, report: app.report, voiceprints: app.voiceprints, faces: app.faces, token: app.config.apiToken! })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  client = new TulsaClient({ url: base, token: TOKEN })
})
afterEach(async () => {
  await new Promise((r) => server.close(r))
  app.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('plugin people and identification over HTTP', () => {
  it('add person -> mark notified -> enroll face -> identify -> appearances in detail', async () => {
    const m = await client.createMeeting({ title: 'Video call', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: false, faceTracking: true } })
    // The fake analyzer reads synthetic tracks from the "video" file.
    mkdirSync(join(app.store.mediaDir, m.id), { recursive: true })
    writeFileSync(join(app.store.mediaDir, m.id, 'call.mp4'), JSON.stringify({ tracks: [{ track: 'F1', start: 2, end: 9, embedding: [1, 0, 0, 0, 0, 0, 0, 0] }] }))

    const ada = await client.addPerson('Ada Example')
    await expect(client.enroll(m.id, 'face', 'F1', ada.id)).rejects.toMatchObject({ status: 409 }) // nobody notified yet
    await client.recordNotified(m.id, ada.id, 'email')
    await client.enroll(m.id, 'face', 'F1', ada.id)
    const r = (await client.identify(m.id, 'face')) as { appearances: { name: string }[] }
    expect(r.appearances.map((a) => a.name)).toEqual(['Ada Example'])

    const d = await client.getMeeting(m.id)
    expect(d.faceAppearances).toHaveLength(1)
    expect(d.notices?.[0]?.notifiedAt).toBeTruthy()
    const people = await client.listPeople()
    expect(people[0]).toMatchObject({ displayName: 'Ada Example', biometricOptOut: false, templates: [{ kind: 'face' }] })

    await client.recordConsent(m.id, ada.id, 'refused')
    expect((await client.listPeople())[0]?.biometricOptOut).toBe(true)
    expect((await client.getMeeting(m.id)).faceAppearances).toEqual([])
  })

  it('validates people and notices', async () => {
    const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
    expect((await fetch(`${base}/people`, { method: 'POST', headers: auth, body: JSON.stringify({ displayName: '' }) })).status).toBe(400)
    const m = await client.createMeeting({ title: 'x', clientTag: 'internal', settings: { cloudProcessing: false, voiceprints: false, faceTracking: false } })
    const res = await fetch(`${base}/meetings/${m.id}/notices`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ personId: '00000000-0000-4000-8000-000000000000', notified: true })
    })
    expect(res.status).toBe(404)
  })
})
