import { expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { defineTool } from '@deepseek-ai/dsh-tools'
import PlanMode from '@deepseek-ai/dsh-plan-mode'
import Questions, { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { MockAdapter, textResponse, toolCallResponse } from '@fusion-host-test/mock-adapter'
import { TestSessionQuery } from '@fusion-host-test/session-query'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { hostPlugin, mountWorkingDirectory } from './host-plugin.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { FusionCoordinator } from '../src/host/coordinator.js'
import { humanActivity, progressOnly, readPlanState, resolveApprovedPlanForDelegation, consumeApprovedPlan, settlePlanSubmission } from '../src/host/native-plan.js'
import { OperationId, WorkOrderId } from '../src/contracts.js'
import GoalService, { type GoalView } from '@deepseek-ai/dsh-goal'
import * as GoalDriver from '@deepseek-ai/dsh-goal-round-driver'
import * as GoalTools from '@deepseek-ai/dsh-tool-goal'
import { NativeWorkerTransport } from '../src/host/native-worker.js'
import { completeProfile } from '../src/profile/resolve.js'
import { loadPromptBundle } from '../src/prompts.js'

const policy = 'PLAN_PROBE_READ_ONLY'
const review = (version: number) => toolCallResponse(`review-${version}`, 'exit_plan_mode', { plan: `# Plan v${version}\n\nReview synthetic project.` })
class Adapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 128_000 }, defaultMaxTokens: 8000 }
  }
}

type ReviewAnswer = 'feedback' | 'approve' | 'dismiss'

interface ProbeEnv { ctx: Context; store: SqliteFusionStore; taskId: string | undefined; agent: Agent }

/** Phase 0 characterization. No real model, shell, user profile, files or UI channel. */
async function run(fusion: boolean, script: ConstructorParameters<typeof MockAdapter>[0], answers: readonly ReviewAnswer[] = ['feedback', 'approve'], startInPlan = true,
  options: {
    implementation?: (text: string) => string
    duringReview?: (agent: Agent, env: ProbeEnv) => void
    betweenTurns?: (ctx: Context, agent: Agent) => void
    probe?: (env: ProbeEnv) => void
    prompt?: string
    goals?: boolean
    transfer?: (env: ProbeEnv & { artifactText: string; adapter: MockAdapter }) => Promise<void>
  } = {}) {
  const tmp = realpathSync(tmpdir()), root = mkdtempSync(join(tmp, 'plan-probe-'))
  const workspace = join(root, 'project')
  mkdirSync(workspace)
  const ctx = new Context(), store = new SqliteFusionStore(join(root, 'ledger.sqlite'))
  let coordinator: FusionCoordinator | undefined, agent: Agent, taskId: string | undefined
  let steered = false
  try {
    await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' } })
    await mountWorkingDirectory(ctx, workspace)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(hostPlugin(Jsonl), { root: join(root, 'sessions') })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(TestSessionQuery)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(Spawn, { providerName: 'spawn' })
    await ctx.plugin(PlanMode, { section: policy })
    await ctx.plugin(Questions)
    if (options.goals) {
      await ctx.plugin(GoalService)
      await ctx.plugin(GoalDriver)
      await ctx.plugin(GoalTools)
    }
    const reviews: string[] = []
    ctx.on('user-questions/request', async request => {
      const q = request.questions[0]!
      if (q.intent?.kind !== 'plan-review') throw new Error('Expected plan review')
      reviews.push(q.detail ?? '')
      const answer = answers[reviews.length - 1] ?? 'approve'
      if (answer === 'dismiss') throw new UserQuestionError('dismiss', 'ASK_CANCELLED')
      if (answer === 'approve' && options.duringReview && !steered) { steered = true; options.duringReview(agent, { ctx, store, taskId, agent }) }
      return { answers: [answer === 'feedback'
        ? { id: q.id, selected: [], custom: 'ADD_STAGE_TWO' }
        : { id: q.id, selected: [q.intent.approve] }] }
    })
    let writes = 0
    ctx.tools.register(defineTool({ name: 'write', description: 'In-memory permission marker', parameters: {},
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'marked' }] },
      execute: async () => { writes++; return 'marked' } }))
    const adapter = new Adapter(script)
    ctx.llm.registerAdapter(['fixture'], adapter)
    const current = { provider: 'fixture', model: 'lead' }
    agent = (await ctx.agents.create({ sessionId: SessionId('plan-lead'), meta: { cwd: workspace }, agentOptions: current })).agent
    installModelSelection(agent.ctx, { current, assembled: undefined })
    if (fusion) {
      const prompts = loadPromptBundle()
      const profile = completeProfile({ id: 'fusion-auto', version: 'probe', enabled: true, interactionMode: 'model-like', workflowPolicy: 'enforced-v3',
        lead: current, worker: { provider: 'fixture', model: 'worker' }, dataPolicyId: 'fixture-only' }, prompts)
      coordinator = new FusionCoordinator(ctx, store, { profile: { profile, prompts }, leaseRoot: join(root, 'leases'), workerTools: ['write'],
        authorizeRequest: () => {}, reserveRequest: () => {} })
      if (options.implementation) ctx.on('session/event', (_, event) => {
        if (String(event.type) !== 'plugin:dsh-agent-studio-fusion/plan') return
        const data = event.data as unknown as { text: string }
        queueMicrotask(() => coordinator!.implementationReviews.decide({ ...data, decision: options.implementation!(data.text) }))
      })
      await coordinator.select(agent)
      taskId = coordinator.bindings.read(agent.id)?.binding.taskId
    }
    if (startInPlan) ctx.planMode.set(agent, true)
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: options.prompt ?? 'Plan the synthetic project only.' }] }))
    await agent.whenIdle()
    if (options.betweenTurns) {
      options.betweenTurns(ctx, agent)
      await agent.whenIdle()
    }
    if (options.transfer && taskId) {
      const state = readPlanState(store, taskId)
      const artifactText = state?.approved ? Buffer.from(store.readArtifact(taskId, state.approved.planArtifactId)).toString('utf8') : ''
      await options.transfer({ ctx, store, taskId, agent, artifactText, adapter })
    }
    if (options.probe) options.probe({ ctx, store, taskId, agent })
    const results = agent.session.snapshotEvents().flatMap(e => e.type === 'tool/result' ? [e.data.message] : [])
    const tools = adapter.requests.map(r => r.tools?.map(t => t.name) ?? [])
    const guidance = adapter.requests.map(r => JSON.stringify(r.messages).includes(policy))
    return { reviews, writes, tools, guidance, active: ctx.planMode.get(agent).active, results,
      models: adapter.requests.map(r => r.model), requests: adapter.requests, firstFeedback: JSON.stringify(adapter.requests[1]?.messages),
      state: coordinator && taskId ? coordinator.state(taskId) : undefined,
      events: taskId ? store.events(taskId) : [],
      plan: taskId ? readPlanState(store, taskId) : undefined }
  } finally {
    await coordinator?.close()
    await ctx.fiber.dispose()
    store.close()
    if (dirname(root) === tmp && basename(root).startsWith('plan-probe-') && realpathSync(root) === root) rmSync(root, { recursive: true })
  }
}

it('native Plan: custom feedback reaches model; approval exits at the next pre-step', async () => {
  const p = await run(false, [review(1), review(2), textResponse('done')])
  expect(p.reviews).toEqual(['# Plan v1\n\nReview synthetic project.', '# Plan v2\n\nReview synthetic project.'])
  expect(p.results.map(r => r.isError)).toEqual([true, false])
  expect(JSON.stringify(p.results[0])).toContain('ADD_STAGE_TWO')
  expect(p.firstFeedback).toContain('ADD_STAGE_TWO')
  expect(p.guidance).toEqual([true, true, false])
  expect(p.active).toBe(false)
})

it('native Plan: dismissal stays active without another model request', async () => {
  const p = await run(false, [review(1), textResponse('unexpected')], ['dismiss'])
  expect(p.reviews).toHaveLength(1)
  expect(p.tools).toHaveLength(1)
  expect(p.active).toBe(true)
})

it('native Plan alone is guidance, not a hard permission guard', async () => {
  const p = await run(false, [toolCallResponse('write-attempt', 'write', {}), textResponse('done')])
  expect(p.tools[0]).toContain('write')
  expect(p.writes).toBe(1)
  expect(p.active).toBe(true)
})

it('Fusion v3: the Lead enters native Plan from a normal conversation without a slash command', async () => {
  const p = await run(true, [toolCallResponse('enter', 'fusion_plan', {}), review(1), review(2), textResponse('done')], ['feedback', 'approve'], false)
  expect(p.tools[0]).toContain('fusion_plan')
  expect(p.guidance).toEqual([false, true, true, false])
  expect(p.reviews).toHaveLength(2)
  expect(p.active).toBe(false)
})

it('Fusion v3: native approval alone cannot dispatch when the implementation card is cancelled', async () => {
  let artifactText = ''
  const p = await run(true, [
    review(1), review(2), review(3), review(4),
    toolCallResponse('delegate', 'fusion_delegate', {
      goal: 'Update synthetic project', brief: 'Update the synthetic project and submit the candidate.',
      constraints: ['Only the synthetic project'], requirements: ['synthetic project'], allowedPaths: ['example.txt'], checks: [],
    }),
    textResponse('done'),
  ], ['feedback', 'feedback', 'feedback', 'approve'], true, {
    prompt: 'Implement the synthetic project.',
    implementation: text => { expect(text).toContain('# Plan v4'); return 'cancel' },
    probe: ({ store, taskId }) => {
      const state = taskId ? readPlanState(store, taskId) : undefined
      artifactText = state?.approved ? Buffer.from(store.readArtifact(taskId!, state.approved.planArtifactId)).toString('utf8') : ''
    },
  })
  expect(p.reviews).toHaveLength(4)
  expect(p.guidance.slice(0, 4)).toEqual([true, true, true, true])
  expect(p.guidance.slice(4)).toEqual(p.guidance.slice(4).map(() => false))
  expect(p.active).toBe(false)
  expect(p.plan?.approved).toMatchObject({ revision: 4, digest: expect.any(String), callId: 'review-4' })
  expect(p.plan?.approved?.consumedByOperationId).toBeUndefined()
  expect(p.plan?.pending).toBeUndefined()
  expect(artifactText).toBe('# Plan v4\n\nReview synthetic project.')
  expect(p.models.filter(model => model === 'worker')).toHaveLength(0)
  expect(p.writes).toBe(0)
  // A structured decision, not a provider-like tool failure.
  const decision = JSON.parse(p.results.at(-1)!.content.filter(block => block.type === 'text').map(block => block.text).join('')) as { status: string; reasonCode: string }
  expect(decision).toMatchObject({ status: 'cancelled', workerStarted: false })
})

it('Fusion v3: approval survives turn/end without auto-completing the task', async () => {
  const p = await run(true, [review(1), textResponse('done')], ['approve'])
  expect(p.active).toBe(false)
  expect(p.plan?.approved?.callId).toBe('review-1')
  expect(p.plan?.pending).toBeUndefined()
  expect(p.plan?.approved?.consumedByOperationId).toBeUndefined()
  expect(p.state?.phase).not.toBe('COMPLETED')
})

it('Fusion v3: a manual /plan off without approval blocks direct work and delegation', async () => {
  const p = await run(true, [
    toolCallResponse('enter', 'fusion_plan', {}),
    textResponse('Planning entered.'),
    toolCallResponse('direct-write', 'write', {}),
    toolCallResponse('delegate', 'fusion_delegate', {
      goal: 'Update synthetic project', brief: 'Update the synthetic project and submit the candidate.',
      constraints: ['Only the synthetic project'], requirements: ['synthetic project'], allowedPaths: ['example.txt'], checks: [],
    }),
    toolCallResponse('explore', 'fusion_explore', {
      goal: 'Explore synthetic project', brief: 'Read the synthetic project.', constraints: [],
    }),
    textResponse('done'),
  ], ['approve'], false, {
    prompt: 'Implement the synthetic project.',
    betweenTurns: (ctx, agent) => {
      ctx.planMode.set(agent, false)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Implement the synthetic project.' }] }))
    },
  })
  expect(p.active).toBe(false)
  expect(p.plan?.approved).toBeUndefined()
  expect(p.plan?.entered).toBe(true)
  expect(p.writes).toBe(0)
  expect(p.models.filter(model => model === 'worker')).toHaveLength(0)
  expect(p.results.filter(result => result.isError).length).toBeGreaterThanOrEqual(3)
})

it('Fusion v3: dismissal stays active and records a dismissed submission', async () => {
  const p = await run(true, [review(1), textResponse('unexpected')], ['dismiss'])
  expect(p.reviews).toHaveLength(1)
  expect(p.tools).toHaveLength(1)
  expect(p.active).toBe(true)
  expect(p.plan?.lastSubmitted).toMatchObject({ revision: 1, callId: 'review-1', outcome: 'dismissed' })
  expect(p.plan?.approved).toBeUndefined()
})

it('Fusion v3: a new human message during plan review invalidates the pending approval', async () => {
  const p = await run(true, [review(1), textResponse('done')], ['approve'], true, {
    duringReview: agent => { agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Also add caching.' }] })) },
  })
  expect(p.plan?.approved).toBeUndefined()
  expect(p.plan?.lastSubmitted).toMatchObject({ revision: 1, callId: 'review-1', outcome: 'stale' })
})

it('Fusion v3: pending human steering invalidates a plan approval', async () => {
  const p = await run(true, [review(1), textResponse('done')], ['approve'], true, {
    duringReview: agent => { agent.inbox.append('next-step', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Also add caching.' }] })) },
  })
  expect(p.plan?.approved).toBeUndefined()
  expect(p.plan?.lastSubmitted).toMatchObject({ revision: 1, callId: 'review-1', outcome: 'stale' })
})

it('Fusion v3: a new human message after approval invalidates it before dispatch', async () => {
  const p = await run(true, [review(1), textResponse('done')], ['approve'], true, {
    betweenTurns: (_ctx, agent) => { agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Also add caching.' }] })) },
  })
  expect(p.plan?.approved).toBeUndefined()
  expect(p.plan?.lastSubmitted).toMatchObject({ revision: 1, callId: 'review-1', outcome: 'stale' })
})

it('Fusion v3: stale and duplicate exit_plan_mode results leave the approved receipt unchanged', async () => {
  let before: ReturnType<typeof readPlanState>
  let afterStale: ReturnType<typeof readPlanState>
  let afterDuplicate: ReturnType<typeof readPlanState>
  const p = await run(true, [review(1), textResponse('done')], ['approve'], true, {
    probe: ({ store, taskId, agent }) => {
      const state = taskId ? readPlanState(store, taskId) : undefined
      before = state
      const approved = state?.approved
      if (!taskId || !approved) return
      const fake = { agent, name: 'exit_plan_mode', callId: 'review-1', arguments: { plan: '# Plan v1\n\nReview synthetic project.' } } as never
      const failure = { isError: true, error: { message: 'feedback', violations: ['feedback'] }, content: [] } as never
      // Duplicate result for the already-approved call id must not rewrite the receipt.
      settlePlanSubmission(store, taskId, fake, failure, agent)
      afterDuplicate = readPlanState(store, taskId)
      // Stale result for an unbound call id must not approve anything.
      const stale = { agent, name: 'exit_plan_mode', callId: 'review-old', arguments: { plan: '# Plan v1\n\nReview synthetic project.' } } as never
      settlePlanSubmission(store, taskId, stale, { isError: false, value: { approved: true }, content: [] } as never, agent)
      afterStale = readPlanState(store, taskId)
    },
  })
  expect(p.plan?.approved?.callId).toBe('review-1')
  expect(before?.approved?.digest).toBe(afterDuplicate?.approved?.digest)
  expect(before?.approved?.revision).toBe(afterDuplicate?.approved?.revision)
  expect(afterStale?.approved?.callId).toBe('review-1')
  expect(afterStale?.pending).toBeUndefined()
})

it('Fusion v3: feedback revises the plan before approval restores delegation', async () => {
  const p = await run(true, [review(1), review(2), textResponse('done')])
  expect(p.guidance).toEqual([true, true, false])
  for (const tools of p.tools.slice(0, 2)) {
    expect(tools).toContain('exit_plan_mode')
    expect(tools).not.toContain('fusion_delegate')
    expect(tools).not.toContain('write')
  }
  expect(p.reviews).toHaveLength(2)
  expect(p.firstFeedback).toContain('ADD_STAGE_TWO')
  expect(p.tools[2]).toContain('fusion_delegate')
  expect(p.active).toBe(false)
  expect(p.plan?.lastSubmitted).toMatchObject({ revision: 2, callId: 'review-2', outcome: 'approved' })
})

it('Fusion v3: native planning refuses even a direct implementation call before approval', async () => {
  const p = await run(true, [toolCallResponse('delegate', 'fusion_delegate', {
    goal: 'Update synthetic project', brief: 'Update the synthetic project and submit the candidate.',
    constraints: ['Only the synthetic project'], requirements: ['synthetic project'],
    allowedPaths: ['example.txt'], checks: [],
  }), toolCallResponse('submit', 'fusion_submit_result', { status: 'blocked', summary: 'No changes attempted.', unresolved: ['Dry run'] }),
  textResponse('done')])
  expect(p.reviews).toEqual([])
  expect(p.active).toBe(true)
  expect(p.models, JSON.stringify(p.results)).not.toContain('worker')
  expect(p.results[0]?.isError).toBe(true)
  expect(p.writes).toBe(0)
})

it('Fusion v3: only exact text questions count as progress-only; an attachment never does', () => {
  expect(progressOnly({ content: [{ type: 'text', text: '进度如何？' }] })).toBe(true)
  expect(progressOnly({ content: [{ type: 'text', text: 'status?' }] })).toBe(true)
  expect(progressOnly({ content: [{ type: 'text', text: '进度如何？' }, { type: 'image' }] } as never)).toBe(false)
  expect(progressOnly({ content: [{ type: 'text', text: 'Also add caching.' }] })).toBe(false)
})

it('Fusion v3: a progress-only human message keeps the approval; a scope change invalidates it', async () => {
  const progress = await run(true, [review(1), textResponse('done')], ['approve'], true, {
    duringReview: agent => { agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '进度如何？' }] })) },
  })
  expect(progress.plan?.approved).toMatchObject({ revision: 1, callId: 'review-1' })
  expect(progress.plan?.approved?.consumedByOperationId).toBeUndefined()
  const changed = await run(true, [review(1), textResponse('done')], ['approve'], true, {
    duringReview: agent => { agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Also add caching.' }] })) },
  })
  expect(changed.plan?.approved).toBeUndefined()
  expect(changed.plan?.lastSubmitted).toMatchObject({ revision: 1, outcome: 'stale' })
})

it('Fusion v3: a persisted approval transfers once into a host-created child goal that completes the review round', async () => {
  const childId = SessionId('plan-goal-worker')
  const changes: GoalView[] = []
  const disarmCandidate: { run?: () => GoalView | undefined } = {}
  let disarmed: GoalView | undefined
  const p = await run(true, [
    review(1), review(2), review(3), review(4),
    textResponse('done'),
    textResponse('initial handoff'),
    () => { disarmed = disarmCandidate.run?.(); return textResponse('candidate: 2') },
    textResponse('Review recorded.'),
  ], ['feedback', 'feedback', 'feedback', 'approve'], true, {
    goals: true,
    prompt: 'Implement the synthetic project.',
    transfer: async ({ ctx, store, taskId, agent: lead, artifactText, adapter }) => {
      const receipt = readPlanState(store, taskId!)!.approved!
      expect(receipt).toMatchObject({ revision: 4, callId: 'review-4' })
      // Test-only receipt transfer: the consumed receipt is the exact persisted
      // approval and its verbatim artifact, never re-derived from the model.
      expect(() => consumeApprovedPlan(store, taskId!, receipt.callId, OperationId('plan-op'), WorkOrderId('plan-order'),
        humanActivity(lead), receipt.revision, 'not-the-approved-digest')).toThrow(/missing or changed/)
      const bound = consumeApprovedPlan(store, taskId!, receipt.callId, OperationId('plan-op'), WorkOrderId('plan-order'),
        humanActivity(lead), receipt.revision, receipt.digest)
      expect(bound).toMatchObject({ revision: 4, digest: receipt.digest, approvalCallId: 'review-4' })
      expect(artifactText).toBe('# Plan v4\n\nReview synthetic project.')
      expect(readPlanState(store, taskId!)?.approved?.consumedByOperationId).toBe('plan-op')
      // A second dispatch of the same receipt is refused.
      expect(() => consumeApprovedPlan(store, taskId!, receipt.callId, OperationId('plan-op-2'), WorkOrderId('plan-order-2'),
        humanActivity(lead), receipt.revision, receipt.digest)).toThrow(/already dispatched/)
      expect(() => resolveApprovedPlanForDelegation(store, taskId!, humanActivity(lead))).toThrow(/already dispatched/)
      // The approved artifact becomes the objective of the correct child, bound in
      // its first pre-step — before that child's first model request.
      let boundGoal = false
      const workerRequestsAtBind: number[] = []
      ctx.on('agent/pre-step', ({ agent: child }, next) => {
        if (!boundGoal && child.id === childId && child.session.header.parentSession === lead.id) {
          boundGoal = true
          workerRequestsAtBind.push(adapter.requests.filter(request => request.model === 'worker').length)
          ctx.goals.create(child, { objective: artifactText, maxGoalRounds: 2 })
        }
        return next()
      })
      ctx.on('goal/changed', ({ agent: child }) => { if (child.id === childId) changes.push(ctx.goals.get(child)!) })
      const transport = new NativeWorkerTransport(ctx), signal = new AbortController().signal
      // Synthetic candidate-ready edge: disarm outside any human message or Plan result.
      disarmCandidate.run = () => {
        const goal = ctx.agents.get(childId)
        return goal ? ctx.goals.disarm(goal) : undefined
      }
      try {
        await transport.start(lead, { childId, label: 'Approved plan probe', brief: artifactText,
          route: { provider: 'fixture', model: 'worker' }, persona: 'Worker', allowedTools: [] }, signal)
        const child = ctx.agents.get(childId)!
        await transport.settle(lead, childId, signal, true)
        expect(workerRequestsAtBind).toEqual([0])
        expect(ctx.goals.get(child)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 0, objective: artifactText })
        await vi.waitFor(() => expect(adapter.requests.at(-1)?.model).toBe('lead'))
        await lead.whenIdle()
        expect(ctx.agents.get(childId)).toBeUndefined()
        const rounds = child.session.snapshotEvents().flatMap(event => event.type === 'user/message' && event.data.source.kind === 'goal'
          ? [event.data.source.round] : [])
        expect(rounds).toEqual([1])
        expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(2)
        const ref = changes[0]!
        expect(ref.objective).toBe(artifactText)
        expect(disarmed).toMatchObject({ id: ref.id, phase: 'active', activation: 'disarmed', roundsStarted: 1 })
        expect(() => ctx.goals.complete(child, ref)).toThrow(/not live/)
        // The same child reactivates for the Lead's review verdict and completes
        // inside its pre-step, so no further model request is spent.
        const before = adapter.requests.filter(request => request.model === 'worker').length
        ctx.on('agent/pre-step', ({ agent: restored }, next) => {
          if (restored.id !== childId) return next()
          expect(ctx.goals.get(restored)).toMatchObject({ id: ref.id, phase: 'active', activation: 'disarmed', roundsStarted: 1 })
          ctx.goals.complete(restored, ref)
          return Promise.resolve({ kind: 'reject' as const })
        })
        await transport.continue(lead, childId, 'Record the Lead review verdict for the approved plan.', signal)
        await vi.waitFor(() => expect(changes.at(-1)?.phase).toBe('complete'))
        expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(before)
      } finally { await transport.release(lead, childId) }
    },
  })
  expect(p.models.filter(model => model === 'worker')).toHaveLength(2)
  expect(p.writes).toBe(0)
  expect(p.plan?.approved?.consumedByOperationId).toBe('plan-op')
})

it('binds the reviewed native document and actual handoff only after independent execution approval', async () => {
  let displayed = ''
  const p = await run(true, [review(1), toolCallResponse('delegate', 'fusion_delegate', {
    goal: 'Update synthetic project', brief: 'Update the synthetic project and submit the candidate.',
    constraints: [], requirements: ['synthetic project'], allowedPaths: ['example.txt'], checks: [],
  }), toolCallResponse('submit', 'fusion_submit_result', { status: 'blocked', summary: 'No changes attempted.', unresolved: ['Dry run'] }),
  textResponse('Waiting for input.')], ['approve'], true, {
    prompt: 'Implement the synthetic project.', goals: true,
    implementation: text => { displayed = text; return 'approve' },
  })
  expect(displayed).toContain('# Plan v1')
  expect(displayed).toContain('example.txt')
  expect(p.plan?.approved?.consumedByOperationId).toBeTruthy()
  expect(p.models, JSON.stringify(p.results)).toContain('worker')
  expect(p.plan?.approved?.consumedByOrderId).toBe(p.state?.currentWorkOrder?.id)
})
