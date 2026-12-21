import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

async function setup(slices: number, steer = false, implement = false, review: 'normal' | 'slow' | 'pending' = 'normal') {
  const root = mkdtempSync(join(tmpdir(), 'fusion-wait-'))
  const workspace = join(root, 'project')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'calc.py'), 'def add(a, b):\n    return a - b\n')
  if (implement) writeFileSync(join(workspace, 'test_calc.py'), 'import unittest\nfrom calc import add\nclass TestAdd(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n')
  const ctx = new Context()
  const store = new SqliteFusionStore(join(root, 'fusion.sqlite'))
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' } })
  await mountWorkingDirectory(ctx, workspace)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(hostPlugin(JsonlSessionPersistence), { root: join(root, 'sessions') })
  if (implement) { await ctx.plugin(GoalService); await ctx.plugin(GoalDriver) }
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await mountNativeShell(ctx, { dshHome: join(root, 'home'), timeoutMs: 5000 })
  const collect = toolCallResponse('collect', 'fusion_wait', {})
  const lead = new MockAdapter([
    implement ? toolCallResponse('delegate', 'fusion_delegate', {
      goal: 'Fix addition', brief: 'Correct calc.py and preserve the tests.', constraints: [], requirements: ['addition'],
      allowedPaths: ['calc.py'], checks: [{ id: 'addition', description: 'Addition passes', kind: 'test', parser: 'unittest',
        command: py('python3 -B -m unittest -v test_calc'), definitionPaths: ['test_calc.py'] }],
    }) : toolCallResponse('explore', 'fusion_explore', { goal: 'Locate addition', brief: 'Find the arithmetic bug.', constraints: [] }),
    ...Array.from({ length: slices }, (_, i) => toolCallResponse(`slice-${i}`, 'fusion_wait', {})),
    textResponse('Waiting for findings.'), ...(steer ? [textResponse('Still waiting.')] : []), collect,
    ...(implement ? [toolCallResponse('review', 'fusion_review_result', { decision: 'accept', reason: 'Addition test passed.',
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
          if (this.requests.length === 1) yield* toolCallResponse('edit', shellTool, { description: 'Correct addition',
            command: shellCommand("printf 'def add(a, b):\\n    return a + b\\n' > calc.py", "[IO.File]::WriteAllText((Join-Path $PWD 'calc.py'), \"def add(a, b):`n    return a + b`n\")") })
          else yield* toolCallResponse('done', 'fusion_submit_result', { status: 'completed', summary: 'Fixed addition.', unresolved: [] })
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
  const prompts = loadPromptBundle()
  const profile = completeProfile({ id: 'fusion-auto', version: 'wait-test', enabled: true, interactionMode: 'model-like',
    workflowPolicy: 'enforced-v3', lead: { provider: 'antigravity', model: 'lead' },
    worker: { provider: 'worker-test', model: 'worker' }, dataPolicyId: 'fixture-only' }, prompts)
  const coordinator = new FusionCoordinator(ctx, store, { profile: { profile, prompts }, leaseRoot: join(root, 'leases'),
    workerTools: [shellTool], authorizeRequest: () => {}, reserveRequest: () => {} })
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
    const duration = review !== 'slow' && typeof ms === 'number' && ms > cap - 5000 && ms <= cap ? 10 : ms
    return timeout(fn as (...args: unknown[]) => void, duration as number, ...args)
  }) as typeof setTimeout)

  parent.followup(user(implement ? 'Fix addition.' : 'Locate addition.'))
  return { release, lead, worker, parent, coordinator, store, taskId, async close() {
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

it('expires a pending bridged implementation review without dispatching a Worker', async () => {
  const { parent, coordinator, store, taskId, close } = await setup(0, false, true, 'pending')
  const reviewId = () => (store.readDocument(`implementation-revision:${taskId}`)?.value as { id?: string } | undefined)?.id
  try {
    await vi.waitFor(() => expect(reviewId()).toBeTruthy(), { timeout: 5000 })
    await vi.waitFor(() => expect(coordinator.implementationReviews.status(parent.id, taskId, reviewId()!).status).toBe('expired'), { timeout: 5000 })
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    expect(store.listDocumentIds(`worker-goal:${taskId}:`)).toHaveLength(0)
  } finally { await close() }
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
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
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
