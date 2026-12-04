#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { loadConfig } from '../config/config.ts'
import { createApp } from '../app.ts'
import { createHttpServer } from '../http/server.ts'
import { log } from '../util/log.ts'

const USAGE = `tulsa <command> [options]

Commands:
  serve                                   Start the HTTP API (TULSA_BIND)
  serve-server                            Start HTTP, live and MCP on one tailnet listener
  create --title <t> --client <tag> --cloud yes|no [--project <tag>] [--at <iso>]
                                          Create a meeting; prints its id
  ingest <meeting-id> <file> [--layout mixed|mic-system|room]
                                          Import a .vtt/.srt/.txt transcript or transcribe media
                                          (room: one microphone in the room, everyone diarized)
  show <meeting-id>                       Print a meeting as JSON
  list [--client <tag>]                   List meetings
  report <meeting-id>                     Write report, action items and memory note
  delete <meeting-id>                     Delete a meeting and its stored data (not its memory note)

  pills-eval [--model fake|claude|openai] [--budget-usd 5] [--repeat N] [--effort none|low|medium]
             [--min-interval-sec N] [--max-per-hour N] [--budget-ms N] <fixture.json>...
                                          (openai stops at the budget and reports spend)
  openai-models [--filter luna]           List OpenAI models available to OPENAI_API_KEY
                                          Replay synthetic meetings through the pill engine

Human-only actions (deliberately not available over MCP):
  approve <action-item-id>                Approve a proposed action item
  reject <action-item-id>                 Reject a proposed action item
  notified <meeting-id> <person-id> email|chat|in-person|calendar-invite|other
                                          Record that a person was notified
  consent <meeting-id> <person-id> given|refused|withdrawn
                                          Record a consent answer (refused/withdrawn opts out)
  people                                  List people, opt-outs and template metadata
  lift-opt-out <person-id>                Lift a person's biometric opt-out
  voice-enroll <meeting-id> <label> <person-id>
                                          Create a voice template from what <label> said
  voice-identify <meeting-id>             Name speakers by voice (notified people only)
  face-enroll <meeting-id> <track> <person-id>
                                          Create a face template from face track <track>
  face-identify <meeting-id>              Who is on camera when (notified people only)
  delete-templates <person-id> [voiceprint|face]
                                          Delete a person's biometric templates

Configuration comes from the environment; see .env.example.`

function yesNo(v: string | undefined, flag: string): boolean {
  if (v === 'yes' || v === 'true') return true
  if (v === 'no' || v === 'false') return false
  throw new Error(`${flag} must be yes or no (it has no default: choose explicitly)`)
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE)
    return 0
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      title: { type: 'string' },
      client: { type: 'string' },
      project: { type: 'string' },
      cloud: { type: 'string' },
      at: { type: 'string' },
      model: { type: 'string' },
      'budget-usd': { type: 'string' },
      repeat: { type: 'string' },
      filter: { type: 'string' },
      layout: { type: 'string' },
      effort: { type: 'string' },
      'min-interval-sec': { type: 'string' },
      'max-per-hour': { type: 'string' },
      'budget-ms': { type: 'string' }
    }
  })

  const app = command === 'serve-server'
    ? createApp(loadConfig({ ...process.env, TULSA_LOCAL_STT_WINDOW_SEC: process.env.TULSA_LOCAL_STT_WINDOW_SEC ?? '60' }))
    : createApp()
  try {
    switch (command) {
      case 'serve':
      case 'serve-server': {
        const serverMode = command === 'serve-server'
        const { installProcessGuards } = await import('../util/process-guards.ts')
        installProcessGuards()
        const tokens = app.config.tokens
        if (!tokens) throw new Error('serve needs tokens: TULSA_API_TOKEN, TULSA_LIVE_TOKEN, TULSA_MCP_TOKEN, TULSA_ADMIN_TOKEN (each: openssl rand -hex 32)')
        if (serverMode && tokens.legacy) throw new Error('serve-server requires four distinct role tokens')
        if (tokens.legacy) {
          // Migration path (F8): today's single token still works for every role, with a nudge.
          log('warn', 'auth.single_token', { hint: 'set TULSA_LIVE_TOKEN, TULSA_MCP_TOKEN and TULSA_ADMIN_TOKEN; see docs/DEPLOYMENT.md' })
        }
        // Shared by the HTTP API and /live: failed attempts from one address add up (F16).
        const { AuthThrottle } = await import('../util/throttle.ts')
        const throttle = new AuthThrottle()
        // Filled once the live sessions exist; the HTTP server asks it before deleting a meeting.
        const liveRef: { current?: { isLive(id: string): boolean } } = {}
        let mcpHandler: Promise<RequestListener> | undefined
        const mcp = serverMode ? async (req: IncomingMessage, res: ServerResponse) => {
          mcpHandler ??= import('../mcp/http.ts').then(({ createMcpHttpHandler }) => createMcpHttpHandler({
            store: app.store,
            report: app.report,
            ask: app.ask,
            onDecision: async (item) => { await app.report.writeMemoryNote(item.meetingId) },
            token: tokens.mcp,
            adminToken: tokens.admin,
            throttle
          }))
          const handler = await mcpHandler
          handler(req, res)
        } : undefined
        const server = createHttpServer({
          store: app.store,
          ingest: app.ingest,
          report: app.report,
          voiceprints: app.voiceprints,
          faces: app.faces,
          token: tokens.api,
          adminToken: tokens.admin,
          throttle,
          mcp,
          healthRss: serverMode,
          humanApprovals: serverMode,
          isLive: (id) => liveRef.current?.isLive(id) ?? false
        })
        const { LiveSessions } = await import('../live/session.ts')
        const swept = await LiveSessions.sweepOrphanFrames(app.store.mediaDir)
        if (swept) log('info', 'live.orphan_frames_removed', { folders: swept })
        const live = new LiveSessions({
          store: app.store,
          stt: app.live.stt,
          pillModel: app.live.pillModel,
          screen: app.live.screen,
          voiceprints: app.voiceprints,
          faces: app.faces,
          token: tokens.live,
          throttle,
          memoryRoot: app.config.memoryRoot,
          ownerName: app.config.ownerName,
          maxSessions: app.config.limits.liveSessions,
          allowedOrigins: app.config.appOrigins,
          quota: app.quota
        })
        liveRef.current = live
        server.on('upgrade', (req, socket, head) => {
          if (!live.handleUpgrade(req, socket, head)) socket.destroy()
        })
        const { port } = app.config.bind
        let { host } = app.config.bind
        if (serverMode && process.env.TULSA_BIND === undefined) {
          const { isTailscaleIp } = await import('../config/tokens.ts')
          const { stdout } = await promisify(execFile)('tailscale', ['ip', '-4'], { timeout: 5000 })
          host = stdout.trim()
          if (!isTailscaleIp(host)) throw new Error('No Tailscale IPv4 address found')
        }
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, host, resolve)
        })
        log('info', 'http.listening', { host, port })
        await new Promise<void>((resolve) => {
          process.once('SIGINT', resolve)
          process.once('SIGTERM', resolve)
        })
        const drained = new Promise<void>((resolve) => server.close(() => resolve()))
        await live.close()
        await drained
        return 0
      }
      case 'create': {
        if (!values.title || !values.client) throw new Error('--title and --client are required')
        const m = app.store.createMeeting({
          title: values.title,
          clientTag: values.client,
          projectTag: values.project,
          occurredAt: values.at,
          settings: { cloudProcessing: yesNo(values.cloud, '--cloud') }
        })
        console.log(m.id)
        return 0
      }
      case 'ingest': {
        const [id, file] = positionals
        if (!id || !file) throw new Error('usage: tulsa ingest <meeting-id> <file> [--layout mixed|mic-system|room]')
        const { CHANNEL_LAYOUTS } = await import('../stt/provider.ts')
        const layout = values.layout ?? 'mixed'
        if (!(CHANNEL_LAYOUTS as readonly string[]).includes(layout)) throw new Error('--layout must be mixed, mic-system or room')
        const t = await app.ingest.ingestUpload(id, basename(file), createReadStream(file), { layout: layout as 'mixed' | 'mic-system' | 'room' })
        console.log(JSON.stringify({ producedBy: t.producedBy, segments: t.segments.length, speakerNames: t.speakerNames }))
        return 0
      }
      case 'show': {
        const [id] = positionals
        const m = id ? app.store.getMeeting(id) : undefined
        if (!m) throw new Error('meeting not found')
        console.log(
          JSON.stringify(
            { meeting: m, transcript: app.store.getTranscript(m.id), processing: app.store.listProcessing(m.id) },
            null,
            2
          )
        )
        return 0
      }
      case 'list': {
        console.log(JSON.stringify(app.store.listMeetings({ clientTag: values.client }), null, 2))
        return 0
      }
      case 'pills-eval': {
        if (positionals.length === 0) throw new Error('usage: tulsa pills-eval [--model fake|claude] <fixture.json>...')
        const { loadFixture, runEval } = await import('../live/eval.ts')
        const { FakePillModel } = await import('../live/pill-model.ts')
        let model
        let meter: import('../llm/openai.ts').CostMeter | undefined
        if (values.model === 'openai') {
          const { OpenAIClient, CostMeter } = await import('../llm/openai.ts')
          const { OpenAIPillModel } = await import('../live/openai-pill-model.ts')
          if (!app.config.openai.apiKey) throw new Error('OPENAI_API_KEY is not set (put it in ~/.config/tulsa/env)')
          meter = new CostMeter(Number(values['budget-usd'] ?? 5))
          model = new OpenAIPillModel({
            client: new OpenAIClient({ apiKey: app.config.openai.apiKey, meter }),
            model: app.config.pills.model ?? app.config.openai.model,
            effort: (values.effort as 'none' | 'low' | 'medium' | undefined) ?? 'none'
          })
        } else if (values.model === 'claude') {
          const { ClaudePillModel } = await import('../live/claude-pill-model.ts')
          const { DEFAULT_MODEL } = await import('../report/anthropic.ts')
          if (!app.config.llm.anthropicKey) throw new Error('ANTHROPIC_API_KEY is not set')
          model = new ClaudePillModel({
            apiKey: app.config.llm.anthropicKey,
            model: app.config.pills.model ?? app.config.llm.model ?? DEFAULT_MODEL,
            effort: app.config.pills.effort
          })
        } else model = new FakePillModel()
        const once = await Promise.all(positionals.map((p) => loadFixture(p)))
        const repeat = Math.max(1, Math.min(20, Number(values.repeat ?? 1)))
        const fixtures = Array.from({ length: repeat }, () => once).flat()
        let r
        try {
          // Engine knobs for tuning; unset means the engine's defaults (what production uses).
          const num = (v: string | undefined) => (v === undefined ? undefined : Number(v))
          const opts = {
            ...(values['min-interval-sec'] !== undefined ? { minIntervalMs: Number(values['min-interval-sec']) * 1000 } : {}),
            ...(values['max-per-hour'] !== undefined ? { maxPerHour: num(values['max-per-hour']) } : {}),
            ...(values['budget-ms'] !== undefined ? { budgetMs: num(values['budget-ms']) } : {})
          }
          r = await runEval(fixtures, model, opts)
        } catch (err) {
          if ((err as Error).name !== 'BudgetExceededError') throw err
          console.log(`stopped: ${(err as Error).message}`)
          return 1
        } finally {
          if (meter) console.log(`spend: ${meter.spentUsd.toFixed(4)} USD over ${meter.calls} call(s); tokens in ${meter.usage.promptTokens} (cached ${meter.usage.cachedTokens}), out ${meter.usage.completionTokens}`)
        }
        const pct = (n: number) => `${Math.round(n * 100)}%`
        console.log(`model: ${model.name}`)
        for (const f of r.fixtures) {
          console.log(
            `  ${f.name.padEnd(20)} pills ${String(f.pills.length).padStart(2)}  matched ${f.matched}/${f.expected}  false ${f.falsePills}  forbidden ${f.forbiddenHits.length}  calls ${f.stats.modelCalls}  late ${f.stats.dropped.late}  max context ${f.stats.maxContextChars} chars`
          )
          for (const p of f.pills) console.log(`      [${Math.round(p.triggerAt / 1000)}s +${p.latencyMs}ms] ${p.kind}: ${p.text}`)
        }
        console.log(
          `false pills/hour ${r.falsePillsPerHour.toFixed(1)}  precision ${pct(r.precision)}  recall ${pct(r.recall)}  latency p50 ${r.latencyP50}ms p95 ${r.latencyP95}ms  forbidden hits ${r.forbiddenHits}`
        )
        return 0
      }
      case 'openai-models': {
        const { OpenAIClient } = await import('../llm/openai.ts')
        if (!app.config.openai.apiKey) throw new Error('OPENAI_API_KEY is not set (put it in ~/.config/tulsa/env)')
        const ids = await new OpenAIClient({ apiKey: app.config.openai.apiKey }).listModels()
        const f = values.filter?.toLowerCase()
        console.log(ids.filter((id) => !f || id.toLowerCase().includes(f)).join('\n'))
        return 0
      }
      case 'report': {
        const [id] = positionals
        if (!id) throw new Error('usage: tulsa report <meeting-id>')
        const r = await app.report.generate(id)
        console.log(
          JSON.stringify(
            { summary: r.report.summary, decisions: r.report.decisions, actionItems: r.actionItems, notePath: r.notePath ?? null },
            null,
            2
          )
        )
        return 0
      }
      case 'delete': {
        const [id] = positionals
        if (!id || !app.store.getMeeting(id)) throw new Error('meeting not found')
        await app.ingest.deleteMeeting(id)
        console.log(JSON.stringify({ deleted: id }))
        return 0
      }
      case 'people': {
        const optedOut = new Set(app.store.biometricOptOuts())
        const people = app.store.listPeople().map((p) => ({
          ...p,
          biometricOptOut: optedOut.has(p.id),
          templates: app.store.listTemplates(p.id)
        }))
        console.log(JSON.stringify(people, null, 2))
        return 0
      }
      case 'approve':
      case 'reject': {
        // F3: a person at the terminal on the server. Agents use the bot flow, with its single-use reference.
        const [itemId] = positionals
        if (!itemId) throw new Error(`usage: tulsa ${command} <action-item-id>`)
        const item = await app.report.decide(itemId, command === 'approve' ? 'approved' : 'rejected')
        console.log(JSON.stringify({ actionItem: item }, null, 2))
        return 0
      }
      case 'notified': {
        const [meetingId, personId, channel] = positionals
        const channels = ['email', 'chat', 'in-person', 'calendar-invite', 'other'] as const
        if (!meetingId || !personId || !channels.includes(channel as (typeof channels)[number])) {
          throw new Error(`usage: tulsa notified <meeting-id> <person-id> ${channels.join('|')}`)
        }
        if (!app.store.getMeeting(meetingId) || !app.store.getPerson(personId)) throw new Error('meeting or person not found')
        console.log(JSON.stringify({ notice: app.store.recordNotified(meetingId, personId, channel as (typeof channels)[number]) }, null, 2))
        return 0
      }
      case 'consent': {
        const [meetingId, personId, answer] = positionals
        const answers = ['given', 'refused', 'withdrawn'] as const
        if (!meetingId || !personId || !answers.includes(answer as (typeof answers)[number])) {
          throw new Error(`usage: tulsa consent <meeting-id> <person-id> ${answers.join('|')}`)
        }
        if (!app.store.getMeeting(meetingId) || !app.store.getPerson(personId)) throw new Error('meeting or person not found')
        console.log(JSON.stringify({ notice: app.store.recordConsent(meetingId, personId, answer as (typeof answers)[number]) }, null, 2))
        return 0
      }
      case 'lift-opt-out': {
        const [personId] = positionals
        if (!personId || !app.store.getPerson(personId)) throw new Error('person not found')
        app.store.liftBiometricOptOut(personId)
        console.log(JSON.stringify({ personId, biometricOptOut: false }))
        return 0
      }
      case 'voice-enroll': {
        const [id, label, personId] = positionals
        if (!id || !label || !personId) throw new Error('usage: tulsa voice-enroll <meeting-id> <label> <person-id>')
        if (!app.voiceprints) throw new Error('voiceprints need TULSA_TEMPLATE_KEY and TULSA_VOICE_MODEL')
        console.log(JSON.stringify(await app.voiceprints.enroll(id, label, personId), null, 2))
        return 0
      }
      case 'voice-identify': {
        const [id] = positionals
        if (!id) throw new Error('usage: tulsa voice-identify <meeting-id>')
        if (!app.voiceprints) throw new Error('voiceprints need TULSA_TEMPLATE_KEY and TULSA_VOICE_MODEL')
        console.log(JSON.stringify(await app.voiceprints.identify(id), null, 2))
        return 0
      }
      case 'face-enroll': {
        const [id, track, personId] = positionals
        if (!id || !track || !personId) throw new Error('usage: tulsa face-enroll <meeting-id> <track> <person-id>')
        if (!app.faces) throw new Error('faces need TULSA_TEMPLATE_KEY and a face analyzer')
        console.log(JSON.stringify(await app.faces.enroll(id, track, personId), null, 2))
        return 0
      }
      case 'face-identify': {
        const [id] = positionals
        if (!id) throw new Error('usage: tulsa face-identify <meeting-id>')
        if (!app.faces) throw new Error('faces need TULSA_TEMPLATE_KEY and a face analyzer')
        console.log(JSON.stringify(await app.faces.identify(id), null, 2))
        return 0
      }
      case 'delete-templates': {
        const [personId, kind] = positionals
        if (!personId || !app.store.getPerson(personId)) throw new Error('person not found')
        if (kind !== undefined && kind !== 'voiceprint' && kind !== 'face') throw new Error('kind must be voiceprint or face')
        console.log(JSON.stringify({ deleted: app.store.deleteTemplatesOf(personId, kind) }))
        return 0
      }
      default:
        console.error(USAGE)
        return 2
    }
  } finally {
    app.close()
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`tulsa: ${(err as Error).message}`)
    process.exit(1)
  }
)
