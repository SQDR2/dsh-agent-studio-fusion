import { pinLanguage } from './client-locale.js'
import { FUSION_API_PATH } from '../src/identity.js'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { FusionPlanCard, planDefinition } from '../src/client/FusionPlanCard.js'

it('shows a persistent, initially open plan without treating its text as HTML', async () => {
  pinLanguage('zh-CN')
  const data = { id: 'order-1', text: 'Fix <table>\nCheck it', goals: false }
  const event = { type: 'plugin:dsh-agent-studio-fusion/plan', data, seq: 42 }
  expect(planDefinition.match(event as never)).toEqual({ id: data.id, role: 'start' })
  expect(planDefinition.match({ ...event, data: null } as never)).toBeNull()
  const start = { event, location: { kind: 'turn' } }
  const state = planDefinition.start({} as never, start as never, {} as never)
  const node = planDefinition.buildViewNode!({ start, state, id: data.id, key: 'plan' } as never)
  expect(node).toMatchObject({ visibility: 'visible', anchorSeq: 42, data })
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
  expect(root.root.findByType('details').props.open).toBe(status !== 'approved')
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
  for (const view of [root, await mount()]) {
    expect(view.root.findByType('details').props.open).toBe(false)
    expect(view.root.findAllByType('button')).toHaveLength(0)
  }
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
  const other = await mount()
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
