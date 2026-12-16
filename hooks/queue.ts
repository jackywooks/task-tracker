import type { Ask, AskOption, QueueItem, QueueState } from '../types'

import { askOptions, askText } from './merges'

// Review queue logic, pure: no engine, no atoms. register.tsx reads the atoms into a QueueData, calls these, writes it back.

export const REPORT_MAX = 6000
export const REPLY_MAX = 1500
export const REPLIES_MAX = 30
export const POINT_MAX = 400
export const POINTS_MAX = 8
// Reviewed / dropped items kept for the "Reviewed" section; unfinished items are never cut
export const CLOSED_KEEP = 50

// Flags of the current round (from the user's last prompt): something was kept / closed / dropped, the open item was closed, the
// user asked to stop going through the rest
export type QueueRound = { handled: boolean; closedAsking: boolean; paused: boolean }
export type QueueData = { items: QueueItem[]; seq: number; round: QueueRound; migrated: boolean }
export const emptyRound = (): QueueRound => ({ handled: false, closedAsking: false, paused: false })

const STATES: QueueState[] = ['new', 'asking', 'done', 'dropped']

export const isOpen = (i: QueueItem): boolean => i.state === 'new' || i.state === 'asking'

const text = (x: unknown): string => (typeof x === 'string' ? x.trim() : '')
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s)
const num = (id: string): number => {
  const n = Number(id.replace(/^R/, ''))
  return Number.isFinite(n) ? n : 0
}

export function toOptions(raw: unknown): AskOption[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(opt => {
    if (!opt || typeof opt !== 'object') return []
    const r = opt as Record<string, unknown>
    const label = text(r.label)
    if (label === '') return []
    const one: AskOption = { label }
    if (text(r.reply) !== '') one.reply = text(r.reply)
    return [one]
  })
}

function toPoints(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw
    .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    .slice(0, POINTS_MAX)
    .map(x => cut(x.trim(), POINT_MAX))
}

// Read an item back from the store or an atom; anything malformed is dropped
export function toQueueItem(raw: unknown): QueueItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const id = text(o.id)
  if (!/^R\d+$/.test(id) || !STATES.includes(o.state as QueueState)) return undefined
  const item: QueueItem = {
    id,
    source: o.source === 'claude' ? 'claude' : 'agent',
    title: typeof o.title === 'string' ? o.title : '',
    state: o.state as QueueState,
    replies: (Array.isArray(o.replies) ? o.replies : []).flatMap(r => {
      const x = r as Record<string, unknown> | null
      if (!x || typeof x.text !== 'string' || typeof x.at !== 'number') return []
      return [x.unsent === true ? { text: x.text, at: x.at, unsent: true as const } : { text: x.text, at: x.at }]
    }),
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
  }
  for (const key of ['topic', 'agentId', 'runKey', 'report', 'question', 'askText', 'decision', 'reason'] as const) {
    if (typeof o[key] === 'string' && o[key] !== '') item[key] = o[key] as string
  }
  if (o.outcome === 'failed' || o.outcome === 'stopped') item.outcome = o.outcome
  const points = toPoints(o.points)
  if (points !== undefined) item.points = points
  const options = toOptions(o.options)
  if (options.length > 0) item.options = options
  if (o.urgent === true) item.urgent = true
  if (o.unsent === true) item.unsent = true
  if (typeof o.seen === 'number' && o.seen > 0) item.seen = o.seen
  for (const key of ['askedAt', 'closedAt'] as const) {
    if (typeof o[key] === 'number') item[key] = o[key] as number
  }

  return item
}

export function toQueueData(items: unknown, seq: unknown, round: unknown, migrated: unknown = false): QueueData {
  const list = (Array.isArray(items) ? items : []).map(toQueueItem).filter((x): x is QueueItem => x !== undefined)
  const r = round && typeof round === 'object' ? (round as Record<string, unknown>) : {}
  const top = list.reduce((n, i) => Math.max(n, num(i.id)), 0)

  return {
    items: list,
    seq: Math.max(typeof seq === 'number' && Number.isFinite(seq) ? seq : 0, top),
    round: { handled: r.handled === true, closedAsking: r.closedAsking === true, paused: r.paused === true },
    migrated: migrated === true,
  }
}

// Closed items past the limit go, oldest first; open items stay no matter how many
export function prune(d: QueueData): void {
  const closed = d.items.filter(i => !isOpen(i)).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0) || num(b.id) - num(a.id))
  const gone = new Set(closed.slice(CLOSED_KEEP).map(i => i.id))
  if (gone.size > 0) d.items = d.items.filter(i => !gone.has(i.id))
}

export const asking = (d: QueueData): QueueItem | undefined => d.items.find(i => i.state === 'asking')

// urgent first, then oldest first
export function fresh(d: QueueData): QueueItem[] {
  return d.items.filter(i => i.state === 'new').sort((a, b) => Number(b.urgent === true) - Number(a.urgent === true) || num(a.id) - num(b.id))
}

export const unhandled = (i: QueueItem): number => Math.max(0, i.replies.length - (i.seen ?? 0))
// replies the model has already been given (a model request clears all the unsent marks at once, so these are the earlier ones)
export const deliveredReplies = (i: QueueItem): number => i.replies.filter(r => r.unsent !== true).length
export const deliveredUnhandled = (i: QueueItem): number => Math.max(0, deliveredReplies(i) - (i.seen ?? 0))

// A model request of the main loop is about to be sent: whatever arrived before it is now in front of the model
export function markDelivered(d: QueueData): boolean {
  let changed = false
  for (const i of d.items) {
    if (i.unsent === true) {
      delete i.unsent
      changed = true
    }
    for (const r of i.replies) {
      if (r.unsent === true) {
        delete r.unsent
        changed = true
      }
    }
  }

  return changed
}

function create(d: QueueData, now: number, fields: Omit<QueueItem, 'id' | 'state' | 'replies' | 'createdAt'>): QueueItem {
  d.seq = Math.max(d.seq, ...d.items.map(i => num(i.id))) + 1
  const item: QueueItem = { ...fields, id: `R${d.seq}`, state: 'new', replies: [], createdAt: now }
  d.items.push(item)
  prune(d)

  return item
}

// A subagent's report. The same agent reporting again (a SendMessage resume) updates its earlier item while that is
// still unreviewed (its points go, they described the old result); otherwise it is a new item.
export function enqueueReport(
  d: QueueData,
  now: number,
  r: { agentId: string; runKey?: string; title: string; topic?: string; text: string; outcome?: 'failed' | 'stopped' },
): { item: QueueItem; updated: boolean } {
  const report = cut(r.text, REPORT_MAX)
  const old = [...d.items].reverse().find(i => i.source === 'agent' && i.agentId === r.agentId && i.state === 'new')
  if (old !== undefined) {
    if (report !== '') old.report = report
    else delete old.report
    if (r.outcome !== undefined) old.outcome = r.outcome
    else delete old.outcome
    // the old points, question and options described the old result
    delete old.points
    delete old.question
    delete old.options
    old.unsent = true
    if (r.runKey !== undefined) old.runKey = r.runKey

    return { item: old, updated: true }
  }
  const fields: Omit<QueueItem, 'id' | 'state' | 'replies' | 'createdAt'> = { source: 'agent', title: r.title, agentId: r.agentId, unsent: true }
  if (r.runKey !== undefined) fields.runKey = r.runKey
  if (r.topic !== undefined) fields.topic = r.topic
  if (report !== '') fields.report = report
  if (r.outcome !== undefined) fields.outcome = r.outcome

  return { item: create(d, now, fields), updated: false }
}

// set_topics asks[]: each becomes a new item. The same topic and ask text is never queued twice, also after it was closed or
// reworded (the key is the original ask text); a repeat that matches a closed item is reported back in `skipped`.
export function enqueueAsks(
  d: QueueData,
  now: number,
  topic: { id: string; title: string },
  asks: { question: string; options: AskOption[] }[],
): { made: QueueItem[]; skipped: QueueItem[] } {
  const made: QueueItem[] = []
  const skipped: QueueItem[] = []
  for (const a of asks) {
    const same = d.items.find(i => i.topic === topic.id && (i.askText ?? i.question) === a.question)
    if (same !== undefined) {
      if (!isOpen(same)) skipped.push(same)
      continue
    }
    const fields: Omit<QueueItem, 'id' | 'state' | 'replies' | 'createdAt'> = {
      source: 'claude',
      title: cut(a.question.replace(/\s+/g, ' '), 60),
      topic: topic.id,
      question: a.question,
      askText: a.question,
    }
    if (a.options.length > 0) fields.options = a.options
    made.push(create(d, now, fields))
  }

  return { made, skipped }
}

// Once: the asks of unfinished topics (an old pane, or a plugin updated in place) become queue items
export function migrateAsks(d: QueueData, now: number, topics: { id: string; title: string; status: string; asks?: Ask[] }[]): void {
  if (d.migrated) return
  d.migrated = true
  for (const t of topics) {
    if (t.status === 'done' || t.asks === undefined) continue
    enqueueAsks(d, now, t, t.asks.map(a => ({ question: askText(a), options: askOptions(a) })))
  }
}

// Messages the engine itself writes (agent notices, other sessions, system notes) start like this
const SYSTEM_SHAPES = ['<task-notification>', '<agent-message', 'Another Claude session sent a message', '[SYSTEM NOTIFICATION']

// Whether a submitted prompt is the person's own typing: the terminal, the Remote Control bridge, an SDK host's turn, or a
// plugin that submitted it as the person's words. `unclassified` (the engine could not attest the source, e.g. a same-user
// socket) counts too unless the text has one of the known system shapes. Notifications, scheduled firings, other sessions'
// messages and every other plugin's prompt are not. An input with no origin (the test kit passes none) counts only if it says asUser.
export function isUserPrompt(e: {
  origin?: { kind: string; asUser?: boolean }
  isMeta?: boolean
  command?: unknown
  asUser?: unknown
  text?: string
}): boolean {
  if (e.isMeta === true || e.command !== undefined) return false
  const o = e.origin
  if (o === undefined) return e.asUser === true
  if (o.kind === 'unclassified') {
    const head = (e.text ?? '').trimStart()
    return !SYSTEM_SHAPES.some(x => head.startsWith(x))
  }
  return o.kind === 'composer' || o.kind === 'bridge' || o.kind === 'sdk' || (o.kind === 'plugin' && o.asUser === true)
}

// The user's words while an item is open with them: truncated, the oldest go past the limit. Unsent until a model request follows.
export function recordReply(d: QueueData, replyText: string, now: number): boolean {
  const it = asking(d)
  const body = replyText.trim()
  if (it === undefined || body === '') return false
  it.replies.push({ text: cut(body, REPLY_MAX), at: now, unsent: true })
  while (it.replies.length > REPLIES_MAX) {
    it.replies.shift()
    it.seen = Math.max(0, (it.seen ?? 0) - 1)
  }

  return true
}

export const label = (i: QueueItem): string => `${i.id} "${cut(i.title, 60)}"`

// One-call state line for every review_queue result
export function statusLine(d: QueueData): string {
  const a = asking(d)
  const f = fresh(d)
  const parts = [
    a === undefined
      ? 'Asking now: nothing.'
      : `Asking now: ${label(a)}${unhandled(a) > 0 ? ` (the user replied ${unhandled(a)}x; not yet handled)` : ' (waiting for the user)'}.`,
    `Not yet reviewed: ${f.length}${f[0] !== undefined ? `; next: ${label(f[0])}${f[0].urgent ? ' (urgent)' : ''}` : ''}.`,
  ]

  return parts.join(' ')
}

// What Claude needs in hand to go through one item with the user
export function detail(i: QueueItem): string {
  const lines = [`${label(i)}${i.topic !== undefined ? ` (topic ${i.topic})` : ''}${i.outcome !== undefined ? ` [agent ${i.outcome}]` : ''}`]
  for (const p of i.points ?? []) lines.push(`- ${p}`)
  if ((i.points ?? []).length === 0 && i.report !== undefined) lines.push(`Result: ${cut(i.report, 3000)}`)
  if (i.question !== undefined) lines.push(`Question: ${i.question}`)
  if (i.options !== undefined) lines.push(`Options: ${i.options.map(o => o.label).join(' | ')}`)

  return lines.join('\n')
}

const asObjects = (v: unknown): Record<string, unknown>[] =>
  (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')

function find(d: QueueData, id: string): QueueItem {
  const it = d.items.find(i => i.id === id)
  if (it === undefined) throw new Error(`There is no queue item ${id || '(no id given)'}.`)
  return it
}

function finish(d: QueueData, it: QueueItem, state: 'done' | 'dropped', why: string, now: number): void {
  if (!isOpen(it)) throw new Error(`${it.id} is already ${it.state}.`)
  if (it.state === 'asking') d.round = { ...d.round, handled: true, closedAsking: true }
  it.state = state
  it.closedAt = now
  it.seen = it.replies.length
  if (state === 'done') it.decision = why
  else it.reason = why
}

// The review_queue call. Order: keep, close, drop, add, update, ask — so "close this one, open the next" is one call.
// Throws on the first problem (the caller then writes nothing). Returns the lines to show the model.
export function applyOps(d: QueueData, input: Record<string, unknown>, now: number): string[] {
  const out: string[] = []
  const toAsk: string[] = []

  for (const o of asObjects(input.keep)) {
    const it = find(d, text(o.id))
    if (it.state !== 'asking') throw new Error(`keep: ${it.id} is not open with the user (it is ${it.state}).`)
    if (text(o.reason) === '') throw new Error(`keep: say why ${it.id} stays open (reason).`)
    // only what the model has been given counts as dealt with; a reply that arrived after stays unhandled
    it.seen = deliveredReplies(it)
    d.round.handled = true
    out.push(`Kept ${it.id} open: ${text(o.reason)}`)
  }
  for (const o of asObjects(input.close)) {
    const it = find(d, text(o.id))
    if (text(o.decision) === '') throw new Error(`close: ${it.id} needs the decision (what the user decided).`)
    finish(d, it, 'done', text(o.decision), now)
    out.push(`Closed ${it.id}: ${text(o.decision)}`)
  }
  for (const o of asObjects(input.drop)) {
    const it = find(d, text(o.id))
    if (text(o.reason) === '') throw new Error(`drop: ${it.id} needs the reason it needs no review.`)
    finish(d, it, 'dropped', text(o.reason), now)
    out.push(`Dropped ${it.id}: ${text(o.reason)}`)
  }
  if (typeof input.pause === 'string' && input.pause.trim() !== '') {
    d.round.paused = true
    out.push(`Paused: ${input.pause.trim()}. The rest of the queue waits until you ask the next item.`)
  }
  for (const o of asObjects(input.add)) {
    const title = text(o.title)
    if (title === '') throw new Error('add: a title is required.')
    const fields: Omit<QueueItem, 'id' | 'state' | 'replies' | 'createdAt'> = { source: 'claude', title }
    if (text(o.topic) !== '') fields.topic = text(o.topic)
    const points = toPoints(o.points)
    if (points !== undefined && points.length > 0) fields.points = points
    if (text(o.question) !== '') fields.question = text(o.question)
    const options = toOptions(o.options)
    if (options.length > 0) fields.options = options
    if (o.urgent === true) fields.urgent = true
    const it = create(d, now, fields)
    out.push(`Added ${label(it)}`)
    if (o.ask === true) toAsk.push(it.id)
  }
  for (const o of asObjects(input.update)) {
    const it = find(d, text(o.id))
    if (!isOpen(it)) throw new Error(`update: ${it.id} is already ${it.state}.`)
    if ('title' in o && text(o.title) !== '') it.title = text(o.title)
    if ('topic' in o) {
      if (text(o.topic) === '') delete it.topic
      else it.topic = text(o.topic)
    }
    if ('points' in o) {
      const points = toPoints(o.points) ?? []
      if (points.length === 0) delete it.points
      else it.points = points
    }
    if ('question' in o) {
      if (text(o.question) === '') delete it.question
      else it.question = text(o.question)
    }
    if ('options' in o) {
      const options = toOptions(o.options)
      if (options.length === 0) delete it.options
      else it.options = options
    }
    if ('urgent' in o) {
      if (o.urgent === true) it.urgent = true
      else delete it.urgent
    }
    out.push(`Updated ${it.id}${it.report !== undefined ? `\nThe agent's result, for the points: ${cut(it.report.replace(/\s+/g, ' '), 1500)}` : ''}`)
  }
  const askIds = [...(Array.isArray(input.ask) ? input.ask : input.ask === undefined ? [] : [input.ask])].map(x =>
    typeof x === 'string' ? x.trim() : text((x as Record<string, unknown> | null)?.id),
  )
  for (const id of [...askIds, ...toAsk]) {
    const it = find(d, id)
    if (it.state === 'asking') continue
    if (it.state !== 'new') throw new Error(`ask: ${it.id} is already ${it.state}; add a new item instead.`)
    const open = asking(d)
    if (open !== undefined) {
      throw new Error(`ask: ${label(open)} is still open with the user. Close, drop or keep it first (in the same call is fine), then ask ${it.id}.`)
    }
    it.state = 'asking'
    it.askedAt = now
    d.round.paused = false
    out.push(`Now asking ${it.id}. Present it to the user in this reply: background, then the result, then ONE question.\n${detail(it)}`)
  }

  return out
}

// What the model still owes the queue, written into the saved record for an external Stop hook to read. Only what has
// been delivered counts: an agent result or a reply that arrived after the last model request is not in front of the
// model yet (it will be at the next request), so nothing is demanded for it. Empty = nothing owed.
export function stopReasons(d: QueueData): string[] {
  const reasons: string[] = []
  const a = asking(d)
  const bare = d.items.filter(i => i.state === 'new' && i.source === 'agent' && i.unsent !== true && (i.points ?? []).length === 0)
  if (bare.length > 0) {
    reasons.push(
      `${bare.map(i => `${i.id} (${cut((i.report ?? '').replace(/\s+/g, ' '), 400) || 'no text'})`).join('; ')}: agent result(s) queued with no points yet. Call review_queue update with points (2-5 short result lines) and, if the user must decide something, question + options; or drop (with a reason) what the user need not see.`,
    )
  }
  if (a !== undefined && deliveredUnhandled(a) > 0) {
    const last = a.replies.filter(r => r.unsent !== true).slice(-1)[0]
    reasons.push(
      `${a.id} is open with the user and they replied ("${cut(last?.text ?? '', 300)}") but nothing dealt with it. Call review_queue close (id + the decision) if they answered it, drop (id + reason) if it is no longer needed, or keep (id + reason) if their message was not an answer and it is still waiting.`,
    )
  }
  const next = fresh(d)[0]
  if (d.round.closedAsking && !d.round.paused && a === undefined && next !== undefined) {
    reasons.push(
      `You closed the item that was open and ${next.id} is next of ${fresh(d).length} not yet reviewed. Call review_queue ask ${next.id} (or drop it with a reason if it needs no review) and go through it with the user in this same reply: background, result, ONE question. If the user asked to stop or moved to another subject, say so and call review_queue pause with the reason instead.`,
    )
  }

  return reasons
}

// For /compact: every unfinished item in full, with the user's last reply
export function queueLines(items: QueueItem[]): string[] {
  const lines: string[] = []
  const open = items.filter(isOpen)
  if (open.length > 0) {
    lines.push(
      'Review queue: keep every unfinished item below in the summary, with the user\'s last reply; the pane keeps them too. Go through them one at a time with review_queue.',
    )
  }
  for (const i of open) {
    lines.push(`- [${i.id}] ${i.title} (${i.state === 'asking' ? 'asking now' : 'not yet reviewed'}${i.urgent ? ', urgent' : ''}${i.topic !== undefined ? `, topic ${i.topic}` : ''})`)
    for (const p of i.points ?? []) lines.push(`  Point: ${p}`)
    if ((i.points ?? []).length === 0 && i.report !== undefined) lines.push(`  Result: ${cut(i.report.replace(/\s+/g, ' '), 600)}`)
    if (i.question !== undefined) lines.push(`  Question: ${i.question}`)
    const last = i.replies[i.replies.length - 1]
    if (last !== undefined) lines.push(`  User's last reply: ${last.text}${unhandled(i) > 0 ? ' (not yet handled)' : ''}`)
  }

  return lines
}
