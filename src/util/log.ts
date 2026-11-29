/**
 * Minimal structured logger. Policy: log ids, counts, durations and statuses.
 * Never log transcript text, audio, report content, names from meetings or secrets.
 * Fields are a flat record of primitives to make that easy to review.
 */
export type LogValue = string | number | boolean | null | undefined
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

let minLevel: LogLevel = (process.env.TULSA_LOG_LEVEL as LogLevel | undefined) ?? 'info'

export function setLogLevel(level: LogLevel): void {
  minLevel = level
}

export function log(level: LogLevel, event: string, fields: Record<string, LogValue> = {}): void {
  if (ORDER[level] < ORDER[minLevel]) return
  const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...fields })
  // Always stderr: stdout belongs to CLI output and the MCP stdio transport.
  console.error(line)
}
