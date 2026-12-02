import type { TranscriptSegment } from '../domain/types.ts'

/**
 * Importers for transcripts that meeting tools already produce. No STT, no
 * network: an import always runs locally.
 *
 * Supported shapes (all synthetic in tests):
 * - WebVTT from Teams:   `<v Jane Doe>Hello</v>`
 * - WebVTT from Zoom:    `Jane Doe: Hello`
 * - SRT:                 `Jane Doe: Hello` or plain text
 * - Plain text (Meet docs, notes): `Jane Doe: Hello` per line, optional
 *   `[00:01:02]` / `00:01:02` timestamps at the start of a line
 */

export type ImportFormat = 'vtt' | 'srt' | 'txt'

export interface ImportedTranscript {
  format: ImportFormat
  segments: TranscriptSegment[]
  /** Label ("S1") -> name as written in the file. */
  speakerNames: Record<string, string>
}

export class ImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportError'
  }
}

export function detectFormat(fileName: string, content: string): ImportFormat {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.vtt') || content.trimStart().startsWith('WEBVTT')) return 'vtt'
  if (lower.endsWith('.srt')) return 'srt'
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'txt'
  if (/^\d+\s*\r?\n\d{2}:\d{2}:\d{2},\d{3}\s*-->/m.test(content)) return 'srt'
  return 'txt'
}

/** Whole-file work budget: about 30 hours of dense speech. Bigger inputs are refused. */
export const MAX_IMPORT_CHARS = 5_000_000
export const MAX_IMPORT_LINES = 200_000

export function importTranscript(fileName: string, content: string): ImportedTranscript {
  if (content.length > MAX_IMPORT_CHARS) throw new ImportError('Transcript file is too large to import')
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const format = detectFormat(fileName, text)
  const raw = format === 'vtt' ? parseVtt(text) : format === 'srt' ? parseSrt(text) : parseTxt(text)
  if (raw.length > MAX_IMPORT_LINES) throw new ImportError('Transcript has too many lines to import')
  if (raw.length === 0) throw new ImportError(`No transcript lines found in ${format} file`)
  // Subtitle cues are fragments of sentences and get merged; a text line is already a turn.
  return { format, ...labelSpeakers(format === 'txt' ? raw : mergeAdjacent(raw)) }
}

interface RawLine {
  speaker: string | undefined
  start: number
  end: number
  text: string
}

const MAX_CUE_CHARS = 10_000

const TIME_RANGE = /^((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/

export function parseTimestamp(ts: string): number {
  const parts = ts.replace(',', '.').split(':').map(Number)
  if (parts.some((p) => Number.isNaN(p))) throw new ImportError(`Bad timestamp "${ts}"`)
  return parts.reduce((acc, p) => acc * 60 + p, 0)
}

/** "Jane Doe: hello" -> ["Jane Doe", "hello"]; refuses URLs and long prefixes. */
function splitSpeakerPrefix(line: string): [string | undefined, string] {
  const m = /^([^:]{1,60}?):\s+(.+)$/.exec(line)
  if (!m || /https?$/i.test(m[1] ?? '') || /^\d+$/.test(m[1] ?? '')) return [undefined, line]
  return [m[1]?.trim(), m[2] ?? '']
}

/** Removes <...> tags with a linear scan (no regex backtracking). */
function stripTags(s: string): string {
  let out = ''
  let i = 0
  while (i < s.length) {
    const open = s.indexOf('<', i)
    if (open === -1) {
      out += s.slice(i)
      break
    }
    const close = s.indexOf('>', open + 1)
    if (close === -1) {
      out += s.slice(i)
      break
    }
    out += s.slice(i, open)
    i = close + 1
  }
  return out.trim()
}

/** Speaker of a WebVTT voice tag `<v Name>` or `<v.class Name>`, by linear scan. */
function voiceSpeaker(s: string): string | undefined {
  const start = s.indexOf('<v')
  if (start === -1) return undefined
  const close = s.indexOf('>', start + 2)
  if (close === -1) return undefined
  const tag = s.slice(start + 2, close)
  const space = tag.search(/\s/)
  if (space === -1) return undefined
  const name = tag.slice(space + 1).trim()
  return name || undefined
}

function parseCues(text: string, isVtt: boolean): RawLine[] {
  const out: RawLine[] = []
  const blocks = text.split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim() !== '')
    const idx = lines.findIndex((l) => TIME_RANGE.test(l.trim()))
    if (idx === -1) continue
    const m = TIME_RANGE.exec((lines[idx] ?? '').trim())
    if (!m?.[1] || !m[2]) continue
    const start = parseTimestamp(m[1])
    const end = parseTimestamp(m[2])
    const body = lines.slice(idx + 1)
    if (body.length === 0) continue
    let speaker: string | undefined
    // Cap cue length so no regex below sees unbounded input.
    const joined = body.join(' ').slice(0, MAX_CUE_CHARS)
    const voice = isVtt ? voiceSpeaker(joined) : undefined
    let content: string
    if (voice) {
      speaker = voice
      content = stripTags(joined)
    } else {
      ;[speaker, content] = splitSpeakerPrefix(stripTags(joined))
    }
    if (content) out.push({ speaker, start, end, text: content })
  }
  return out
}

export function parseVtt(text: string): RawLine[] {
  if (!text.trimStart().startsWith('WEBVTT')) throw new ImportError('Missing WEBVTT header')
  return parseCues(text, true)
}

export function parseSrt(text: string): RawLine[] {
  return parseCues(text, false)
}

const TXT_TIME = /^\[?((?:\d+:)?\d{1,2}:\d{2})\]?\s*/

export function parseTxt(text: string): RawLine[] {
  const out: RawLine[] = []
  let lastStart = 0
  for (const rawLine of text.split('\n')) {
    let line = rawLine.trim().slice(0, MAX_CUE_CHARS)
    if (!line) continue
    let start = lastStart
    const t = TXT_TIME.exec(line)
    if (t?.[1]) {
      start = parseTimestamp(t[1] + '.0')
      line = line.slice(t[0].length)
    }
    // Speaker on its own line followed by a timestamp is common in exports: "Jane Doe  0:01"
    const [speaker, content] = splitSpeakerPrefix(line)
    if (!content.trim()) continue
    const prev = out[out.length - 1]
    // An untimed line without a speaker continues the previous one. A timed one starts a new
    // segment (same speaker as before), so its timestamp is kept.
    if (speaker === undefined && prev && !t?.[1]) {
      prev.text += ' ' + content.trim()
      continue
    }
    out.push({ speaker: speaker ?? prev?.speaker, start, end: start, text: content.trim() })
    lastStart = start
  }
  // Without explicit ends, a line ends where the next one starts.
  for (let i = 0; i < out.length; i++) {
    const cur = out[i]
    const next = out[i + 1]
    if (cur && next && next.start > cur.start) cur.end = next.start
  }
  return out
}

function mergeAdjacent(lines: RawLine[]): RawLine[] {
  const out: RawLine[] = []
  for (const l of lines) {
    const prev = out[out.length - 1]
    // Unknown speakers are not merged: with no names, merging would collapse the whole
    // transcript into one segment and lose every timestamp.
    if (prev && l.speaker !== undefined && prev.speaker === l.speaker && l.start - prev.end <= 2) {
      prev.text += ' ' + l.text
      prev.end = Math.max(prev.end, l.end)
    } else {
      out.push({ ...l })
    }
  }
  return out
}

/** Assigns stable per-meeting labels S1, S2, ... in order of first appearance. */
function labelSpeakers(lines: RawLine[]): Pick<ImportedTranscript, 'segments' | 'speakerNames'> {
  const labels = new Map<string, string>()
  const speakerNames: Record<string, string> = {}
  const segments = lines.map((l) => {
    const key = l.speaker ?? ''
    let label = labels.get(key)
    if (!label) {
      label = `S${labels.size + 1}`
      labels.set(key, label)
      if (l.speaker) speakerNames[label] = l.speaker
    }
    return { speaker: label, start: l.start, end: l.end, text: l.text }
  })
  return { segments, speakerNames }
}
