import type { QueueItem, Topic } from '../types'

import { askOptions, askText } from './merges'

// Plain text for the copy buttons: enough to carry on in another session or paste to a person, without the pane around it.

export type CopyLabels = {
  now: string
  background: string
  decided: string
  pending: string
  asks: string
  outputs: string
  points: string
  question: string
  options: string
  replies: string
  decision: string
  reason: string
  report: string
}

// ``` fence lines are markup of the writer, not content: dropped on display and in copies; the text between them stays
export function stripFences(text: string): string {
  return text
    .split(/\r?\n/)
    .filter(line => !/^\s*```/.test(line))
    .join('\n')
}

export function topicText(t: Topic, L: CopyLabels): string {
  const out: string[] = [`${t.id}. ${t.title} (${t.status})`]
  const block = (label: string, lines: string[] | undefined, mark = '- ') => {
    if (lines === undefined || lines.length === 0) return
    out.push('', `${label}:`, ...lines.map(x => `${mark}${x}`))
  }
  if (t.line !== undefined && t.line !== '') out.push('', `${L.now}: ${t.line}`)
  if (t.background !== undefined && t.background !== '') out.push('', `${L.background}:`, stripFences(t.background))
  block(L.decided, t.decided)
  block(L.pending, t.pending)
  block(L.asks, t.asks?.map(a => {
    const opts = askOptions(a)
    return `${askText(a)}${opts.length > 0 ? ` [${opts.map(o => o.label).join(' | ')}]` : ''}`
  }))
  block(L.outputs, t.outputs)

  return out.join('\n')
}

export function queueItemText(i: QueueItem, L: CopyLabels): string {
  const out: string[] = [`${i.id} ${i.title}${i.topic !== undefined ? ` (topic ${i.topic})` : ''}`]
  if ((i.points ?? []).length > 0) out.push('', `${L.points}:`, ...(i.points ?? []).map(p => `- ${p}`))
  if (i.question !== undefined) out.push('', `${L.question}: ${i.question}`)
  if ((i.options ?? []).length > 0) out.push(`${L.options}: ${(i.options ?? []).map(o => o.label).join(' | ')}`)
  if (i.replies.length > 0) out.push('', `${L.replies}:`, ...i.replies.map(r => `- ${r.text}`))
  if (i.decision !== undefined) out.push('', `${L.decision}: ${i.decision}`)
  if (i.reason !== undefined) out.push('', `${L.reason}: ${i.reason}`)
  if (i.report !== undefined && i.report !== '') out.push('', `${L.report}:`, i.report)

  return out.join('\n')
}
