import type { LiveEvent } from './types.ts'

/**
 * Cheap, local signals that make an utterance worth a model call. Everything else is skipped:
 * most of a meeting should produce no pill and cost nothing. English and Italian.
 */
export type Signal = 'commitment' | 'decision' | 'question' | 'memory-term' | 'screen' | 'date-or-number'

const PATTERNS: [Signal, RegExp][] = [
  ['commitment', /\b(i'll|i will|i can|i'm going to|let me|we'll|we will|lo faccio|me ne occupo|ci penso io|mando io|preparo io|faccio io|entro (lunedi|martedi|mercoledi|giovedi|venerdi|domani))/i],
  ['decision', /\b(we (agreed|decided|agree)|decision|let's go with|deal|decidiamo|abbiamo deciso|d'accordo|siamo d'accordo|si fa cosi|confermato)\b/i],
  ['question', /\?\s*$|^(who|what|when|where|why|how|can|could|should|do|does|is|are|chi|cosa|quando|dove|perche|come|possiamo|dobbiamo)\b.*\?/i],
  ['date-or-number', /\b(\d{1,2}[/.-]\d{1,2}([/.-]\d{2,4})?|\d{4}-\d{2}-\d{2}|(january|february|march|april|may|june|july|august|september|october|november|december|gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre))\b/i]
]

export function signals(event: LiveEvent, memoryTerms: ReadonlySet<string> = new Set()): Signal[] {
  if (event.type === 'screen') return ['screen']
  const text = event.text.normalize('NFKD').replace(/[̀-ͯ]/g, '')
  const out = PATTERNS.filter(([, re]) => re.test(text)).map(([s]) => s)
  if (memoryTerms.size > 0) {
    for (const word of text.toLowerCase().match(/[a-z0-9][a-z0-9-]{3,}/g) ?? []) {
      if (memoryTerms.has(word)) {
        out.push('memory-term')
        break
      }
    }
  }
  return out
}
