import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ImplementationReviews, readImplementationPlan } from '../src/host/implementation-plan.js'
import { readFusionStatus } from '../src/host/status.js'
import { BindingRepository } from '../src/host/bindings.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { completeProfile } from '../src/profile/resolve.js'
import { loadPromptBundle } from '../src/prompts.js'
import { created, envelope, order, PARENT, TASK } from './helpers.js'

const append = vi.hoisted(() => vi.fn())
vi.mock('@deepseek-ai/dsh-session', () => ({ appendPluginRecord: append }))
const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!(); append.mockReset() })
function setup() {
  const store = new SqliteFusionStore(':memory:')
  const prompts = loadPromptBundle()
  const profile = completeProfile({ id: 'fusion-auto', version: 'fixture', enabled: true,
    lead: { provider: 'fixture', model: 'lead' }, worker: { provider: 'fixture', model: 'worker' }, dataPolicyId: 'local' }, prompts)
  store.create(created())
  store.append(TASK, 1, [envelope('profile/frozen', 2, { digest: profile.digest, profileId: profile.id, version: profile.version })])
  const bindings = new BindingRepository(store)
  bindings.select(PARENT, TASK, { profile, prompts })
  const reviews = new ImplementationReviews(store)
  cleanups.push(() => store.close(), () => reviews.close())
  const events = new EventEmitter(), signal = new AbortController()
  const history = [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' } } }]
  const current = vi.fn((): Agent | undefined => agent)
  const agent: Agent = { id: PARENT, status: 'running', session: { id: PARENT, header: {}, snapshotEvents: () => history },
    inbox: { nextTurn: [], nextStep: [] }, ctx: { agents: { get: current }, on(name: string, listener: () => void) {
      events.on(name, listener); return () => events.off(name, listener)
    } } } as unknown as Agent
  const work = order()
  work.authority = ['commit']; work.preserveRuntime = true
  const review = (amendment = false) => reviews.review(agent, work, 'Patch the bug', true, signal.signal, amendment)
  const card = () => append.mock.calls.at(-1)![2] as { id: string; text: string; revision: number; digest: string }
  const status = () => reviews.status(PARENT, TASK, card().id).status
  const approve = () => reviews.decide({ ...card(), decision: 'approve' }).status
  return { store, bindings, reviews, events, signal, history, agent, current, work, review, card, status, approve }
}

describe('interactive implementation reviews', () => {
  it('binds each revision to the current parent, shows the complete scope, and consumes approval once', async () => {
    const { review, card, status, approve, reviews, store, work, events } = setup()
    const first = review(), previous = card()
    expect(previous.text).toContain('Granted actions: commit')
    expect(previous.text).toContain('Keep background runtime: yes')
    expect(previous.text).toContain('tests pass')
    expect(status()).toBe('pending')
    expect(readImplementationPlan(store, work)).toBeUndefined()
    for (const change of [{ sessionId: 'wrong' }, { taskId: 'wrong' }, { id: 'wrong' }, { revision: 99 }, { digest: 'wrong' }]) {
      expect(reviews.decide({ ...previous, ...change, decision: 'approve' }).status).toBe('expired')
    }
    expect(() => reviews.decide({ ...previous, decision: 'feedback', feedback: ' ' })).toThrow()
    expect(status()).toBe('pending')
    expect(reviews.decide({ ...previous, decision: 'feedback', feedback: ' revise ' })).toEqual({ status: 'feedback' })
    expect(await first).toEqual({ status: 'feedback', feedback: 'revise' })
    expect(readImplementationPlan(store, work)).toBeUndefined()
    const second = review()
    expect(card().revision).toBe(previous.revision + 1)
    expect(card().id).not.toBe(previous.id)
    expect(card().digest).not.toBe(previous.digest)
    expect(reviews.decide({ ...previous, decision: 'approve' }).status).toBe('expired')
    expect(approve()).toBe('approved')
    expect(approve()).toBe('expired')
    expect(await second).toEqual({ status: 'approved' })
    expect(events.eventNames()).toEqual([])
    expect(status()).toBe('approved')
    expect(reviews.status('other', TASK, card().id).status).toBe('expired')
    const original = card().text
    expect(readImplementationPlan(store, work)).toBe(original)
    work.allowedPaths = ['src', 'docs']
    const amendment = review(true)
    expect(card().text).toContain('docs')
    expect(approve()).toBe('approved')
    expect(await amendment).toEqual({ status: 'approved' })
    expect(readImplementationPlan(store, work)).toBe(original)
  })

  it.each(['abort', 'dispose', 'close', 'inbox', 'cancel', 'stale', 'deselected', 'detached', 'changed', 'paused'])('fails closed on %s', async kind => {
    const { review, signal, card, approve, reviews, store, work, bindings, agent, events, history, current } = setup()
    const result = review()
    if (kind === 'abort') signal.abort()
    if (kind === 'dispose') events.emit('agent/disposed', { agent })
    if (kind === 'inbox') events.emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } })
    if (kind === 'close') reviews.close()
    if (kind === 'cancel') reviews.decide({ ...card(), decision: 'cancel' })
    if (kind === 'deselected') bindings.clear(PARENT)
    if (kind === 'stale') history.push({ ...history[0], seq: 2 })
    if (kind === 'detached') current.mockReturnValue(undefined)
    if (kind === 'changed') work.goal = 'Other task'
    if (kind === 'paused') store.append(TASK, store.load(TASK)!.revision, [envelope('task/paused', 3, { reason: 'stop' })])
    expect(approve()).toBe('expired')
    expect(await result).toEqual({ status: kind === 'cancel' ? 'cancelled' : 'expired' })
    expect(events.eventNames()).toEqual([])
    expect(readImplementationPlan(store, work)).toBeUndefined()
  })

  it('does not accept stale cards across host instances or unavailable plan UI', async () => {
    const { review, card, reviews, store, work, signal, agent, approve } = setup()
    append.mockImplementationOnce(() => { throw Error('not supported') })
    expect(await review()).toEqual({ status: 'expired' })
    const old = review(), prior = card()
    const fresh = new ImplementationReviews(store)
    const next = fresh.review(agent, work, 'Other plan', true, signal.signal)
    expect(fresh.status(PARENT, TASK, prior.id).status).toBe('expired')
    expect(reviews.decide({ ...prior, decision: 'approve' }).status).toBe('expired')
    expect(await old).toEqual({ status: 'expired' })
    expect(approve()).toBe('expired')
    fresh.close()
    expect(await next).toEqual({ status: 'expired' })
    expect(readImplementationPlan(store, work)).toBeUndefined()
  })
})

it('exposes the latest approval identity without a chat node, never a previous or settled revision', async () => {
  const { review, card, reviews, store, approve } = setup()
  const status = () => readFusionStatus(store, PARENT).task!
  const first = review(), old = card()
  expect(status()).toMatchObject({ attention: true, pendingPlan: { id: old.id, revision: 1 } })
  expect(JSON.stringify(status())).not.toContain('Patch the bug')
  reviews.decide({ ...old, decision: 'feedback', feedback: 'revise' })
  await first
  expect(status().pendingPlan).toBeUndefined()
  const second = review()
  expect(status().pendingPlan).toEqual({ id: card().id, revision: 2 })
  expect(reviews.decide({ ...old, decision: 'approve' }).status).toBe('expired')
  expect(approve()).toBe('approved')
  expect(await second).toEqual({ status: 'approved' })
  expect(status().pendingPlan).toBeUndefined()
})
