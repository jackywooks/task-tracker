import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, ToolCallResult } from 'claude-code'

import { groupLinks, groupedPayload, singlePayload, writeRich } from './clipboard'
import type { GroupNames, GroupedPayload } from './clipboard'

import { addParked, changeParked, groupParked, loadParked, stamp as parkedStamp, whereAmI } from './parked'
import type { Parked, ParkedStatus } from './parked'

import {
  RECORD_PREFIX,
  isEmptyData,
  loadRecords,
  pickFallback,
  pruneRecords,
  saveRecord,
  toRecord,
} from './persist'
import type { PaneData } from './persist'

import { applyMergeStates, askOptions, askText, checkPrs, fillMode, isPrUrl, optionReply } from './merges'

import {
  applyOps,
  emptyRound,
  markDelivered,
  migrateAsks,
  asking as askingItem,
  enqueueAsks,
  enqueueReport,
  fresh as freshItems,
  isOpen,
  isUserPrompt,
  prune as pruneQueue,
  queueLines,
  recordReply,
  statusLine,
  stopReasons,
  toQueueData,
  unhandled,
} from './queue'
import type { QueueData } from './queue'

import { queueItemText, stripFences, topicText } from './copytext'
import type { CopyLabels } from './copytext'

import type { AgentRun, AgentRunStatus, Ask, LocalChange, QueueItem, QueueState, SessionLink, Topic, TopicStatus } from '../types'

const PANE = 'task-tracker'
const TOPICS_TOOL: string = 'mcp__task-tracker__set_topics'
const SUMMARY_TOOL: string = 'mcp__task-tracker__set_agent_summary'
const SESSION_TOOL: string = 'mcp__task-tracker__set_session'
const PARK_TOOL: string = 'mcp__task-tracker__park_prompt'
const LIST_PARKED_TOOL: string = 'mcp__task-tracker__list_parked'
const UPDATE_PARKED_TOOL: string = 'mcp__task-tracker__update_parked'
const QUEUE_TOOL: string = 'mcp__task-tracker__review_queue'

const topics = atom({ plugin: 'task-tracker', key: 'topics' } as const, [])
const now = atom({ plugin: 'task-tracker', key: 'now' } as const, '')
const updatedAt = atom({ plugin: 'task-tracker', key: 'updatedAt' } as const, '')
const expanded = atom({ plugin: 'task-tracker', key: 'expanded' } as const, [])
const agents = atom({ plugin: 'task-tracker', key: 'agents' } as const, [])
// Review queue: the items, the id counter (ids are never reused), this round's flags, and whether the asks of an older pane were moved in
// One atom for all of it, so a change is computed from the current value in one `update` and nothing overwrites another change
const queue = atom({ plugin: 'task-tracker', key: 'queue' } as const, { items: [], seq: 0, round: { handled: false, closedAsking: false, paused: false }, migrated: false })
const summary = atom({ plugin: 'task-tracker', key: 'summary' } as const, '')
const testing = atom({ plugin: 'task-tracker', key: 'testing' } as const, [])
const created = atom({ plugin: 'task-tracker', key: 'created' } as const, [])
const merges = atom({ plugin: 'task-tracker', key: 'merges' } as const, [])
const changes = atom({ plugin: 'task-tracker', key: 'changes' } as const, [])
// Urls of awaiting-merge PRs that GitHub reports closed without merging (shown with a `closed` badge)
const closedMerges = atom({ plugin: 'task-tracker', key: 'closedMerges' } as const, [])
// Section ids the person flipped away from their default (Local changes defaults to folded, the rest to open)
const flipped = atom({ plugin: 'task-tracker', key: 'flipped' } as const, [])
const copied = atom({ plugin: 'task-tracker', key: 'copied' } as const, '')
// Parked prompts live in $.store (all repos, all sessions); this counter only redraws the pane after a write
const parkedTick = atom({ plugin: 'task-tracker', key: 'parkedTick' } as const, 0)
// Group ids the person flipped away from their default (current repo / session open, others folded; 'asked:<repo>' shows asked items)
const parkedFlipped = atom({ plugin: 'task-tracker', key: 'parkedFlipped' } as const, [])

// Pane persistence: when the pane was put back from the store ('' = it was not), whether the last write failed (store
// full), and the one record offered for a one-click restore when no record carries this session's id
const restoredNote = atom({ plugin: 'task-tracker', key: 'restoredNote' } as const, '')
const saveWarning = atom({ plugin: 'task-tracker', key: 'saveWarning' } as const, false)
const restoreOffer = atom({ plugin: 'task-tracker', key: 'restoreOffer' } as const, [])

const FOLDED_BY_DEFAULT = ['changes', 'qdone', 'tdone']

const AGENT_KEEP = 20

const AGENT_ICON: Record<AgentRunStatus, string> = {
  running: '🔄',
  done: '✅',
  aborted: '⛔',
  error: '❌',
}

const ICON: Record<TopicStatus, string> = {
  doing: '👉',
  waiting: '❓',
  blocked: '⏳',
  todo: '⬜',
  done: '✅',
}

const STATUSES: TopicStatus[] = ['doing', 'waiting', 'blocked', 'todo', 'done']

function shortModel(model: string): string {
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '')
}

function elapsed(from: number, to: number): string {
  const s = Math.max(0, Math.round((to - from) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${m % 60}m`
}

// The terminal does not render Markdown: drop `code` / **bold** marks, keep only the last two segments of long paths (URLs untouched)
const LONG_PATH = /(?:[A-Za-z]:)?(?:[\\/][^\\/\s，。、；）)]+){3,}[\\/]?/g

function clean(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .split(/(\s+)/)
    .map(word =>
      word.includes('://')
        ? word
        : word.replace(LONG_PATH, path => `…/${path.split(/[\\/]/).filter(Boolean).slice(-2).join('/')}`),
    )
    .join('')
}

const URL = /https?:\/\/[^\s)）】，。、；]+/g

// GitHub links show as a short name (repo#123); clicking opens the original link
function shortUrl(url: string): string {
  const gh = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d+)/)
  if (gh) return `${gh[2]}#${gh[3]}`
  return url.replace(/^https?:\/\//, '').slice(0, 40)
}

type Segment = { text: string; href?: string }

function segments(text: string): Segment[] {
  const body = clean(text)
  const out: Segment[] = []
  let last = 0
  for (const match of body.matchAll(URL)) {
    const at = match.index ?? 0
    if (at > last) out.push({ text: body.slice(last, at) })
    out.push({ text: shortUrl(match[0]), href: match[0] })
    last = at + match[0].length
  }
  if (last < body.length) out.push({ text: body.slice(last) })
  return out
}

function strings(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const list = raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
  return list
}

// asks[] items are strings or {question, options: [{label, reply?}]}; a question without usable options stays a plain string
function toAsks(raw: unknown): Ask[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: Ask[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim() !== '') out.push(item)
      continue
    }
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const question = typeof o.question === 'string' ? o.question.trim() : ''
    if (question === '') continue
    const options = (Array.isArray(o.options) ? o.options : []).flatMap(opt => {
      if (!opt || typeof opt !== 'object') return []
      const r = opt as Record<string, unknown>
      const label = typeof r.label === 'string' ? r.label.trim() : ''
      if (label === '') return []
      const one: { label: string; reply?: string } = { label }
      if (typeof r.reply === 'string' && r.reply.trim() !== '') one.reply = r.reply.trim()
      return [one]
    })
    out.push(options.length > 0 ? { question, options } : question)
  }
  return out
}

function toLink(raw: unknown): SessionLink | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const url = typeof o.url === 'string' ? o.url.trim() : ''
  if (url === '') return undefined
  const label = typeof o.label === 'string' && o.label.trim() !== '' ? o.label.trim() : shortUrl(url)
  const link: SessionLink = { label, url }
  if (typeof o.note === 'string' && o.note.trim() !== '') link.note = o.note.trim()
  if (typeof o.kind === 'string' && o.kind.trim() !== '') link.kind = o.kind.trim()
  if (typeof o.parent === 'string' && o.parent.trim() !== '') link.parent = o.parent.trim()
  if (typeof o.topic === 'string' && o.topic.trim() !== '') link.topic = o.topic.trim()
  return link
}

// Merge by url: a repeated url replaces the old entry in place (so re-labelling works), new ones go last
function mergeLinks(list: SessionLink[], raw: unknown, remove: string[]): SessionLink[] {
  const incoming = (Array.isArray(raw) ? raw : []).map(toLink).filter((x): x is SessionLink => x !== undefined)
  const next = [...list]
  for (const link of incoming) {
    const at = next.findIndex(one => one.url === link.url)
    if (at < 0) next.push(link)
    else next[at] = link
  }
  return next.filter(one => !remove.includes(one.url))
}

function toChange(raw: unknown): LocalChange | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const label = typeof o.label === 'string' ? o.label.trim() : ''
  if (label === '') return undefined
  const change: LocalChange = { label }
  if (typeof o.detail === 'string' && o.detail.trim() !== '') change.detail = o.detail.trim()
  if (typeof o.path === 'string' && o.path.trim() !== '') change.path = o.path.trim()
  if (o.cleanup === true) change.cleanup = true
  return change
}

// Merge by label: a repeated label replaces the old entry in place
function mergeChanges(list: LocalChange[], raw: unknown, remove: string[]): LocalChange[] {
  const incoming = (Array.isArray(raw) ? raw : []).map(toChange).filter((x): x is LocalChange => x !== undefined)
  const next = [...list]
  for (const change of incoming) {
    const at = next.findIndex(one => one.label === change.label)
    if (at < 0) next.push(change)
    else next[at] = change
  }
  return next.filter(one => !remove.includes(one.label))
}

function toTopic(raw: unknown): Topic | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const id = typeof o.id === 'string' ? o.id.trim() : ''
  if (id === '') return undefined
  const topic: Topic = {
    id,
    title: typeof o.title === 'string' ? o.title : '',
    status: STATUSES.includes(o.status as TopicStatus) ? (o.status as TopicStatus) : 'todo',
  }
  if (typeof o.line === 'string' && o.line) topic.line = o.line
  if (typeof o.background === 'string' && o.background) topic.background = o.background
  for (const key of ['decided', 'outputs', 'pending'] as const) {
    const list = strings(o[key])
    if (list !== undefined) topic[key] = list
  }
  const asks = toAsks(o.asks)
  if (asks !== undefined) topic.asks = asks
  return topic
}

// Merge by id: given fields overwrite, omitted ones are kept; new topics go last
function merge(list: Topic[], incoming: Topic[], raw: Record<string, unknown>[]): Topic[] {
  const next = [...list]
  incoming.forEach((topic, i) => {
    const at = next.findIndex(one => one.id === topic.id)
    if (at < 0) {
      next.push(topic)
      return
    }
    const old = next[at] as Topic
    const given = raw[i] ?? {}
    const merged: Topic = { ...old, status: 'status' in given ? topic.status : old.status }
    if ('title' in given && topic.title) merged.title = topic.title
    for (const key of ['line', 'background', 'decided', 'outputs', 'pending', 'asks'] as const) {
      if (!(key in given)) continue
      const value = topic[key]
      if (value === undefined || (Array.isArray(value) && value.length === 0)) delete merged[key]
      else (merged as Record<string, unknown>)[key] = value
    }
    next[at] = merged
  })
  return next
}

// On /compact, hand the board to the summary so the compacted conversation still has the topic record
function boardText(
  title: string,
  list: Topic[],
  runs: AgentRun[],
  session: { summary: string; testing: SessionLink[]; created: SessionLink[]; merges: SessionLink[]; changes: LocalChange[] },
  queueItems: QueueItem[],
): string {
  const lines = [
    `[${title} pane (task-tracker)] This is the record of this session's topics; the pane survives compaction. In the summary, keep every topic below in full: status, what was decided, outputs and what is left. Before continuing, align with it, and update it with set_topics / set_session when things change.`,
  ]
  for (const t of list) {
    lines.push(`- [${t.id}] ${t.title} (${t.status})${t.line ? `: ${t.line}` : ''}`)
    if (t.background) lines.push(`  Background: ${t.background}`)
    for (const d of t.decided ?? []) lines.push(`  Decided: ${d}`)
    for (const o of t.outputs ?? []) lines.push(`  Output: ${o}`)
    for (const p of t.pending ?? []) lines.push(`  Pending: ${p}`)
    for (const a of t.asks ?? []) {
      const opts = askOptions(a)
      lines.push(`  Ask: ${askText(a)}${opts.length > 0 ? ` [options: ${opts.map(x => x.label).join(' | ')}]` : ''}`)
    }
    for (const run of runs.filter(r => r.topic === t.id && r.summary?.length)) {
      lines.push(`  agent "${run.description}": ${(run.summary ?? []).join('; ')}`)
    }
  }
  lines.push(...queueLines(queueItems))
  if (session.summary !== '') lines.push(`Session summary: ${session.summary}`)
  for (const t of session.testing) lines.push(`Testing: ${t.label} ${t.url}${t.note ? ` (${t.note})` : ''}`)
  for (const c of session.created) lines.push(`Created${c.kind ? ` ${c.kind}` : ''}: ${c.label} ${c.url}${c.parent ? ` (under ${c.parent})` : ''}`)
  for (const m of session.merges) lines.push(`Awaiting merge: ${m.label} ${m.url}${m.topic ? ` (topic ${m.topic})` : ''}`)
  for (const c of session.changes) {
    lines.push(`Local change${c.cleanup ? ' (to clean up)' : ''}: ${c.label}${c.detail ? ` - ${c.detail}` : ''}${c.path ? ` [${c.path}]` : ''}`)
  }
  return lines.join('\n')
}

const LABELS = {
  en: {
    opened: 'Pane opened.',
    noAgent: (key: string) => `No agent whose description contains "${key}"; nothing updated`,
    recorded: (name: string, n: number) => `Recorded ${n} result point(s) for "${name}"`,
    updated: (n: number, total: number) => `Updated ${n} topic(s); ${total} on the pane`,
    toolCalls: (n: number) => `${n} tool call(s)`,
    running: 'Running…',
    noResult: 'No result recorded yet',
    background: 'background',
    stats: (n: number, done: number) => `This session · ${n} topic(s) · ${done} done`,
    updatedAt: (t: string) => ` · updated ${t}`,
    empty: 'No topics yet.',
    restored: (t: string) => `Restored after a restart (saved ${t})`,
    restoreOffer: (t: string, n: number) => `Restore the last pane of this folder (saved ${t}, ${n} topic(s))`,
    saveFailed: '⚠ The pane could not be saved (plugin store full); it will be lost on restart',
    queueNow: 'Reviewing now',
    queueNew: 'Not yet reviewed with you',
    queueDone: 'Reviewed',
    queueState: (s: QueueState) => ({ new: 'not reviewed', asking: 'reviewing', done: 'reviewed', dropped: 'not needed' })[s],
    queueWaiting: 'waiting for your reply',
    queueReplied: (t: string, at: string) => `you replied "${t}" ${at}, to be confirmed`,
    queueGo: (id: string) => `Review ${id}`,
    queueUrgent: 'urgent',
    queueFailed: 'agent failed',
    queueStopped: 'agent stopped',
    queueDecided: 'decided',
    queueSkipped: 'not needed',
    ctx: { now: 'Now', background: 'Background', decided: 'Decided', pending: 'Still open', asks: 'Questions for you', outputs: 'Outputs', points: 'Points', question: 'Question', options: 'Options', replies: 'Your replies', decision: 'Decision', reason: 'Not needed because', report: 'Full report' } satisfies CopyLabels,
    doneTopics: 'Done',
    topics: 'Topics',
    summary: 'Summary',
    testing: 'Testing',
    created: 'Created',
    merges: 'Awaiting merge',
    changes: 'Local changes',
    copy: 'copy',
    copyAll: 'copy all',
    groupIssues: 'Issues',
    groupPrs: 'PRs',
    groupOther: 'Other',
    copyGroup: 'copy group',
    copiedMark: 'Copied',
    copiedRich: 'Copied (rich link)',
    copiedMd: 'Copied (Markdown)',
    copyFailed: 'Copy failed',
    cleanup: 'CLEAN UP',
    sessionUpdated: (t: number, c: number, m: number, k: number) =>
      `Session updated; ${t} testing, ${c} created, ${m} awaiting merge, ${k} local change(s)`,
    otherAgents: 'Other agents',
    now: '  <- now',
    line: 'Now ',
    bg: 'Background ',
    decided: 'Decided',
    outputs: 'Outputs',
    pending: 'Pending',
    asks: 'Asks',
    hint: 'Click ▸ to expand a topic or a queue item · "Review R3" puts the request in the prompt box',
    parked: 'Parked prompts',
    parkedCount: (n: number) => `${n} parked`,
    parkedFill: 'fill',
    parkedCopy: 'copy',
    parkedAsked: 'asked',
    parkedReopen: 'reopen',
    parkedDelete: 'delete',
    parkedShowAsked: (n: number) => `show asked (${n})`,
    parkedHideAsked: (n: number) => `hide asked (${n})`,
    parkedCurrent: ' (current)',
    parkedCopied: '✓ Copied',
    parkedFilled: '✓ Put in the prompt box',
    parkedFillFailed: '✗ No prompt box to fill',
    parkedSaved: (n: number) => `Parked (${n} waiting). Ask later from the pane.`,
    parkedUsage: 'Usage: /park <text> — saves the text to ask later; nothing is sent to Claude.',
    parkedNone: 'No parked prompts.',
    parkedUnknown: (id: string) => `No parked prompt with id ${id}`,
    parkedUpdated: (what: string, id: string) => `Parked prompt ${id} ${what}`,
    cleanBtn: 'clean',
    cleanRequest: (label: string, where: string) => `Please clean up: ${label}${where ? ` (${where})` : ''}`,
    prMerged: (label: string) => `PR merged: ${label}`,
    prClosed: 'closed',
    putIn: '✓ Put in the prompt box',
    putCopied: '✓ Copied (no prompt box)',
  },
  zh: {
    opened: '面板已打开。',
    noAgent: (key: string) => `没有找到描述含「${key}」的 agent，未更新`,
    recorded: (name: string, n: number) => `已记录「${name}」的结果 ${n} 条`,
    updated: (n: number, total: number) => `已更新 ${n} 个话题，面板共 ${total} 个`,
    toolCalls: (n: number) => `${n} 次工具`,
    running: '进行中…',
    noResult: '还没整理结果',
    background: '后台',
    stats: (n: number, done: number) => `本会话 · ${n} 个话题 · ${done} 个完成`,
    updatedAt: (t: string) => ` · ${t} 更新`,
    empty: '还没有话题。',
    restored: (t: string) => `已在重启后恢复（保存于 ${t}）`,
    restoreOffer: (t: string, n: number) => `恢复此目录上次的面板（保存于 ${t}，${n} 个话题）`,
    saveFailed: '⚠ 面板无法保存（插件存储已满），重启后会丢失',
    queueNow: '正在过',
    queueNew: '未和你过',
    queueDone: '已过',
    queueState: (s: QueueState) => ({ new: '未过', asking: '正在过', done: '已过', dropped: '不用过' })[s],
    queueWaiting: '等你回',
    queueReplied: (t: string, at: string) => `你回过「${t}」${at} 待确认`,
    queueGo: (id: string) => `过 ${id}`,
    queueUrgent: '急',
    queueFailed: 'agent 失败',
    queueStopped: 'agent 已停止',
    queueDecided: '决定',
    queueSkipped: '不用过',
    ctx: { now: '现在', background: '背景', decided: '已定', pending: '还差', asks: '待答问题', outputs: '产出', points: '要点', question: '问题', options: '选项', replies: '你的回复', decision: '决定', reason: '不用过的原因', report: '完整报告' } satisfies CopyLabels,
    doneTopics: '已完成',
    topics: '话题',
    summary: '总结',
    testing: '测试中',
    created: '已创建',
    merges: '等合并',
    changes: '本机改动',
    copy: '复制',
    copyAll: '全部复制',
    groupIssues: 'Issue',
    groupPrs: 'PR',
    groupOther: '其他',
    copyGroup: '复制本组',
    copiedMark: '已复制',
    copiedRich: '已复制（富链接）',
    copiedMd: '已复制（Markdown）',
    copyFailed: '复制失败',
    cleanup: '待清理',
    sessionUpdated: (t: number, c: number, m: number, k: number) =>
      `会话信息已更新；测试中 ${t} 条，已创建 ${c} 条，等合并 ${m} 条，本机改动 ${k} 条`,
    otherAgents: '其他 Agent',
    now: '  ← 现在',
    line: '现在 ',
    bg: '背景 ',
    decided: '定了',
    outputs: '产出',
    pending: '还差',
    asks: '问你',
    hint: '点 ▸ 展开话题或队列项 · 点「过 R3」把请求填进输入框',
    parked: '待问',
    parkedCount: (n: number) => `${n} 条待问`,
    parkedFill: '填入',
    parkedCopy: '复制',
    parkedAsked: '已问',
    parkedReopen: '恢复',
    parkedDelete: '删除',
    parkedShowAsked: (n: number) => `显示已问 (${n})`,
    parkedHideAsked: (n: number) => `隐藏已问 (${n})`,
    parkedCurrent: '（当前）',
    parkedCopied: '✓ 已复制',
    parkedFilled: '✓ 已填入输入框',
    parkedFillFailed: '✗ 没有可填的输入框',
    parkedSaved: (n: number) => `已存入待问（共 ${n} 条未问），之后可在面板里取用。`,
    parkedUsage: '用法：/park <内容> — 存起来稍后再问，不会发给 Claude。',
    parkedNone: '没有待问。',
    parkedUnknown: (id: string) => `没有 id 为 ${id} 的待问`,
    parkedUpdated: (what: string, id: string) => `待问 ${id} ${what}`,
    cleanBtn: '清理',
    cleanRequest: (label: string, where: string) => `请清理：${label}${where ? `（${where}）` : ''}`,
    prMerged: (label: string) => `PR 已合并：${label}`,
    prClosed: '已关闭',
    putIn: '✓ 已填入输入框',
    putCopied: '✓ 已复制（没有输入框）',
  },
  'zh-TW': {
    opened: '面板已開啟。',
    noAgent: (key: string) => `找不到描述含「${key}」的 agent，未更新`,
    recorded: (name: string, n: number) => `已記錄「${name}」的結果 ${n} 條`,
    updated: (n: number, total: number) => `已更新 ${n} 個話題，面板共 ${total} 個`,
    toolCalls: (n: number) => `${n} 次工具`,
    running: '進行中…',
    noResult: '還沒整理結果',
    background: '背景執行',
    stats: (n: number, done: number) => `本工作階段 · ${n} 個話題 · ${done} 個完成`,
    updatedAt: (t: string) => ` · ${t} 更新`,
    empty: '還沒有話題。',
    restored: (t: string) => `已在重新啟動後還原（儲存於 ${t}）`,
    restoreOffer: (t: string, n: number) => `還原此資料夾上次的面板（儲存於 ${t}，${n} 個話題）`,
    saveFailed: '⚠ 面板無法儲存（外掛儲存空間已滿），重新啟動後會遺失',
    queueNow: '正在過',
    queueNew: '未和你過',
    queueDone: '已過',
    queueState: (s: QueueState) => ({ new: '未過', asking: '正在過', done: '已過', dropped: '不用過' })[s],
    queueWaiting: '等你回',
    queueReplied: (t: string, at: string) => `你回過「${t}」${at} 待確認`,
    queueGo: (id: string) => `過 ${id}`,
    queueUrgent: '急',
    queueFailed: 'agent 失敗',
    queueStopped: 'agent 已停止',
    queueDecided: '決定',
    queueSkipped: '不用過',
    ctx: { now: '現在', background: '背景', decided: '已定', pending: '還差', asks: '待答問題', outputs: '產出', points: '要點', question: '問題', options: '選項', replies: '你的回覆', decision: '決定', reason: '不用過的原因', report: '完整報告' } satisfies CopyLabels,
    doneTopics: '已完成',
    topics: '話題',
    summary: '總結',
    testing: '測試中',
    created: '已建立',
    merges: '等合併',
    changes: '本機變更',
    copy: '複製',
    copyAll: '全部複製',
    groupIssues: 'Issue',
    groupPrs: 'PR',
    groupOther: '其他',
    copyGroup: '複製本組',
    copiedMark: '已複製',
    copiedRich: '已複製（富連結）',
    copiedMd: '已複製（Markdown）',
    copyFailed: '複製失敗',
    cleanup: '待清理',
    sessionUpdated: (t: number, c: number, m: number, k: number) =>
      `工作階段資訊已更新；測試中 ${t} 條，已建立 ${c} 條，等合併 ${m} 條，本機變更 ${k} 條`,
    otherAgents: '其他 Agent',
    now: '  ← 現在',
    line: '現在 ',
    bg: '背景 ',
    decided: '已決定',
    outputs: '產出',
    pending: '還差',
    asks: '問你',
    hint: '點 ▸ 展開話題或佇列項 · 點「過 R3」把請求填進輸入框',
    parked: '待問',
    parkedCount: (n: number) => `${n} 條待問`,
    parkedFill: '填入',
    parkedCopy: '複製',
    parkedAsked: '已問',
    parkedReopen: '恢復',
    parkedDelete: '刪除',
    parkedShowAsked: (n: number) => `顯示已問 (${n})`,
    parkedHideAsked: (n: number) => `隱藏已問 (${n})`,
    parkedCurrent: '（目前）',
    parkedCopied: '✓ 已複製',
    parkedFilled: '✓ 已填入輸入框',
    parkedFillFailed: '✗ 沒有可填的輸入框',
    parkedSaved: (n: number) => `已存入待問（共 ${n} 條未問），之後可在面板裡取用。`,
    parkedUsage: '用法：/park <內容> — 存起來稍後再問，不會送給 Claude。',
    parkedNone: '沒有待問。',
    parkedUnknown: (id: string) => `沒有 id 為 ${id} 的待問`,
    parkedUpdated: (what: string, id: string) => `待問 ${id} ${what}`,
    cleanBtn: '清理',
    cleanRequest: (label: string, where: string) => `請清理：${label}${where ? `（${where}）` : ''}`,
    prMerged: (label: string) => `PR 已合併：${label}`,
    prClosed: '已關閉',
    putIn: '✓ 已填入輸入框',
    putCopied: '✓ 已複製（沒有輸入框）',
  },
}

// Every language must define exactly the keys of `en`; a missing key fails the type check.
type Labels = typeof LABELS.en
const _labelsCheck: Record<'zh' | 'zh-TW', Labels> = LABELS
void _labelsCheck

const LABEL_SETS: Record<string, Labels> = {
  en: LABELS.en,
  zh: LABELS.zh,
  'zh-CN': LABELS.zh,
  'zh-TW': LABELS['zh-TW'],
}

// ---- Pane persistence -------------------------------------------------------------------------------------------
// Write-through: every mutation ends in requestSave; writes are coalesced (a burst of calls is one more write) and
// the tool handlers await it, so the record is in the store before the tool call returns.
type Persist = { days: number; hours: number }

const saving: { dirty: boolean; running?: Promise<void> } = { dirty: false }
let restoring: Promise<void> | undefined
let clearedHere = false

// Whatever the atom holds becomes a fresh QueueData (a missing or odd value, an old pane or a test seed, is an empty queue;
// a bare array is the items). Every call builds new objects, so changing the result never touches the atom's own value.
function toData(v: unknown): QueueData {
  const o = (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>
  return toQueueData(Array.isArray(v) ? v : o.items, o.seq, o.round, o.migrated)
}

const readQueue = async ($: EngineInterface): Promise<QueueData> => toData(await read($, queue))

// Every change to the queue is one `update`: the change is computed from the value the callback is given, which the
// engine hands over again if another change got in first. The callback can therefore run more than once, so `fn` must
// only change the QueueData it is given and return its result; the last run's result is returned. A throw writes nothing.
async function withQueue<T>($: EngineInterface, fn: (d: QueueData) => T): Promise<T> {
  let out: T | undefined
  await update($, queue, cur => {
    const d = toData(cur)
    out = fn(d)
    pruneQueue(d)
    return d
  })
  await requestSave($)

  return out as T
}

// What the model still owes the queue; empty when enforceQueue is off
let stopReasonsOn = true

// Once per start: the asks of unfinished topics of a pane older than the queue (or of a plugin updated in place) move into it
async function migrateLive($: EngineInterface): Promise<void> {
  if (toData(await read($, queue)).migrated) return
  const list = await read($, topics)
  let added = 0
  await update($, queue, cur => {
    const d = toData(cur)
    const before = d.items.length
    migrateAsks(d, Date.now(), list)
    added = d.items.length - before
    return d
  })
  // nothing moved in: nothing to save (a save of a pane that is empty because it could not be read would delete the record)
  if (added > 0) await requestSave($)
}

async function snapshot($: EngineInterface): Promise<PaneData> {
  const q = await readQueue($)

  return {
    topics: await read($, topics),
    now: await read($, now),
    summary: await read($, summary),
    testing: await read($, testing),
    created: await read($, created),
    merges: await read($, merges),
    changes: await read($, changes),
    agents: await read($, agents),
    queue: q.items,
    queueSeq: q.seq,
    stopReasons: stopReasonsOn ? stopReasons(q) : [],
    closedMerges: await read($, closedMerges),
    updatedAt: await read($, updatedAt),
  }
}

async function applyData($: EngineInterface, d: PaneData): Promise<void> {
  await update($, topics, () => d.topics)
  await update($, now, () => d.now)
  await update($, summary, () => d.summary)
  await update($, testing, () => d.testing)
  await update($, created, () => d.created)
  await update($, merges, () => d.merges)
  await update($, changes, () => d.changes)
  await update($, agents, () => d.agents)
  await update($, queue, () => ({ items: d.queue, seq: d.queueSeq, round: emptyRound(), migrated: true }))
  await update($, closedMerges, () => d.closedMerges)
  await update($, updatedAt, () => d.updatedAt)
}

// The saved pane could not be read at start: until a later attempt reads it, nothing is written over it or deleted
let restoreFailed = false

async function writeNow($: EngineInterface): Promise<void> {
  if (restoreFailed) return
  const at = await whereAmI($)
  if (at.sessionId === '' || at.sessionId === at.sessionName) return
  const data = await snapshot($)
  const key = RECORD_PREFIX + at.sessionId
  if (isEmptyData(data)) {
    await $.store.delete(key)
    await update($, saveWarning, () => false)
    return
  }
  const cwd = await $.session.cwd().catch(() => '')
  const result = await saveRecord($, at.sessionId, {
    v: 1,
    repo: at.repo,
    cwd,
    sessionName: at.sessionName,
    savedAt: Date.now(),
    data,
  })
  await update($, saveWarning, () => result === 'full')
}

function requestSave($: EngineInterface): Promise<void> {
  saving.dirty = true
  saving.running ??= (async () => {
    try {
      while (saving.dirty) {
        saving.dirty = false
        try {
          await writeNow($)
        } catch {
          await update($, saveWarning, () => true).catch(() => undefined)
        }
      }
    } finally {
      delete saving.running
    }
  })()

  return saving.running
}

// Once per plugin start (and hot reload): put the stored pane back into EMPTY atoms. Atoms that already hold data
// (a hot reload) are never overwritten. No record under this session's id: offer the newest record of the same repo
// and working directory (see pickFallback) as a button, never silently.
function ensureRestored($: EngineInterface, cfg: Persist): Promise<void> {
  // A failed attempt (no session id yet, the store unreadable, a write refused while drawing) is not remembered: the next
  // call tries again, and old asks are migrated only after a restore that worked
  restoring ??= (async () => {
    const ok = await restoreStored($, cfg)
    restoreFailed = !ok
    if (ok) {
      try {
        await migrateLive($)
      } catch {
        restoring = undefined
      }
    } else restoring = undefined
  })()

  return restoring
}

// true when the pane is as it should be (restored, nothing to restore, or already holding data); false to try again later
async function restoreStored($: EngineInterface, cfg: Persist): Promise<boolean> {
  {
    try {
      const at = await whereAmI($)
      if (at.sessionId === '' || at.sessionId === at.sessionName) return false
      if (!isEmptyData(await snapshot($))) return true
      const exact = toRecord(await $.store.get(RECORD_PREFIX + at.sessionId))
      if (exact !== undefined && !isEmptyData(exact.data)) {
        await applyData($, exact.data)
        await update($, restoredNote, () => parkedStamp(exact.savedAt))
        return true
      }
      if (clearedHere) return true
      const cwd = await $.session.cwd().catch(() => '')
      const pick = pickFallback(await loadRecords($), {
        repo: at.repo,
        cwd,
        hours: cfg.hours,
        nowMs: Date.now(),
        excludeId: at.sessionId,
      })
      if (pick !== undefined) {
        await update($, restoreOffer, () => [
          { id: pick.id, savedAt: pick.rec.savedAt, topics: pick.rec.data.topics.length },
        ])
      }
      return true
    } catch {
      // the pane works without a restore, and the saved one is left alone until a later attempt reads it
      return false
    }
  }
}

async function acceptOffer($: EngineInterface, id: string): Promise<void> {
  try {
    const key = RECORD_PREFIX + id
    const rec = toRecord(await $.store.get(key))
    if (rec !== undefined && isEmptyData(await snapshot($))) {
      await applyData($, rec.data)
      await update($, restoredNote, () => parkedStamp(rec.savedAt))
      await requestSave($)
      // moved, not copied: the record now lives under this session's id (kept if that write failed)
      if (!(await read($, saveWarning))) await $.store.delete(key)
    }
  } catch {
    // display only
  }
  await update($, restoreOffer, () => [])
}

// Auto-detect merged PRs: read-only `gh pr view` for the awaiting-merge PR urls, sequential, only while merges is non-empty
type MergeWatch = { minutes: number; merged: (label: string) => string; timer?: { cancel: () => void }; checking: boolean }

function stopMergeWatch(w: MergeWatch): void {
  w.timer?.cancel()
  delete w.timer
}

async function runMergeCheck($: EngineInterface, w: MergeWatch): Promise<void> {
  if (w.checking || w.minutes === 0) return
  w.checking = true
  try {
    const targets = (await read($, merges)).filter(x => isPrUrl(x.url))
    if (targets.length === 0) {
      stopMergeWatch(w)
      return
    }
    const states = await checkPrs($, targets)
    const gone = applyMergeStates(targets, states).merged
    await update($, merges, cur => applyMergeStates(cur, states).remaining)
    void requestSave($)
    await update($, closedMerges, cur => {
      const keep = cur.filter(url => states[url] === undefined || states[url] === 'unknown')
      const closedNow = Object.keys(states).filter(url => states[url] === 'closed')
      return [...new Set([...keep, ...closedNow])].filter(url => !gone.some(m => m.url === url))
    })
    void requestSave($)
    for (const one of gone) $.ui.toast(w.merged(clean(one.label)))
    if (!(await read($, merges)).some(x => isPrUrl(x.url))) stopMergeWatch(w)
  } catch {
    // display only: a failed check is skipped until the next period
  } finally {
    w.checking = false
  }
}

function watchMerges($: EngineInterface, w: MergeWatch, checkNow: boolean): void {
  if (w.minutes === 0) return
  if (w.timer === undefined) w.timer = $.clock.every(w.minutes * 60000, () => void runMergeCheck($, w))
  if (checkNow) void runMergeCheck($, w)
}

export const register: Register = (on, options) => {
  const TITLE = typeof options.title === 'string' && options.title.trim() !== '' ? options.title.trim() : 'Task Tracker'
  const L = (typeof options.uiLanguage === 'string' && LABEL_SETS[options.uiLanguage]) || LABELS.en
  const asksOnTop = options.asksOnTop !== false
  const showSummary = options.showSummary !== false
  const showParked = options.showParked !== false
  stopReasonsOn = options.enforceQueue !== false && options.enforceQueue !== 'false'
  const rawMinutes = typeof options.mergeCheckMinutes === 'string' ? Number(options.mergeCheckMinutes) : options.mergeCheckMinutes
  const mergeMinutes = typeof rawMinutes === 'number' && Number.isFinite(rawMinutes) && rawMinutes >= 0 ? rawMinutes : 5
  const language = typeof options.language === 'string' ? options.language.trim() : ''
  const writeIn = language !== '' ? language : 'the language the user converses in (follow the user)'

  const days = Number(options.paneRetentionDays)
  const hours = Number(options.paneRestoreHours)
  const cfg: Persist = {
    days: Number.isFinite(days) && days >= 0 && options.paneRetentionDays !== '' ? days : 14,
    hours: Number.isFinite(hours) && hours >= 0 && options.paneRestoreHours !== '' ? hours : 24,
  }

  const watch: MergeWatch = { minutes: mergeMinutes, merged: L.prMerged, checking: false }

  on('session.start', async ($, e, next) => {
    await ensureRestored($, cfg)
    try {
      const at = await whereAmI($)
      await pruneRecords($, { days: cfg.days, nowMs: Date.now(), keepId: at.sessionId })
    } catch {
      // display only: pruning is housekeeping
    }
    try {
      if ((await read($, merges)).some(x => isPrUrl(x.url))) watchMerges($, watch, true)
    } catch {
      // display only
    }
    await $.tool.register({
      name: 'set_topics',
      description:
        `Keep the "${TITLE}" side pane, the record of THIS session: one card per topic the user and you worked on ` +
        '(only this session\'s work, not later follow-ups or other sessions). The user reads it instead of scrolling back, ' +
        'so update a card whenever its topic moves: something was decided, produced, asked, or finished. ' +
        'Cards merge by id: pass only the topics that changed, and only the fields that changed (a given field replaces ' +
        'the old one; an empty list clears it). Fields: id (short, stable, e.g. "3"), title, status ' +
        '(doing = you work on it now | waiting = needs the user: a question or a merge | blocked = waits on someone else | ' +
        'todo | done), line (one short line: where it stands now), background (one or two sentences: what it is about), ' +
        'decided[] (decisions made, with who chose), outputs[] (what was produced: issue / PR / comment / file / page, ' +
        'with the full URL so it is clickable), pending[] (what is still left), asks[] (questions the user must answer; ' +
        'each also enters the review queue (see review_queue) as an item not yet reviewed, once per topic and question text, ' +
        'so replacing or clearing asks[] later does not remove it; each is a plain string, or {question, options: [{label, reply?}]} to show answer buttons: ' +
        'give 2-4 options, put the recommended one first with "(recommended)" in its label, and reply = the exact answer text the user would type ' +
        '(defaults to label); clicking an option only fills the prompt box, it never sends). One open question = one card: when a topic spawns several things the ' +
        'user must decide, give each its own card whose background says what it is and why it needs deciding (with links), ' +
        'and whose asks[] holds the full question with options and your recommendation; keep a separate overview card for ' +
        'the whole topic instead of piling short asks onto it. When a question changes (a new draft, a new option), ' +
        'change its queue item with review_queue (update) rather than sending asks[] again; the result lists the topic\'s unfinished queue items. ' +
        'now: the id of the topic being worked on (new agents are filed under it). ' +
        'Plan steps with codes (P0, A1, B2...): wherever a code appears write "code name" (e.g. "A2 board and write scope moved to config"), ' +
        'never the bare code. A plan-type topic (a multi-step project) gets one overview card whose pending[] / outputs[] ' +
        'list ALL steps one per line as "code name: status", so the user can match the codes in your replies to the pane. ' +
        `Write everything in ${writeIn}, each line short; never use circled digits.`,
      inputSchema: {
        type: 'object',
        properties: {
          topics: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string', enum: STATUSES },
                line: { type: 'string' },
                background: { type: 'string' },
                decided: { type: 'array', items: { type: 'string' } },
                outputs: { type: 'array', items: { type: 'string' } },
                pending: { type: 'array', items: { type: 'string' } },
                asks: {
                  type: 'array',
                  items: {
                    anyOf: [
                      { type: 'string' },
                      {
                        type: 'object',
                        properties: {
                          question: { type: 'string' },
                          options: {
                            type: 'array',
                            items: {
                              type: 'object',
                              properties: {
                                label: { type: 'string', description: 'Button text; the recommended option first, with "(recommended)"' },
                                reply: { type: 'string', description: 'Exact answer text put in the prompt box; defaults to label' },
                              },
                              required: ['label'],
                            },
                          },
                        },
                        required: ['question', 'options'],
                      },
                    ],
                  },
                },
              },
              required: ['id'],
            },
          },
          now: { type: 'string', description: 'Id of the topic being worked on now' },
          remove: { type: 'array', items: { type: 'string' }, description: 'Ids of cards to delete' },
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'set_agent_summary',
      description:
        'After a subagent you launched finishes and you have read its report, record what it DELIVERED as 2-5 short ' +
        `result points (in ${writeIn}): the files / issues / pages it produced (full URLs) and the key findings — ` +
        `results only, not its steps. Shown under its topic card in the "${TITLE}" pane, and also set as the points of that agent's review-queue item (see review_queue). ` +
        'agent: the description you gave the Agent tool (a substring is enough). topic: the topic id, if it should move.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'The Agent description, or a distinctive substring of it' },
          points: { type: 'array', items: { type: 'string' }, description: '2-5 result points' },
          topic: { type: 'string', description: 'Topic id to file the agent under' },
        },
        required: ['agent', 'points'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'set_session',
      description:
        `Keep the session-level part of the "${TITLE}" side pane: what belongs to the whole session rather than to one topic. ` +
        'Shown as separate sections next to the topics. ' +
        'summary: short text (a few lines) on where the session stands: what got done and what is still left; when given it replaces the old one, so rewrite it as the session moves on. ' +
        'testing[]: URLs the user is asked to test right now ({label, url, note?}); whenever you start a preview or test environment for the user to try, add its URL, and remove it (untest_urls) once testing is over. ' +
        'created[]: links to things created in this session ({label, url, kind?, parent?}); whenever you create an issue, PR or page, add its full URL right after. ' +
        'kind is issue, pr or something else such as page (when omitted it is inferred from the url: /pull/ is a PR, /issues/ is an issue, anything else goes under Other). ' +
        'The pane groups Created into Issues (numbered), PRs and Other; when you create a sub-issue, set parent to the url of its epic / parent issue so it is listed under it. ' +
        'merges[]: pull requests opened in this session that still wait for the user to merge ({label, url, topic?} with topic the id of the owning topic); add one when you open a PR, and remove it from the awaiting-merge list with merged_urls once the user says it is merged (it stays under created); the pane also checks GitHub PR urls itself with the local gh login and drops merged ones, so you only need merged_urls for other urls. ' +
        'changes[]: changes left on the user\'s machine that outlive the session ({label, detail?, path?, cleanup?}): a registered scheduled task, an environment variable set, an account or credential switched, a deployed service (detail: version or commit), a memory written, and so on; ' +
        'record one whenever you make such a change, set cleanup: true on temporary leftovers that still have to be cleaned up (temporary worktree or branch, test session, temporary directory) so they stand out (an entry with cleanup: true gets a clean button in the pane that only puts a cleanup request in the prompt box; you do the cleaning through normal permissions), set path to what to clean (directory, worktree or branch) so the cleanup request is precise, and remove the entry (remove_labels) once it is cleaned up or no longer applies. ' +
        'testing, created and merges entries merge by url, changes entries by label (a repeat replaces the old entry); untest_urls[] deletes entries from testing only; merged_urls[] deletes entries from merges only (the user said the PR is merged); remove_urls[] deletes entries from testing, created and merges all at once, generally for entries added by mistake; remove_labels[] deletes entries from changes. ' +
        'Pass only what changed. ' +
        `Write labels, notes and the summary in ${writeIn}, each line short; never use circled digits.`,
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Session summary; replaces the old one' },
          testing: {
            type: 'array',
            items: {
              type: 'object',
              properties: { label: { type: 'string' }, url: { type: 'string' }, note: { type: 'string' } },
              required: ['url'],
            },
          },
          created: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                url: { type: 'string' },
                kind: { type: 'string', description: 'issue, pr, or other such as page' },
                parent: { type: 'string', description: 'url of the epic / parent issue this sub-issue belongs to' },
              },
              required: ['url'],
            },
          },
          merges: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                url: { type: 'string' },
                topic: { type: 'string', description: 'Id of the owning topic' },
              },
              required: ['url'],
            },
          },
          changes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                detail: { type: 'string' },
                path: { type: 'string', description: 'What to clean (directory, worktree or branch), so the cleanup request is precise' },
                cleanup: { type: 'boolean', description: 'true: still to be cleaned up' },
              },
              required: ['label'],
            },
          },
          remove_urls: { type: 'array', items: { type: 'string' }, description: 'URLs to delete from testing, created and merges all at once; generally for entries added by mistake' },
          untest_urls: { type: 'array', items: { type: 'string' }, description: 'URLs to delete from testing only (testing is over)' },
          merged_urls: { type: 'array', items: { type: 'string' }, description: 'URLs to delete from merges only (the user said the PR is merged); created keeps them' },
          remove_labels: { type: 'array', items: { type: 'string' }, description: 'Labels to delete from changes' },
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'review_queue',
      description:
        `The review queue of the "${TITLE}" pane: everything the user still has to go through, one item at a time. ` +
        'Every subagent result is queued by itself (R1, R2, ... marked not reviewed), every asks[] entry of set_topics too, and you can add your own questions. ' +
        'Flow: a result arrives and sits in the queue -> you go through ONE item with the user (ask) -> when they have answered, close it and ask the next one in the same reply. ' +
        'A result that arrives while an item is open only joins the queue: do not interrupt, and do not relay it in the conversation (one line at most), carry on with the open item. ' +
        `For each queued agent result, update it with points (2-5 short result lines, in ${writeIn}) and, if the user must decide something, the question and options; ` +
        'or drop it with a reason when the user need not see it (an internal review, a result that merges into another item). ' +
        'When you go through an item with the user, write: background, then the result, then ONE question; never several items at once. ' +
        'Actions, all optional, several per call, processed in this order so "close this one, open the next" is one call: ' +
        'keep {id, reason}: the user\'s message was not an answer to the open item, it stays open; ' +
        'close {id, decision}: the user decided, their decision in a few words (required); ' +
        'pause: a reason, when the user asked to stop going through the queue or moved to another subject: say so in the reply, and nothing pushes you to ask the next item until you ask one again; ' +
        'drop {id, reason}: needs no review, the reason is required; ' +
        'add {title, topic?, points?, question?, options?, urgent?, ask?}: your own item (ask: true starts it at once); ' +
        'update {id, title?, topic?, points?, question?, options?, urgent?}; ' +
        'ask: an id, to start going through that item (only one is open at a time: close, drop or keep the open one first, in the same call is fine). ' +
        'Nothing is deleted. The result says what is open now, how many are not reviewed and which is next (urgent first, then oldest). ' +
        'The pane shows the open item on top, the waiting ones below and the reviewed ones folded; the user\'s replies to the open item are recorded for you. ' +
        'What you still owe the queue (results without points, a reply of the user\'s not dealt with, the next item not asked) is saved with the pane for a Stop hook of the user\'s, setting enforceQueue; ' +
        'only what has already been given to you counts. If the user asks to stop or changes the subject, tell them and use pause. Only the main conversation uses this tool.',
      inputSchema: {
        type: 'object',
        properties: {
          keep: { anyOf: [{ type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id', 'reason'] }, { type: 'array', items: { type: 'object' } }] },
          close: { anyOf: [{ type: 'object', properties: { id: { type: 'string' }, decision: { type: 'string' } }, required: ['id', 'decision'] }, { type: 'array', items: { type: 'object' } }] },
          drop: { anyOf: [{ type: 'object', properties: { id: { type: 'string' }, reason: { type: 'string' } }, required: ['id', 'reason'] }, { type: 'array', items: { type: 'object' } }] },
          add: {
            anyOf: [
              {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  topic: { type: 'string' },
                  points: { type: 'array', items: { type: 'string' } },
                  question: { type: 'string' },
                  options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, reply: { type: 'string' } }, required: ['label'] } },
                  urgent: { type: 'boolean' },
                  ask: { type: 'boolean' },
                },
                required: ['title'],
              },
              { type: 'array', items: { type: 'object' } },
            ],
          },
          update: {
            anyOf: [
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  topic: { type: 'string' },
                  points: { type: 'array', items: { type: 'string' } },
                  question: { type: 'string' },
                  options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, reply: { type: 'string' } }, required: ['label'] } },
                  urgent: { type: 'boolean' },
                },
                required: ['id'],
              },
              { type: 'array', items: { type: 'object' } },
            ],
          },
          ask: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Id of the item to start going through' },
          pause: { type: 'string', description: 'Why the rest of the queue waits (the user asked to stop or moved on)' },
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'park_prompt',
      description:
        'Save a question or prompt for the user to ask LATER (a "parked prompt"). Call it ONLY when the user explicitly asks you to park / save / stash something to ask later ' +
        '(e.g. "save this for later", "park that question", "存起来", "待问"); never on your own initiative. ' +
        `text: the prompt exactly as the user would send it, in the user's own words and language. It is kept for all repos and sessions and shown in the "${TITLE}" pane under "Parked prompts"; it is not sent anywhere.`,
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', description: "The prompt to keep, in the user's own words" } },
        required: ['text'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'list_parked',
      description:
        "Read the user's parked prompts (questions saved to ask later), shared by all repos and sessions. Use it when the user asks to see or pick up their parked prompts " +
        '(e.g. "show my parked prompts", "把待问拿出来"). Each row: id, repo, session, time, status (open | asked), text. ' +
        'repo: only that repo; status: open or asked (default: both). Do not act on a parked prompt unless the user chooses it.',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: 'Only prompts parked in this repo (git top-level directory name)' },
          status: { type: 'string', enum: ['open', 'asked'], description: 'Only this status; omit for both' },
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'update_parked',
      description:
        'Change one parked prompt by id (from list_parked): status (open | asked; mark asked once the user has asked it), text (rewrite), or delete: true. ' +
        'Only when the user asks for it or after the user has asked a parked prompt.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['open', 'asked'] },
          text: { type: 'string' },
          delete: { type: 'boolean', description: 'true removes the prompt' },
        },
        required: ['id'],
      },
      isDeferred: false,
    })
    await $.command.register({ name: 'tracker', description: `Open the "${TITLE}" pane` })
    await $.command.register({
      name: 'park',
      description: 'Save a prompt to ask later (not sent to Claude)',
      argumentHint: '<text>',
    })

    return next(e)
  })

  on('command.run', { command: 'tracker' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: L.opened }
  })

  on('command.run', { command: 'park' }, async ($, e) => {
    const item = await addParked($, e.args)
    if (item === undefined) return { text: L.parkedUsage }
    const open = (await loadParked($)).filter(x => x.status === 'open').length
    void update($, parkedTick, n => n + 1)
    void $.ui.open({ id: PANE, title: TITLE })

    return { text: L.parkedSaved(open) }
  })

  on('tool.call', { tool: PARK_TOOL }, async ($, e): Promise<ToolCallResult> => {
    const input = e as unknown as { text?: unknown }
    const item = await addParked($, typeof input.text === 'string' ? input.text : '')
    if (item === undefined) return { result: L.parkedUsage }
    const open = (await loadParked($)).filter(x => x.status === 'open').length
    void update($, parkedTick, n => n + 1)
    void $.ui.open({ id: PANE, title: TITLE })

    return { result: `${L.parkedSaved(open)} id: ${item.id}, repo: ${item.repo}` }
  })

  on('tool.call', { tool: LIST_PARKED_TOOL }, async ($, e): Promise<ToolCallResult> => {
    const input = e as unknown as { repo?: unknown; status?: unknown }
    const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
    const status = input.status === 'open' || input.status === 'asked' ? input.status : undefined
    const rows = (await loadParked($)).filter(x => (repo === '' || x.repo === repo) && (status === undefined || x.status === status))
    if (rows.length === 0) return { result: L.parkedNone }

    return {
      result: rows
        .map(x => `[${x.id}] ${x.repo} / ${x.session.name} · ${parkedStamp(Date.parse(x.created_at))} · ${x.status}\n${x.text}`)
        .join('\n\n'),
    }
  })

  on('tool.call', { tool: UPDATE_PARKED_TOOL }, async ($, e): Promise<ToolCallResult> => {
    const input = e as unknown as { id?: unknown; status?: unknown; text?: unknown; delete?: unknown }
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    const status: ParkedStatus | undefined = input.status === 'open' || input.status === 'asked' ? input.status : undefined
    const isDelete = input.delete === true
    const hit = await changeParked($, id, {
      ...(status !== undefined ? { status } : {}),
      ...(typeof input.text === 'string' ? { text: input.text } : {}),
      ...(isDelete ? { delete: true } : {}),
    })
    if (hit === undefined) return { result: L.parkedUnknown(id) }
    void update($, parkedTick, n => n + 1)

    return { result: L.parkedUpdated(isDelete ? 'deleted' : (status ?? 'updated'), id) }
  })

  // /compact: the pane stays, and its content goes to the summary
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    try {
      const list = await read($, topics)
      const session = {
        summary: await read($, summary),
        testing: await read($, testing),
        created: await read($, created),
        merges: await read($, merges),
        changes: await read($, changes),
      }
      const items = (await readQueue($)).items
      const hasSession =
        session.summary !== '' ||
        session.testing.length + session.created.length + session.merges.length + session.changes.length > 0 ||
        items.some(isOpen)
      if (list.length === 0 && !hasSession) return next(e)
      const text = boardText(TITLE, list, await read($, agents), session, items)
      return next({ ...e, instructions: [e.instructions, text].filter(Boolean).join('\n\n') })
    } catch {
      return next(e)
    }
  })

  // /clear: new work, the pane is emptied
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      clearedHere = true
      try {
        await saving.running
        await $.store.delete(RECORD_PREFIX + e.sessionId)
        await update($, restoredNote, () => '')
        await update($, restoreOffer, () => [])
        await update($, topics, () => [])
        await update($, agents, () => [])
        await update($, queue, () => ({ items: [], seq: 0, round: emptyRound(), migrated: true }))
        await update($, expanded, () => [])
        await update($, flipped, () => [])
        await update($, copied, () => '')
        await update($, now, () => '')
        await update($, summary, () => '')
        await update($, testing, () => [])
        await update($, created, () => [])
        await update($, merges, () => [])
        await update($, changes, () => [])
        await update($, closedMerges, () => [])
        await update($, updatedAt, () => '')
      } catch {
        // display only
      }
    }

    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined) return result
    try {
      const topic = await read($, now)
      const run: AgentRun = {
        key: e.tool_use_id || `${Date.now()}`,
        description: e.description,
        type: e.subagentType,
        model: shortModel(result.model),
        background: e.background,
        startedAt: Date.now(),
        status: 'running',
        tools: 0,
      }
      if (topic !== '') run.topic = topic
      // A resumed agent (SendMessage) is the same run coming back: it is running again, so its tool calls and its next
      // answer are recorded (turn.complete and tool.call only update runs that are running)
      const again = e.resume?.agentId
      const agentId = again ?? result.agentId
      if (agentId !== undefined) run.agentId = agentId
      await update($, agents, list => {
        const at = again !== undefined ? list.findIndex(one => one.agentId === again) : -1
        if (at < 0) return [...list, run].slice(-AGENT_KEEP)
        return list.map((one, i) => {
          if (i !== at) return one
          // the first run's end, report and result points are not the current ones
          const { endedAt: _ended, report: _report, summary: _summary, ...rest } = one
          void _ended
          void _report
          void _summary
          return { ...rest, status: 'running' as const, startedAt: Date.now() }
        })
      })
      void $.ui.open({ id: PANE, title: TITLE })
      void requestSave($)
    } catch {
      // display only: a failed record must not block the agent
    }

    return result
  })

  on('tool.call', async ($, e, next) => {
    const agentId = e.agentId
    if (agentId !== undefined) {
      try {
        await update($, agents, list =>
          list.map(run =>
            run.agentId === agentId && run.status === 'running'
              ? { ...run, tools: run.tools + 1, lastTool: e.tool.replace(/^mcp__.+__/, '') }
              : run,
          ),
        )
        void requestSave($)
      } catch {
        // display only: a failed count must not block the tool call
      }
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const agentId = e.agentId
    if (agentId !== undefined) {
      const status: AgentRunStatus = e.reason === 'answer' ? 'done' : e.reason === 'aborted' ? 'aborted' : 'error'
      try {
        await update($, agents, list =>
          list.map(run =>
            run.agentId === agentId && run.status === 'running'
              ? { ...run, status, endedAt: Date.now(), report: e.answer }
              : run,
          ),
        )
        void requestSave($)
      } catch {
        // display only
      }
    }

    return next(e)
  })

  // A subagent's result goes into the review queue by itself and the model is told so, in the same text it reads. The
  // report is never consumed or rewritten otherwise: whatever `next` returned (review, warning) is kept.
  on('agent.report', async ($, e, next) => {
    const result = await next(e)
    if (e.parentAgentId !== undefined || result.consumed !== undefined) return result
    try {
      await ensureRestored($, cfg)
      const run = (await read($, agents)).find(one => one.agentId === e.agentId)
      const outcome = e.status === 'completed' ? undefined : e.status
      // the report is the run's final answer (agent.report comes before turn.complete, so a resumed run is closed here too)
      await update($, agents, list =>
        list.map(one =>
          one.agentId === e.agentId
            ? {
                ...one,
                report: e.text,
                endedAt: Date.now(),
                status: (e.status === 'completed' ? 'done' : e.status === 'stopped' ? 'aborted' : 'error') as AgentRunStatus,
              }
            : one,
        ),
      ).catch(() => undefined)
      const done = await withQueue($, d => {
        const fields: Parameters<typeof enqueueReport>[2] = {
          agentId: e.agentId,
          title: run?.description || e.subagentType,
          text: e.text,
        }
        if (run !== undefined) fields.runKey = run.key
        if (run?.topic !== undefined) fields.topic = run.topic
        if (outcome !== undefined) fields.outcome = outcome
        const made = enqueueReport(d, Date.now(), fields)
        const open = askingItem(d)

        return { id: made.item.id, updated: made.updated, open: open === undefined ? undefined : open.id === made.item.id ? undefined : `${open.id} "${open.title}"` }
      })
      void $.ui.open({ id: PANE, title: TITLE })
      const note = [
        `[${TITLE}] This ${outcome !== undefined ? `${outcome} agent result` : 'result'} is ${done.updated ? 'queued again as' : 'queued as'} ${done.id} in the review queue (not yet reviewed with the user).`,
        'Call review_queue to give it points (2-5 short result lines) and, if the user must decide something, the question and options; if the user need not see it (an internal review, or it merges into another item), call review_queue drop with a reason.',
        done.open !== undefined
          ? `${done.open} is open with the user right now: do not relay this result in the conversation (one line at most) and carry on with that item.`
          : `Nothing is open with the user: after the points, ask ${done.id} (review_queue ask) and go through it now, one item at a time.`,
      ].join(' ')

      return { ...result, text: `${result.text}\n\n${note}` }
    } catch {
      return result
    }
  })

  // The user's own words while an item is open with them are kept on that item. The text passes through untouched.
  on('prompt.submit', async ($, e, next) => {
    try {
      const user = isUserPrompt(e)
      if (user) {
        await ensureRestored($, cfg)
        const d = await readQueue($)
        if (d.items.some(isOpen) || d.round.handled || d.round.closedAsking || d.round.paused) {
          await withQueue($, q => {
            q.round = emptyRound()
            recordReply(q, e.text, Date.now())
          })
          void $.ui.open({ id: PANE, title: TITLE })
        }
      }
    } catch {
      // display only: a failed record must not block the prompt
    }

    return next(e)
  })

  // A model request of the main loop: everything that arrived before it (agent results, the user's replies) is now in
  // front of the model. Only then does the saved record demand anything for it (see stopReasons). The saved record is
  // written before the request goes out. turn.step is the one event every model request passes, mid-turn ones included.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      try {
        const d = await readQueue($)
        if (d.items.some(i => i.unsent === true || i.replies.some(r => r.unsent === true))) await withQueue($, q => void markDelivered(q))
      } catch {
        // display only: the mark stays and is cleared at the next request
      }
    }

    return yield* next(e)
  })

  on('tool.call', { tool: QUEUE_TOOL }, async ($, e): Promise<ToolCallResult> => {
    // the queue is the main conversation's; a subagent (also one that was handed a report's note) changes nothing
    if (e.agentId !== undefined) return { result: 'Nothing changed. The review queue is for the main conversation; a subagent does not use it.' }
    await ensureRestored($, cfg)
    try {
      const out = await withQueue($, d => ({ lines: applyOps(d, e as unknown as Record<string, unknown>, Date.now()), status: statusLine(d) }))
      void $.ui.open({ id: PANE, title: TITLE })

      return { result: [...out.lines, out.status].join('\n') }
    } catch (err) {
      const status = statusLine(await readQueue($))

      return { result: `Nothing changed. ${err instanceof Error ? err.message : String(err)}\n${status}` }
    }
  })

  on('tool.call', { tool: SUMMARY_TOOL }, async ($, e): Promise<ToolCallResult> => {
    const input = e as unknown as { agent?: unknown; points?: unknown; topic?: unknown }
    const key = typeof input.agent === 'string' ? input.agent.trim() : ''
    const points = (strings(input.points) ?? []).slice(0, 6)
    const topic = typeof input.topic === 'string' ? input.topic.trim() : ''
    let matched = ''
    let hit: AgentRun | undefined
    await ensureRestored($, cfg)
    await update($, agents, list => {
      const idx = [...list].reverse().findIndex(run => key !== '' && run.description.includes(key))
      if (idx < 0) return list
      const real = list.length - 1 - idx
      matched = list[real]?.description ?? ''
      hit = list[real]
      return list.map((run, i) => (i === real ? { ...run, summary: points, ...(topic ? { topic } : {}) } : run))
    })
    if (matched === '') return { result: L.noAgent(key) }
    const found = hit as AgentRun | undefined
    // the same points go to that agent's unfinished queue item
    if (found !== undefined && points.length > 0 && e.agentId === undefined) {
      await withQueue($, d => {
        const item = [...d.items].reverse().find(i => isOpen(i) && (i.runKey === found.key || (found.agentId !== undefined && i.agentId === found.agentId)))
        if (item !== undefined) {
          item.points = points
          if (topic) item.topic = topic
        }
      })
    }
    await requestSave($)
    void $.ui.open({ id: PANE, title: TITLE })

    return { result: L.recorded(matched, points.length) }
  })

  on('tool.call', { tool: SESSION_TOOL }, async ($, e): Promise<ToolCallResult> => {
    const input = e as unknown as {
      summary?: unknown
      testing?: unknown
      created?: unknown
      merges?: unknown
      changes?: unknown
      remove_urls?: unknown
      untest_urls?: unknown
      merged_urls?: unknown
      remove_labels?: unknown
    }
    const remove = strings(input.remove_urls) ?? []
    const untest = strings(input.untest_urls) ?? []
    const merged = strings(input.merged_urls) ?? []
    const removeLabels = strings(input.remove_labels) ?? []
    const clock = new Date()
    const stamp = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`
    await ensureRestored($, cfg)
    if (typeof input.summary === 'string') await update($, summary, () => (input.summary as string).trim())
    let t = 0
    let c = 0
    let m = 0
    let k = 0
    await update($, testing, list => {
      const next = mergeLinks(list, input.testing, [...remove, ...untest])
      t = next.length
      return next
    })
    await update($, created, list => {
      const next = mergeLinks(list, input.created, remove)
      c = next.length
      return next
    })
    await update($, merges, list => {
      const next = mergeLinks(list, input.merges, [...remove, ...merged])
      m = next.length
      return next
    })
    await update($, changes, list => {
      const next = mergeChanges(list, input.changes, removeLabels)
      k = next.length
      return next
    })
    await update($, updatedAt, () => stamp)
    await requestSave($)
    void $.ui.open({ id: PANE, title: TITLE })
    if (m > 0) watchMerges($, watch, Array.isArray(input.merges) && input.merges.length > 0)
    else stopMergeWatch(watch)

    return { result: L.sessionUpdated(t, c, m, k) }
  })

  on('tool.call', { tool: TOPICS_TOOL }, async ($, e): Promise<ToolCallResult> => {
    const input = e as unknown as { topics?: unknown; now?: unknown; remove?: unknown }
    const raw = Array.isArray(input.topics)
      ? input.topics.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      : []
    const pairs = raw.map(one => [one, toTopic(one)] as const).filter(pair => pair[1] !== undefined)
    const remove = strings(input.remove) ?? []
    const clock = new Date()
    const stamp = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`
    let total = 0
    let merged: Topic[] = []
    await ensureRestored($, cfg)
    await update($, topics, list => {
      const next = merge(
        list,
        pairs.map(pair => pair[1] as Topic),
        pairs.map(pair => pair[0]),
      ).filter(one => !remove.includes(one.id))
      total = next.length
      merged = next
      return next
    })
    // every ask enters the review queue; asks sent again, replaced or cleared later change nothing there
    const touched = pairs.map(pair => (pair[1] as Topic).id)
    // (a subagent's set_topics does not feed the queue)
    const queued = await withQueue($, d => {
      const skipped: QueueItem[] = []
      if (e.agentId === undefined) {
        for (const pair of pairs) {
          const given = pair[1] as Topic
          const topic = merged.find(t => t.id === given.id)
          if (topic === undefined || topic.status === 'done' || given.asks === undefined) continue
          const r = enqueueAsks(d, Date.now(), { id: topic.id, title: topic.title }, given.asks.map(a => ({ question: askText(a), options: askOptions(a) })))
          skipped.push(...r.skipped)
        }
      }

      return { left: d.items.filter(i => isOpen(i) && i.topic !== undefined && touched.includes(i.topic)), skipped }
    })
    const left = queued.left
    if (typeof input.now === 'string') await update($, now, () => (input.now as string).trim())
    await update($, updatedAt, () => stamp)
    await requestSave($)
    void $.ui.open({ id: PANE, title: TITLE })

    const same =
      queued.skipped.length > 0
        ? `\nNot queued again, the same question is already closed: ${queued.skipped.map(i => `${i.id} "${i.title}" (${i.state === 'done' ? `decided: ${i.decision ?? ''}` : `dropped: ${i.reason ?? ''}`})`).join('; ')}. For a new question on the topic, use review_queue add.`
        : ''
    const listed = left.length > 0 ? `\nUnfinished review-queue items of these topics (close or drop them with review_queue): ${left.map(i => `${i.id} "${i.title}" (topic ${i.topic}, ${i.state === 'asking' ? 'asking now' : 'not yet reviewed'})`).join('; ')}` : ''

    return { result: L.updated(pairs.length, total) + listed + same }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    await ensureRestored($, cfg)
    const list = await read($, topics)
    const current = await read($, now)
    const stamp = await read($, updatedAt)
    const open = await read($, expanded)
    const runs = await read($, agents)
    const sessionSummary = await read($, summary)
    const testingList = await read($, testing)
    const createdList = await read($, created)
    const mergeList = await read($, merges)
    const changeList = await read($, changes)
    const closedList = await read($, closedMerges)
    const qd = await readQueue($)
    const restoredAtText = await read($, restoredNote)
    const saveFailed = await read($, saveWarning)
    const offers = await read($, restoreOffer)
    const flips = await read($, flipped)
    const copiedKey = await read($, copied)
    await read($, parkedTick)
    const parkFlips = await read($, parkedFlipped)
    const parkedAll: Parked[] = showParked ? await loadParked($).catch(() => []) : []
    const here = parkedAll.length > 0 ? await whereAmI($) : { repo: '', sessionId: '', sessionName: '' }
    const clock = Date.now()

    const toggle = (id: string) => () =>
      update($, expanded, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))
    const isFolded = (id: string) => FOLDED_BY_DEFAULT.includes(id) !== flips.includes(id)
    const flip = (id: string) => () =>
      update($, flipped, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))
    const copyFormat = typeof options.copyFormat === 'string' ? options.copyFormat : 'rich'
    // copied state: '<how>:<key>' on success (rich / md / plain), '!<key>' on failure
    const copyLinks =
      (key: string, payload: GroupedPayload) =>
      async (press: { surface: string }) => {
        let how = ''
        if (copyFormat === 'rich') {
          try {
            if (await writeRich((argv, init) => $.process.run(argv, init), payload.html, payload.text)) how = 'rich'
          } catch {
            // the runtime refused to start a process: fall back to Markdown
          }
        }
        if (!how) {
          const res = await $.ui.copy({
            text: copyFormat === 'plain' ? payload.text : payload.markdown,
            surface: press.surface as never,
          })
          how = res.isCopied ? (copyFormat === 'plain' ? 'plain' : 'md') : 'fail'
        }
        await update($, copied, () => (how === 'fail' ? `!${key}` : `${how}:${key}`))
        $.clock.after(1500, () => {
          void update($, copied, cur => (cur.endsWith(`:${key}`) || cur === `!${key}` ? '' : cur))
        })
      }
    const groupNames: GroupNames = { issues: L.groupIssues, prs: L.groupPrs, other: L.groupOther }
    const createdItems = createdList.map(i => ({ label: clean(i.label), url: i.url, kind: i.kind, parent: i.parent }))
    const createdGroups = groupLinks(createdItems)
    const copyMark = (key: string) => {
      if (copiedKey === `!${key}`) return ` ✗ ${L.copyFailed}`
      if (copiedKey === `rich:${key}`) return ` ✓ ${L.copiedRich}`
      if (copiedKey === `md:${key}`) return ` ✓ ${L.copiedMd}`
      return copiedKey === `plain:${key}` ? ` ✓ ${L.copiedMark}` : ''
    }

    // plain-text copy of one card or queue item; shares the copied flash with the Created links
    const copyText = (key: string, text: string) => async (press: { surface: string }) => {
      const res = await $.ui.copy({ text, surface: press.surface as never })
      await update($, copied, () => (res.isCopied ? `plain:${key}` : `!${key}`))
      $.clock.after(1500, () => {
        void update($, copied, cur => (cur === `plain:${key}` || cur === `!${key}` ? '' : cur))
      })
    }
    const copyBtn = (key: string, text: string) => (
      <Button key={`copy-${key}`} plain dimColor label={` ⧉ ${L.copy}${copyMark(key)}`} onPress={copyText(key, text)} />
    )
    // multi-line text keeps its line breaks; ``` fence lines are not shown
    const lines = (text: string, color?: string) => (
      <Box flexDirection="column">
        {stripFences(text)
          .split('\n')
          .map(line => (line.trim() === '' ? <Text> </Text> : rich(line, color)))}
      </Box>
    )

    const rich = (text: string, color?: string) => (
      <Text color={color}>
        {segments(text).map(seg => (seg.href ? <Link href={seg.href}>{seg.text}</Link> : seg.text))}
      </Text>
    )
    const hang = (mark: string, color: string, text: string, bodyColor?: string) => (
      <Box flexDirection="row">
        <Text color={color}>{mark}</Text>
        <Box flexShrink={1}>{rich(text, bodyColor)}</Box>
      </Box>
    )
    const section = (label: string, count: number) => (
      <Box marginTop={1}>
        <Text color="claude" bold>
          ━ {label} ({count})
        </Text>
      </Box>
    )
    // Session-level section header: click to fold; the count stays visible; extra is an optional action button
    const fold = (id: string, label: string, count: number, extra?: RenderChildren) => (
      <Box marginTop={1} flexDirection="row">
        <Button
          key={`fold-${id}`}
          plain
          label={`${isFolded(id) ? '▸' : '▾'} ━ ${label} (${count})`}
          onPress={flip(id)}
        />
        {extra}
      </Box>
    )
    const group = (label: string, color: string, lines: string[] | undefined, mark = '• ') =>
      lines !== undefined && lines.length > 0 ? (
        <Box flexDirection="column">
          <Text color={color} bold>
            {label}
          </Text>
          {lines.map(line => hang(mark, 'subtle', line))}
        </Box>
      ) : null

    // ---- Review queue
    const hhmm = (ms: number) => {
      const c = new Date(ms)
      return `${String(c.getHours()).padStart(2, '0')}:${String(c.getMinutes()).padStart(2, '0')}`
    }
    const flags = (i: QueueItem) =>
      `${i.urgent === true ? ` ⚡${L.queueUrgent}` : ''}${i.outcome === 'failed' ? ` [${L.queueFailed}]` : i.outcome === 'stopped' ? ` [${L.queueStopped}]` : ''}`
    const topicTag = (i: QueueItem) => {
      const t = i.topic !== undefined ? list.find(x => x.id === i.topic) : undefined
      return t !== undefined ? `  ← ${t.id}. ${clean(t.title)}` : i.topic !== undefined ? `  ← ${i.topic}` : ''
    }
    const queueOptions = (i: QueueItem) =>
      (i.options ?? []).length > 0 && (
        <Box flexDirection="row" flexWrap="wrap" marginLeft={2}>
          {(i.options ?? []).map((opt, j) => (
            <Button
              key={`qopt-${i.id}-${j}`}
              plain
              label={`[ ${clean(opt.label)} ]${putMark(`qopt-${i.id}-${j}`)} `}
              onPress={(press: { surface: string }) => putText(`qopt-${i.id}-${j}`, optionReply(opt), 'auto', press)}
            />
          ))}
        </Box>
      )
    const queueBody = (i: QueueItem) => (
      <Box flexDirection="column">
        {(i.points ?? []).map(point => hang('• ', 'success', point))}
        {(i.points ?? []).length === 0 && i.report !== undefined && (
          <Text dimColor wrap="truncate-end">
            {clean(i.report).replace(/\s+/g, ' ').slice(0, 300)}
          </Text>
        )}
        {i.question !== undefined && hang('? ', 'warning', i.question)}
        {queueOptions(i)}
      </Box>
    )
    const reviewing = askingItem(qd)
    const waiting = freshItems(qd)
    const reviewed = qd.items
      .filter(i => !isOpen(i))
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    const agentItem = (run: AgentRun) =>
      [...qd.items].reverse().find(i => i.source === 'agent' && (i.runKey === run.key || (run.agentId !== undefined && i.agentId === run.agentId)))

    const agentRow = (run: AgentRun, indent: number) => {
      const id = `agent-${run.key}`
      const qi = agentItem(run)
      const isOpen = open.includes(id)
      const time = elapsed(run.startedAt, run.endedAt ?? clock)
      const busy = run.status === 'running' ? ` · ${L.toolCalls(run.tools)}${run.lastTool ? ` (${run.lastTool})` : ''}` : ''
      return (
        <Box key={id} flexDirection="column" marginLeft={indent}>
          <Button
            key={`toggle-${id}`}
            plain
            dimColor={run.status === 'done' && !isOpen}
            label={`${isOpen ? '▾' : '▸'} 🤖 ${AGENT_ICON[run.status]} ${run.description} · ${time}${busy}${qi !== undefined ? ` · ${qi.id} ${L.queueState(qi.state)}` : ''}`}
            onPress={toggle(id)}
          />
          {isOpen && (
            <Box flexDirection="column" marginLeft={4}>
              {run.status === 'running' && <Text dimColor>{L.running}</Text>}
              {run.summary !== undefined && run.summary.length > 0
                ? run.summary.map(point => hang('• ', 'success', point))
                : run.status !== 'running' && <Text dimColor>{L.noResult}</Text>}
              <Text dimColor>
                {run.type} · {run.model}
                {run.background ? ` · ${L.background}` : ''}
              </Text>
            </Box>
          )}
        </Box>
      )
    }


    // Parked prompts: repo -> session -> items (stored in $.store, shared by every repo and session)
    const parkedOpenCount = parkedAll.filter(x => x.status === 'open').length
    const parkFlip = (id: string) => () =>
      update($, parkedFlipped, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))
    const parkFlag = (id: string, def: boolean) => def !== parkFlips.includes(id)
    const flash = (mark: string, id: string) => {
      void update($, copied, () => `${mark}:${id}`)
      $.clock.after(1500, () => {
        void update($, copied, cur => (cur === `${mark}:${id}` ? '' : cur))
      })
    }
    // Put text in the prompt box (never sends); with no box to fill, copy it instead
    const putText = async (id: string, text: string, mode: 'replace' | 'append' | 'auto', press: { surface: string }) => {
      const draft = mode === 'auto' ? await $.prompt.read().then(x => x.text, () => '') : ''
      const res = await $.prompt.fill({ text, mode: mode === 'auto' ? fillMode(draft) : mode })
      if (res.isFilled) {
        flash('put-ok', id)
        return
      }
      const copy = await $.ui.copy({ text, surface: press.surface as never })
      flash(copy.isCopied ? 'put-copied' : 'put-fail', id)
    }
    const putMark = (id: string) =>
      copiedKey === `put-ok:${id}` ? ` ${L.putIn}` : copiedKey === `put-copied:${id}` ? ` ${L.putCopied}` : copiedKey === `put-fail:${id}` ? ` ✗ ${L.copyFailed}` : ''
    const parkedItem = (item: Parked, indent: number) => (
      <Box key={`parked-${item.id}`} flexDirection="row" marginLeft={indent}>
        <Box flexShrink={1}>
          <Text dimColor={item.status === 'asked'} wrap="truncate-end">
            {item.status === 'asked' ? '✓ ' : '• '}
            {clean(item.text).replace(/\s+/g, ' ')}
            <Text dimColor> · {parkedStamp(Date.parse(item.created_at))}</Text>
          </Text>
        </Box>
        <Button
          key={`park-fill-${item.id}`}
          plain
          dimColor
          label={` ↵ ${L.parkedFill}${copiedKey === `park-fill:${item.id}` ? ` ${L.parkedFilled}` : copiedKey === `park-nofill:${item.id}` ? ` ${L.parkedFillFailed}` : ''}`}
          onPress={async () => {
            const res = await $.prompt.fill({ text: item.text, mode: 'append' })
            flash(res.isFilled ? 'park-fill' : 'park-nofill', item.id)
          }}
        />
        <Button
          key={`park-copy-${item.id}`}
          plain
          dimColor
          label={` ⧉ ${L.parkedCopy}${copiedKey === `park-copy:${item.id}` ? ` ${L.parkedCopied}` : copiedKey === `park-copyfail:${item.id}` ? ` ${L.copyFailed}` : ''}`}
          onPress={async (press: { surface: string }) => {
            const res = await $.ui.copy({ text: item.text, surface: press.surface as never })
            flash(res.isCopied ? 'park-copy' : 'park-copyfail', item.id)
          }}
        />
        <Button
          key={`park-asked-${item.id}`}
          plain
          dimColor
          label={` ${item.status === 'asked' ? `↺ ${L.parkedReopen}` : `✓ ${L.parkedAsked}`}`}
          onPress={async () => {
            await changeParked($, item.id, { status: item.status === 'asked' ? 'open' : 'asked' })
            void update($, parkedTick, n => n + 1)
          }}
        />
        <Button
          key={`park-del-${item.id}`}
          plain
          dimColor
          label={` ✗ ${L.parkedDelete}`}
          onPress={async () => {
            await changeParked($, item.id, { delete: true })
            void update($, parkedTick, n => n + 1)
          }}
        />
      </Box>
    )
    const parkedGroups = groupParked(parkedAll, here.repo, here.sessionId)

    const order: TopicStatus[] = ['doing', 'waiting', 'blocked', 'todo', 'done']
    const sorted = [...list].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
    const active = sorted.filter(t => t.status !== 'done')
    const doneTopics = sorted.filter(t => t.status === 'done')
    const topicCard = (t: Topic) => {
          const isOpen = open.includes(t.id)
          const mine = runs.filter(run => run.topic === t.id)
          const running = mine.filter(run => run.status === 'running').length
          const badge = mine.length > 0 ? ` · 🤖${running > 0 ? `${running}/` : ''}${mine.length}` : ''
          const isNow = t.id === current && t.status !== 'done'
          return (
            <Box key={`topic-${t.id}`} flexDirection="column">
              <Box flexDirection="row">
                <Button
                  key={`toggle-${t.id}`}
                  plain
                  dimColor={t.status === 'done' && !isOpen}
                  label={`${isOpen ? '▾' : '▸'} ${ICON[t.status]} ${t.id}. ${clean(t.title)}${badge}${isNow ? L.now : ''}`}
                  onPress={toggle(t.id)}
                />
                {copyBtn(`topic-${t.id}`, topicText(t, L.ctx))}
              </Box>
              {t.line !== undefined && !isOpen && (
                <Box marginLeft={4}>{rich(t.line, t.status === 'done' ? 'subtle' : undefined)}</Box>
              )}
              {isOpen && (
                <Box flexDirection="column" marginLeft={4} marginBottom={1}>
                  {t.line !== undefined && hang(L.line, 'claude', t.line)}
                  {t.background !== undefined && (
                    <Box flexDirection="row">
                      <Text color="subtle">{L.bg}</Text>
                      <Box flexShrink={1}>{lines(t.background)}</Box>
                    </Box>
                  )}
                  {group(L.decided, 'success', t.decided)}
                  {group(L.outputs, 'success', t.outputs)}
                  {group(L.pending, 'warning', t.pending)}
                  {group(L.asks, 'warning', t.asks?.map(askText), '? ')}
                  {mine.map(run => agentRow(run, 0))}
                </Box>
              )}
            </Box>
          )
    }

    const loose = runs.filter(run => run.topic === undefined || !list.some(t => t.id === run.topic))
    const done = list.filter(t => t.status === 'done').length

    return (
      <Box flexDirection="column">
        <Text dimColor>
          {L.stats(list.length, done)}
          {stamp ? L.updatedAt(stamp) : ''}
        </Text>
        {restoredAtText !== '' && <Text dimColor>{L.restored(restoredAtText)}</Text>}
        {saveFailed && <Text color="warning">{L.saveFailed}</Text>}
        {offers.map(o => (
          <Button
            key={`restore-${o.id}`}
            plain
            label={`↺ ${L.restoreOffer(parkedStamp(o.savedAt), o.topics)}`}
            onPress={() => acceptOffer($, o.id)}
          />
        ))}
        {list.length === 0 && qd.items.length === 0 && sessionSummary === '' && testingList.length + createdList.length + mergeList.length + changeList.length === 0 && (
          <Text dimColor>{L.empty}</Text>
        )}

        {asksOnTop && reviewing !== undefined && section(L.queueNow, 1)}
        {asksOnTop && reviewing !== undefined && (
          <Box key={`queue-now-${reviewing.id}`} flexDirection="column">
            <Box flexDirection="row">
              <Text bold>
                {reviewing.id} · {clean(reviewing.title)}
                {flags(reviewing)}
              </Text>
              {copyBtn(`queue-${reviewing.id}`, queueItemText(reviewing, L.ctx))}
            </Box>
            {topicTag(reviewing) !== '' && <Text dimColor>{topicTag(reviewing).trim()}</Text>}
            {queueBody(reviewing)}
            {unhandled(reviewing) > 0 ? (
              <Text color="warning">
                {L.queueReplied(
                  clean((reviewing.replies[reviewing.replies.length - 1]?.text ?? '').replace(/\s+/g, ' ').slice(0, 40)),
                  hhmm(reviewing.replies[reviewing.replies.length - 1]?.at ?? 0),
                )}
              </Text>
            ) : (
              <Text color="warning">⏳ {L.queueWaiting}</Text>
            )}
          </Box>
        )}

        {asksOnTop && waiting.length > 0 && section(L.queueNew, waiting.length)}
        {(asksOnTop ? waiting : []).map(item => {
          const isExpanded = open.includes(`q-${item.id}`)
          return (
            <Box key={`queue-${item.id}`} flexDirection="column">
              <Box flexDirection="row">
                <Button
                  key={`qtoggle-${item.id}`}
                  plain
                  label={`${isExpanded ? '▾' : '▸'} ⬜ ${item.id} · ${clean(item.title)}${flags(item)}`}
                  onPress={toggle(`q-${item.id}`)}
                />
                <Button
                  key={`qgo-${item.id}`}
                  plain
                  dimColor
                  label={` [ ${L.queueGo(item.id)} ]${putMark(`qgo-${item.id}`)}`}
                  onPress={(press: { surface: string }) => putText(`qgo-${item.id}`, L.queueGo(item.id), 'auto', press)}
                />
                {copyBtn(`queue-${item.id}`, queueItemText(item, L.ctx))}
              </Box>
              {isExpanded && (
                <Box flexDirection="column" marginLeft={4}>
                  {topicTag(item) !== '' && <Text dimColor>{topicTag(item).trim()}</Text>}
                  {queueBody(item)}
                </Box>
              )}
            </Box>
          )
        })}

        {asksOnTop && reviewed.length > 0 && fold('qdone', L.queueDone, reviewed.length)}
        {(asksOnTop && !isFolded('qdone') ? reviewed : []).map(item => (
          <Box key={`queue-done-${item.id}`} flexDirection="row">
            <Text color="subtle">{item.state === 'done' ? '✓ ' : '⊘ '}</Text>
            <Box flexShrink={1}>
              <Text dimColor>
                {item.id} · {clean(item.title)} · {item.state === 'done' ? L.queueDecided : L.queueSkipped}:{' '}
                {clean(item.state === 'done' ? (item.decision ?? '') : (item.reason ?? ''))}
              </Text>
            </Box>
            {copyBtn(`queue-${item.id}`, queueItemText(item, L.ctx))}
          </Box>
        ))}

        {mergeList.length > 0 && fold('merges', L.merges, mergeList.length)}
        {(isFolded('merges') ? [] : mergeList).map(item => {
          const owner = item.topic !== undefined ? list.find(x => x.id === item.topic) : undefined
          return (
            <Box key={`merge-${item.url}`} flexDirection="row">
              <Text color="warning">⏳ </Text>
              <Box flexShrink={1}>
                <Text>
                  <Link href={item.url}>{clean(item.label)}</Link>
                  {closedList.includes(item.url) ? <Text color="error"> [{L.prClosed}]</Text> : ''}
                  {owner ? ` · ← ${owner.id}. ${clean(owner.title)}` : ''}
                </Text>
              </Box>
            </Box>
          )
        })}

        {showSummary && sessionSummary !== '' && fold('summary', L.summary, sessionSummary.split('\n').filter(x => x.trim() !== '').length)}
        {showSummary && sessionSummary !== '' && !isFolded('summary') && rich(sessionSummary)}

        {parkedAll.length > 0 && fold('parked', L.parked, parkedOpenCount)}
        {parkedAll.length > 0 &&
          !isFolded('parked') &&
          parkedGroups.map(rg => {
            const isHere = rg.repo === here.repo
            const askedN = rg.sessions.reduce((n, sg) => n + sg.items.filter(x => x.status === 'asked').length, 0)
            const openN = rg.count - askedN
            const showAsked = parkFlag(`asked:${rg.repo}`, false)
            const repoOpen = parkFlag(`repo:${rg.repo}`, isHere)
            return (
              <Box key={`parked-repo-${rg.repo}`} flexDirection="column">
                <Box flexDirection="row">
                  <Button
                    key={`park-repo-${rg.repo}`}
                    plain
                    label={`${repoOpen ? '▾' : '▸'} ${rg.repo}${isHere ? L.parkedCurrent : ''} · ${L.parkedCount(openN)}`}
                    onPress={parkFlip(`repo:${rg.repo}`)}
                  />
                  {repoOpen && askedN > 0 && (
                    <Button
                      key={`park-showasked-${rg.repo}`}
                      plain
                      dimColor
                      label={` · ${showAsked ? L.parkedHideAsked(askedN) : L.parkedShowAsked(askedN)}`}
                      onPress={parkFlip(`asked:${rg.repo}`)}
                    />
                  )}
                </Box>
                {repoOpen &&
                  rg.sessions.map(sg => {
                    const items = sg.items.filter(x => showAsked || x.status === 'open')
                    if (items.length === 0) return null
                    const isNow = sg.id === here.sessionId
                    const sessOpen = parkFlag(`sess:${rg.repo}:${sg.id}`, isNow)
                    return (
                      <Box key={`parked-sess-${rg.repo}-${sg.id}`} flexDirection="column" marginLeft={2}>
                        <Button
                          key={`park-sess-${rg.repo}-${sg.id}`}
                          plain
                          dimColor={!isNow}
                          label={`${sessOpen ? '▾' : '▸'} ${sg.name}${isNow ? L.parkedCurrent : ''} · ${items.length}`}
                          onPress={parkFlip(`sess:${rg.repo}:${sg.id}`)}
                        />
                        {sessOpen && items.map(item => parkedItem(item, 2))}
                      </Box>
                    )
                  })}
              </Box>
            )
          })}

        {testingList.length > 0 && fold('testing', L.testing, testingList.length)}
        {(isFolded('testing') ? [] : testingList).map(item => (
          <Box key={`testing-${item.url}`} flexDirection="row">
            <Text color="warning">🧪 </Text>
            <Box flexShrink={1}>
              <Text>
                <Link href={item.url}>{clean(item.label)}</Link>
                {item.note ? ` · ${clean(item.note)}` : ''}
              </Text>
            </Box>
          </Box>
        ))}

        {createdList.length > 0 &&
          fold(
            'created',
            L.created,
            createdList.length,
            !isFolded('created') && (
              <Button
                key="copy-created-all"
                plain
                dimColor
                label={` ⧉ ${L.copyAll}${copyMark('created-all')}`}
                onPress={copyLinks('created-all', groupedPayload(createdGroups, groupNames))}
              />
            ),
          )}
        {(isFolded('created') ? [] : createdGroups).map(g => {
          const row = (item: (typeof createdItems)[number], mark: string, indent: number, showKind: boolean) => (
            <Box key={`created-${item.url}`} flexDirection="row" marginLeft={indent}>
              <Text color="success">{mark} </Text>
              <Box flexShrink={1}>
                <Text>
                  {showKind && item.kind ? `${item.kind} · ` : ''}
                  <Link href={item.url}>{item.label}</Link>
                </Text>
              </Box>
              <Button
                key={`copy-created-${item.url}`}
                plain
                dimColor
                label={` ⧉ ${L.copy}${copyMark(`created-${item.url}`)}`}
                onPress={copyLinks(`created-${item.url}`, singlePayload(item))}
              />
            </Box>
          )
          return (
            <Box key={`created-group-${g.id}`} flexDirection="column">
              <Box flexDirection="row">
                <Text bold>{groupNames[g.id]}</Text>
                <Button
                  key={`copy-group-${g.id}`}
                  plain
                  dimColor
                  label={` ⧉ ${L.copyGroup}${copyMark(`group-${g.id}`)}`}
                  onPress={copyLinks(`group-${g.id}`, groupedPayload([g], groupNames))}
                />
              </Box>
              {g.nodes.map((n, a) =>
                g.id === 'issues' ? (
                  <Box key={`created-node-${n.item.url}`} flexDirection="column">
                    {row(n.item, `${a + 1}.`, 0, false)}
                    {n.children.map((c, k) => row(c, `${a + 1}.${k + 1}`, 3, false))}
                  </Box>
                ) : (
                  row(n.item, '•', 0, g.id === 'other')
                ),
              )}
            </Box>
          )
        })}

        {changeList.length > 0 && fold('changes', L.changes, changeList.length)}
        {(isFolded('changes') ? [] : changeList).map(item => (
          <Box key={`change-${item.label}`} flexDirection="row">
            <Text color={item.cleanup ? 'warning' : 'subtle'}>{item.cleanup ? '🧹 ' : '• '}</Text>
            <Box flexShrink={1}>
              <Text>
                {item.cleanup ? <Text color="warning" bold>[{L.cleanup}] </Text> : ''}
                {clean(item.label)}
                {item.detail ? ` · ${clean(item.detail)}` : ''}
                {item.path ? ` · ${clean(item.path)}` : ''}
              </Text>
            </Box>
            {item.cleanup === true && (
              <Button
                key={`clean-${item.label}`}
                plain
                label={` 🧹 ${L.cleanBtn}${putMark(`clean-${item.label}`)}`}
                onPress={(press: { surface: string }) =>
                  putText(`clean-${item.label}`, L.cleanRequest(item.label, item.path ?? item.detail ?? ''), 'append', press)
                }
              />
            )}
          </Box>
        ))}

        {active.length > 0 && section(L.topics, active.length)}
        {active.map(topicCard)}
        {doneTopics.length > 0 && fold('tdone', L.doneTopics, doneTopics.length)}
        {(isFolded('tdone') ? [] : doneTopics).map(topicCard)}

        {loose.length > 0 && section(L.otherAgents, loose.length)}
        {loose.map(run => agentRow(run, 0))}

        {list.length > 0 && (
          <Box marginTop={1}>
            <Text dimColor>{L.hint}</Text>
          </Box>
        )}
      </Box>
    )
  })
}
