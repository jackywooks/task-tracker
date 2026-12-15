import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { CLOSED_KEEP, isUserPrompt } from './queue'
import { MAX_RECORD_CHARS, capRecord, emptyData, toRecord } from './persist'
import type { PaneRecord } from './persist'

const PANE = {
  plugin: 'task-tracker',
  component: 'Pane',
  requestId: 'task-tracker',
  props: { title: 'T', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const memory = (on: On, entries: Record<string, unknown> = {}) => {
  const map = new Map<string, unknown>(Object.entries(entries))
  on('store.get', (_, e) => ({ value: map.get((e as unknown as { key: string }).key) }))
  on('store.set', (_, e) => {
    const x = e as unknown as { key: string; value: unknown }
    map.set(x.key, JSON.parse(JSON.stringify(x.value)))

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    map.delete((e as unknown as { key: string }).key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...map.keys()] }))

  return map
}

const engine = (on: On, id = 's1') => {
  on('tool.register', () => ({ value: { name: 'x' } as never }))
  on('session.id', () => ({ value: id }))
  on('session.repo', () => ({ value: { root: '/work/alpha', remote: null, internal: false, name: null } }))
  on('session.cwd', () => ({ value: '/work/alpha' }))
  on('session.usage', () => ({ value: { startedAt: Date.now() } as never }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'x' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
}

// The engine's `$` is typed per call site; these tests talk to it loosely
type Dollar = any // eslint-disable-line @typescript-eslint/no-explicit-any

// The bottom of every chain a test drives, then the session start that loads the plugin
const boot = async ($: Dollar, on: On, entries: Record<string, unknown> = {}, extra?: { reportExtra?: Record<string, unknown>; onCompact?: (e: unknown) => void; onFill?: (text: string) => void; onSubmit?: () => void }) => {
  const map = memory(on, entries)
  engine(on)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }) as never)
  on('agent.report', (_, e) => ({ text: e.text, ...extra?.reportExtra }) as never)
  on('classic.Stop', () => ({}))
  on('agent.spawn', (_, e) => ({ agentId: e.resume?.agentId ?? 'ag-1', model: 'claude-sonnet-5-5' }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.read', () => ({ value: { text: '' } }) as never)
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.fill', (_, e) => {
    extra?.onFill?.((e as unknown as { text: string }).text)
    return { isFilled: true } as never
  })
  on('prompt.submit', (_, e) => {
    if (extra?.onSubmit) extra.onSubmit()
    return { text: e.text }
  })
  on('session.compact', (_, e) => {
    extra?.onCompact?.(e)
    return { skip: 'test' } as never
  })
  await $.session.start({ cwd: '/work/alpha', surface: 'terminal', isInteractive: true })

  return map
}

const call = ($: Dollar, tool: string, input: Record<string, unknown>): Promise<{ result: string }> =>
  $.tool.call({ tool: `mcp__task-tracker__${tool}`, ...input })

const report = ($: Dollar, agentId: string, text: string, extra: Record<string, unknown> = {}): Promise<{ text: string; review?: string; warning?: string }> =>
  $.agent.report({ agentId, subagentType: 'coder', provider: { plugin: 'p', tier: 'user' }, status: 'completed', text, ...extra })

const submit = ($: Dollar, text: string, asUser: boolean): Promise<{ text: string }> =>
  $.prompt.submit({ text, ...(asUser ? { asUser: true } : {}) })

const stop = ($: Dollar, active = false): Promise<{ block?: string }> => $.classic.Stop({ stop_hook_active: active })

const spawn = ($: Dollar, extra: Record<string, unknown> = {}, description = 'build it') =>
  $.agent.spawn({
    tool_use_id: 't1',
    prompt: 'p',
    description,
    subagentType: 'coder',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'm',
    background: false,
    ...extra,
  })

const data = (map: Map<string, unknown>) => toRecord(map.get('session:s1'))?.data
const queueOf = (map: Map<string, unknown>) => data(map)?.queue ?? []
const item = (map: Map<string, unknown>, id: string) => queueOf(map).find(i => i.id === id)
const settle = () => new Promise(r => setTimeout(r, 30))

test('an agent result is queued as R1, the text is kept and the model is told', async ($, on) => {
  const map = await boot($, on, {}, { reportExtra: { review: 'flagged', warning: 'careful' } })
  const out = await report($, 'a1', 'the full result text')

  expect(out.text.startsWith('the full result text\n\n')).toBe(true)
  expect(out.text).toMatch(/queued as R1/)
  expect(out.text).toMatch(/review_queue/)
  expect(out.review).toBe('flagged')
  expect(out.warning).toBe('careful')
  const r1 = item(map, 'R1')
  expect(r1?.state).toBe('new')
  expect(r1?.source).toBe('agent')
  expect(r1?.report).toBe('the full result text')
  expect(r1?.agentId).toBe('a1')
})

test('while an item is open the note says not to relay the new result', async ($, on) => {
  await boot($, on)
  await report($, 'a1', 'first')
  await call($, 'review_queue', { update: { id: 'R1', points: ['p'] }, ask: 'R1' })
  const out = await report($, 'a2', 'second')
  expect(out.text).toMatch(/queued as R2/)
  expect(out.text).toMatch(/R1 "[^"]*" is open with the user/)
  expect(out.text).toMatch(/do not relay/)
})

test('a nested agent (parentAgentId) is not queued and its text is untouched', async ($, on) => {
  const map = await boot($, on)
  const out = await report($, 'child', 'inner result', { parentAgentId: 'parent' })
  expect(out.text).toBe('inner result')
  expect(queueOf(map)).toEqual([])
})

test('a failed run is queued and marked; the same agent reporting again updates an unreviewed item, else a new one', async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'half done', { status: 'failed' })
  expect(item(map, 'R1')?.outcome).toBe('failed')
  await call($, 'review_queue', { update: { id: 'R1', points: ['old point'] } })

  const again = await report($, 'a1', 'resumed result')
  expect(again.text).toMatch(/queued again as R1/)
  expect(queueOf(map).length).toBe(1)
  expect(item(map, 'R1')?.report).toBe('resumed result')
  expect(item(map, 'R1')?.outcome).toBeUndefined()
  expect(item(map, 'R1')?.points).toBeUndefined()

  await call($, 'review_queue', { ask: 'R1' })
  await report($, 'a1', 'a third result')
  expect(queueOf(map).map(i => i.id)).toEqual(['R1', 'R2'])
  expect(item(map, 'R2')?.report).toBe('a third result')
})

test('a resumed agent is running again: its next answer is recorded', async ($, on) => {
  const map = await boot($, on)
  const finish = (answer: string) =>
    $.turn.complete({ agentId: 'ag-1', reason: 'answer', answer, durationMs: 1, isAborted: false, turnId: 'x' })
  await spawn($)
  await finish('first answer')
  await settle()
  expect(data(map)?.agents[0]?.status).toBe('done')
  expect(data(map)?.agents[0]?.report).toBe('first answer')

  await spawn($, { resume: { agentId: 'ag-1' } })
  await settle()
  expect(data(map)?.agents.length).toBe(1)
  expect(data(map)?.agents[0]?.status).toBe('running')
  expect(data(map)?.agents[0]?.endedAt).toBeUndefined()

  await finish('second answer')
  await settle()
  expect(data(map)?.agents[0]?.status).toBe('done')
  expect(data(map)?.agents[0]?.report).toBe('second answer')
})

test("set_agent_summary also fills the agent's queue item points, and the pane shows R# and state on the agent", async ($, on) => {
  const map = await boot($, on)
  await spawn($, {}, 'review the thing')
  await report($, 'ag-1', 'long report')
  expect(item(map, 'R1')?.title).toBe('review the thing')
  await call($, 'set_agent_summary', { agent: 'review the', points: ['one', 'two'] })
  expect(item(map, 'R1')?.points).toEqual(['one', 'two'])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const labels = (await ui.findAll({ type: 'Button' })).map((b: { text?: string }) => b.text ?? '')
  expect(labels.some((t: string) => /review the thing.*R1 not reviewed/.test(t))).toBe(true)
  await ui.unmount()
})

test('review_queue: a second ask is refused and names the open item; close needs a decision; close + ask is one call', async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'one')
  await report($, 'a2', 'two')
  await report($, 'a3', 'three')

  const first = await call($, 'review_queue', { ask: 'R1' })
  expect(first.result).toMatch(/Now asking R1/)
  expect(first.result).toMatch(/Not yet reviewed: 2; next: R2/)

  const refused = await call($, 'review_queue', { ask: 'R2' })
  expect(refused.result).toMatch(/Nothing changed/)
  expect(refused.result).toMatch(/R1 "[^"]*" is still open/)
  expect(item(map, 'R2')?.state).toBe('new')

  const noDecision = await call($, 'review_queue', { close: { id: 'R1' } })
  expect(noDecision.result).toMatch(/Nothing changed.*needs the decision/)
  const blank = await call($, 'review_queue', { close: { id: 'R1', decision: '  ' } })
  expect(blank.result).toMatch(/needs the decision/)
  expect(item(map, 'R1')?.state).toBe('asking')

  const noReason = await call($, 'review_queue', { drop: { id: 'R3' } })
  expect(noReason.result).toMatch(/needs the reason/)

  const swap = await call($, 'review_queue', { close: { id: 'R1', decision: 'ship it' }, ask: 'R2' })
  expect(swap.result).toMatch(/Closed R1: ship it/)
  expect(swap.result).toMatch(/Now asking R2/)
  expect(swap.result).toMatch(/Not yet reviewed: 1; next: R3/)
  expect(item(map, 'R1')?.state).toBe('done')
  expect(item(map, 'R1')?.decision).toBe('ship it')
  expect(item(map, 'R2')?.state).toBe('asking')

  const dropped = await call($, 'review_queue', { drop: { id: 'R3', reason: 'merged into R2' } })
  expect(dropped.result).toMatch(/Dropped R3/)
  expect(item(map, 'R3')?.state).toBe('dropped')
  expect(item(map, 'R3')?.reason).toBe('merged into R2')
  // nothing is ever deleted
  expect(queueOf(map).map(i => i.id)).toEqual(['R1', 'R2', 'R3'])
})

test('review_queue: next is urgent first, then oldest; add + ask in one call; update fills points and question', async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'one')
  await report($, 'a2', 'two')
  await call($, 'review_queue', {
    update: { id: 'R2', urgent: true, points: ['p1', 'p2'], question: 'ship?', options: [{ label: 'yes (recommended)', reply: 'ship' }, { label: 'no' }] },
  })
  const status = await call($, 'review_queue', { add: { title: 'my own question', topic: '3', question: 'which?', ask: true } })
  expect(status.result).toMatch(/Added R3/)
  expect(status.result).toMatch(/Now asking R3/)
  expect(status.result).toMatch(/next: R2 "coder" \(urgent\)/)
  expect(item(map, 'R3')?.source).toBe('claude')
  expect(item(map, 'R2')?.options?.map(o => o.label)).toEqual(['yes (recommended)', 'no'])
  expect(item(map, 'R2')?.points).toEqual(['p1', 'p2'])
})

test('review_queue: an unknown id changes nothing', async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'one')
  const out = await call($, 'review_queue', { update: { id: 'R1', points: ['x'] }, close: { id: 'R9', decision: 'd' } })
  expect(out.result).toMatch(/There is no queue item R9/)
  expect(item(map, 'R1')?.points).toBeUndefined()
})

test("set_topics asks enter the queue once; replacing or clearing asks keeps them; the result lists the topic's unfinished items", async ($, on) => {
  const map = await boot($, on)
  const first = await call($, 'set_topics', {
    topics: [{ id: '1', title: 'T1', status: 'waiting', asks: ['plain question', { question: 'which one?', options: [{ label: 'A (recommended)', reply: 'go A' }, { label: 'B' }] }] }],
  })
  expect(first.result).toMatch(/R1 "plain question" \(topic 1, not yet reviewed\)/)
  expect(first.result).toMatch(/R2 "which one\?"/)
  expect(queueOf(map).map(i => [i.id, i.topic, i.state])).toEqual([
    ['R1', '1', 'new'],
    ['R2', '1', 'new'],
  ])
  expect(item(map, 'R2')?.options?.map(o => o.reply ?? o.label)).toEqual(['go A', 'B'])

  // the same ask again: no duplicate
  await call($, 'set_topics', { topics: [{ id: '1', asks: ['plain question'] }] })
  expect(queueOf(map).length).toBe(2)
  // asks replaced, then cleared: the items stay
  const cleared = await call($, 'set_topics', { topics: [{ id: '1', asks: [] }] })
  expect(queueOf(map).length).toBe(2)
  expect(cleared.result).toMatch(/R1.*R2/)
  // a closed item is not re-queued when the same ask is sent again
  await call($, 'review_queue', { close: [{ id: 'R1', decision: 'no' }] })
  const resend = await call($, 'set_topics', { topics: [{ id: '1', asks: ['plain question', 'another'] }] })
  expect(queueOf(map).map(i => i.id)).toEqual(['R1', 'R2', 'R3'])
  expect(resend.result).not.toMatch(/R1 "plain/)
})

test('the pane: open item on top with its state, waiting ones, reviewed ones folded; asks are not shown twice', async ($, on) => {
  await boot($, on)
  await call($, 'set_topics', { topics: [{ id: '1', title: 'T1', status: 'waiting', asks: [{ question: 'which one?', options: [{ label: 'A (recommended)', reply: 'go A' }] }] }] })
  await report($, 'a1', 'result one')
  await report($, 'a2', 'result two')
  await call($, 'review_queue', { update: { id: 'R2', points: ['point two'] }, ask: 'R2' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const buttons = async (): Promise<string[]> => (await ui.findAll({ type: 'Button' })).map((b: { text?: string }) => b.text ?? '')
  const texts = async (): Promise<string[]> => (await ui.findAll({ type: 'Text' })).map((b: { text?: string }) => b.text ?? '')

  expect((await texts()).some(t => /Reviewing now/.test(t))).toBe(true)
  expect((await texts()).some(t => /waiting for your reply/.test(t))).toBe(true)
  expect((await texts()).some(t => /Not yet reviewed with you \(2\)/.test(t))).toBe(true)
  const b = await buttons()
  expect(b.filter(t => /which one\?/.test(t)).length).toBe(1)
  expect(b.some(t => /Review R1/.test(t))).toBe(true)
  expect(b.some(t => /Review R3/.test(t))).toBe(true)
  expect(b.some(t => /Reviewed \(/.test(t))).toBe(false)

  await call($, 'review_queue', { close: { id: 'R2', decision: 'ok' } })
  expect((await buttons()).some(t => /▸ ━ Reviewed \(1\)/.test(t))).toBe(true)
  await ui.unmount()
})

test("the user's own words are recorded on the open item; system messages are not; the text passes through", async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'one')
  // nothing open yet: a reply is not recorded anywhere
  expect((await submit($, 'hello before', true)).text).toBe('hello before')
  await call($, 'review_queue', { ask: 'R1' })

  expect((await submit($, 'a system notice', false)).text).toBe('a system notice')
  expect(item(map, 'R1')?.replies).toEqual([])

  expect((await submit($, 'yes, go ahead', true)).text).toBe('yes, go ahead')
  await submit($, 'x'.repeat(5000), true)
  const replies = item(map, 'R1')?.replies ?? []
  expect(replies.length).toBe(2)
  expect(replies[0]?.text).toBe('yes, go ahead')
  expect((replies[1]?.text ?? '').length).toBeLessThan(2000)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: { text?: string }) => t.text ?? '')
  expect(texts.some((t: string) => /you replied "x+/.test(t) && /to be confirmed/.test(t))).toBe(true)
  await ui.unmount()
})

test('Stop (a): agent results without points block, naming the call; stop_hook_active lets it go', async ($, on) => {
  await boot($, on)
  await report($, 'a1', 'one')
  const blocked = await stop($)
  expect(blocked.block).toMatch(/R1/)
  expect(blocked.block).toMatch(/review_queue/)
  expect(blocked.block).toMatch(/points/)
  expect((await stop($, true)).block).toBeUndefined()

  await call($, 'review_queue', { update: { id: 'R1', points: ['p'] } })
  expect((await stop($)).block).toBeUndefined()
  // a result you dropped with a reason is not waiting for points either
  await report($, 'a2', 'two')
  await call($, 'review_queue', { drop: { id: 'R2', reason: 'internal review' } })
  expect((await stop($)).block).toBeUndefined()
})

test('Stop (b): a reply to the open item with no close / drop / keep this round blocks; keep or close satisfies it', async ($, on) => {
  await boot($, on)
  await report($, 'a1', 'one')
  await call($, 'review_queue', { update: { id: 'R1', points: ['p'] }, ask: 'R1' })
  expect((await stop($)).block).toBeUndefined()

  await submit($, 'what do you mean?', true)
  const blocked = await stop($)
  expect(blocked.block).toMatch(/R1 is open with the user and they replied/)
  expect(blocked.block).toMatch(/close.*drop.*keep/)
  // the round ends when it is let through
  expect((await stop($, true)).block).toBeUndefined()

  await submit($, 'what do you mean?', true)
  await call($, 'review_queue', { keep: { id: 'R1', reason: 'it was a question back' } })
  expect((await stop($)).block).toBeUndefined()
  // the next reply is a new round
  await submit($, 'ok, ship it', true)
  expect((await stop($)).block).toMatch(/replied/)
  await call($, 'review_queue', { close: { id: 'R1', decision: 'ship' } })
  expect((await stop($)).block).toBeUndefined()
})

test('Stop (c): closing the open item with others waiting blocks until the next is asked', async ($, on) => {
  await boot($, on)
  await report($, 'a1', 'one')
  await report($, 'a2', 'two')
  await call($, 'review_queue', { update: [{ id: 'R1', points: ['p'] }, { id: 'R2', points: ['q'] }], ask: 'R1' })
  await submit($, 'fine', true)
  await call($, 'review_queue', { close: { id: 'R1', decision: 'fine' } })
  const blocked = await stop($)
  expect(blocked.block).toMatch(/R2 is next of 1 not yet reviewed/)
  expect(blocked.block).toMatch(/review_queue ask R2/)

  await call($, 'review_queue', { ask: 'R2' })
  expect((await stop($)).block).toBeUndefined()
  // closing the last one with nothing waiting does not block
  await submit($, 'fine too', true)
  await call($, 'review_queue', { close: { id: 'R2', decision: 'fine' } })
  expect((await stop($)).block).toBeUndefined()
})

test("Stop lists every problem at once, and leaves a subagent's stop alone", async ($, on) => {
  await boot($, on)
  await report($, 'a1', 'one')
  await report($, 'a2', 'two')
  await call($, 'review_queue', { update: { id: 'R1', points: ['p'] }, ask: 'R1' })
  await submit($, 'reply', true)
  const blocked = await stop($)
  expect(blocked.block).toMatch(/R2: agent result/)
  expect(blocked.block).toMatch(/R1 is open with the user and they replied/)
  const sub: { block?: string } = await $.classic.Stop({ stop_hook_active: false, agent_id: 'child' })
  expect(sub.block).toBeUndefined()
})

test('enforceQueue off: the queue is recorded, nothing is blocked', { options: { enforceQueue: false } }, async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'one')
  expect((await stop($)).block).toBeUndefined()
  expect(item(map, 'R1')?.state).toBe('new')
})

test('the queue is saved with the pane, replies included', async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'one')
  await call($, 'review_queue', { update: { id: 'R1', points: ['p'], question: 'q?' }, ask: 'R1' })
  await submit($, 'my reply', true)
  expect(data(map)?.queueSeq).toBe(1)
  expect(item(map, 'R1')?.state).toBe('asking')
  expect(item(map, 'R1')?.replies.map(r => r.text)).toEqual(['my reply'])
  expect(item(map, 'R1')?.points).toEqual(['p'])
})

test('a restarted session gets its queue back; ids go on and are never reused', async ($, on) => {
  const rec = {
    v: 1,
    repo: 'alpha',
    cwd: '/work/alpha',
    sessionName: 'n',
    savedAt: Date.now(),
    data: {
      ...emptyData(),
      topics: [{ id: '1', title: 'kept topic', status: 'doing' }],
      queue: [
        { id: 'R4', source: 'agent', title: 'open item', state: 'asking', replies: [{ text: 'last words', at: 1 }], createdAt: 1, askedAt: 2, points: ['pp'] },
        { id: 'R2', source: 'claude', title: 'closed', state: 'done', replies: [], createdAt: 1, closedAt: 3, decision: 'd' },
      ],
      queueSeq: 4,
    },
  }
  const map = await boot($, on, { 'session:s1': rec })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: { text?: string }) => t.text ?? '')
  expect(texts.some((t: string) => /R4 · open item/.test(t))).toBe(true)
  expect(texts.some((t: string) => /you replied "last words"/.test(t))).toBe(true)
  await ui.unmount()
  await report($, 'a9', 'new one')
  expect(item(map, 'R5')?.state).toBe('new')
})

test('an old record with no queue loads as an empty queue', async ($, on) => {
  const old = { v: 1, repo: 'alpha', cwd: '/work/alpha', sessionName: 'n', savedAt: Date.now(), data: { topics: [{ id: '1', title: 'old topic', status: 'doing' }], summary: 's' } }
  const map = await boot($, on, { 'session:s1': old })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(((await ui.findAll({ type: 'Button' })).map((b: { text?: string }) => b.text ?? '')).some((t: string) => /old topic/.test(t))).toBe(true)
  await ui.unmount()
  await report($, 'a1', 'x')
  expect(item(map, 'R1')?.state).toBe('new')
})

test("/compact carries every unfinished item with the user's last reply", async ($, on) => {
  let seen = ''
  await boot($, on, {}, { onCompact: e => (seen = JSON.stringify(e)) })
  await report($, 'a1', 'one')
  await report($, 'a2', 'two')
  await call($, 'review_queue', { update: { id: 'R1', points: ['key point'], question: 'go?' }, ask: 'R1' })
  await submit($, 'let me think about it', true)
  await call($, 'review_queue', { close: { id: 'R2', decision: 'n/a' } })
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'hi', toolUses: [], toolResults: [] }] })
  expect(seen).toMatch(/\[R1\]/)
  expect(seen).toMatch(/key point/)
  expect(seen).toMatch(/User's last reply: let me think about it/)
  expect(seen).not.toMatch(/\[R2\]/)
})

test('/clear empties the queue', async ($, on) => {
  const map = await boot($, on)
  await report($, 'a1', 'one')
  expect(queueOf(map).length).toBe(1)
  await $.session.end({ reason: 'clear', sessionId: 's1' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.findAll({ type: 'Text' })).some((t: { text?: string }) => /Not yet reviewed/.test(t.text ?? ''))).toBe(false)
  await ui.unmount()
  expect(map.has('session:s1')).toBe(false)
})

test('reviewed items are limited to the last 50; unfinished ones never go', async ($, on) => {
  const map = await boot($, on)
  const adds = Array.from({ length: CLOSED_KEEP + 8 }, (_, i) => ({ title: `q${i}` }))
  await call($, 'review_queue', { add: adds })
  const ids = queueOf(map).map(i => i.id)
  await call($, 'review_queue', { drop: ids.slice(0, CLOSED_KEEP + 5).map(id => ({ id, reason: 'x' })) })
  const left = queueOf(map)
  expect(left.filter(i => i.state === 'dropped').length).toBe(CLOSED_KEEP)
  expect(left.filter(i => i.state === 'new').length).toBe(3)
  // the oldest closed went, ids are not reused
  expect(left.some(i => i.id === 'R1')).toBe(false)
  await call($, 'review_queue', { add: { title: 'later' } })
  expect(queueOf(map).some(i => i.id === `R${CLOSED_KEEP + 9}`)).toBe(true)
})

test("record size cap never removes an unfinished queue item or the user's replies", () => {
  const big = 'x'.repeat(20000)
  const mk = (id: string, state: 'new' | 'done') => ({
    id,
    source: 'agent' as const,
    title: id,
    state,
    replies: state === 'new' ? [{ text: 'keep me', at: 1 }] : [],
    createdAt: 1,
    ...(state === 'done' ? { closedAt: 1 } : {}),
    report: big,
  })
  const rec: PaneRecord = {
    v: 1,
    repo: 'r',
    cwd: '/',
    sessionName: 's',
    savedAt: 1,
    data: { ...emptyData(), queue: [mk('R1', 'done'), mk('R2', 'new'), mk('R3', 'done'), mk('R4', 'new')], queueSeq: 4 },
  }
  const cut = capRecord(rec, 6000)
  expect(JSON.stringify(cut).length).toBeLessThanOrEqual(6000)
  expect(cut.data.queue.filter(i => i.state === 'new').map(i => i.id)).toEqual(['R2', 'R4'])
  expect(cut.data.queue.filter(i => i.state === 'new').every(i => i.replies[0]?.text === 'keep me')).toBe(true)
  expect(capRecord(rec, MAX_RECORD_CHARS * 4).data.queue.length).toBe(4)
})

test('which prompts count as the user\'s own words', () => {
  const o = (kind: string, more: Record<string, unknown> = {}) => ({ origin: { kind, ...more } })
  expect(isUserPrompt(o('composer'))).toBe(true)
  expect(isUserPrompt(o('bridge'))).toBe(true)
  expect(isUserPrompt(o('sdk'))).toBe(true)
  expect(isUserPrompt(o('plugin', { name: 'p', asUser: true }))).toBe(true)
  for (const kind of ['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'channel', 'coordinator', 'observer', 'auto-continuation', 'unclassified']) {
    expect(isUserPrompt(o(kind))).toBe(false)
  }
  expect(isUserPrompt(o('plugin', { name: 'p' }))).toBe(false)
  expect(isUserPrompt({ ...o('composer'), isMeta: true })).toBe(false)
  expect(isUserPrompt({ ...o('composer'), command: { name: 'tracker' } })).toBe(false)
})

test('option and "Review R#" buttons only fill the prompt box, nothing is sent', async ($, on) => {
  const filled: string[] = []
  let sent = 0
  await boot($, on, {}, {
    onFill: t => filled.push(t),
    onSubmit: () => sent++,
  })
  await call($, 'review_queue', {
    add: [
      { title: 'asked', question: 'which?', options: [{ label: 'A (recommended)', reply: 'go A' }, { label: 'B' }], ask: true },
      { title: 'waiting one' },
    ],
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ plugin: 'task-tracker', key: 'qopt-R1-0' })
  await ui.press({ plugin: 'task-tracker', key: 'qopt-R1-1' })
  await ui.press({ plugin: 'task-tracker', key: 'qgo-R2' })
  expect(filled).toEqual(['go A', 'B', 'Review R2'])
  expect(sent).toBe(0)
  await ui.unmount()
})
