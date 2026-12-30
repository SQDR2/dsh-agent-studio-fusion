import { pinLanguage } from './client-locale.js'
import { FUSION_API_PATH } from '../src/identity.js'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { FusionPlanCard, planDefinition } from '../src/client/FusionPlanCard.js'
import { FusionHint } from '../src/client/FusionHint.js'
import { FusionOverlay } from '../src/client/FusionOverlay.js'

it('shows a persistent, initially open plan without treating its text as HTML', async () => {
  pinLanguage('zh-CN')
  const data = { id: 'order-1', text: 'Fix <table>\nCheck it', goals: false }
  const event = { type: 'plugin:dsh-agent-studio-fusion/plan', data, seq: 42 }
  expect(planDefinition.match(event as never)).toEqual({ id: data.id, role: 'start' })
  expect(planDefinition.match({ ...event, data: null } as never)).toBeNull()
  const start = { event, location: { kind: 'turn' } }
  const state = planDefinition.start({} as never, start as never, {} as never)
  const node = planDefinition.buildViewNode!({ start, state, id: data.id, key: 'plan' } as never)
  expect(node).toMatchObject({ visibility: 'visible', anchorSeq: 42, groupTree: 'turn', data })
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionPlanCard, { node: node as never })) })
  expect(root.root.findByType('details').props.open).toBe(true)
  expect(root.root.findByType('label').children.at(-1)).toBe('显示原文')
  expect(root.root.findByType('small')).toBeDefined()
  await act(async () => { root.root.findByType('input').props.onChange({ currentTarget: { checked: true } }) })
  expect(root.root.findAllByType('pre')[0].children).toEqual([data.text])
  await act(async () => root.unmount())
})

const identity = { sessionId: 's +', taskId: 't/1', id: 'unique#2', revision: 2, digest: 'abc' }
const plan = { ...identity, text: 'Fix the table', goals: true }
const reply = (status: string) => ({ ok: true, json: async () => ({ status }) })
const roots: ReactTestRenderer[] = []
const card = (data: object) => React.createElement(FusionPlanCard, { node: { data } as never })
async function mount(data: object = plan) {
  let root!: ReactTestRenderer
  await act(async () => { root = create(card(data)) })
  roots.push(root)
  return root
}
function setup(language: 'zh-CN' | 'en-US' = 'zh-CN') {
  vi.useFakeTimers()
  pinLanguage(language)
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => reply('pending'))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
afterEach(async () => {
  await act(async () => { roots.splice(0).forEach(root => root.unmount()) })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('never fetches or enables controls for historical and incomplete plans', async () => {
  const fetch = setup()
  for (const data of [{ id: 'old', text: 'legacy', goals: true }, { ...plan, digest: '' }, { ...plan, revision: '1' }]) {
    const root = await mount(data)
    expect(root.root.findAllByType('button')).toHaveLength(0)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['approve', 'approved', 0, '确认并执行', '已确认'],
  ['feedback', 'feedback', 1, '提交修改意见', '已提交修改意见'],
  ['cancel', 'cancelled', 2, '取消', '已取消'],
] as const)('submits %s once for this exact revision and stops polling', async (decision, status, index, button, label) => {
  const fetch = setup()
  const root = await mount()
  expect(fetch.mock.calls[0][0]).toBe(`${FUSION_API_PATH}?view=implementation-plan&sessionId=s+%2B&taskId=t%2F1&id=unique%232`)
  const buttons = () => root.root.findAllByType('button')
  expect(buttons()[index].children).toEqual([button])
  expect(buttons()[1].props.disabled).toBe(true)
  await act(async () => root.root.findByType('textarea').props.onChange({ currentTarget: { value: '  add tests  ' } }))
  expect(buttons()[1].props.disabled).toBe(false)
  fetch.mockResolvedValueOnce(reply(status))
  const click = buttons()[index].props.onClick
  await act(async () => { click(); click() })
  expect(fetch.mock.calls[1][0]).toBe(FUSION_API_PATH)
  expect(fetch.mock.calls[1][1].method).toBe('POST')
  expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({ action: 'implementation-plan', ...identity, decision,
    ...(decision === 'feedback' ? { feedback: 'add tests' } : {}) })
  expect(root.root.findAllByProps({ role: 'status' }).find(node => node.type === 'span')!.children.join('')).toBe(`v2 · ${label}`)
  expect(root.root.findByType('details').props.open).toBe(false)
  expect(buttons()).toHaveLength(0)
  await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('reflects another tab approving on poll and on reload, including an expired revision', async () => {
  const fetch = setup('en-US')
  const root = await mount()
  expect(root.root.findAllByType('button')[0].children).toEqual(['Approve and run'])
  fetch.mockResolvedValue(reply('approved'))
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(root.root.findByType('details').props.open).toBe(false)
  expect(root.root.findAllByType('button')).toHaveLength(0)
  await act(async () => root.update(React.createElement(React.Fragment)))
  await act(async () => root.update(card(plan)))
  expect(root.root.findByType('details').props.open).toBe(false)
  expect(root.root.findAllByType('button')).toHaveLength(0)
  fetch.mockResolvedValueOnce(reply('expired'))
  await act(async () => root.update(card({ ...plan, id: 'expired' })))
  expect(root.root.findAllByProps({ role: 'status' }).find(node => node.type === 'span')!.children.join('')).toContain('Expired')
  expect(root.root.findAllByType('button')).toHaveLength(0)
})

it('recovers after failed reads and reconciles an uncertain POST with GET only', async () => {
  const fetch = setup()
  fetch.mockRejectedValueOnce(Error('offline'))
  const root = await mount()
  expect(root.root.findByProps({ role: 'alert' })).toBeDefined()
  await act(async () => root.root.findByType('button').props.onClick())
  fetch.mockRejectedValueOnce(Error('lost response'))
  await act(async () => root.root.findAllByType('button')[0].props.onClick())
  expect(root.root.findByType('fieldset').props.disabled).toBe(true)
  fetch.mockResolvedValueOnce(reply('approved'))
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(fetch.mock.calls.map(call => call[1].method)).toEqual(['GET', 'GET', 'POST', 'GET'])
  expect(root.root.findByType('details').props.open).toBe(false)
})

it('ignores a late poll after cancelling and clears timers on unmount', async () => {
  const fetch = setup()
  const root = await mount()
  let resolve!: (value: ReturnType<typeof reply>) => void
  fetch.mockReturnValueOnce(new Promise(done => { resolve = done }))
  await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
  fetch.mockResolvedValueOnce(reply('cancelled'))
  await act(async () => root.root.findAllByType('button')[2].props.onClick())
  expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true)
  await act(async () => resolve(reply('pending')))
  expect(root.root.findAllByType('button')).toHaveLength(0)
  const other = await mount({ ...plan, id: 'other' })
  await act(async () => other.unmount())
  await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('pauses polling in a hidden tab and refreshes immediately on return', async () => {
  const fetch = setup()
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  vi.stubGlobal('document', doc)
  const root = await mount()
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
  expect(fetch).toHaveBeenCalledTimes(1)
  fetch.mockResolvedValueOnce(reply('expired'))
  doc.visibilityState = 'visible'
  await act(async () => { doc.dispatchEvent(new Event('visibilitychange')) })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(root.root.findAllByProps({ role: 'status' }).find(node => node.type === 'span')!.children.join('')).toContain('已失效')
  expect(root.root.findAllByType('button')).toHaveLength(0)
})

it('does not mount the full Fusion status panel in the composer dock', async () => {
  pinLanguage('zh-CN')
  const directorySnapshot = { current: undefined }
  const directory = { subscribe: () => () => {}, getSnapshot: () => directorySnapshot }
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionHint, { sessionId: 's', directory: directory as never, load: () => {} })) })
  roots.push(root)
  expect(root.root.findAllByProps({ 'data-ud-check': 'fusion-status-summary' })).toHaveLength(0)
  expect(root.root.findAllByProps({ 'data-ud-check': 'fusion-status-detail' })).toHaveLength(0)
})

it('keeps approval exclusively in chat before and after opening collaboration', async () => {
  setup()
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () => url.includes('view=status')
    ? { schemaVersion: 1, selected: true, sessionId: plan.sessionId, task: { id: plan.taskId, stage: '分析', attention: true, pendingPlan: { id: plan.id, revision: plan.revision, chatConfirmation: true } } }
    : { status: 'pending', card: plan } })))
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionOverlay, { sessionId: plan.sessionId })) })
  roots.push(root)
  expect(root.root.findAllByType('fieldset')).toHaveLength(0)
  await act(async () => root.root.findByType('button').props.onClick())
  expect(root.root.findAllByType('fieldset')).toHaveLength(0)
  expect(fetch).toHaveBeenCalledTimes(1)
  const chat = await mount()
  expect(chat.root.findAllByType('fieldset')).toHaveLength(1)
  expect(root.root.findAllByType('fieldset')).toHaveLength(0)
  expect(root.root.findByProps({ className: 'fusion-chip' }).props['aria-expanded']).toBe(true)
  expect(JSON.stringify(root.toJSON())).toContain('等待对话中的计划确认')
  expect(JSON.stringify(root.toJSON())).not.toContain(plan.text)
  expect(root.root.findAllByType('button')).toHaveLength(1)
  const duplicate = await mount()
  expect(duplicate.root.findAllByType('fieldset')).toHaveLength(0)
  const post = vi.fn(async () => reply('approved'))
  vi.stubGlobal('fetch', post)
  const approve = (view: ReactTestRenderer) => view.root.findAllByType('button').find(b => b.children.join('') === '确认并执行')!.props.onClick
  const chatClick = approve(chat)
  await act(async () => { chatClick(); chatClick() })
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith(FUSION_API_PATH, expect.objectContaining({ method: 'POST' }))
  for (const view of [root, chat]) expect(view.root.findAllByType('fieldset')).toHaveLength(0)
  await act(async () => root.update(React.createElement(FusionOverlay, { sessionId: 'different' })))
  expect(root.toJSON()).toBeNull()
})

it('loads terminal collaboration on demand and switches older tasks without approval actions', async () => {
  pinLanguage('zh-CN')
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  const records = ['latest', 'earlier'].map(id => ({ id, stage: '完成', at: new Date().toISOString(), summary: id }))
  const fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => url.includes('view=status')
    ? { schemaVersion: 1, sessionId: 's', selected: false, records }
    : { sessionId: 's', taskId: new URL(url, 'http://localhost').searchParams.get('taskId'), view: null } }))
  vi.stubGlobal('fetch', fetch)
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(React.Fragment, null,
    React.createElement(FusionOverlay, { sessionId: 's' }), React.createElement(FusionOverlay, { sessionId: 's', fallback: true }))) })
  roots.push(root)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(root.root.findByType('button').children.join('')).toBe('协作 · 已完成')
  await act(async () => root.root.findByType('button').props.onClick())
  expect(fetch.mock.calls.at(-1)?.[0]).toContain('taskId=latest')
  await act(async () => root.root.findByType('select').props.onChange({ target: { value: 'earlier' } }))
  expect(fetch.mock.calls.at(-1)?.[0]).toContain('taskId=earlier')
  expect(root.root.findAllByType('button')).toHaveLength(1)
})

it('shows important collaboration events in the frame overlay', async () => {
  pinLanguage('zh-CN')
  const sessionId = 's'
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ schemaVersion: 1, selected: true, sessionId, task: { stage: '执行', detail: '正在运行', attention: false, collaboration: { events: [
    { seq: 1, kind: 'question', at: new Date().toISOString(), text: '是否保留绿点？' },
    { seq: 2, kind: 'answer', at: new Date().toISOString(), text: '按离线状态显示。' },
  ], helpers: [], helperCount: 0, nextBefore: null } } }) })))
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionOverlay, { sessionId })) })
  roots.push(root)
  await act(async () => {})
  const titles = root.root.findAllByType('summary').map(node => node.children.join(''))
  expect(titles).toContainEqual(expect.stringContaining('Sidekick · 主动提问'))
  expect(titles).toContainEqual(expect.stringContaining('Lead · 技术答复'))
})

it('keeps one shared in-flight decision per full identity when the fallback unmounts mid-POST', async () => {
  pinLanguage('en-US')
  vi.useFakeTimers()
  let root!: ReactTestRenderer
  let release!: (value: { ok: true; json: () => Promise<{ status: string }> }) => void
  let durable = 'pending'
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Promise(resolve => { release = resolve })
    return Promise.resolve({ ok: true, json: async () => ({ status: durable }) })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    // Two mounted copies of the exact same card identity (chat row + fallback).
    await act(async () => { root = create(React.createElement(React.Fragment, null,
      card(plan), card(plan))) })
    const buttons = root.root.findAllByType('button')
    // Only one copy offers the approve button; the other is the duplicate header/card.
    const approve = buttons.find(button => button.children.join('') === 'Approve and run')!
    await act(async () => { approve.props.onClick() })
    // While the POST is in flight the decision is recorded once, not per copy.
    const posts = () => fetch.mock.calls.filter(call => call[1]?.method === 'POST')
    expect(posts()).toHaveLength(1)
    // Unmount the whole tree mid-POST, then let the Host answer.
    await act(async () => { root.unmount() })
    durable = 'approved'
    await act(async () => { release({ ok: true, json: async () => ({ status: 'approved' }) }) })
    // Re-mounting the same identity shows the durable answer and never re-posts.
    await act(async () => { root = create(card(plan)) })
    const content = JSON.stringify(root.toJSON())
    expect(content).toContain('Approved')
    expect(posts()).toHaveLength(1)
  } finally {
    await act(async () => root?.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('never auto-resends after an uncertain POST and refreshes the durable decision by GET', async () => {
  pinLanguage('en-US')
  vi.useFakeTimers()
  let root!: ReactTestRenderer
  let failPost = true
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      if (failPost) { failPost = false; return Promise.reject(new Error('lost response')) }
      return Promise.resolve({ ok: true, json: async () => ({ status: 'approved' }) })
    }
    return Promise.resolve({ ok: true, json: async () => ({ status: 'pending' }) })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    await act(async () => { root = create(card({ ...plan, id: 'uncertain' })) })
    await act(async () => root.root.findAllByType('button').find(button => button.children.join('') === 'Approve and run')!.props.onClick())
    // The outcome is unknown: no automatic second POST, only a GET refresh.
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    const posts = () => fetch.mock.calls.filter(call => call[1]?.method === 'POST')
    expect(posts()).toHaveLength(1)
    expect(fetch.mock.calls.filter(call => call[1]?.method !== 'POST').length).toBeGreaterThan(1)
  } finally {
    await act(async () => root?.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('resets the shared decision when the card identity changes', async () => {
  pinLanguage('en-US')
  vi.useFakeTimers()
  let root!: ReactTestRenderer
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ status: 'pending' }) }))
  vi.stubGlobal('fetch', fetch)
  try {
    await act(async () => { root = create(card({ ...plan, id: 'scope-a', digest: 'd-a' })) })
    await act(async () => root.root.findAllByType('button').find(button => button.children.join('') === 'Approve and run')!.props.onClick())
    // A different digest/revision is a different identity and still offers its own action.
    await act(async () => { root.update(card({ ...plan, id: 'scope-a', digest: 'd-b', revision: 3 })) })
    expect(root.root.findAllByType('button').some(button => button.children.join('') === 'Approve and run')).toBe(true)
  } finally {
    await act(async () => root?.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('pairs a cross-page answer in the overlay and falls back to a hidden panel without popover', async () => {
  pinLanguage('zh-CN')
  const sessionId = 's'
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible',
    addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ schemaVersion: 1, selected: true, sessionId, task: {
    stage: '执行', detail: '正在运行', attention: false, collaboration: { events: [
      { seq: 1, kind: 'question', at: new Date().toISOString(), text: '是否保留绿点？', paired: { seq: 2, kind: 'answer', at: new Date().toISOString(), text: '按离线状态显示。' } },
      { seq: 2, kind: 'answer', at: new Date().toISOString(), text: '按离线状态显示。' },
    ], helpers: [], helperCount: 0, nextBefore: null } } }) })))
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionOverlay, { sessionId })) })
  roots.push(root)
  await act(async () => {})
  // The answer appears once in the live timeline.
  expect(root.root.findAll(node => node.children.includes('按离线状态显示。')).length).toBeGreaterThan(0)
  // Without the Popover API the panel is hidden until opened and carries no popover attribute.
  const panel = root.root.findByProps({ className: 'fusion-progress' })
  expect(panel.props.popover).toBeUndefined()
  expect(panel.props.hidden).toBe(true)
  await act(async () => root.root.findByProps({ className: 'fusion-chip' }).props.onClick())
  expect(root.root.findByProps({ className: 'fusion-progress' }).props.hidden).toBe(false)
  expect(root.root.findByProps({ className: 'fusion-progress' }).props.role).toBe('dialog')
})

it('shows an answer-only page paired with its question once, and falls back to replyTo on older Hosts', async () => {
  pinLanguage('zh-CN')
  const sessionId = 's'
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible',
    addEventListener: () => {}, removeEventListener: () => {} }))
  const at = new Date().toISOString()
  // An answer-only page: the question is on an earlier page, so `paired` carries it.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ schemaVersion: 1, selected: true, sessionId, task: {
    stage: '执行', detail: '正在运行', attention: false, collaboration: { events: [
      { seq: 9, kind: 'answer', at, replyTo: 1, text: '按离线状态显示。',
        paired: { seq: 1, kind: 'question', at, text: '是否保留绿点？' } },
    ], helpers: [], helperCount: 0, nextBefore: null } } }) })))
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionOverlay, { sessionId })) })
  roots.push(root)
  await act(async () => {})
  await act(async () => root.root.findByProps({ className: 'fusion-chip' }).props.onClick())
  const text = JSON.stringify(root.toJSON())
  expect(text).toContain('是否保留绿点？')
  expect(text).toContain('按离线状态显示。')
  // The question and its answer appear once each, not duplicated as separate rows.
  expect(text.split('是否保留绿点？').length - 1).toBe(1)
  expect(text.split('按离线状态显示。').length - 1).toBe(1)
})

it('pairs a same-page question and answer without Host `paired` (older Host fallback)', async () => {
  const { FusionCollaboration } = await import('../src/client/FusionCollaboration.js')
  const at = new Date().toISOString()
  const view = { helperCount: 0, helpers: [], nextBefore: null, events: [
    { seq: 1, kind: 'question', at, text: 'Keep the dot?' },
    { seq: 2, kind: 'answer', at, text: 'No, use offline.', replyTo: 1 },
  ] }
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionCollaboration, { lang: 'en', view })) })
  roots.push(root)
  const text = JSON.stringify(root.toJSON())
  expect(text.split('No, use offline.')).toHaveLength(2)
  expect(text).toContain('Reply to')
  expect(text).not.toContain('Unanswered')
})

it('recovers automatically by GET when a new card mounts before the in-flight POST fails', async () => {
  pinLanguage('en-US')
  vi.useFakeTimers()
  let first!: ReactTestRenderer, second!: ReactTestRenderer
  let rejectPost!: (error: Error) => void
  let durable = 'pending'
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Promise((_, reject) => { rejectPost = reject })
    return Promise.resolve({ ok: true, json: async () => ({ status: durable }) })
  })
  vi.stubGlobal('fetch', fetch)
  try {
    await act(async () => { first = create(card({ ...plan, id: 'remount-race' })) })
    const approve = first.root.findAllByType('button').find(button => button.children.join('') === 'Approve and run')
    await act(async () => { void approve!.props.onClick() })
    const posts = () => fetch.mock.calls.filter(call => call[1]?.method === 'POST')
    expect(posts()).toHaveLength(1)
    // The first card unmounts while its POST is still in flight: the POST must
    // not be aborted, and the shared entry stays "posting".
    await act(async () => { first.unmount() })
    const postSignal = (posts()[0]![1] as RequestInit).signal
    expect(postSignal?.aborted).toBe(false)
    // A new card mounts before the POST settles and waits on the shared state.
    await act(async () => { second = create(card({ ...plan, id: 'remount-race' })) })
    expect(JSON.stringify(second.toJSON())).toContain('Submitting')
    // The Host actually recorded the decision; the lost response then rejects.
    durable = 'approved'
    await act(async () => { rejectPost(new Error('lost response')); await Promise.resolve() })
    // The mounted card polls and reconciles by GET, without a second POST.
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    const text = JSON.stringify(second.toJSON())
    expect(text).toContain('Approved')
    expect(posts()).toHaveLength(1)
    expect(fetch.mock.calls.filter(call => call[1]?.method !== 'POST').length).toBeGreaterThan(0)
  } finally {
    await act(async () => second?.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('keeps role dialog and tabIndex in both popover modes', async () => {
  pinLanguage('en-US')
  const sessionId = 's'
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible',
    addEventListener: () => {}, removeEventListener: () => {}, activeElement: null }))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ schemaVersion: 1, selected: true, sessionId, task: {
    stage: '执行', detail: '正在运行', attention: false,
    collaboration: { events: [{ seq: 1, kind: 'question', at: new Date().toISOString(), text: 'Q?' }], helpers: [], helperCount: 0, nextBefore: null } } }) })))
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionOverlay, { sessionId })) })
  roots.push(root)
  await act(async () => {})
  const fallback = root.root.findByProps({ className: 'fusion-progress' })
  // Without the Popover API the panel is still a focusable dialog.
  expect(fallback.props.role).toBe('dialog')
  expect(fallback.props.tabIndex).toBe(-1)
  expect(fallback.props.popover).toBeUndefined()
  // With the Popover API the panel keeps the same role and focus target.
  vi.stubGlobal('HTMLElement', { prototype: { togglePopover: () => {} } })
  try {
    let native!: ReactTestRenderer
    await act(async () => { native = create(React.createElement(FusionOverlay, { sessionId })) })
    roots.push(native)
    await act(async () => {})
    const panel = native.root.findByProps({ className: 'fusion-progress' })
    expect(panel.props.role).toBe('dialog')
    expect(panel.props.tabIndex).toBe(-1)
    expect(panel.props.popover).toBe('auto')
  } finally {
    vi.unstubAllGlobals()
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible',
      addEventListener: () => {}, removeEventListener: () => {}, activeElement: null }))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ schemaVersion: 1, selected: true, sessionId, task: {
      stage: '执行', detail: '正在运行', attention: false,
      collaboration: { events: [{ seq: 1, kind: 'question', at: new Date().toISOString(), text: 'Q?' }], helpers: [], helperCount: 0, nextBefore: null } } }) })))
  }
})
