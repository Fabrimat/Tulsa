import type { ProcessingRow } from './client.ts'

/** One line per processing step, for the panel: "llm-report · cloud:anthropic". */
export function ledgerLines(rows: ProcessingRow[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of rows) {
    const line = `${r.step} · ${r.location}`
    if (!seen.has(line)) out.push(line)
    seen.add(line)
  }
  return out
}

/** True when any step ran outside the Tulsa host. */
export function leftHost(rows: ProcessingRow[]): boolean {
  return rows.some((r) => r.location !== 'local')
}
