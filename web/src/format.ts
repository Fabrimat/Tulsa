import type { ProcessingRow } from '../../plugin/src/client.ts'

/** One line per processing step: "llm-report · cloud:anthropic". */
export function ledgerLines(rows: readonly ProcessingRow[]): string[] {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const row of rows) {
    const line = `${row.step} · ${row.location}`
    if (!seen.has(line)) lines.push(line)
    seen.add(line)
  }
  return lines
}

/** True when any step ran outside the Tulsa host. */
export function leftHost(rows: readonly ProcessingRow[]): boolean {
  return rows.some((row) => row.location !== 'local')
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
}

export function formatSeconds(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export const statusLabel = (status: string): string => status.charAt(0).toUpperCase() + status.slice(1)
