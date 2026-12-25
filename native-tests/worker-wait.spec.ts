import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { afterEach, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import GoalService from '@deepseek-ai/dsh-goal'
import * as GoalDriver from '@deepseek-ai/dsh-goal-round-driver'
import { readFusionStatus } from '../src/host/status.js'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse } from '@fusion-host-test/mock-adapter'
import { TestSessionQuery } from '@fusion-host-test/session-query'
import { hostPlugin, mountWorkingDirectory } from './host-plugin.js'
import { mountNativeShell, shellTool, shellCommand, py } from './shell-fixture.js'
import { BRIDGE_CHECK_CAP_MS, BRIDGE_REVIEW_CAP_MS, BRIDGE_WAIT_CAP_MS, FusionCoordinator } from '../src/host/coordinator.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { completeProfile } from '../src/profile/resolve.js'
import { loadPromptBundle } from '../src/prompts.js'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
afterEach(() => { vi.restoreAllMocks() })

async function setup(slices: number, steer = false, implement = false, review: 'normal' | 'slow' | 'pending' = 'normal', consult?: 'blocked' | 'proposal' | 'note', parked = true, supervise: boolean | 'redirect' | 'pause' | 'escalate' | 'manual' = false, helpers: boolean | 'writes' | 'parallel' = false) {
  const root = mkdtempSync(join(tmpdir(), 'fusion-wait-'))
  const workspace = join(root, 'project')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'calc.py'), 'def add(a, b):\n    return a - b\n')
  if (implement) writeFileSync(join(workspace, 'test_calc.py'), 'import unittest\nfrom calc import add\nclass TestAdd(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n')
  const ctx = new Context()
  const store = new SqliteFusionStore(join(root, 'fusion.sqlite'))
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' } })
  if (helpers === 'writes') {
    mkdirSync(join(workspace, 'module'))
    await ctx.plugin(LocalFileSystem, { cwd: workspace })
  }
  await mountWorkingDirectory(ctx, workspace)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(hostPlugin(JsonlSessionPersistence), { root: join(root, 'sessions') })
  if (implement) { await ctx.plugin(GoalService); await ctx.plugin(GoalDriver) }
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await mountNativeShell(ctx, { dshHome: join(root, 'home'), timeoutMs: 5000 })
  if (helpers === 'writes') await ctx.plugin(ToolFs, {})
  const collect = toolCallResponse('collect', 'fusion_wait', {})
  const hold = supervise === 'pause' || supervise === 'escalate' ? supervise : undefined
  let reviewed = 0
  class Lead extends MockAdapter {
    override async *stream(request: GenerateOptions) {
      if (supervise && reviewed < (supervise === 'redirect' ? 3 : 1) && this.requests.length >= 2) {
        const text = request.messages.flatMap(message => message.content).findLast(part => part.type === 'text' && part.text.includes('"delivery":"checkpoint"'))
        if (text?.type === 'text') {
          const { seq, packet } = JSON.parse(text.text)
          this.requests.push(request)
          if (seq <= reviewed) { yield* super.stream(request); return }
          const redirect = supervise === 'redirect' && !reviewed
          reviewed = seq
          yield* toolCallResponse(`direction-${seq}`, 'fusion_checkpoint_review', { seq, snapshotId: packet.snapshotId,
            evidenceId: packet.evidence.id, verdict: hold ?? (redirect ? 'redirect' : 'continue'), reason: hold ? 'Confirm arithmetic semantics.' : redirect ? 'Replace multiplication with addition.' : 'calc.py now adds both operands.' })
          return
        }
      }
      yield* super.stream(request)
    }
  }
  const batch = { assignments: ['Find the arithmetic function', 'Check its contract'].map(prompt => ({ prompt, provider: 'helper-test', model: 'analyst' })) }
  const lead = new Lead([
    ...(helpers === true ? [toolCallResponse('lead-team', 'fusion_team', batch)] : []),
    implement ? toolCallResponse('delegate', 'fusion_delegate', {
      ...(helpers === 'parallel' ? { block: false, parallelWork: 'Independently check the arithmetic contract.' } : {}),
      ...(supervise && supervise !== 'manual' ? { firstSlice: 'Check the arithmetic change.' } : {}),
      goal: 'Fix addition', brief: 'Correct calc.py and preserve the tests.', constraints: [], requirements: ['addition'],
      allowedPaths: helpers === 'writes' ? ['calc.py', 'module'] : ['calc.py'], checks: [{ id: 'addition', description: 'Addition passes', kind: 'test', parser: 'unittest',
        command: py('python3 -B -m unittest -v test_calc'), definitionPaths: ['test_calc.py'] }],
    }) : toolCallResponse('explore', 'fusion_explore', { goal: 'Locate addition', brief: 'Find the arithmetic bug.', constraints: [] }),
    ...(helpers === 'parallel' ? [toolCallResponse('lead-team', 'fusion_team', batch)] : []),
    ...Array.from({ length: slices }, (_, i) => toolCallResponse(`slice-${i}`, 'fusion_wait', {})),
    ...(parked ? [textResponse('Waiting for findings.')] : []),
    ...(consult ? [toolCallResponse('reply', 'fusion_answer', { seq: 1, text: 'Use arithmetic addition; retain the existing signature.' })] : []), ...(steer ? [textResponse('Still waiting.')] : []), collect,
    ...(supervise === 'redirect' ? [toolCallResponse('collect-again', 'fusion_wait', {})] : []),
    ...(implement && !hold ? [toolCallResponse('review', 'fusion_review_result', { decision: 'accept', reason: 'Addition test passed.',
      requirements: [{ index: 1, met: true, evidence: 'calc.py uses a + b and the native test passed.' }] })] : []),
    textResponse('Reviewed findings.'),
  ], undefined, 8000)
  const release = Promise.withResolvers<void>()
  class Worker extends MockAdapter {
    override async *stream(request: GenerateOptions) {
      this.requests.push(request)
      const abort = () => release.resolve()
      request.signal?.addEventListener('abort', abort, { once: true })
      try {
        request.signal?.throwIfAborted()
        await release.promise
        request.signal?.throwIfAborted()
        if (implement) {
          if (helpers && this.requests.length === 1) {
            yield* toolCallResponse('worker-team', 'fusion_team', helpers === 'writes' ? {
              assignments: ['one', 'two'].map(name => ({ prompt: `Implement ${name}`, writes: [`module/${name}`], provider: 'helper-test', model: 'analyst' })),
            } : batch)
            return
          }
          if (consult && consult !== 'note' && this.requests.length === 1) {
            yield* toolCallResponse('consult', 'fusion_ask_lead', { kind: consult, text: 'Should addition preserve the signature?' })
            return
          }
          if (consult === 'proposal' && this.requests.length === 2) {
            yield* toolCallResponse('recover', 'fusion_ask_lead', { waitFor: 1 })
            return
          }
          if (supervise === 'redirect' && this.requests.length === 1) {
            yield* toolCallResponse('mistake', shellTool, { description: 'Implement first slice',
              command: py(`python3 -c "open('calc.py','w').write('def add(a, b): return a * b')"`) })
            return
          }
          if (this.requests.length === (consult === 'proposal' ? 3 : consult === 'blocked' || helpers || supervise === 'redirect' ? 2 : 1)) yield* toolCallResponse('edit', shellTool, { description: 'Correct addition',
            command: shellCommand("printf 'def add(a, b):\\n    return a + b\\n' > calc.py", "[IO.File]::WriteAllText((Join-Path $PWD 'calc.py'), \"def add(a, b):`n    return a + b`n\")") })
          else yield* toolCallResponse('done', 'fusion_submit_result', { status: 'completed', summary: 'Fixed addition.', unresolved: [] })
          return
        }
        if (helpers && this.requests.length === 1) {
          yield* toolCallResponse('explore-forbidden', 'fusion_team', { assignments: [{ ...batch.assignments[0], writes: ['calc.py'] }] })
          return
        }
        if (helpers && this.requests.length === 2) {
          yield* toolCallResponse('explore-parallel', 'fusion_team', batch)
          return
        }
        yield* toolCallResponse('findings', 'fusion_submit_result', { status: 'completed',
          summary: 'calc.py subtracts instead of adding.', unresolved: [], sources: [{ path: 'calc.py', startLine: 1, endLine: 2 }] })
      } finally { request.signal?.removeEventListener('abort', abort) }
    }
  }
  const worker = new Worker([], undefined, 8000)
  ctx.llm.registerAdapter(['antigravity'], lead)
  ctx.llm.registerAdapter(['worker-test'], worker)
  const parent = (await ctx.agents.create({ sessionId: SessionId('lead'), meta: { cwd: workspace },
    agentOptions: { provider: 'antigravity', model: 'lead' } })).agent
  installModelSelection(parent.ctx, { current: { provider: 'antigravity', model: 'lead' }, assembled: undefined })
  if (helpers) {
    const authorize = (agent: typeof parent) => agent.session.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'helper-test', model: 'analyst' }] })
    authorize(parent)
    ctx.on('agent/created', async ({ agent }) => { if (agent.id.startsWith('fusion-worker-')) authorize(agent) })
    class Developer extends MockAdapter {
      override async *stream(request: GenerateOptions) {
        const name = JSON.stringify(request.messages).includes('Implement one') ? 'one' : 'two'
        const step = request.messages.filter(m => m.role === 'tool').length
        if (step === 0) yield* toolCallResponse(`denied-${name}`, 'write', { file_path: `module/forbidden-${name}`, content: 'must not exist' })
        else if (step === 1) yield* toolCallResponse(`permitted-${name}`, 'write', { file_path: `module/${name}`, content: `result-${name}` })
        else yield* textResponse('Implemented')
      }
    }
    ctx.llm.registerAdapter(['helper-test'], helpers === 'writes' ? new Developer([]) : new MockAdapter(Array.from({ length: 4 }, () => textResponse('Scoped analysis result.'))))
  }
  const prompts = loadPromptBundle()
  const profile = completeProfile({ id: 'fusion-auto', version: 'wait-test', enabled: true, interactionMode: 'model-like',
    workflowPolicy: 'enforced-v3', lead: { provider: 'antigravity', model: 'lead' },
    worker: { provider: 'worker-test', model: 'worker' }, dataPolicyId: 'fixture-only' }, prompts)
  const coordinator = new FusionCoordinator(ctx, store, { profile: { profile, prompts }, leaseRoot: join(root, 'leases'),
    workerTools: helpers === 'writes' ? [shellTool, 'write'] : [shellTool], authorizeRequest: () => {}, reserveRequest: () => {} })
  await coordinator.select(parent)
  let timeOffset = 0
  const now = performance.now.bind(performance)
  vi.spyOn(performance, 'now').mockImplementation(() => now() + timeOffset)
  ctx.on('session/event', (session, event) => {
    if (session === parent.session && String(event.type) === 'plugin:dsh-agent-studio-fusion/plan') {
      if (review === 'pending') return
      if (review === 'slow') timeOffset = 149_000
      queueMicrotask(() => coordinator.implementationReviews.decide({ ...event.data, decision: 'approve' }))
    }
  })
  const taskId = coordinator.bindings.read(parent.id)!.binding.taskId
  const timeout = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn, ms, ...args) => {
    const cap = review === 'pending' ? BRIDGE_REVIEW_CAP_MS : BRIDGE_WAIT_CAP_MS
    // Only shorten the initial bridge wait: after answering, collect must wait for real settlement.
    const duration = (!helpers && (!(consult || supervise) || (parked && lead.requests.length === 1))) && review !== 'slow' && typeof ms === 'number' && ms > cap - 5000 && ms <= cap ? 10 : ms
    return timeout(fn as (...args: unknown[]) => void, duration as number, ...args)
  }) as typeof setTimeout)

  parent.followup(user(implement ? 'Fix addition.' : 'Locate addition.'))
  return { workspace, release, lead, worker, parent, coordinator, store, taskId, async close() {
    await coordinator.close(); await ctx.fiber.dispose(); store.close(); rmSync(root, { recursive: true, force: true })
  } }
}

it('parks a Lead after repeated bridge waits without replanning or ending its turn, and allows cancellation', async () => {
  const { lead, worker, parent, coordinator, store, taskId, close } = await setup(3)
  try {
    await vi.waitFor(() => expect(lead.requests.length).toBeGreaterThanOrEqual(5), { timeout: 2500 })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(worker.requests).toHaveLength(1)
    expect(store.listDocumentIds(`workflow-replan:${taskId}:`)).toHaveLength(0)
    expect(parent.status).toBe('running')
    expect(lead.requests).toHaveLength(5)
    expect(parent.session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(false)
    await coordinator.pause(parent)
    expect(worker.requests[0]!.signal!.aborted).toBe(true)
    expect(coordinator.state(taskId).control.mode).toBe('paused')
  } finally { await close() }
})

it.each([false, true])('wakes for collection once after Worker settlement (steering %s)', async steer => {
  const { lead, worker, release, parent, coordinator, store, taskId, close } = await setup(0, steer)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 4000 })
    if (steer) {
      parent.steer(user('Report progress and keep waiting.'))
      await vi.waitFor(() => expect(lead.requests).toHaveLength(3))
      expect(worker.requests[0]!.signal!.aborted).toBe(false)
    }
    expect(parent.status).toBe('running')
    release.resolve()
    await parent.whenIdle()
    expect(lead.requests.some(r => JSON.stringify(r.messages).includes('background handoff is still uncollected'))).toBe(true)
    expect(parent.session.snapshotEvents().filter(e => e.type === 'tool/call' && e.data.name === 'fusion_wait')).toHaveLength(1)
    expect(store.events(taskId).some(e => e.type === 'exploration/recorded')).toBe(true)
    expect(coordinator.state(taskId).phase).not.toBe('WORKER_RUNNING')
    expect(worker.requests).toHaveLength(1)
  } finally { release.resolve(); await close() }
})

it('uses the remaining bridge budget after a slow approval, then collects once', async () => {
  const { lead, release, parent, coordinator, store, taskId, close } = await setup(0, false, true, 'slow')
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 4000 })
    expect(parent.status).toBe('running')
    expect(store.listDocumentIds(`worker-goal:${taskId}:`)).toHaveLength(1)
    expect(coordinator.state(taskId).lease?.holder).toBe(coordinator.state(taskId).acceptedChild)
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(0)
    release.resolve()
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
  } finally { release.resolve(); await close() }
})

it('returns from a bridged review and resumes the exact approved order once after the MCP deadline', async () => {
  const { parent, coordinator, store, taskId, worker, release, close } = await setup(0, false, true, 'pending')
  try {
    await parent.whenIdle()
    const card = coordinator.deferred.current(taskId, parent.id)!.record.card
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    expect(coordinator.state(taskId).lease).toBeFalsy()
    expect(store.listDocumentIds(`worker-goal:${taskId}:`)).toHaveLength(0)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 180_001)
    expect(coordinator.implementationReviews.status(parent.id, taskId, card.id).status).toBe('pending')
    expect(coordinator.implementationReviews.card(parent.id, taskId, card.id)).toEqual(card)
    release.resolve()
    const approve = () => coordinator.implementationReviews.decide({ ...card, decision: 'approve' })
    expect(approve().status).toBe('approved')
    expect(approve().status).toBe('approved')
    await parent.whenIdle()
    const trace = parent.session.snapshotEvents().filter(e => e.type === 'tool/result').map(e => JSON.stringify(e.data).slice(0, 380))
    expect(worker.requests, trace.join('\n')).toHaveLength(2)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(coordinator.deferred.current(taskId, parent.id)?.record.status).toBe('claimed')
    expect(store.listDocumentIds(`worker-goal:${taskId}:`)).toHaveLength(1)
  } finally { release.resolve(); await close() }
})
it('retains the implementation lease while parked and runs checks once before review', async () => {
  const { lead, release, parent, coordinator, store, taskId, close } = await setup(0, false, true)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    expect(readFusionStatus(store, parent.id).task).toMatchObject({ attention: false, detail: 'Lead 正在等待 Sidekick 执行完毕。' })
    expect(store.listDocumentIds(`worker-goal:${taskId}:`)).toHaveLength(1)
    expect(coordinator.state(taskId).lease?.holder).toBe(coordinator.state(taskId).acceptedChild)
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(0)
    release.resolve()
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
  } finally { release.resolve(); await close() }
})

it('preserves the progress window across live wait slices but counts stale and failed waits', async () => {
  const { lead, parent, coordinator, taskId, close } = await setup(0)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 4000 })
    const binding = coordinator.bindings.read(parent.id)!.binding
    const state = coordinator.state(taskId)
    const observe = (messageId = state.acceptedMessageId, isError = false, name = 'fusion_wait') => {
      const text = JSON.stringify({ status: 'worker-running', delivery: 'wait-slice', childId: state.acceptedChild, messageId })
      return coordinator.workflow.observe({ name, arguments: { tool: 'fusion_wait' }, agent: parent } as never,
        { content: [{ type: 'text', text }], isError } as never, binding, 'lead', true)
    }
    expect([observe('stale'), observe('stale')]).toEqual([false, false])
    for (let i = 0; i < 10; i++) expect(observe(undefined, false, i % 2 ? 'agy_tool' : 'fusion_wait')).toBe(false)
    expect(observe('stale')).toBe(true)
    expect([observe(undefined, true), observe(undefined, true), observe(undefined, true)]).toEqual([false, false, true])
  } finally { await close() }
})

it('slices slow acceptance checks on a bridge route, parks until completion, and verifies cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fusion-check-slice-'))
  const workspace = join(root, 'project')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'calc.py'), 'def add(a, b):\n    return a - b\n')
  writeFileSync(join(workspace, 'test_calc.py'), 'import time, unittest\nfrom calc import add\nclass TestAdd(unittest.TestCase):\n    def test_add(self):\n        time.sleep(0.35)\n        self.assertEqual(add(2, 3), 5)\n')
  const ctx = new Context()
  const store = new SqliteFusionStore(join(root, 'fusion.sqlite'))
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' } })
  await mountWorkingDirectory(ctx, workspace)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(hostPlugin(JsonlSessionPersistence), { root: join(root, 'sessions') })
  await ctx.plugin(GoalService)
  await ctx.plugin(GoalDriver)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await mountNativeShell(ctx, { dshHome: join(root, 'home'), timeoutMs: 5000 })
  const lead = new MockAdapter([
    toolCallResponse('delegate', 'fusion_delegate', {
      goal: 'Fix addition', brief: 'Correct calc.py and preserve the tests.', constraints: [], requirements: ['addition'],
      allowedPaths: ['calc.py'], checks: [{ id: 'addition', description: 'Addition passes', kind: 'test', parser: 'unittest',
        command: py('python3 -B -m unittest -v test_calc'), definitionPaths: ['test_calc.py'] }],
    }),
    textResponse('Waiting for checks to finish.'),
    toolCallResponse('collect-checks', 'fusion_wait', {}),
    toolCallResponse('review', 'fusion_review_result', { decision: 'accept', reason: 'Addition test passed after check slice.',
      requirements: [{ index: 1, met: true, evidence: 'calc.py uses a + b and the native test passed.' }] }),
    textResponse('Completed.'),
  ], undefined, 8000)
  const worker = new MockAdapter([
    toolCallResponse('edit', shellTool, { description: 'Correct addition',
      command: shellCommand("printf 'def add(a, b):\\n    return a + b\\n' > calc.py", "[IO.File]::WriteAllText((Join-Path $PWD 'calc.py'), \"def add(a, b):`n    return a + b`n\")") }),
    toolCallResponse('done', 'fusion_submit_result', { status: 'completed', summary: 'Fixed addition.', unresolved: [] }),
  ], undefined, 8000)
  ctx.llm.registerAdapter(['antigravity'], lead)
  ctx.llm.registerAdapter(['worker-test'], worker)
  const parent = (await ctx.agents.create({ sessionId: SessionId('lead-slice'), meta: { cwd: workspace },
    agentOptions: { provider: 'antigravity', model: 'lead' } })).agent
  installModelSelection(parent.ctx, { current: { provider: 'antigravity', model: 'lead' }, assembled: undefined })
  const prompts = loadPromptBundle()
  const profile = completeProfile({ id: 'fusion-auto', version: 'check-slice', enabled: true, interactionMode: 'model-like',
    workflowPolicy: 'enforced-v3', lead: { provider: 'antigravity', model: 'lead' },
    worker: { provider: 'worker-test', model: 'worker' }, dataPolicyId: 'fixture-only' }, prompts)
  const coordinator = new FusionCoordinator(ctx, store, { profile: { profile, prompts }, leaseRoot: join(root, 'leases'),
    workerTools: [shellTool], authorizeRequest: () => {}, reserveRequest: () => {} })
  await coordinator.select(parent)
  ctx.on('session/event', (session, event) => {
    if (session === parent.session && String(event.type) === 'plugin:dsh-agent-studio-fusion/plan') {
      queueMicrotask(() => coordinator.implementationReviews.decide({ ...event.data, decision: 'approve' }))
    }
  })
  const taskId = coordinator.bindings.read(parent.id)!.binding.taskId
  const realSetTimeout = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn, ms, ...args) => {
    const duration = typeof ms === 'number' && ms > BRIDGE_CHECK_CAP_MS - 5000 && ms <= BRIDGE_CHECK_CAP_MS ? 20 : ms
    return realSetTimeout(fn as (...args: unknown[]) => void, duration as number, ...args)
  }) as typeof setTimeout)
  try {
    parent.followup(user('Fix addition.'))
    await parent.whenIdle()
    const steps = parent.session.snapshotEvents().filter(e => e.type === 'tool/result' || e.type === 'turn/end')
      .map(e => JSON.stringify(e.data).slice(0, 600))
    expect(coordinator.state(taskId), steps.join('\n')).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(lead.requests.some(r => JSON.stringify(r.messages).includes('checks-running'))).toBe(true)
    expect(lead.requests.some(r => JSON.stringify(r.messages).includes('Acceptance checks have finished'))).toBe(true)
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
  } finally {
    await coordinator.close(); await ctx.fiber.dispose(); store.close(); rmSync(root, { recursive: true, force: true })
  }
})

it('clears a stale sticky bridge timeout when fusion_rework succeeds so Lead parks for Sidekick instead of pausing', async () => {
  const { lead, release, parent, coordinator, store, taskId, close } = await setup(0, false, true)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    const binding = coordinator.bindings.read(parent.id)!.binding
    // Simulate a prior bridged wait timeout recorded for this same work order (session-2aa5cf77).
    const orderId = coordinator.state(taskId).currentWorkOrder!.id
    coordinator.workflow.blockBridge(binding, 'timed-out', orderId, 1)
    expect(coordinator.workflow.bridgeState(binding)).toMatchObject({ failure: 'timed-out', workOrderId: orderId })
    // Releasing the Worker lets the parked Lead collect via fusion_wait, which clears the stale bridge block.
    release.resolve()
    await parent.whenIdle()
    expect(coordinator.workflow.bridgeState(binding)).toBeUndefined()
    expect(coordinator.modelControl.waiting(binding, 'lead')).toBeUndefined()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally { release.resolve(); await close() }
})

it('preserves a follow-up user message and re-announces when a paused task rejects the turn', async () => {
  const { lead, release, parent, coordinator, store, taskId, close } = await setup(0, false, true)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    await coordinator.pause(parent)
    expect(coordinator.state(taskId).control.mode).toBe('paused')
    const beforeCalls = lead.requests.length
    parent.followup(user('提交并推送代码'))
    await parent.whenIdle()
    expect(lead.requests).toHaveLength(beforeCalls)
    const userMessages = parent.session.snapshotEvents().filter(e => e.type === 'user/message')
    expect(userMessages.some(e => JSON.stringify(e.data.content).includes('提交并推送代码'))).toBe(true)
    expect(userMessages.some(e => e.data.source?.kind === 'plugin:dsh-agent-studio-fusion'
      && JSON.stringify(e.data.content).includes('Fusion 没有把这一轮发给模型'))).toBe(true)
  } finally { release.resolve(); await close() }
})

it.each([{ kind: 'blocked', parked: true }, { kind: 'proposal', parked: true }, { kind: 'blocked', parked: false }] as const)(
  'resumes the same implementation after $kind consultation (parked: $parked)', async ({ kind, parked }) => {
  const { lead, worker, parent, release, coordinator, taskId, close } = await setup(0, false, true, 'normal', kind, parked)
  try {
    await vi.waitFor(() => expect(parked ? lead.requests : worker.requests).toHaveLength(parked ? 2 : 1), { timeout: 5000 })
    release.resolve()
    await vi.waitFor(() => expect(coordinator.collaboration.history(taskId).map(e => e.kind)).toEqual([kind, 'answer']), { timeout: 5000 })
    await parent.whenIdle()
    expect(lead.requests.some(r => JSON.stringify(r.messages).includes('Should addition preserve the signature?'))).toBe(true)
    expect(worker.requests.some(r => JSON.stringify(r.messages).includes('Use arithmetic addition'))).toBe(true)
    expect(parent.session.snapshotEvents().filter(e => e.type === 'tool/call' && e.data.name === 'fusion_delegate')).toHaveLength(1)
    const trace = parent.session.snapshotEvents().filter(e => e.type === 'tool/result' || e.type === 'tool/call').map(e => JSON.stringify(e.data).slice(0, 350))
    expect(coordinator.state(taskId), trace.join('\n')).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally { release.resolve(); await close() }
})

it('forces a checkpoint for a silent worker before permitting its next generation', async () => {
  const { lead, worker, parent, release, coordinator, taskId, close } = await setup(0, false, true, 'normal', undefined, true, true)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    release.resolve()
    await vi.waitFor(() => expect(coordinator.collaboration.history(taskId).map(e => e.kind)).toEqual(['checkpoint.due', 'reviewed']), { timeout: 5000 })
    await parent.whenIdle()
    expect(lead.requests.some(r => JSON.stringify(r.messages).includes('+    return a + b'))).toBe(true)
    expect(worker.requests).toHaveLength(2)
    expect(JSON.stringify(worker.requests[1].messages)).toContain('calc.py now adds both operands.')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally { release.resolve(); await close() }
})

it('requires a new evidence-bound review after a redirect before accepting completion', async () => {
  const { lead, worker, parent, release, coordinator, taskId, close } = await setup(0, false, true, 'normal', undefined, true, 'redirect')
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    release.resolve()
    await vi.waitFor(() => expect(coordinator.collaboration.history(taskId).map(e => e.kind)).toEqual([
      'checkpoint.due', 'reviewed', 'checkpoint.due', 'reviewed',
    ]), { timeout: 6000 })
    await parent.whenIdle()
    expect(JSON.stringify(worker.requests[1].messages)).toContain('Replace multiplication with addition.')
    const correction = coordinator.collaboration.history(taskId)[2]
    expect(correction.kind === 'checkpoint.due' && correction.packet.evidence?.patch).toContain('-def add(a, b): return a * b')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally { release.resolve(); await close() }
})

it.each(['pause', 'escalate'] as const)('persists checkpoint %s without running another Worker step or acceptance', async verdict => {
  const { lead, worker, parent, release, coordinator, taskId, store, close } = await setup(0, false, true, 'normal', undefined, true, verdict)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    release.resolve()
    await parent.whenIdle()
    expect(worker.requests).toHaveLength(1)
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ background: false, reviewHold: { verdict, seq: 1 } })
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toEqual([])
    expect(coordinator.state(taskId).lease).toBeFalsy()
    expect(lead.requests.some(r => JSON.stringify(r.messages).includes(`checkpoint-${verdict}`))).toBe(true)
  } finally { release.resolve(); await close() }
})

it('lets both Lead and Worker invoke independent read-only helper batches through Fusion tools', async () => {
  const { lead, worker, parent, release, coordinator, taskId, store, close } = await setup(0, false, true, 'normal', undefined, false, false, true)
  try {
    release.resolve()
    await parent.whenIdle()
    const records = store.listDocumentIds(`team:${taskId}:`).map(key => store.readDocument(key)!.value as { role: string; status: string })
    const results = [...lead.requests, ...worker.requests].flatMap(r => r.messages).filter(m => m.role === 'tool' && JSON.stringify(m).includes('-team')).map(m => JSON.stringify(m).slice(0, 500))
    expect(records.map(row => row.role).sort(), results.join('\n')).toEqual(['lead', 'lead', 'worker', 'worker'])
    expect(records.every(row => row.status === 'completed')).toBe(true)
    const usage = readFusionStatus(store, parent.id).task!.usage
    const helpers = Object.values(usage.helpers ?? {})
    expect(helpers.map(entry => entry.calls)).toEqual([1, 1, 1, 1])
    expect(usage.calls).toBe(usage.byRole.lead.calls + usage.byRole.worker.calls + 4)
    expect(store.statusSnapshot(index => index.workerConversations(taskId))).toBe(worker.requests.length)
    for (const adapter of [lead, worker]) expect(adapter.requests.some(r => JSON.stringify(r.messages).includes('Scoped analysis result.'))).toBe(true)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally { release.resolve(); await close() }
})

it('confines each Worker helper to its own files even when the parent can write both', async () => {
  const { workspace, worker, parent, release, coordinator, taskId, close } = await setup(0, false, true, 'normal', undefined, false, false, 'writes')
  try {
    release.resolve()
    await parent.whenIdle()
    const tools = worker.requests.flatMap(r => r.messages).filter(m => m.role === 'tool').map(m => JSON.stringify(m).slice(0, 600))
    expect(readdirSync(join(workspace, 'module')).sort(), tools.join('\n')).toEqual(['one', 'two'])
    for (const name of ['one', 'two']) expect(readFileSync(join(workspace, 'module', name), 'utf8')).toBe(`result-${name}`)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally { release.resolve(); await close() }
})

it('merges manual reviews and rejects stale work order or brief controls', async () => {
  const { lead, parent, release, coordinator, taskId, store, close } = await setup(0, false, true, 'normal', undefined, true, 'manual')
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    const current = readFusionStatus(store, parent.id).task!.supervision!
    expect(current.queued).toBe(false)
    expect(coordinator.requestCheckpoint(parent.id, 'wrong', current.orderId, current.briefRevision)).toBe('expired')
    expect(coordinator.requestCheckpoint(parent.id, taskId, current.orderId, current.briefRevision + 1)).toBe('expired')
    const ask = () => coordinator.requestCheckpoint(parent.id, taskId, current.orderId, current.briefRevision)
    expect(ask()).toBe('queued')
    expect(ask()).toBe('merged')
    expect(readFusionStatus(store, parent.id).task!.supervision?.queued).toBe(true)
    release.resolve()
    await parent.whenIdle()
    expect(coordinator.collaboration.history(taskId).map(e => e.kind)).toEqual(['checkpoint.due', 'reviewed'])
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
    expect(ask()).toBe('expired')
  } finally { release.resolve(); await close() }
})

it('routes directed feedback through the waiting Lead without adding a user authorization', async () => {
  const { parent, lead, worker, coordinator, taskId, store, release, close } = await setup(0, false, true, 'normal', 'note')
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    const scope = readFusionStatus(store, parent.id).task!.supervision!
    const send = (target: string) => coordinator.directNote(parent.id, taskId, scope.orderId, scope.briefRevision, target, 'Preserve the function signature.', 'note-0001')
    expect(send('foreign-helper')).toBe('expired')
    expect(send('worker')).toBe('queued')
    expect(send('worker')).toBe('queued')
    await vi.waitFor(() => expect(coordinator.collaboration.history(taskId).map(e => e.kind)).toEqual(['user.note', 'answer']), { timeout: 5000 })
    release.resolve()
    await parent.whenIdle()
    expect(lead.requests.some(r => JSON.stringify(r.messages).includes('Preserve the function signature.'))).toBe(true)
    expect(worker.requests.some(r => JSON.stringify(r.messages).includes('Use arithmetic addition'))).toBe(true)
    expect(parent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source?.kind === 'user')).toHaveLength(1)
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
  } finally { release.resolve(); await close() }
})

it('runs independent Lead analysis before the paired Worker finishes and preserves its lease', async () => {
  const { lead, worker, parent, release, coordinator, store, taskId, close } = await setup(0, false, true, 'normal', undefined, false, false, 'parallel')
  try {
    await vi.waitFor(() => expect(lead.requests.some(r => JSON.stringify(r.messages).includes('Scoped analysis result.'))).toBe(true), { timeout: 5000 })
    expect(worker.requests).toHaveLength(1)
    const state = coordinator.state(taskId)
    expect(state.phase).toBe('WORKER_RUNNING')
    expect(state.lease?.holder).toBe(state.acceptedChild)
    expect(store.listDocumentIds(`team:${taskId}:`)).toHaveLength(2)
    release.resolve()
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds(`team:${taskId}:`)).toHaveLength(4)
  } finally { release.resolve(); await close() }
})

it('allows parallel read-only helper searches during exploration but never grants a write lease', async () => {
  const { workspace, parent, worker, release, coordinator, store, taskId, close } = await setup(0, false, false, 'normal', undefined, false, false, 'parallel')
  try {
    release.resolve()
    await parent.whenIdle()
    const tools = worker.requests.flatMap(r => r.messages).filter(m => m.role === 'tool').map(m => JSON.stringify(m))
    expect(tools.join(' ')).toContain('Parallel writes require')
    expect(tools.join(' ')).toContain('Scoped analysis result.')
    const records = store.listDocumentIds(`team:${taskId}:`).map(key => store.readDocument(key)!.value as { role: string; writes: string[] })
    expect(records.filter(r => r.role === 'worker')).toHaveLength(2)
    expect(records.every(r => r.writes.length === 0)).toBe(true)
    expect(coordinator.state(taskId).lease).toBeFalsy()
    expect(coordinator.state(taskId).exploration?.status).toBe('completed')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  } finally { release.resolve(); await close() }
})

it('keeps a mandatory checkpoint pending across a wait slice without a duplicate model call or report', async () => {
  const { lead, worker, parent, release, coordinator, taskId, close } = await setup(0, false, true, 'normal', undefined, true, true)
  try {
    await vi.waitFor(() => expect(lead.requests).toHaveLength(2), { timeout: 5000 })
    const wait = vi.spyOn(coordinator.collaboration, 'awaitAnswer').mockResolvedValueOnce(undefined)
    release.resolve()
    await parent.whenIdle()
    expect(wait).toHaveBeenCalledTimes(2)
    expect(coordinator.collaboration.history(taskId).map(e => e.kind)).toEqual(['checkpoint.due', 'reviewed'])
    expect(worker.requests).toHaveLength(2)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally { release.resolve(); await close() }
})
