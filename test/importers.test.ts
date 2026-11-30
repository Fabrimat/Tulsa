import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectFormat, ImportError, importTranscript, parseTimestamp } from '../src/ingest/importers.ts'

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8')

describe('importTranscript', () => {
  it('reads Teams VTT voice tags and merges adjacent cues of one speaker', () => {
    const t = importTranscript('teams.vtt', fixture('teams.vtt'))
    expect(t.format).toBe('vtt')
    expect(t.speakerNames).toEqual({ S1: 'Alex Sample', S2: 'Blake Example' })
    expect(t.segments).toHaveLength(3)
    expect(t.segments[1]).toEqual({
      speaker: 'S2',
      start: 5,
      end: 11,
      text: 'Morning. I can prepare the release notes by Thursday. And I will check the build.'
    })
  })

  it('reads Zoom VTT "Name: text" cues', () => {
    const t = importTranscript('zoom.vtt', fixture('zoom.vtt'))
    expect(t.speakerNames).toEqual({ S1: 'Alex Sample', S2: 'Casey Placeholder' })
    expect(t.segments[1]?.text).toBe("The demo went well, let's keep the format.")
    expect(t.segments[1]?.start).toBe(3.5)
  })

  it('reads SRT with comma milliseconds', () => {
    const t = importTranscript('meeting.srt', fixture('meeting.srt'))
    expect(t.format).toBe('srt')
    expect(t.segments.map((s) => s.speaker)).toEqual(['S1', 'S2'])
    expect(t.segments[0]?.end).toBe(2.5)
  })

  it('reads plain text with timestamps and continuation lines', () => {
    const t = importTranscript('meet.txt', fixture('meet.txt'))
    expect(t.format).toBe('txt')
    expect(t.speakerNames).toEqual({ S1: 'Alex Sample', S2: 'Erin Madeup' })
    expect(t.segments[1]).toMatchObject({ speaker: 'S2', start: 6, end: 15, text: "I'll draft the plan. It should be ready next week." })
  })

  it('keeps unlabeled text as one anonymous speaker', () => {
    const t = importTranscript('notes.txt', 'Just some text without speakers.\nAnd a second line.')
    expect(t.speakerNames).toEqual({})
    expect(t.segments).toHaveLength(1)
    expect(t.segments[0]?.speaker).toBe('S1')
  })

  it('does not treat URLs as speakers', () => {
    const t = importTranscript('x.txt', 'see https: //example.com for details')
    expect(t.speakerNames).toEqual({})
  })

  it('rejects empty input', () => {
    expect(() => importTranscript('x.vtt', 'WEBVTT\n\n')).toThrow(ImportError)
  })

  it('handles BOM and CRLF', () => {
    const t = importTranscript('zoom.vtt', '\uFEFF' + fixture('zoom.vtt').replace(/\n/g, '\r\n'))
    expect(t.segments).toHaveLength(2)
  })
})

describe('helpers', () => {
  it('parses timestamps', () => {
    expect(parseTimestamp('01:02:03.500')).toBe(3723.5)
    expect(parseTimestamp('02:03,250')).toBe(123.25)
  })
  it('detects formats', () => {
    expect(detectFormat('a.bin', 'WEBVTT\n')).toBe('vtt')
    expect(detectFormat('a', '1\n00:00:00,000 --> 00:00:01,000\nx')).toBe('srt')
    expect(detectFormat('a.txt', 'x')).toBe('txt')
  })
})

describe('robustness', () => {
  it('handles a pathological voice tag quickly', () => {
    const evil = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n<v' + '.a'.repeat(50_000) + ' x'
    const started = Date.now()
    try {
      importTranscript('evil.vtt', evil)
    } catch {
      // either result is fine; it must just be fast
    }
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('work budget', () => {
  it('refuses oversized files and stays fast on many tags', () => {
    expect(() => importTranscript('big.txt', 'x'.repeat(5_000_001))).toThrow(/too large/)
    const many = 'WEBVTT\n\n' + Array.from({ length: 2000 }, (_, i) => `00:00:${String(i % 60).padStart(2, '0')}.000 --> 00:00:${String(i % 60).padStart(2, '0')}.500\n<v A${i % 3}>` + '<b>x</b>'.repeat(50) + '</v>').join('\n\n')
    const started = Date.now()
    importTranscript('many.vtt', many)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})
