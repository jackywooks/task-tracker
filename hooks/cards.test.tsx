import { expect, test } from 'claude-code/testing'

import { queueItemText, stripFences, topicText } from './copytext'
import type { CopyLabels } from './copytext'

const PANE = {
  plugin: 'task-tracker',
  component: 'Pane',
  requestId: 'task-tracker',
  props: { title: 'T', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

// A state that keeps what is written (a press writes the folded / copied atoms), seeded with some values
const stateful = (on: (name: never, fn: never) => void, values: Record<string, unknown>) => {
  const map = new Map<string, { value: unknown; version: number }>()
  const keyOf = (e: unknown) => (e as { key: string }).key
  on('state.get' as never, ((_: unknown, e: unknown) => {
    const key = keyOf(e)
    const text = ['now', 'updatedAt', 'summary', 'copied'].includes(key)
    const hit = map.get(key) ?? { value: key in values ? values[key] : text ? '' : key === 'parkedTick' ? 0 : [], version: 1 }
    map.set(key, hit)

    return { value: hit }
  }) as never)
  on('state.set' as never, ((_: unknown, e: unknown) => {
    const x = e as { key: string; value: unknown }
    const next = { value: x.value, version: (map.get(x.key)?.version ?? 1) + 1 }
    map.set(x.key, next)

    return { value: { isSet: true, version: next.version } }
  }) as never)
}

const EN: CopyLabels = {
  now: 'Now',
  background: 'Background',
  decided: 'Decided',
  pending: 'Still open',
  asks: 'Questions for you',
  outputs: 'Outputs',
  points: 'Points',
  question: 'Question',
  options: 'Options',
  replies: 'Your replies',
  decision: 'Decision',
  reason: 'Not needed because',
  report: 'Full report',
}

const BG = 'first line\n```\ncode line\n```\n\nlast line after a blank'

const topics = [
  {
    id: '1',
    title: 'Open topic',
    status: 'doing',
    line: 'half way',
    background: BG,
    decided: ['use A'],
    pending: ['write tests'],
    asks: [{ question: 'ship it?', options: [{ label: 'yes' }, { label: 'no' }] }],
    outputs: ['PR https://github.com/o/r/pull/9'],
  },
  { id: '2', title: 'Finished topic', status: 'done', line: 'all done' },
  { id: '3', title: 'Second open', status: 'waiting' },
]

const texts = async (ui: { findAll: (q: { type: 'Text' | 'Button' }) => Promise<readonly { text?: string }[]> }, type: 'Text' | 'Button') =>
  (await ui.findAll({ type })).map(x => String(x.text ?? ''))

test('topic copy text: title, line, background kept as written, decided, pending, asks, outputs; empty parts left out', () => {
  const out = topicText(topics[0] as never, EN)
  expect(out.split('\n')[0]).toBe('1. Open topic (doing)')
  expect(out).toContain('Now: half way')
  // multi-line background keeps its line breaks, fence lines are gone
  expect(out).toContain('Background:\nfirst line\ncode line\n\nlast line after a blank')
  expect(out).not.toContain('```')
  expect(out).toContain('Decided:\n- use A')
  expect(out).toContain('Still open:\n- write tests')
  expect(out).toContain('Questions for you:\n- ship it? [yes | no]')
  expect(out).toContain('Outputs:\n- PR https://github.com/o/r/pull/9')
  // order
  const at = (x: string) => out.indexOf(x)
  expect(at('Now:')).toBeLessThan(at('Background:'))
  expect(at('Background:')).toBeLessThan(at('Decided:'))
  expect(at('Decided:')).toBeLessThan(at('Still open:'))
  expect(at('Still open:')).toBeLessThan(at('Questions for you:'))
  expect(at('Questions for you:')).toBeLessThan(at('Outputs:'))
  // nothing for empty parts
  expect(topicText({ id: '3', title: 'Bare', status: 'todo' }, EN)).toBe('3. Bare (todo)')
  expect(stripFences('a\n  ```js\nb\n```\nc')).toBe('a\nb\nc')
})

test('queue item copy text: points, question, options, replies, decision, the full report last', () => {
  const out = queueItemText(
    {
      id: 'R4',
      source: 'agent',
      title: 'Check the thing',
      topic: '1',
      state: 'done',
      points: ['it passes'],
      question: 'merge?',
      options: [{ label: 'yes' }, { label: 'no' }],
      replies: [{ text: 'looks fine' }, { text: 'go' }].map((r, i) => ({ ...r, at: i })),
      decision: 'merge',
      report: 'THE WHOLE\nREPORT TEXT',
      createdAt: 1,
    },
    EN,
  )
  expect(out.split('\n')[0]).toBe('R4 Check the thing (topic 1)')
  expect(out).toContain('Points:\n- it passes')
  expect(out).toContain('Question: merge?')
  expect(out).toContain('Options: yes | no')
  expect(out).toContain('Your replies:\n- looks fine\n- go')
  expect(out).toContain('Decision: merge')
  expect(out.endsWith('Full report:\nTHE WHOLE\nREPORT TEXT')).toBe(true)
  expect(queueItemText({ id: 'R5', source: 'claude', title: 'x', state: 'new', replies: [], createdAt: 1 }, EN)).toBe('R5 x')
})

test('done topics are folded into one section at the end; open ones keep their order; no done, no section', async ($, on) => {
  on('store.get', () => ({ value: [] }))
  stateful(on as never, { topics })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const b = await texts(ui, 'Button')
  expect(b.some(t => /▸ ━ Done \(1\)/.test(t))).toBe(true)
  expect(b.some(t => /Finished topic/.test(t))).toBe(false)
  const order = b.map((t, i) => [t, i] as const).filter(([t]) => /Open topic|Second open|Done \(1\)/.test(t))
  expect(order.map(([t]) => t.replace(/^.*?(Open topic|Second open|Done \(1\)).*$/, '$1'))).toEqual(['Open topic', 'Second open', 'Done (1)'])
  expect((await texts(ui, 'Text')).some(t => /Topics \(2\)/.test(t))).toBe(true)

  await ui.unmount()
})

test('the Done section opens when flipped, and each card in it can still be expanded', async ($, on) => {
  stateful(on as never, { topics, flipped: ['tdone'], expanded: ['2'] })
  on('store.get', () => ({ value: [] }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const b = await texts(ui, 'Button')
  expect(b.some(t => /▾ ━ Done \(1\)/.test(t))).toBe(true)
  expect(b.some(t => /▾ ✅ 2\. Finished topic/.test(t))).toBe(true)
  await ui.unmount()
})

test('without done topics there is no Done section', async ($, on) => {
  on('store.get', () => ({ value: [] }))
  stateful(on as never, { topics: [topics[0], topics[2]] })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await texts(ui, 'Button')).some(t => /Done \(/.test(t))).toBe(false)
  await ui.unmount()
})

test('a multi-line background is shown line by line without the fence lines', async ($, on) => {
  on('store.get', () => ({ value: [] }))
  stateful(on as never, { topics, expanded: ['1'] })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const t = await texts(ui, 'Text')
  expect(t).toContain('first line')
  expect(t).toContain('code line')
  expect(t).toContain('last line after a blank')
  expect(t.some(x => x.includes('```'))).toBe(false)
  await ui.unmount()
})

test('copy buttons on topic cards (open and done) and on every queue item copy plain text, with the feedback mark', async ($, on) => {
  const copied: string[] = []
  on('store.get', () => ({ value: [] }))
  on('clock.after', () => ({ value: undefined }) as never)
  on('ui.copy', (_, e) => {
    copied.push((e as unknown as { text: string }).text)
    return { value: { isCopied: true } } as never
  })
  stateful(on as never, {
      topics,
      flipped: ['qdone', 'tdone'],
      queue: {
        items: [
          { id: 'R1', source: 'claude', title: 'asking one', state: 'asking', replies: [], createdAt: 1, points: ['pt'] },
          { id: 'R2', source: 'claude', title: 'waiting one', state: 'new', replies: [], createdAt: 2 },
          { id: 'R3', source: 'agent', title: 'reviewed one', state: 'done', replies: [], createdAt: 3, closedAt: 4, decision: 'ok', report: 'REPORT' },
        ],
        seq: 3,
        round: { handled: false, closedAsking: false, paused: false },
        migrated: true,
      },
    })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // keys of the buttons: collapsed cards have them too
  for (const key of ['copy-topic-1', 'copy-topic-3', 'copy-topic-2', 'copy-queue-R1', 'copy-queue-R2', 'copy-queue-R3']) {
    await ui.press({ plugin: 'task-tracker', key })
  }
  expect(copied.length).toBe(6)
  expect(copied[0]).toContain('1. Open topic (doing)')
  expect(copied[2]).toBe('2. Finished topic (done)\n\nNow: all done')
  expect(copied[3]).toContain('R1 asking one')
  expect(copied[3]).toContain('- pt')
  expect(copied[5]).toContain('Decision: ok')
  expect(copied[5].endsWith('Full report:\nREPORT')).toBe(true)
  await ui.unmount()
})

test('copy labels follow uiLanguage', { options: { uiLanguage: 'zh' } }, async ($, on) => {
  const copied: string[] = []
  on('store.get', () => ({ value: [] }))
  on('clock.after', () => ({ value: undefined }) as never)
  on('ui.copy', (_, e) => {
    copied.push((e as unknown as { text: string }).text)
    return { value: { isCopied: true } } as never
  })
  stateful(on as never, { topics: [topics[0]] })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ plugin: 'task-tracker', key: 'copy-topic-1' })
  expect(copied[0]).toContain('背景:')
  expect(copied[0]).toContain('已定:')
  expect(copied[0]).toContain('还差:')
  await ui.unmount()
})
