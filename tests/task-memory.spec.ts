import { afterEach, beforeEach, expect, it } from 'vitest'
import { Collaboration } from '../src/host/collaboration.js'
import { notes, remember, workMemory } from '../src/host/task-memory.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { created, PARENT, CHILD, TASK } from './helpers.js'

let store: SqliteFusionStore
const scope = { taskId: TASK, orderId: 'order', orderRevision: 1, briefRevision: 0, lead: PARENT, worker: CHILD }
beforeEach(() => { store = new SqliteFusionStore(':memory:'); store.create(created()) })
afterEach(() => store.close())

it('separates author slots and keeps role notes out of shared recovery data', () => {
  const before = store.load(TASK)
  remember(store, TASK, 'lead', 'risk', 'role', 'review notes')
  remember(store, TASK, 'worker', 'risk', 'shared', 'first')
  remember(store, TASK, 'worker', 'risk', 'shared', 'updated')
  remember(store, TASK, 'lead', 'risk', 'shared', 'other')
  const memory = workMemory(store, TASK)
  expect(memory.shared.map(n => n.text).sort()).toEqual(['other', 'updated'])
  expect(JSON.stringify(memory)).not.toContain('review notes')
  expect(notes(store, TASK, 'worker')).toEqual([])
  expect(notes(store, TASK, 'lead')[0]?.text).toBe('review notes')
  expect(store.load(TASK)).toEqual(before)
  expect(() => remember(store, TASK, 'lead', 'next', 'shared', 'x'.repeat(1201))).toThrow()
})

it('pages decisions without consuming pending messages and never includes raw patches', () => {
  const channel = new Collaboration(store)
  channel.append(scope, 'first', { kind: 'checkpoint.due', text: 'check filter', packet: {
    snapshotId: 'a', baseId: 'b', manifestId: 'c', changed: 1, attribution: 'workspace-delta-only',
    evidence: { id: 'd', path: 'app', patch: 'private patch body', truncated: false },
  } })
  for (let n = 0; n < 5; n++) {
    const q = channel.append(scope, `q${n}`, { kind: 'question', text: `problem ${n}` })
    channel.append(scope, `a${n}`, { kind: 'answer', text: `decision ${n}`, replyTo: q.seq })
  }
  const last = workMemory(store, TASK, scope)
  expect(last.events.map(e => e.seq)).toEqual([4, 5, 6, 7, 8, 9, 10, 11])
  expect(last.pending).toEqual([1])
  const first = workMemory(store, TASK, scope, last.nextBefore!)
  expect(first.events.map(e => e.seq)).toEqual([1, 2, 3])
  expect(first.nextBefore).toBeNull()
  expect(JSON.stringify(first)).not.toContain('private patch body')
  expect(channel.pending(scope)).toHaveLength(1)
  expect(() => workMemory(store, TASK, { ...scope, taskId: 'other' })).toThrow(/Foreign/)
})

it('keeps an unresolved correction visible beyond the newest page', () => {
  const channel = new Collaboration(store)
  const correction = { checkpoint: 1, snapshotId: 's', evidenceId: 'd', briefRevision: 0, reason: 'Filter on the server' }
  store.writeDocument(`collaboration:${TASK}:clock`, 0, { orderId: 'order', requiresCorrection: true, correction })
  for (let i = 0; i < 10; i++) channel.append(scope, `q${i}`, { kind: 'question', text: `Question ${i}` })
  const memory = workMemory(store, TASK, scope)
  expect(memory.correction).toEqual(correction)
  expect(memory.open[0]?.text).toBe('Question 0')
  expect(memory.events[0]?.text).toBe('Question 2')
  expect(workMemory(store, TASK, { ...scope, orderId: 'different' }).correction).toBeUndefined()
})
