import { expect, it, vi } from 'vitest'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { hostPlugin } from './host-plugin.js'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService, { type GoalView } from '@deepseek-ai/dsh-goal'
import * as GoalDriver from '@deepseek-ai/dsh-goal-round-driver'
import * as GoalTools from '@deepseek-ai/dsh-tool-goal'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse } from '@fusion-host-test/mock-adapter'
import { TestSessionQuery } from '@fusion-host-test/session-query'
import { NativeWorkerTransport } from '../src/host/native-worker.js'

// Post-approval capability probe only. No Plan UI, simulated human messages, or live profile.
const plan = 'Fixture v2: compute 1+1 and report the result'
const childId = SessionId('goal-probe-worker')
async function probe(script: ConstructorParameters<typeof MockAdapter>[0], approvedPlan?: string) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const temp = mkdtempDisposableSync(join(tmpdir(), 'fusion-goal-probe-'))
  ctx.on('dispose', () => temp.remove())
  await ctx.plugin(hostPlugin(JsonlSessionPersistence), { root: temp.path })
  await ctx.plugin(GoalService)
  await ctx.plugin(GoalDriver)
  await ctx.plugin(GoalTools)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  const changes: GoalView[] = []
  ctx.on('goal/changed', ({ agent }) => {
    if (agent.id === childId) changes.push(ctx.goals.get(agent)!)
  })
  const adapter = new MockAdapter([...script, textResponse('review')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const handle = await ctx.agents.create({ sessionId: SessionId('goal-probe-lead'), agentOptions: { provider: 'mock', model: 'lead' } })
  const parent = handle.agent
  const transport = new NativeWorkerTransport(ctx)
  const signal = new AbortController().signal
  const dispose = async () => {
    try { await ctx.subagents.drainDescendants([parent]); await handle.dispose() }
    finally { await ctx.fiber.dispose() }
  }
  try {
    let bound = false
    ctx.on('agent/pre-step', ({ agent }, next) => {
      if (approvedPlan && agent.id === childId && agent.session.header.parentSession === parent.id && !bound) {
        ctx.goals.create(agent, { objective: approvedPlan, maxGoalRounds: 2 })
        bound = true
      }
      return next()
    })
    await transport.start(parent, { childId, label: 'Goal probe', brief: approvedPlan ?? 'Check tool authority',
      route: { provider: 'mock', model: 'worker' }, persona: 'Worker', allowedTools: [] }, signal)
    const child = ctx.agents.get(childId)!
    expect(child.session.header.origin).toBe('subagent')
    const goal = () => ctx.goals.get(child)
    const sources = () => child.session.snapshotEvents().flatMap(e => e.type === 'user/message' ? [e.data.source] : [])
    const finish = async () => {
      await vi.waitFor(() => expect(adapter.requests.at(-1)?.model).toBe('lead'))
      await parent.whenIdle()
      expect(ctx.agents.get(childId)).toBeUndefined()
      expect(ctx.goals.get(parent)).toBeUndefined()
    }
    const feedback = () => transport.continue(parent, childId, 'Record review verdict', signal)
    return { ctx, adapter, child, parent, goal, sources, changes, finish, feedback, dispose, settle: () => transport.settle(parent, childId, signal) }
  } catch (error) { await dispose(); throw error }
}

it('denies direct create_goal from an ordinary Worker handoff', async () => {
  const h = await probe([toolCallResponse('create', 'create_goal', { objective: plan }), textResponse('rejected')])
  try {
    await h.settle()
    await h.finish()
    expect(h.changes).toEqual([])
    expect(JSON.stringify(h.adapter.requests[1]?.messages)).toContain('direct human turn on a top-level agent')
    // DSH tags the initial spawn prompt as user; the subagent origin still rejects creation.
    expect(h.sources()[0]?.kind).toBe('user')
  } finally { await h.dispose() }
})

it('drives a host-created child goal after the initial handoff to its round limit', async () => {
  const h = await probe([textResponse('initial'), textResponse('round one'), textResponse('round two')], plan)
  try {
    await h.settle()
    expect(h.goal()).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 0 })
    await h.finish()
    expect(h.changes.at(-1)).toMatchObject({ phase: 'blocked', activation: 'disarmed', roundsStarted: 2, blockedReason: { code: 'round-limit' } })
    expect(h.sources().flatMap(s => s.kind === 'goal' ? [s.round] : [])).toEqual([1, 2])
    expect(h.adapter.requests.map(r => r.model)).toEqual(['worker', 'worker', 'worker', 'lead'])
  } finally { await h.dispose() }
})

it('disarming at report stops continuation but a later host verdict needs a live child', async () => {
  const h = await probe([textResponse('initial'), () => {
    // Synthetic candidate-ready event, not a human message, approval, or a Plan tool result.
    h.ctx.goals.disarm(h.child)
    return textResponse('candidate: 2')
  }], plan)
  try {
    await h.finish()
    expect(h.sources().flatMap(s => s.kind === 'goal' ? [s.round] : [])).toEqual([1])
    expect(h.adapter.requests.map(r => r.model)).toEqual(['worker', 'worker', 'lead'])
    const ref = h.changes[0]!
    expect(() => h.ctx.goals.complete(h.child, ref)).toThrow(/not live/)
    h.ctx.on('agent/pre-step', ({ agent }, next) => {
      if (agent.id === childId) {
        const restored = h.ctx.goals.get(agent)
        expect(restored).toMatchObject({ id: ref.id, phase: 'active', activation: 'disarmed', roundsStarted: 1 })
        h.ctx.goals.complete(agent, ref)
        return Promise.resolve({ kind: 'reject' as const })
      }
      return next()
    })
    await h.feedback()
    await vi.waitFor(() => expect(h.changes.at(-1)?.phase).toBe('complete'))
  } finally { await h.dispose() }
})

it('accepts update_goal complete on a genuine driver round and stops further rounds', async () => {
  const finishRound = () => {
    const goal = h.goal()!
    return toolCallResponse('complete', 'update_goal', { action: 'complete', goal_id: goal.id, revision: goal.revision })
  }
  const h = await probe([textResponse('initial'), finishRound, textResponse('result: 2')], plan)
  try {
    await h.finish()
    expect(h.changes.at(-1)).toMatchObject({ phase: 'complete', activation: 'disarmed', roundsStarted: 1 })
    expect(h.sources().flatMap(s => s.kind === 'goal' ? [s.round] : [])).toEqual([1])
    expect(h.adapter.requests.map(r => r.model)).toEqual(['worker', 'worker', 'worker', 'lead'])
  } finally { await h.dispose() }
})
