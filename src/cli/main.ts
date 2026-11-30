#!/usr/bin/env node
import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { createApp } from '../app.ts'
import { createHttpServer } from '../http/server.ts'
import { log } from '../util/log.ts'

const USAGE = `tulsa <command> [options]

Commands:
  serve                                   Start the HTTP API (TULSA_BIND)
  create --title <t> --client <tag> --cloud yes|no [--project <tag>] [--at <iso>]
                                          Create a meeting; prints its id
  ingest <meeting-id> <file>              Import a .vtt/.srt/.txt transcript or transcribe media
  show <meeting-id>                       Print a meeting as JSON
  list [--client <tag>]                   List meetings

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
      at: { type: 'string' }
    }
  })

  const app = createApp()
  try {
    switch (command) {
      case 'serve': {
        if (!app.config.apiToken) throw new Error('serve needs TULSA_API_TOKEN (e.g. openssl rand -hex 32)')
        const server = createHttpServer({ store: app.store, ingest: app.ingest, token: app.config.apiToken })
        const { host, port } = app.config.bind
        await new Promise<void>((resolve) => server.listen(port, host, resolve))
        log('info', 'http.listening', { host, port })
        await new Promise<void>((resolve) => {
          process.once('SIGINT', resolve)
          process.once('SIGTERM', resolve)
        })
        server.close()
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
        if (!id || !file) throw new Error('usage: tulsa ingest <meeting-id> <file>')
        const t = await app.ingest.ingestUpload(id, basename(file), createReadStream(file))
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
