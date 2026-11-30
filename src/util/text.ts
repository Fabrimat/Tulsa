/**
 * Makes meeting-derived text (transcript excerpts, LLM output) safe to embed as a
 * single inline Markdown value: one line, no block syntax, no front-matter
 * delimiters, no links or HTML, bounded length. The text stays readable; it just
 * cannot change the structure of the document it is put in.
 */
export function inlineSafe(input: string | undefined, max = 500): string {
  if (!input) return ''
  let s = input
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // Backslash first, so input like "\\[" cannot cancel our escape.
  s = s.replace(/[\\<>[\]()`|*_~]/g, (c) => `\\${c}`)
  // Defang anything a renderer could autolink: every "://", "www." and "@".
  // Tokens use escaped brackets so they can never form a link or a reference definition.
  s = s
    .replace(/:\/\//g, '\\[:\\]//')
    .replace(/www\./gi, (m) => m.slice(0, 3) + '\\[.\\]')
    .replace(/@/g, '\\[at\\]')
  s = s.replace(/^[#>\-+=\s]+/, '')
  s = s.replace(/-{3,}/g, '--')
  return s.length > max ? s.slice(0, max - 3) + '...' : s
}
