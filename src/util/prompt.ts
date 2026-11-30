/**
 * Untrusted text (participants' words, on-screen text, notes) goes into prompts between tags such
 * as <meeting>…</meeting>. Replacing angle brackets with look-alikes means it can never close or
 * open a tag. Deterministic, so append-only prompt prefixes stay cacheable.
 */
export function untrusted(text: string): string {
  return text.replace(/</g, '‹').replace(/>/g, '›')
}
