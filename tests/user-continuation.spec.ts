import { afterEach, describe, expect, it, vi } from 'vitest'
import { BindingRepository } from '../src/host/bindings.js'
import { consumeResume, explicitContinuation, hardWait, NativeModelControl, normalizeFailure, normalizeFailureCode, readModelControl, recoveryContinuationWaits, recoveryIntent, resumeConsumed, userContinuationWaits } from '../src/host/native-model-control.js'
import { NativeFusionScopes } from '../src/host/native-scopes.js'
import { blockedNoticeText } from '../src/host/coordinator.js'
import { completeProfile } from '../src/profile/resolve.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { TaskId } from '../src/contracts.js'

const stores: SqliteFusionStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

const prompts = { lead: 'Lead', worker: 'Worker', compact: 'Checkpoint' }
const profile = completeProfile({ id: 'fusion-auto', version: '0.2.0-enforced-v3', enabled: true,
  interactionMode: 'model-like', workflowPolicy: 'enforced-v3',
  lead: { provider: 'configured', model: 'lead' }, worker: { provider: 'configured', model: 'worker' } }, prompts)

const TASK = 'task-a'

/** Seed a minimal task so admission can inspect control gates without the full coordinator. */
function seedTask(store: SqliteFusionStore, taskId = TASK) {
  store.create({ schemaVersion: 1, id: 'e1', taskId: TaskId(taskId), seq: 1, revision: 1, type: 'task/created',
    createdAt: '2026-09-20T00:00:00Z', causeId: 'user', payload: { parent: 'lead-a' as never, selection: { kind: 'profile', profileId: 'fusion-auto' } } })
}

function paused(code: string, options: { worker?: string; seed?: boolean; settled?: boolean; events?: unknown[]; resolve?: () => Promise<unknown> } = {}) {
  const store = new SqliteFusionStore(':memory:')
  stores.push(store)
  if (options.seed !== false) {
    seedTask(store)
    for (const event of options.events ?? []) store.append(TaskId(TASK), store.load(TaskId(TASK))!.revision, [event as never])
  }
  const bindings = new BindingRepository(store)
  const session = bindings.select('lead-a', TaskId(TASK), { profile, prompts })
  // The control listener is what lifts a pause; keep only the handlers this test drives.
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>()
  const ctx = { on: (event: string, handler: (...args: unknown[]) => void) => {
    handlers.set(event, [...handlers.get(event) ?? [], handler])
    return () => undefined
  } }
  const control = new NativeModelControl(ctx as never, store, {
    owner: () => undefined, resolve: (options.resolve as never) ?? (async () => { throw new Error('unused') }),
    pause: async () => undefined, resume: async () => undefined, settled: () => options.settled ?? true,
  })
  control.failure(session, 'lead', { code, message: code })
  if (options.worker) control.failure(session, 'worker', { code: options.worker, message: options.worker })
  return { store, session, control, fire: (event: unknown) => {
    for (const handler of handlers.get('session/event') ?? []) handler({ id: 'lead-a' }, event)
  } }
}

describe('an explicit user message lifts a paused Lead', () => {
  it('lifts a timeout pause so the same conversation can continue', () => {
    const { store, session, fire } = paused('TIMEOUT')
    // The fixture must survive the frozen-profile round trip the Host reads back.
    expect(session.profile.interactionMode).toBe('model-like')
    expect(readModelControl(store, session)!.waits.lead?.code).toBe('TIMEOUT')
    fire({ type: 'agent/inbox/spliced', seq: 3, data: { inserted: [{ id: 'm1', source: { kind: 'composer-plus-continue' }, content: [] }] } })
    expect(readModelControl(store, session)!.waits.lead).toBeUndefined()
  })

  it('lifts a pause for an ordinary user message, never for another task', () => {
    const { store, session, fire } = paused('TRANSPORT')
    fire({ type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] } })
    expect(readModelControl(store, session)!.waits.lead).toBeUndefined()

    const other = paused('TIMEOUT')
    other.fire({ type: 'agent/inbox/spliced', seq: 3, data: { inserted: [{ id: 's1', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'done' }] }] } })
    expect(readModelControl(other.store, other.session)!.waits.lead?.code).toBe('TIMEOUT')
  })

  it('retains a Lead wait until the provider retry window has elapsed', () => {
    const now = Date.parse('2026-12-24T00:00:00.000Z')
    const waits = { lead: { taskId: TASK, code: 'TIMEOUT', at: '', retryNotBefore: new Date(now + 1000).toISOString(), quotaResetAt: null as null } }
    expect(userContinuationWaits(waits, TASK, now)).toBeUndefined()
    expect(userContinuationWaits(waits, TASK, now + 1000)).toEqual({})
  })

  it('keeps quota and credential stops until the route changes', () => {
    for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'INVALID_CREDENTIAL']) {
      const { store, session, fire } = paused(code)
      fire({ type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] } })
      expect(readModelControl(store, session)!.waits.lead?.code).toBe(code)
    }
  })

  it('does not lift a Sidekick pause: that stays behind the bounded Lead recovery', () => {
    const waits = { worker: { taskId: TASK, code: 'TIMEOUT', at: '2026-11-09T06:31:01.581Z', quotaResetAt: null as null } }
    expect(userContinuationWaits(waits, TASK)).toBeUndefined()
  })
})

describe('shared recovery admission', () => {
  it('refuses an explicit intent while a delivery is unconfirmed or a gate is closed', () => {
    // A prepared or dispatching delivery is an unconfirmed barrier for every intent.
    for (const state of ['prepared', 'dispatching'] as const) {
      const { store, session, control } = paused('TIMEOUT')
      control.write({ ...readModelControl(store, session)!, operation: { id: 'op-1', taskId: TASK, state } })
      expect(control.admission(session, readModelControl(store, session)!, TASK, { explicit: true }).ok, state).toBe(false)
    }
    {
      const { store, session, control } = paused('TIMEOUT')
      control.write({ ...readModelControl(store, session)!, operation: { id: 'op-1', taskId: TASK, state: 'delivered' } })
      expect(control.admission(session, readModelControl(store, session)!, TASK, { explicit: true }).ok).toBe(true)
    }
    // A pending approval, a recovery gate and an unknown effect each close admission on their own.
    for (const [event, reason] of [
      [{ schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'approval/pending', createdAt: '', causeId: 'test',
        payload: { approval: { id: 'a1', taskId: TASK, revision: 1, operationId: 'op', state: 'pending',
          argsDigest: 'd', snapshot: 's' } } }, 'approval'],
      [{ schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'recovery/needed', createdAt: '', causeId: 'test',
        payload: { reason: 'scripted' } }, 'recovery'],
      [{ schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'effect/outcome-unknown', createdAt: '', causeId: 'test',
        payload: { operationId: 'op', reason: 'scripted' } }, 'unknown effect'],
    ] as const) {
      const { store, session, control } = paused('TIMEOUT')
      store.append(TaskId(TASK), store.load(TaskId(TASK))!.revision, [event as never])
      expect(control.admission(session, readModelControl(store, session)!, TASK, { explicit: true }).ok, reason).toBe(false)
    }
  })

  it('never resumes an automatic intent after the user paused or stopped the task', () => {
    const { store, session, control } = paused('TIMEOUT')
    store.append(TaskId(TASK), store.load(TaskId(TASK))!.revision, [{ schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1,
      type: 'task/paused', createdAt: '', causeId: 'test', payload: { reason: 'User paused Fusion' } } as never])
    const view = readModelControl(store, session)!
    expect(control.admission(session, view, TASK, { explicit: true }).ok).toBe(true)
    expect(control.admission(session, view, TASK, { explicit: false }).ok).toBe(false)
    // An automatic intent also refuses a hard stop and an active provider retry window.
    const retry = { ...view, waits: { lead: { taskId: TASK, code: 'SERVER', at: '', quotaResetAt: null,
      retryNotBefore: new Date(Date.now() + 60_000).toISOString() } } }
    expect(control.admission(session, retry, TASK, { explicit: false }).ok).toBe(false)
    const quota = { ...view, waits: { lead: { taskId: TASK, code: 'QUOTA', at: '', quotaResetAt: null } } }
    expect(control.admission(session, quota, TASK, { explicit: false }).ok).toBe(false)
    expect(control.admission(session, quota, TASK, { explicit: true }).ok).toBe(true)
  })

  it('waives the retry window only when the waiting role itself changed route', () => {
    const { store, session, control } = paused('TIMEOUT')
    const view = readModelControl(store, session)!
    const retry = { ...view, waits: { lead: { taskId: TASK, code: 'SERVER', at: '', quotaResetAt: null,
      retryNotBefore: new Date(Date.now() + 60_000).toISOString() } } }
    expect(control.admission(session, retry, TASK, { explicit: true }).ok).toBe(false)
    expect(control.admission(session, retry, TASK, { explicit: true, change: { role: 'lead' } }).ok).toBe(true)
    // A route change for another role does not clear the waiting role's window.
    expect(control.admission(session, retry, TASK, { explicit: true, change: { role: 'worker' } }).ok).toBe(false)
  })

  it('keeps a hard Lead wait blocking even a pure chat recovery of the Worker', () => {
    const { store, session, fire } = paused('QUOTA', { worker: 'SERVER', seed: true })
    // An accepted Worker in a running task with no lease is exactly the shape that
    // would otherwise record a chat retry intent for the Worker.
    store.append(TaskId(TASK), store.load(TaskId(TASK))!.revision, [
      { schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'child/accepted', createdAt: '', causeId: 'test',
        payload: { operationId: 'op', child: 'worker-1', messageId: 'm1' } } as never,
    ])
    expect(store.load(TaskId(TASK))).toMatchObject({ phase: 'WORKER_RUNNING', acceptedChild: 'worker-1' })
    fire({ type: 'user/message', seq: 3, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
    const after = readModelControl(store, session)!
    expect(after.waits.lead?.code).toBe('QUOTA')
    expect(after.waits.worker?.code).toBe('SERVER')
    expect(after.operation).toBeUndefined()
    // With the hard Lead wait lifted by a route change, the same chat retry works.
    const lifted = paused('TIMEOUT', { worker: 'SERVER', seed: true })
    lifted.store.append(TaskId(TASK), lifted.store.load(TaskId(TASK))!.revision, [
      { schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'child/accepted', createdAt: '', causeId: 'test',
        payload: { operationId: 'op', child: 'worker-1', messageId: 'm1' } } as never,
    ])
    lifted.fire({ type: 'user/message', seq: 3, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
    expect(readModelControl(lifted.store, lifted.session)!.operation).toMatchObject({ id: 'chat:u1', state: 'delivered', childId: 'worker-1' })
  })

  it('refuses every intent while the current operation has not settled', () => {
    const { store, session, control } = paused('TIMEOUT', { settled: false })
    expect(control.admission(session, readModelControl(store, session)!, TASK, { explicit: true }).ok).toBe(false)
    expect(control.admission(session, readModelControl(store, session)!, TASK, { explicit: false }).ok).toBe(false)
  })

  it('never lets an ordinary message clear a Worker wait or record a recovery intent', () => {
    const { store, session, control, fire } = paused('TIMEOUT', { worker: 'SERVER', seed: true })
    // Make the task look like an adaptive Worker handoff mid-run.
    store.append(TaskId(TASK), store.load(TaskId(TASK))!.revision, [
      { schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'child/claimed', createdAt: '', causeId: 'test',
        payload: { operationId: 'op', child: 'worker-1' } } as never,
    ])
    const before = readModelControl(store, session)!
    fire({ type: 'user/message', seq: 3, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续，但改成 28px' }] } })
    const afterOrdinary = readModelControl(store, session)!
    // An ordinary message still lifts the Lead's own recoverable wait, but never the Worker wait.
    expect(afterOrdinary.waits.worker?.code).toBe('SERVER')
    expect(afterOrdinary.waits.lead).toBeUndefined()
    expect(afterOrdinary.operation).toEqual(before.operation)
    // A pure recovery message only lifts the Lead's own wait here: the Worker wait
    // stays because no delivered intent was recorded without an accepted child.
    fire({ type: 'user/message', seq: 4, data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
    const afterRecovery = readModelControl(store, session)!
    expect(afterRecovery.waits.worker?.code).toBe('SERVER')
    expect(afterRecovery.waits.lead).toBeUndefined()
    expect(afterRecovery.operation).toBeUndefined()
    // Repeating the same pure recovery message is idempotent and changes nothing.
    fire({ type: 'user/message', seq: 5, data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
    expect(readModelControl(store, session)!.waits.worker?.code).toBe('SERVER')
    expect(readModelControl(store, session)!.operation).toBeUndefined()
  })

  it('does not lift a Lead wait when an unconfirmed delivery is pending', () => {
    const { store, session, control, fire } = paused('TIMEOUT', { seed: true })
    control.write({ ...readModelControl(store, session)!, operation: { id: 'op-1', taskId: TASK, state: 'dispatching' } })
    fire({ type: 'user/message', seq: 3, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
    expect(readModelControl(store, session)!.waits.lead?.code).toBe('TIMEOUT')
  })

  it('never lifts a wait while an approval or recovery gate is closed', () => {
    const { store, session, fire } = paused('TIMEOUT', { seed: true })
    store.append(TaskId(TASK), store.load(TaskId(TASK))!.revision, [{ schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1,
      type: 'approval/pending', createdAt: '', causeId: 'test',
      payload: { approval: { id: 'a1', taskId: TASK, revision: 1, operationId: 'op', state: 'pending' } } } as never])
    fire({ type: 'user/message', seq: 3, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
    expect(readModelControl(store, session)!.waits.lead?.code).toBe('TIMEOUT')
  })

  it('treats a rejected approval, a stop request and an attachment as non-recovery', () => {
    // A rejected approval pauses the task; an automatic intent must not resume it.
    const { store, session, control } = paused('TIMEOUT', { seed: true })
    const approval = { id: 'a1', taskId: TASK, revision: 1, operationId: 'op', state: 'pending' }
    store.append(TaskId(TASK), store.load(TaskId(TASK))!.revision, [
      { schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'approval/pending', createdAt: '', causeId: 'test', payload: { approval } } as never,
      { schemaVersion: 1, id: 'e3', taskId: TASK, seq: 3, revision: 1, type: 'approval/answered', createdAt: '', causeId: 'test',
        payload: { approvalId: 'a1', state: 'rejected' } } as never,
    ])
    const pausedView = readModelControl(store, session)!
    expect(control.admission(session, pausedView, TASK, { explicit: false }).ok).toBe(false)
    // A stop request is a hard barrier for every intent.
    const stopped = paused('TIMEOUT', { seed: true })
    stopped.store.append(TaskId(TASK), stopped.store.load(TaskId(TASK))!.revision, [{ schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2,
      revision: 1, type: 'task/stop-requested', createdAt: '', causeId: 'test', payload: { intent: 'pause' } } as never])
    expect(stopped.control.admission(stopped.session, readModelControl(stopped.store, stopped.session)!, TASK, { explicit: true }).ok).toBe(false)
    // An attachment with the word "继续" is ordinary input, not a recovery intent.
    expect(recoveryIntent({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }, { type: 'file' }] })).toBeUndefined()
  })

  it('refuses leadRecover while a delivery is pending and recovers once it is confirmed', () => {
    const { store, session, control } = paused('TIMEOUT', { worker: 'SERVER', seed: true })
    control.write({ ...readModelControl(store, session)!, operation: { id: 'op-1', taskId: TASK, state: 'dispatching' } })
    expect(control.leadRecover(session, 'worker')).toBe(false)
    control.write({ ...readModelControl(store, session)!, operation: { id: 'op-1', taskId: TASK, state: 'delivered' } })
    expect(control.leadRecover(session, 'worker')).toBe(true)
    expect(readModelControl(store, session)!.waits.worker).toBeUndefined()
  })
})

describe('explicit continuation and the blocked-step notice', () => {
  it('counts a user-authored message and legacy unsourced text as human, never an empty synthetic source', () => {
    // A message without a source is a legacy native human message only when it carries nonempty text.
    expect(explicitContinuation({ content: [{ type: 'text', text: 'hi' }] })).toBe(true)
    expect(explicitContinuation({ content: [{ type: 'text', text: '   ' }] })).toBe(false)
    expect(explicitContinuation({ content: [] })).toBe(false)
    // An empty or non-user synthetic source is never human.
    expect(explicitContinuation({ source: {}, content: [{ type: 'text', text: 'hi' }] })).toBe(false)
    expect(explicitContinuation({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })).toBe(true)
    expect(explicitContinuation({ source: { kind: 'composer-plus-continue' }, content: [] })).toBe(true)
    expect(explicitContinuation({ source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'report' }] })).toBe(false)
  })

  it('normalizes a wrapped HTTP 408 but preserves quota and credential hard stops', () => {
    expect(normalizeFailureCode({ code: 'INVALID_REQUEST', message: '408: Timed out reading request body' })).toBe('TIMEOUT')
    expect(normalizeFailureCode({ code: 'QUOTA', message: '408: Timed out reading request body' })).toBe('QUOTA')
    expect(normalizeFailureCode({ code: 'INVALID_CREDENTIAL', message: '408: Timed out reading request body' })).toBe('INVALID_CREDENTIAL')
  })

  it('narrows 408 detection to a real HTTP timeout and keeps the sanitized original code and status', () => {
    // Incidental digits are not an HTTP status: a real parameter error stays invalid.
    expect(normalizeFailure({ code: 'INVALID_REQUEST', message: 'request parameter 408 is out of range' }))
      .toEqual({ code: 'INVALID_REQUEST' })
    // A statusless INVALID_REQUEST is not rewritten by timeout wording alone.
    expect(normalizeFailure({ code: 'INVALID_REQUEST', message: 'invalid request timeout parameter' }))
      .toEqual({ code: 'INVALID_REQUEST' })
    expect(normalizeFailure({ code: 'INVALID_REQUEST', message: 'Timed out reading request body, see item 408' }))
      .toEqual({ code: 'INVALID_REQUEST' })
    // A bare leading status only counts inside an actual timeout wrapper.
    expect(normalizeFailure({ code: 'UNKNOWN', message: '408 items were rejected' })).toEqual({ code: 'UNKNOWN' })
    expect(normalizeFailure({ code: 'INVALID_REQUEST', message: '408: Timed out reading request body' }))
      .toEqual({ code: 'TIMEOUT', originalCode: 'INVALID_REQUEST', status: 408 })
    expect(normalizeFailure({ code: 'INVALID_REQUEST', message: 'request failed (408)' }))
      .toEqual({ code: 'TIMEOUT', originalCode: 'INVALID_REQUEST', status: 408 })
    expect(normalizeFailure({ code: 'SERVER', status: 503, message: 'upstream unavailable' }))
      .toEqual({ code: 'SERVER', status: 503 })
    expect(normalizeFailure({ code: 'UNKNOWN', message: 'HTTP 502 bad gateway' })).toEqual({ code: 'SERVER', originalCode: 'UNKNOWN', status: 502 })
    expect(normalizeFailure({ code: 'UNKNOWN', message: 'HTTP 429 slow down' })).toEqual({ code: 'RATE_LIMIT', originalCode: 'UNKNOWN', status: 429 })
    expect(normalizeFailure({ code: 'UNKNOWN', message: 'HTTP 404 missing model' })).toEqual({ code: 'HTTP_404', originalCode: 'UNKNOWN', status: 404 })
    // A hard stop is never rewritten even when its text mentions a timeout.
    expect(normalizeFailure({ code: 'INVALID_CREDENTIAL', message: '408: Timed out reading request body' }))
      .toEqual({ code: 'INVALID_CREDENTIAL', status: 408 })
  })

  it('classifies only pure recovery messages, not scope changes or attachments', () => {
    expect(recoveryIntent({ source: { kind: 'composer-plus-continue' }, content: [] })).toBe('button')
    expect(recoveryIntent({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] })).toBe('chat')
    expect(recoveryIntent({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续，但改成 28px' }] })).toBeUndefined()
    expect(recoveryIntent({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }, { type: 'image' }] })).toBeUndefined()
    expect(recoveryIntent({ source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: '继续' }] })).toBeUndefined()
  })

  it('lifts both roles for an explicit recovery but keeps hard, retry, unknown and other-task waits', () => {
    const now = Date.parse('2026-12-24T00:00:00.000Z')
    const wait = (taskId: string, code: string, retryNotBefore?: string) => ({ taskId, code, at: '', quotaResetAt: null, ...(retryNotBefore ? { retryNotBefore } : {}) })
    const waits = {
      lead: wait(TASK, 'TIMEOUT'),
      worker: wait('other-task', 'SERVER'),
    }
    expect(recoveryContinuationWaits(waits, TASK, now)).toEqual({ worker: wait('other-task', 'SERVER') })
    expect(recoveryContinuationWaits({ lead: wait(TASK, 'TIMEOUT'), worker: wait(TASK, 'SERVER') }, TASK, now)).toEqual({})
    expect(recoveryContinuationWaits({ worker: wait(TASK, 'QUOTA') }, TASK, now)).toBeUndefined()
    expect(recoveryContinuationWaits({ worker: wait(TASK, 'UNKNOWN') }, TASK, now)).toEqual({})
    expect(recoveryContinuationWaits({ worker: wait(TASK, 'SERVER', new Date(now + 1000).toISOString()) }, TASK, now)).toBeUndefined()
    expect(recoveryContinuationWaits({ worker: wait('other-task', 'SERVER') }, TASK, now)).toBeUndefined()
  })

  it('cancels a user-created schedule when the task was paused or stopped after scheduling', async () => {
    vi.useFakeTimers()
    try {
      const agent = { id: 'lead-a', status: 'idle', session: { snapshotEvents: () => [], append: () => ({ seq: 0 }) } }
      const { store, session: binding, control } = paused('QUOTA', { seed: true, resolve: async () => agent })
      const before = readModelControl(store, binding)!
      await control.schedule('lead-a', TASK, before.revision, new Date(Date.now() + 100).toISOString())
      const scheduled = readModelControl(store, binding)!.schedule!
      expect(scheduled).toMatchObject({ state: 'scheduled', mode: 'running', pauseSeq: 0 })
      // The user pauses the task after scheduling: the timer must not resume it.
      const state = store.load(TaskId(TASK))!
      store.append(TaskId(TASK), state.revision, [{ schemaVersion: 1, id: 'e3', taskId: TASK, seq: state.seq + 1, revision: state.revision + 1,
        type: 'task/paused', createdAt: '', causeId: 'test', payload: { reason: 'User paused Fusion' } } as never])
      await vi.advanceTimersByTimeAsync(200)
      const after = readModelControl(store, binding)!
      expect(after.schedule?.state).toBe('cancelled')
      expect(after.operation).toBeUndefined()
    } finally { vi.useRealTimers() }
  })

  it('consumes a durable one-shot resume marker exactly once', () => {
    const store = new SqliteFusionStore(':memory:')
    stores.push(store)
    expect(resumeConsumed(store, TASK, 'op-1')).toBe(false)
    expect(consumeResume(store, TASK, 'op-1', 'call-1', 'child-1')).toBe(true)
    expect(resumeConsumed(store, TASK, 'op-1')).toBe(true)
    expect(consumeResume(store, TASK, 'op-1', 'call-2', 'child-2')).toBe(false)
    expect(store.readDocument(`workflow-worker-resume:${TASK}:op-1`)?.value).toMatchObject({ childId: 'child-1', causeId: 'call-1' })
  })

  it('classifies hard stops by code', () => {
    expect(hardWait('QUOTA')).toBe(true)
    expect(hardWait('INVALID_CREDENTIAL')).toBe(true)
    expect(hardWait('TIMEOUT')).toBe(false)
    expect(hardWait('UNKNOWN')).toBe(false)
  })

  it('names the pause, the role and the control that lifts it, in both languages', () => {
    const text = blockedNoticeText('lead', 'lead is paused (TIMEOUT); use local Fusion controls to continue')
    expect(text).toContain('Lead')
    expect(text).toContain('继续一次')
    expect(text).toContain('Continue once')
    expect(text).toMatch(/TIMEOUT/)
    expect(text).toContain(' / ')
  })

  /**
   * A session whose last Host was replaced while effects were unfinished is gated on the
   * inspection, not on a pause. The recovery panel disables "Continue once" in exactly that
   * state (`FusionRecovery` disables its fieldset on `recovering`), so the pause advice sent
   * the user in a circle: three clicks queued three empty continuations and every turn ended
   * at once (session-6fdb5c73). The notice must name the command that does lift it.
   */
  it('names the reconciliation command when the gate is an uninspected interruption', () => {
    const text = blockedNoticeText('lead', 'Fusion execution is gated: RECOVERING', true)
    expect(text).toContain('/fusion recover')
    expect(text).toContain('--effects-stopped')
    expect(text).toContain('/fusion resume')
    expect(text).toMatch(/RECOVERING/)
    expect(text).toContain(' / ')
    // The old notice made the disabled control the instruction; now it is named only to say it does nothing.
    expect(text).not.toContain('在 Fusion 状态面板点「继续一次」')
    expect(text).not.toContain('or send another message; only quota')
    expect(text).toContain('不会生效')
    expect(text).toContain('do nothing')
  })
})

describe('a rejected step reports the gate instead of ending silently', () => {
  it('rejects the pre-step and hands the reason to the notice channel', async () => {
    const store = new SqliteFusionStore(':memory:')
    stores.push(store)
    const binding = new BindingRepository(store).select('lead-a', TaskId(TASK), { profile, prompts })
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const scope = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(event, [...handlers.get(event) ?? [], handler])
        return () => undefined
      },
      tools: { guard: () => () => undefined, restrict: () => () => undefined, presentAs: () => () => undefined, schemas: () => [] },
      systemPrompt: { section: () => () => undefined },
    }
    const agent = { id: 'lead-a', status: 'idle', ctx: scope, session: {} }
    const notices: { role: string; reason: string }[] = []
    const scopes = new NativeFusionScopes({
      canRequest: () => 'lead is paused (TIMEOUT); use local Fusion controls to continue',
      canExecute: () => undefined, beforeRequest: () => undefined, installTools: () => [],
      blockedNotice: (_agent, _binding, role, reason) => { notices.push({ role, reason }) },
    })
    scopes.install(agent as never, binding, 'lead')
    const preStep = handlers.get('agent/pre-step')![0]! as (payload: unknown, next: () => unknown) => Promise<unknown>
    const decision = await preStep({ agent, messages: [], turn: 2, step: 1, signal: new AbortController().signal },
      () => { throw new Error('a gated step must never reach the next handler') })
    expect(decision).toEqual({ kind: 'reject' })
    expect(notices).toEqual([{ role: 'lead', reason: 'lead is paused (TIMEOUT); use local Fusion controls to continue' }])
  })

  it('preserves claimed human messages in the session and marks userSent when rejecting a Lead turn', async () => {
    const store = new SqliteFusionStore(':memory:')
    stores.push(store)
    const binding = new BindingRepository(store).select('lead-b', TaskId(TASK), { profile, prompts })
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const appended: { type: string; data: unknown }[] = []
    const scope = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(event, [...handlers.get(event) ?? [], handler])
        return () => undefined
      },
      tools: { guard: () => () => undefined, restrict: () => () => undefined, presentAs: () => () => undefined, schemas: () => [] },
      systemPrompt: { section: () => () => undefined },
    }
    const agent = { id: 'lead-b', status: 'idle', ctx: scope, session: {
      append: (type: string, data: unknown) => { appended.push({ type, data }); return { seq: appended.length } },
    } }
    const notices: { role: string; reason: string; userSent?: boolean }[] = []
    const scopes = new NativeFusionScopes({
      canRequest: () => 'Fusion execution is gated: PAUSED',
      canExecute: () => undefined, beforeRequest: () => undefined, installTools: () => [],
      blockedNotice: (_agent, _binding, role, reason, userSent) => { notices.push({ role, reason, userSent }) },
    })
    scopes.install(agent as never, binding, 'lead')
    const preStep = handlers.get('agent/pre-step')![0]! as (payload: unknown, next: () => unknown) => Promise<unknown>

    const userMsg = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '提交并推送' }] }
    const noticeMsg = { id: 'n1', role: 'user', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: 'job finished' }] }
    expect(await preStep({ agent, messages: [userMsg, noticeMsg], turn: 3, step: 1, signal: new AbortController().signal },
      () => { throw new Error('must not enter') })).toEqual({ kind: 'reject' })
    expect(appended).toEqual([{ type: 'user/message', data: userMsg }])
    expect(notices).toEqual([{ role: 'lead', reason: 'Fusion execution is gated: PAUSED', userSent: true }])

    appended.length = 0
    notices.length = 0
    expect(await preStep({ agent, messages: [noticeMsg], turn: 4, step: 1, signal: new AbortController().signal },
      () => { throw new Error('must not enter') })).toEqual({ kind: 'reject' })
    expect(appended).toEqual([])
    expect(notices).toEqual([{ role: 'lead', reason: 'Fusion execution is gated: PAUSED', userSent: false }])
  })
})
import { approvedActivity } from '../src/host/native-plan.js'

it('binds only a plain confirmation to an unconsumed approved plan', () => {
  const agent = (text: string) => ({ inbox: { nextStep: [], nextTurn: [] }, session: {
    snapshotEvents: () => ['修正日期显示', text].map((value, i) => ({ type: 'user/message', seq: i + 1,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: value }] } })),
  } }) as unknown as Parameters<typeof approvedActivity>[0]
  const approved = { userSeq: 1 } as Parameters<typeof approvedActivity>[1]
  expect(approvedActivity(agent('都同意'), approved).seq).toBe(1)
  expect(approvedActivity(agent('都同意，但也改时区'), approved).seq).toBe(2)
  expect(approvedActivity(agent('都同意')).seq).toBe(2)
})
