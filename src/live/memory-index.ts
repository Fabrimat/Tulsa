import { readdir, readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { slugify } from '../util/ids.ts'

export interface MemoryHit {
  /** Path relative to the memory root. */
  path: string
  snippet: string
  score: number
}

const STOP = new Set(
  'the and for with that this from have will what when where which about into they them then than there their your ours our una uno che con per non del della delle degli dei nel nella sono come anche questo questa quello quella abbiamo meeting meetings summary decisions action items none recorded status proposed owner'.split(
    ' '
  )
)

function words(text: string): string[] {
  return (text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9][a-z0-9-]{3,}/g) ?? []).filter(
    (w) => !STOP.has(w)
  )
}

/**
 * Memory notes visible to a meeting: only its client's folder (meetings/<client>/), so another
 * client's notes can never reach a pill. Loaded once per session; tiny keyword index.
 */
export class MemoryIndex {
  readonly #notes: { path: string; text: string; words: Set<string> }[]
  /** Distinctive words of the client's notes: the pre-filter's "memory-term" signal. */
  readonly terms: ReadonlySet<string>

  private constructor(notes: { path: string; text: string }[]) {
    this.#notes = notes.map((n) => ({ ...n, words: new Set(words(n.text)) }))
    const counts = new Map<string, number>()
    for (const n of this.#notes) for (const w of n.words) counts.set(w, (counts.get(w) ?? 0) + 1)
    // Words in at most half the notes are distinctive enough to be worth a model call.
    const limit = Math.max(1, Math.floor(this.#notes.length / 2))
    this.terms = new Set([...counts].filter(([w, c]) => c <= limit && w.length >= 5).map(([w]) => w))
  }

  static empty(): MemoryIndex {
    return new MemoryIndex([])
  }

  static async load(memoryRoot: string, clientTag: string, opts: { excludeMeetingId?: string; maxNotes?: number } = {}): Promise<MemoryIndex> {
    const client = slugify(clientTag)
    if (!client) return MemoryIndex.empty()
    const root = resolve(memoryRoot)
    const dir = resolve(root, 'meetings', client)
    if (relative(join(root, 'meetings'), dir).startsWith('..')) return MemoryIndex.empty()
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.md')).sort().reverse()
    const notes: { path: string; text: string }[] = []
    for (const f of files.slice(0, opts.maxNotes ?? 200)) {
      const text = await readFile(join(dir, f), 'utf8').catch(() => '')
      if (opts.excludeMeetingId && text.includes(`meeting_id: ${opts.excludeMeetingId}`)) continue
      notes.push({ path: relative(root, join(dir, f)), text })
    }
    return new MemoryIndex(notes)
  }

  search(text: string, limit = 3): MemoryHit[] {
    const q = new Set(words(text))
    if (q.size === 0) return []
    return this.#notes
      .map((n) => {
        let score = 0
        for (const w of q) if (n.words.has(w)) score += this.terms.has(w) ? 2 : 0.5
        return { path: n.path, score, text: n.text }
      })
      .filter((h) => h.score >= 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((h) => ({ path: h.path, score: h.score, snippet: bestLines(h.text, q) }))
  }
}

/** The note's lines that share the most words with the query, frontmatter skipped. */
function bestLines(text: string, q: Set<string>): string {
  const body = text.replace(/^---[\s\S]*?---\n/, '')
  const lines = body.split('\n').filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('>'))
  const scored = lines.map((l) => ({ l, s: words(l).filter((w) => q.has(w)).length })).sort((a, b) => b.s - a.s)
  return scored
    .slice(0, 2)
    .map((x) => x.l.trim())
    .join(' / ')
    .slice(0, 400)
}
