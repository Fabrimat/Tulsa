import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { ActionItem, Meeting, Report } from '../domain/types.ts'
import { requireStep, type Authorization } from '../privacy/policy.ts'
import { slugify } from '../util/ids.ts'

/**
 * Distilled meeting note for central memory (the memory index reads the
 * same ~/memory folder). Summary, decisions and action items only: no transcript,
 * no biometric information, no processing details beyond provenance.
 */
export function notePath(meeting: Meeting): string {
  const date = meeting.occurredAt.slice(0, 10)
  const slug = slugify(meeting.title) || 'meeting'
  return join('meetings', meeting.clientTag, `${date}-${slug}-${meeting.id.slice(0, 8)}.md`)
}

function yamlString(s: string): string {
  return JSON.stringify(s)
}

export function renderNote(meeting: Meeting, report: Report, items: ActionItem[]): string {
  const fm = [
    '---',
    `title: ${yamlString(meeting.title)}`,
    `date: ${meeting.occurredAt.slice(0, 10)}`,
    `client: ${meeting.clientTag}`,
    ...(meeting.projectTag ? [`project: ${meeting.projectTag}`] : []),
    `meeting_id: ${meeting.id}`,
    'source: tulsa',
    'type: meeting',
    `tags: [meeting, ${meeting.clientTag}${meeting.projectTag ? ', ' + meeting.projectTag : ''}]`,
    '---'
  ]
  const body = [`# ${meeting.title}`, '', '## Summary', '', report.summary.trim(), '']
  body.push('## Decisions', '')
  if (report.decisions.length === 0) body.push('None recorded.')
  for (const d of report.decisions) body.push(`- ${d.text}`)
  body.push('', '## Action items', '')
  if (items.length === 0) body.push('None recorded.')
  for (const i of items) {
    const meta = [i.owner && `owner: ${i.owner}`, i.due && `due: ${i.due}`, `status: ${i.status}`]
      .filter(Boolean)
      .join(', ')
    body.push(`- [${i.status === 'delivered' ? 'x' : ' '}] ${i.text} (${meta})`)
  }
  return [...fm, '', ...body, ''].join('\n')
}

/** Writes (or rewrites) the note atomically. Returns the path relative to the memory root. */
export async function writeNote(
  auth: Authorization,
  memoryRoot: string,
  meeting: Meeting,
  report: Report,
  items: ActionItem[]
): Promise<string> {
  requireStep(auth, 'memory-note')
  const rel = notePath(meeting)
  const root = resolve(memoryRoot)
  const abs = resolve(root, rel)
  if (relative(root, abs).startsWith('..')) throw new Error('Note path escapes the memory root')
  await mkdir(dirname(abs), { recursive: true })
  const tmp = `${abs}.tmp-${process.pid}`
  await writeFile(tmp, renderNote(meeting, report, items), { mode: 0o600 })
  await rename(tmp, abs)
  return rel
}
