import { log } from './log.ts'

let installed = false

/**
 * Last resort for long-running Tulsa processes (serve, MCP): an unhandled promise rejection is
 * logged (error name only, never content) instead of terminating the process and every live
 * session with it. Code should still catch its own errors; this only stops one miss from taking
 * all meetings down.
 */
export function installProcessGuards(): void {
  if (installed) return
  installed = true
  process.on('unhandledRejection', (reason) => {
    log('error', 'process.unhandled_rejection', { error: reason instanceof Error ? reason.name : typeof reason })
  })
}
