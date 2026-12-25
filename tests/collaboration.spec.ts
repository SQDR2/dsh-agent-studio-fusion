import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { NativeWorkerTransport } from '../src/host/native-worker.js'
import { Collaboration } from '../src/host/collaboration.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'

const scope = { taskId: 'task', orderId: 'order', orderRevision: 1, briefRevision: 0, lead: 'lead', worker: 'worker' }
const question = { kind: 'question', text: 'Use server-side filtering?' } as const
const answer = { kind: 'answer', text: 'Yes, reuse the existing endpoint.', replyTo: 1 } as const
let dir: string, store: SqliteFusionStore, channel: Collaboration
function open() {
  store = new SqliteFusionStore(join(dir, 'session.sqlite'))
  channel = new Collaboration(store)
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fusion-consult-')); open() })
afterEach(() => { store.close(); rmSync(dir, { recursive: true }) })

it('wakes a waiting Lead, then the waiting worker without consuming UI history', async () => {
  const signal = AbortSignal.timeout(2000)
  const lead = channel.wait(scope, signal)
  const q = channel.append(scope, 'call-1', question)
  expect(await lead).toEqual(q)
  expect(channel.history(scope.taskId)).toEqual([q])
  expect(channel.pending(scope)).toEqual([q])
  const worker = channel.wait(scope, signal, q.seq)
  const a = channel.append(scope, 'call-2', answer)
  expect(await worker).toMatchObject({ from: 'lead', to: 'worker', seq: 2 })
  expect(channel.history(scope.taskId, 1)).toEqual([a])
  expect(channel.pending(scope)).toEqual([])
})

it('recovers before-subscription events and deduplicates both sides across restarts', async () => {
  const signal = AbortSignal.timeout(2000)
  const q = channel.append(scope, '1', question)
  store.close(); open()
  expect(await channel.wait(scope, signal)).toEqual(q)
  expect(channel.append(scope, '1', question)).toEqual(q)
  const a = channel.append(scope, '1', answer)
  store.close(); open()
  expect(await channel.wait(scope, signal, 1)).toEqual(a)
  expect(channel.append(scope, '1', answer)).toEqual(a)
  expect(() => channel.append(scope, '1', { ...answer, text: 'No' })).toThrow(/replay/)
  expect(() => channel.append(scope, '2', answer)).toThrow(/already answered/)
  expect(channel.history(scope.taskId)).toHaveLength(2)
})

it('prioritizes blocked work and refuses stale or foreign answers', async () => {
  channel.append(scope, '1', question)
  channel.append(scope, '2', { kind: 'blocked', text: 'Contract conflict' })
  expect((await channel.wait(scope, AbortSignal.timeout(2000))).seq).toBe(2)
  for (const changed of [{ briefRevision: 2 }, { orderRevision: 2 }, { worker: 'other' }, { taskId: 'other' }]) {
    expect(() => channel.append({ ...scope, ...changed }, '3', answer)).toThrow(/outside/)
  }
  expect(channel.pending(scope).map(e => e.seq)).toEqual([2, 1])
})

it('cancels waits without falsely answering, including when already aborted', async () => {
  const controller = new AbortController()
  const wait = channel.wait(scope, controller.signal)
  controller.abort()
  await expect(wait).rejects.toMatchObject({ name: 'AbortError' })
  channel.append(scope, '1', question)
  await expect(channel.wait(scope, controller.signal, 1)).rejects.toMatchObject({ name: 'AbortError' })
  expect(channel.pending(scope)).toHaveLength(1)
})

it.each(['before', 'during'])('yields the native wait for a question %s subscription without interrupting the worker', async timing => {
  let removed = 0, interrupted = 0
  const parent = { id: scope.lead, inbox: { nextStep: [] }, ctx: { on: () => () => { removed++ } } } as unknown as Agent
  const child = { status: 'running', session: { header: { parentSession: scope.lead } }, whenIdle: () => new Promise<void>(() => {}) }
  const transport = new NativeWorkerTransport({ agents: { get: () => child }, subagents: { interrupt: () => { interrupted++ } } } as unknown as Context)
  const ask = () => channel.append(scope, 'call-1', { ...question, kind: 'blocked' })
  if (timing === 'before') ask()
  const controller = new AbortController()
  const wait = transport.settle(parent, scope.worker, controller.signal, true, wake => channel.watch(scope, wake))
  if (timing === 'during') ask()
  await expect(wait).resolves.toBeUndefined()
  controller.abort()
  expect(removed).toBe(1)
  expect(interrupted).toBe(0)
  expect(parent.inbox.nextStep).toEqual([])
  expect(channel.pending(scope)).toHaveLength(1)
})

it('bounds an unanswered wait, retains the question and recovers a late answer', async () => {
  const signal = AbortSignal.timeout(2000)
  const q = channel.append(scope, 'request', question)
  await expect(channel.awaitAnswer(scope, q.seq, signal, 1)).resolves.toBeUndefined()
  expect(channel.pending(scope)).toEqual([q])
  const reply = channel.append(scope, 'reply', answer)
  store.close(); open()
  expect(await channel.awaitAnswer(scope, q.seq, signal)).toEqual(reply)
  await expect(channel.awaitAnswer({ ...scope, briefRevision: 1 }, q.seq, signal)).rejects.toThrow(/Invalid consultation/)
})

it('does not report cancellation as a timeout or decision', async () => {
  const q = channel.append(scope, 'request', question)
  const controller = new AbortController()
  const waiting = channel.awaitAnswer(scope, q.seq, controller.signal)
  controller.abort(new Error('cancelled by user'))
  await expect(waiting).rejects.toThrow('cancelled by user')
  expect(channel.pending(scope)).toEqual([q])
})
