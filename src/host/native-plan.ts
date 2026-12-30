import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ArtifactId, OperationId, TaskId, WorkOrderId } from '../contracts.js'
import { digestOf } from '../digest.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'

export interface PlanMode {
  get(agent: Agent): { active: boolean; pending?: boolean }
  set(agent: Agent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop'
}

/** Snapshot of human-originated activity that must stay unchanged for a plan approval to remain valid. */
export interface HumanActivity {
  readonly seq: number
  readonly steering: string
}

export interface PlanSubmissionRecord {
  readonly revision: number
  readonly digest: string
  readonly callId: string
  readonly outcome: 'approved' | 'feedback' | 'dismissed' | 'stale'
  readonly at: string
}

/** A plan submission bound before the native review starts, so a late result cannot authorize a newer plan. */
export interface PendingPlanSubmission {
  readonly revision: number
  readonly digest: string
  readonly callId: string
  readonly planArtifactId: ArtifactId
  readonly userSeq: number
  readonly steering: string
  readonly at: string
}

export interface ApprovedPlanReceipt {
  readonly revision: number
  readonly digest: string
  readonly callId: string
  readonly planArtifactId: ArtifactId
  readonly userSeq: number
  readonly steering: string
  readonly approvedAt: string
  readonly consumedByOperationId?: OperationId
  readonly consumedByOrderId?: WorkOrderId
}

export interface PlanStateRecord {
  readonly schemaVersion: 1
  readonly taskId: TaskId
  readonly entered: boolean
  /** Last observed native plan-mode selection; false means the mode was left (manually or by approval). */
  readonly active?: boolean
  readonly revision: number
  readonly lastSubmitted?: PlanSubmissionRecord
  readonly pending?: PendingPlanSubmission
  readonly approved?: ApprovedPlanReceipt
}

export interface BoundApprovedPlan {
  readonly revision: number
  readonly digest: string
  readonly approvalCallId: string
  readonly planArtifactId: ArtifactId
}

export const EXIT_PLAN_MODE = 'exit_plan_mode'
export const FUSION_PLAN_TOOL = 'fusion_plan'

// Optional service: older plugin builds do not depend on the Plan package.
export function nativePlan(ctx: Context): PlanMode | undefined {
  return ctx.get('planMode') as PlanMode | undefined
}

export function planning(ctx: Context, agent: Agent, presenting = false): boolean {
  const state = nativePlan(ctx)?.get(agent)
  // The next tool table is described before the pending mode is committed.
  // Execution must remain read-only for the full approval tool batch.
  return presenting ? !!(state?.pending ?? state?.active) : !!(state?.active || state?.pending)
}

/** Exact progress-only messages; they ask about status without changing the plan scope. */
const PROGRESS_ONLY = new Set(['进度如何？', '进度如何', '查看进度', 'status?', 'progress?'])

export function progressOnly(message: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] } | undefined): boolean {
  const blocks = message?.content ?? []
  // An attachment or any non-text block can change the scope, so it is never progress-only.
  if (!blocks.length || blocks.some(block => block.type !== 'text')) return false
  const text = blocks.map(block => block.text ?? '').join('').trim().toLowerCase()
  return PROGRESS_ONLY.has(text)
}

/** Explicit resume phrases do not amend an already approved plan. */
export function isRecoveryMessage(message: { readonly content?: readonly { readonly type?: string; readonly text?: string }[]; readonly source?: { readonly kind?: string } } | undefined): boolean {
  if (message?.source?.kind && message.source.kind !== 'user') return false
  const blocks = message?.content ?? []
  if (!blocks.length || blocks.some(block => block.type !== 'text')) return false
  const text = blocks.map(block => block.text ?? '').join('').trim().toLowerCase()
  return /^(继续|请继续|继续执行|请你重新调用|重新调用|再试一次|继续处理|resume|continue|retry)([。.!！\s]*)$/.test(text)
}

/** Whether a message came from the human user rather than an automatic wake or plugin notice. */
export function isHumanMessage(message: { readonly source?: { readonly kind?: string } } | undefined): boolean {
  return message?.source === undefined || message.source.kind === 'user'
}

/** A human message that may change the plan's scope (progress-only status questions do not). */
export function humanPlanMessage(message: Parameters<typeof isHumanMessage>[0] & Parameters<typeof progressOnly>[0]): boolean {
  return isHumanMessage(message) && !progressOnly(message)
}

/**
 * The latest human activity seq plus a digest of pending human steering. A plan
 * submission or approval binds this snapshot and refuses to advance when it moves.
 */
export function humanActivity(agent: Agent): HumanActivity {
  let seq = 0
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'user/message' && humanPlanMessage(event.data)) seq = Math.max(seq, event.seq)
    else if (event.type === 'agent/inbox/spliced' && event.data.inserted.some(humanPlanMessage)) seq = Math.max(seq, event.seq)
  }
  const pending = [
    ...agent.inbox.nextStep.filter(humanPlanMessage).map(message => ({ target: 'next-step' as const, id: message.id })),
    ...agent.inbox.nextTurn.filter(humanPlanMessage).map(message => ({ target: 'next-turn' as const, id: message.id })),
  ]
  return { seq, steering: digestOf(pending) }
}

/** Only a standalone instruction from the user, never a notice or a generic retry. */
export function confirmsExecution(message: Parameters<typeof isRecoveryMessage>[0]) {
  const blocks = message?.content
  return message?.source?.kind === 'user' && blocks?.length === 1 && blocks[0]?.type === 'text'
    && /^(?:(?:好(?:的)?|可以|同意|确认)[，,、\s]*)?(?:请)?(?:开始执行|确认执行|按计划执行|按原计划执行|执行计划|执行吧)[。！!\s]*$|^(?:approve and run|start execution|execute the plan|proceed with the plan)[.!\s]*$/i.test(blocks[0].text?.trim() ?? '')
}

export function confirmsExistingPlan(message: Parameters<typeof isRecoveryMessage>[0]) {
  const content = message?.content
  return confirmsExecution(message) || content?.length === 1 && content[0]?.type === 'text' && /^都同意[。！!\s]*$/.test(content[0].text?.trim() ?? '')
}

export function approvedActivity(agent: Agent, approved?: ApprovedPlanReceipt): HumanActivity {
  const current = humanActivity(agent)
  if (!approved || approved.consumedByOperationId || current.seq <= approved.userSeq) return current
  const changes = agent.session.snapshotEvents().flatMap(event => event.seq <= approved.userSeq ? []
    : event.type === 'user/message' ? [event.data] : event.type === 'agent/inbox/spliced' ? [...event.data.inserted] : []).filter(humanPlanMessage)
  return changes.length && changes.every(confirmsExistingPlan) ? { ...current, seq: approved.userSeq } : current
}

const planKey = (taskId: TaskId) => `plan-state:${taskId}`

export function readPlanState(store: SqliteFusionStore, taskId: TaskId): PlanStateRecord | undefined {
  const row = store.readDocument(planKey(taskId))
  return row?.value as PlanStateRecord | undefined
}

function writePlanState(store: SqliteFusionStore, record: PlanStateRecord): PlanStateRecord {
  const key = planKey(record.taskId)
  const prior = store.readDocument(key)
  store.writeDocument(key, prior?.revision ?? 0, record)
  return record
}

/** Whether this task entered Plan and has not yet dispatched an approved plan. */
export function planHoldsOpen(store: SqliteFusionStore, taskId: TaskId): boolean {
  const state = readPlanState(store, taskId)
  return Boolean(state?.entered && !state.approved?.consumedByOperationId)
}

/**
 * Record that planning became active on this task (via `fusion_plan` or `/plan`).
 * Re-entering planning invalidates any earlier approval and pending submission.
 */
export function markPlanEntered(store: SqliteFusionStore, taskId: TaskId, clearApproval = false): PlanStateRecord {
  const prior = readPlanState(store, taskId)
  // Re-entering after an exit or an earlier approval starts a new review generation.
  const reentered = Boolean(prior?.entered && (prior.active === false || prior.approved !== undefined))
  const clear = clearApproval || reentered
  if (prior?.entered && prior.active !== false && !clear) return prior
  return writePlanState(store, {
    schemaVersion: 1,
    taskId,
    entered: true,
    active: true,
    revision: prior?.revision ?? 0,
    ...(prior?.lastSubmitted ? { lastSubmitted: prior.lastSubmitted } : {}),
    ...(!clear && prior?.approved ? { approved: prior.approved } : {}),
  })
}

/**
 * Record that native plan mode is no longer active. A pending submission is
 * invalidated; an unconsumed approval survives because approval exits the mode
 * before delegation.
 */
export function markPlanInactive(store: SqliteFusionStore, taskId: TaskId): PlanStateRecord | undefined {
  const prior = readPlanState(store, taskId)
  if (!prior?.entered) return prior
  if (prior.active === false && !prior.pending) return prior
  const pending = prior.pending
  return writePlanState(store, {
    schemaVersion: 1,
    taskId,
    entered: true,
    active: false,
    revision: pending ? pending.revision : prior.revision,
    ...(pending
      ? { lastSubmitted: { revision: pending.revision, digest: pending.digest, callId: pending.callId, outcome: 'stale', at: new Date().toISOString() } }
      : prior.lastSubmitted ? { lastSubmitted: prior.lastSubmitted } : {}),
    ...(prior.approved ? { approved: prior.approved } : {}),
  })
}

/**
 * Bind the exact reviewed Markdown, call id, next revision and human-activity
 * snapshot before `exit_plan_mode` asks the user. The artifact is stored first
 * so the later result can be verified against bytes that existed before review.
 */
export function beginPlanSubmission(
  store: SqliteFusionStore,
  taskId: TaskId,
  exec: Readonly<ToolExecution>,
  agent: Agent,
): PlanStateRecord | undefined {
  const raw = (exec.arguments as { plan?: unknown } | undefined)?.plan
  if (typeof raw !== 'string' || !/^#\s+\S/.test(raw.trim())) return undefined
  const prior = readPlanState(store, taskId)
  if (!prior?.entered) return undefined
  // A repeated call id is a duplicate or replay: keep the original binding and let its result settle.
  if (prior.pending?.callId === exec.callId || prior.approved?.callId === exec.callId || prior.lastSubmitted?.callId === exec.callId) return prior
  const digest = digestOf(raw)
  const revision = (prior.revision ?? 0) + 1
  const artifact = store.putArtifact(taskId, Buffer.from(raw, 'utf8'), 'text/markdown')
  const activity = humanActivity(agent)
  return writePlanState(store, {
    schemaVersion: 1,
    taskId,
    entered: true,
    active: prior.active ?? true,
    revision: prior.revision,
    ...(prior.lastSubmitted ? { lastSubmitted: prior.lastSubmitted } : {}),
    pending: {
      revision,
      digest,
      callId: exec.callId,
      planArtifactId: artifact.id,
      userSeq: activity.seq,
      steering: activity.steering,
      at: new Date().toISOString(),
    },
  })
}

/**
 * Settle a completed native `exit_plan_mode` call. Only the bound call id can
 * settle; stale, mismatched or duplicate results leave the durable state
 * unchanged. An approval is accepted only when the result succeeded, approved
 * the exact reviewed Markdown, no human change arrived during review, and the
 * native plan controller shows the exit queued (`pending === false`, still `active`).
 */
export function settlePlanSubmission(
  store: SqliteFusionStore,
  taskId: TaskId,
  exec: Readonly<ToolExecution>,
  result: Readonly<ToolExecutionResult>,
  agent: Agent,
  native?: { active: boolean; pending?: boolean },
): PlanStateRecord | undefined {
  const prior = readPlanState(store, taskId)
  const pending = prior?.pending
  if (!prior || !pending || pending.callId !== exec.callId) return prior
  const raw = (exec.arguments as { plan?: unknown } | undefined)?.plan
  const rawPlan = typeof raw === 'string' ? raw : ''
  const artifactText = Buffer.from(store.readArtifact(taskId, pending.planArtifactId)).toString('utf8')
  const exact = digestOf(rawPlan) === pending.digest && digestOf(artifactText) === pending.digest
  const activity = humanActivity(agent)
  const fresh = activity.seq === pending.userSeq && activity.steering === pending.steering
  const at = new Date().toISOString()
  const base = { schemaVersion: 1 as const, taskId, entered: true, active: prior.active ?? true, revision: pending.revision }
  const submission = (outcome: PlanSubmissionRecord['outcome']): PlanSubmissionRecord =>
    ({ revision: pending.revision, digest: pending.digest, callId: pending.callId, outcome, at })
  if (!exact || !fresh) {
    return writePlanState(store, { ...base, lastSubmitted: submission('stale') })
  }
  if (result.isError) {
    return writePlanState(store, { ...base, lastSubmitted: submission('feedback') })
  }
  const approved = typeof result.value === 'object' && result.value !== null
    && (result.value as { approved?: unknown }).approved === true
  if (!approved) {
    return writePlanState(store, { ...base, lastSubmitted: submission('dismissed') })
  }
  // The native controller must prove the exit is queued on an active session; a
  // missing read is not evidence of a completed review.
  if (native?.pending !== false || native?.active !== true) {
    return writePlanState(store, { ...base, lastSubmitted: submission('stale') })
  }
  return writePlanState(store, {
    ...base,
    lastSubmitted: submission('approved'),
    approved: {
      revision: pending.revision,
      digest: pending.digest,
      callId: pending.callId,
      planArtifactId: pending.planArtifactId,
      userSeq: pending.userSeq,
      steering: pending.steering,
      approvedAt: at,
    },
  })
}

/**
 * A new human message or pending steering invalidates any unconsumed approval or
 * in-flight submission; the late native result can then no longer authorize it.
 */
export function invalidatePlanForHumanChange(store: SqliteFusionStore, taskId: TaskId): PlanStateRecord | undefined {
  const prior = readPlanState(store, taskId)
  if (!prior?.entered) return prior
  const pending = prior.pending
  const approved = prior.approved && !prior.approved.consumedByOperationId ? prior.approved : undefined
  const target = pending ?? approved
  if (!target) return prior
  return writePlanState(store, {
    schemaVersion: 1,
    taskId,
    entered: true,
    active: prior.active ?? true,
    revision: target.revision,
    lastSubmitted: { revision: target.revision, digest: target.digest, callId: target.callId, outcome: 'stale', at: new Date().toISOString() },
  })
}

/**
 * Validate whether an implementation delegation may proceed with respect to
 * native planning state. Returns the approved receipt + verbatim plan text when
 * this task went through Plan approval; returns undefined for ordinary tasks
 * that never entered Plan mode; throws when planning ended without approval,
 * when a newer user change invalidated the approval, or when the approval was
 * already consumed by another work order.
 */
export function resolveApprovedPlanForDelegation(
  store: SqliteFusionStore,
  taskId: TaskId,
  activity: HumanActivity,
): { receipt: ApprovedPlanReceipt; planText: string } | undefined {
  const state = readPlanState(store, taskId)
  if (!state?.entered) return undefined
  const approved = state.approved
  if (!approved) {
    if (state.pending) throw new Error('Plan review is still pending; wait for the user to approve or request changes before delegating.')
    throw new Error('Plan mode ended without an approved plan review. Re-enter planning with fusion_plan and submit the plan via exit_plan_mode for explicit user approval before delegating.')
  }
  if (approved.consumedByOperationId) {
    throw new Error(`Approved plan revision v${approved.revision} (${approved.callId}) was already dispatched to work order ${approved.consumedByOrderId ?? approved.consumedByOperationId}. Use fusion_rework for in-scope fixes, or call fusion_plan to review a new plan.`)
  }
  if (activity.seq !== approved.userSeq || activity.steering !== approved.steering) {
    throw new Error(`Approved plan revision v${approved.revision} is stale because a newer user change arrived before dispatch. Re-enter planning with fusion_plan and confirm the updated plan via exit_plan_mode.`)
  }
  const planText = Buffer.from(store.readArtifact(taskId, approved.planArtifactId)).toString('utf8')
  if (digestOf(planText) !== approved.digest) {
    throw new Error(`Approved plan revision v${approved.revision} digest mismatch; refusing to dispatch unverified plan text.`)
  }
  return { receipt: approved, planText }
}

/** Bind an approved plan receipt to the exact dispatched work order so replays cannot duplicate dispatch. */
export function consumeApprovedPlan(
  store: SqliteFusionStore,
  taskId: TaskId,
  approvalCallId: string,
  operationId: OperationId,
  orderId: WorkOrderId,
  activity: HumanActivity,
  revision: number,
  digest: string,
): BoundApprovedPlan {
  const resolved = resolveApprovedPlanForDelegation(store, taskId, activity)
  if (!resolved) throw new Error('Approved plan receipt is missing before dispatch')
  const { receipt } = resolved
  if (receipt.callId !== approvalCallId || receipt.revision !== revision || receipt.digest !== digest) {
    throw new Error('Approved plan receipt is missing or changed before dispatch')
  }
  const state = readPlanState(store, taskId)!
  writePlanState(store, {
    ...state,
    approved: { ...receipt, consumedByOperationId: operationId, consumedByOrderId: orderId },
  })
  return {
    revision: receipt.revision,
    digest: receipt.digest,
    approvalCallId: receipt.callId,
    planArtifactId: receipt.planArtifactId,
  }
}
