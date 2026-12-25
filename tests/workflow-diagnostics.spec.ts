import { afterEach, describe, expect, it } from 'vitest'
import { NativeWorkflow } from '../src/host/native-workflow.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { TaskId } from '../src/contracts.js'
import { completeProfile } from '../src/profile/resolve.js'

const stores: SqliteFusionStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

const TASK = TaskId('task-a')
const prompts = { lead: 'Lead', worker: 'Worker', compact: 'Checkpoint' }
const profile = completeProfile({ id: 'fusion-auto', version: '0.2.0-enforced-v3', enabled: true,
  interactionMode: 'model-like', workflowPolicy: 'enforced-v3',
  lead: { provider: 'configured', model: 'lead' }, worker: { provider: 'configured', model: 'worker' } }, prompts)

/** Minimal binding and task record so NativeWorkflow can compute a milestone and count. */
function fixture() {
  const store = new SqliteFusionStore(':memory:')
  stores.push(store)
  store.create({ schemaVersion: 1, id: 'e1', taskId: TASK, seq: 1, revision: 1, type: 'task/created',
    createdAt: '2026-12-24T00:00:00Z', causeId: 'user', payload: { parent: 'lead-a' as never, selection: { kind: 'profile', profileId: 'fusion-auto' } } })
  const workflow = new NativeWorkflow(store)
  const binding = { sessionId: 'lead-a', taskId: TASK, profile } as never
  const agent = { id: 'lead-a', session: { snapshotEvents: () => [] } }
  const call = (name: string, args: unknown = {}) => ({ name, arguments: args, agent, callId: `call-${name}` }) as never
  const ok = (text: string) => ({ isError: false, content: [{ type: 'text', text }] }) as never
  const failed = (text = 'error') => ({ isError: true, content: [{ type: 'text', text }] }) as never
  return { store, workflow, binding, call, ok, failed }
}

describe('task-local workflow diagnostics', () => {
  it('counts validation failures at the field validation site only, not every pre-order failure', () => {
    const { store, workflow, binding, call, failed, ok } = fixture()
    // A failed fusion_delegate tool call is not by itself a validation failure.
    expect(workflow.observe(call('fusion_delegate'), failed('dispatch failed'), binding, 'lead', false)).toBe(false)
    expect(workflow.diagnostics(binding).delegateFailures).toBe(0)
    // The Host records a rejected field where it rejects it.
    workflow.recordDelegateValidationFailure(binding)
    expect(workflow.diagnostics(binding).delegateFailures).toBe(1)
    // A failure after the work order was persisted for this call is a dispatch outcome, not a typo.
    const order = { schemaVersion: 1, mode: 'implement', taskId: TASK, id: 'wo-1', operationId: 'op-1', revision: 1,
      goal: 'g', constraints: [], acceptance: [], allowedPaths: ['a.py'], forbiddenActions: [], baseSnapshot: 'snap',
      evidence: [], decisions: [], uncertainties: [],
      policy: { maxWorkerSteps: 10, maxReworkRounds: 2, maxCapabilityUpgrades: 0, commandMaxSeconds: 30 } }
    store.transact(TASK, store.load(TASK)!.seq, () => ({ events: [{
      schemaVersion: 1, id: 'e2', taskId: TASK, seq: 2, revision: 1, type: 'work-order/prepared', createdAt: '', causeId: 'call-fusion_delegate',
      payload: { order, reservedChild: 'worker-1' } } as never] }))
    workflow.observe(call('fusion_delegate'), failed('dispatch failed'), binding, 'lead', false)
    ok('')
    expect(workflow.diagnostics(binding).delegateFailures).toBe(1)
  })

  it('counts identical consecutive successful reads within one milestone for the Lead only', () => {
    const { workflow, binding, call, ok } = fixture()
    const read = (role: 'lead' | 'worker' = 'lead') => workflow.observe(call('read', { file_path: 'a.py' }), ok('same bytes'), binding, role, true)
    read(); read(); read()
    expect(workflow.diagnostics(binding).repeatedReads).toBe(2)
    // Worker reads are its own work and never counted.
    read('worker'); read('worker')
    expect(workflow.diagnostics(binding).repeatedReads).toBe(2)
    // A failed read is not a repeated successful read.
    workflow.observe(call('read', { file_path: 'a.py' }), { isError: true, content: [] } as never, binding, 'lead', true)
    expect(workflow.diagnostics(binding).repeatedReads).toBe(2)
  })

  it('counts effective checkpoint reviews and separates wait-slice, consultation and steering replies', () => {
    const { workflow, binding, call, ok } = fixture()
    workflow.observe(call('fusion_checkpoint_review', { seq: 1 }), ok(JSON.stringify({ seq: 1, verdict: 'continue' })), binding, 'lead', false)
    // A stale refusal recorded no verdict and is not an effective review.
    workflow.observe(call('fusion_checkpoint_review', { seq: 1 }), ok(JSON.stringify({ status: 'stale', seq: 1 })), binding, 'lead', false)
    workflow.observe(call('fusion_wait'), ok(JSON.stringify({ status: 'worker-running', delivery: 'wait-slice' })), binding, 'lead', false)
    workflow.observe(call('fusion_wait'), ok(JSON.stringify({ status: 'checks-running', delivery: 'wait-slice' })), binding, 'lead', false)
    workflow.observe(call('fusion_wait'), ok(JSON.stringify({ status: 'worker-running', delivery: 'consultation' })), binding, 'lead', false)
    workflow.observe(call('fusion_wait'), ok(JSON.stringify({ status: 'worker-running', delivery: 'user-steering' })), binding, 'lead', false)
    expect(workflow.diagnostics(binding)).toMatchObject({ checkpointReviews: 1, waitSlices: 2, consultations: 1, userSteering: 1 })
    // Ordinary tools whose output merely contains those fields are never counted.
    workflow.observe(call('read'), ok(JSON.stringify({ status: 'worker-running', delivery: 'wait-slice' })), binding, 'lead', true)
    // A Worker wait reply is not the Lead's wait slice.
    workflow.observe(call('fusion_wait'), ok(JSON.stringify({ status: 'worker-running', delivery: 'wait-slice' })), binding, 'worker', false)
    // An unknown status or a plain text reply is not a wait slice either.
    workflow.observe(call('fusion_wait'), ok(JSON.stringify({ status: 'completed', delivery: 'wait-slice' })), binding, 'lead', false)
    workflow.observe(call('fusion_wait'), ok('worker-running wait-slice'), binding, 'lead', false)
    expect(workflow.diagnostics(binding)).toMatchObject({ checkpointReviews: 1, waitSlices: 2, consultations: 1, userSteering: 1 })
  })

  it('excludes bridged agy_tool replays from every diagnostic counter', () => {
    const { workflow, binding, call, ok } = fixture()
    workflow.observe(call('agy_tool', { tool: 'fusion_wait' }), ok(JSON.stringify({ status: 'worker-running', delivery: 'wait-slice' })), binding, 'lead', false)
    workflow.observe(call('agy_tool', { tool: 'fusion_delegate' }), { isError: true, content: [] } as never, binding, 'lead', false)
    expect(workflow.diagnostics(binding)).toMatchObject({ waitSlices: 0, delegateFailures: 0 })
  })

  it('persists counters across reload and sweeps them with the task', () => {
    const { store, workflow, binding } = fixture()
    workflow.recordDelegateValidationFailure(binding)
    expect(store.listDocumentIds(`workflow-diagnostics:${TASK}`)).toHaveLength(1)
    const restored = new NativeWorkflow(store)
    expect(restored.diagnostics(binding).delegateFailures).toBe(1)
  })
})
