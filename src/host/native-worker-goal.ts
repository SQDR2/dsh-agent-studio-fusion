import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkOrder } from '../contracts.js'
import { digestOf } from '../digest.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import type { TaskState } from '../task/state.js'
import type { SessionBinding } from './bindings.js'
import { readImplementationPlan } from './implementation-plan.js'
import { readPlanState } from './native-plan.js'
import { roleSeparated } from './native-role-sandbox.js'

interface GoalRef { id: string; revision: number }
interface GoalView extends GoalRef { objective: string; phase: string; activation: string }
interface WorkerGoals {
  get(agent: Agent): GoalView | undefined
  create(agent: Agent, request: { objective: string }): GoalView
  disarm(agent: Agent): GoalView | undefined
  resume(agent: Agent, ref: GoalRef): GoalView
  complete(agent: Agent, ref: GoalRef): GoalView
}

/** Keep Goal optional for hosts that do not provide the complete lifecycle. */
export function nativeWorkerGoals(ctx: Context): WorkerGoals | undefined {
  const service = ctx.get('goals') as WorkerGoals | undefined
  return service && (['get', 'create', 'disarm', 'resume', 'complete'] as const).every(key => typeof service[key] === 'function') ? service : undefined
}

interface Receipt extends GoalRef { child: string; digest: string; briefRevision: number }
const workerGoalKey = (order: WorkOrder) => `worker-goal:${order.taskId}:${order.id}`

function current(goals: WorkerGoals, agent: Agent, binding: SessionBinding, receipt: Receipt): GoalView {
  if (agent.id !== receipt.child || agent.session.header.parentSession !== binding.sessionId || agent.session.header.origin !== 'subagent') {
    throw new Error('Sidekick Goal belongs to a different child')
  }
  const view = goals.get(agent)
  if (!view || view.id !== receipt.id || view.revision !== receipt.revision || digestOf(view.objective) !== receipt.digest) {
    throw new Error('Sidekick Goal changed outside this work order')
  }
  return view
}

/** Only ordinary implementation orders own a Goal. A Plan approval is never delegation authority. */
export class NativeWorkerGoal {
  constructor(private readonly ctx: Context, private readonly store: SqliteFusionStore) {}

  beforeStep(agent: Agent, binding: SessionBinding, state: TaskState, briefRevision: number): void {
    const order = state.currentWorkOrder
    if (!roleSeparated(binding) || order?.mode !== 'implement') return
    const row = this.store.readDocument(workerGoalKey(order)), receipt = row?.value as Receipt | undefined
    const goals = nativeWorkerGoals(this.ctx)
    if (!goals && !receipt) return
    if (!goals) throw new Error('Sidekick Goal service unavailable')
    if (binding.taskId !== order.taskId || String(agent.id) !== state.reservedChild || String(agent.id) !== state.lease?.holder
      || agent.session.header.parentSession !== binding.sessionId || agent.session.header.origin !== 'subagent') {
      throw new Error('Sidekick Goal requires the reserved child and writer lease')
    }
    if (receipt) {
      const view = current(goals, agent, binding, receipt)
      if (view.phase !== 'active') throw new Error('Sidekick Goal is no longer active')
      // A new Lead delivery is the only rearm edge. A cold load or a repeated step is not.
      if (briefRevision <= receipt.briefRevision) return
      const next = view.activation === 'disarmed' ? goals.resume(agent, view) : view
      this.store.writeDocument(workerGoalKey(order), row!.revision, { ...receipt, revision: next.revision, briefRevision })
      return
    }
    const objective = readImplementationPlan(this.store, order)
    if (objective === undefined) return // historical order
    const native = readPlanState(this.store, order.taskId)
    if (native?.entered && (native.approved?.consumedByOperationId !== order.operationId || native.approved?.consumedByOrderId !== order.id)) {
      throw new Error('Native Plan receipt does not match this confirmed implementation')
    }
    const view = goals.create(agent, { objective })
    try {
      this.store.writeDocument(workerGoalKey(order), 0, { id: view.id, revision: view.revision, child: agent.id, digest: digestOf(objective), briefRevision } satisfies Receipt)
    } catch (error) { goals.disarm(agent); throw error }
  }

  submit(agent: Agent, binding: SessionBinding, order: WorkOrder): void {
    const receipt = this.store.readDocument(workerGoalKey(order))?.value as Receipt | undefined
    if (!receipt) return
    const goals = nativeWorkerGoals(this.ctx)
    if (!goals) throw new Error('Sidekick Goal service unavailable')
    current(goals, agent, binding, receipt)
    goals.disarm(agent)
  }

  async accept(binding: SessionBinding, state: TaskState, signal: AbortSignal): Promise<void> {
    const order = state.currentWorkOrder
    if (!order || order.mode !== 'implement' || !roleSeparated(binding)) return
    const receipt = this.store.readDocument(workerGoalKey(order))?.value as Receipt | undefined
    if (!receipt) return
    if (!state.acceptedReview || state.acceptedChild !== receipt.child || order.taskId !== binding.taskId) throw new Error('Missing accepted Sidekick Goal review')
    const goals = nativeWorkerGoals(this.ctx)
    if (!goals) throw new Error('Sidekick Goal service unavailable')
    // DSH naturally unloads an idle continuable child. Reopen only that persisted
    // session for the CAS mutation. No new prompt, inference or settlement notice.
    const id = SessionId(receipt.child), live = this.ctx.agents.get(id)
    const handle = live ? undefined : await this.ctx.agents.resume({ resumeSessionId: id, signal })
    try {
      const child = live ?? handle!.agent
      const view = current(goals, child, binding, receipt)
      if (view.activation !== 'disarmed') throw new Error('Sidekick Goal is still armed')
      goals.complete(child, view)
      if (!await this.ctx.sessions.flush(child.session)) throw new Error('Sidekick Goal persistence unavailable')
    } finally { await handle?.dispose() }
  }
}
