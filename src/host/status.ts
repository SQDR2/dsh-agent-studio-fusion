import { supervisionClock } from './supervision.js'
import { collaborationView } from './collaboration-view.js'
import { readModelControl } from './native-model-control.js'
import { readSandboxIntent, roleSeparated } from './native-role-sandbox.js'
import type { Phase, Role } from '../contracts.js'
import type { TaskState } from '../task/state.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import type { StatusIndex } from '../task/status-index.js'
import type { FusionStatus } from '../status.js'
import type { NativeUsageRecord } from './native-usage.js'
import { computeSavings, type Savings } from '../usage/cost.js'
import { PRICE_CARDS_CHECKED, priceCardFor, type PriceOverrides } from '../usage/price-cards.js'
import type { UsageLedgerV2 } from '../usage/ledger.js'
import { BindingRepository } from './bindings.js'
import { readPriceSettings } from './price-settings.js'

/** English copies of the stage and detail texts; the client shows them when DSH runs in English. */
const EN: Record<string, string> = {
  '正在停止': 'Stopping', '正在等待已启动的操作收尾。': 'Waiting for started operations to finish.',
  '等待检查': 'Needs inspection', '请先核对中断的操作，再使用 /fusion recover 提交检查记录。': 'Check the interrupted operations, then record the inspection with /fusion recover.',
  '已取消': 'Cancelled', '等待确认': 'Waiting for approval', '请在 DSH 的权限提示中处理待确认操作。': 'Handle the pending approval in DSH\'s permission prompt.',
  '等待额度': 'Waiting for quota', '请在左侧边栏的 Fusion 面板查看额度，处理后使用 /fusion resume。': 'See the Fusion panel in the left sidebar for the quota, then use /fusion resume.',
  '已暂停': 'Paused', '使用 /fusion status 查看状态，确认后可用 /fusion resume 继续。': 'Check /fusion status, then continue with /fusion resume.',
  'Lead 正在等待 Sidekick 执行完毕。': 'Lead is waiting for Sidekick to finish.',
  '完成': 'Done', '验证': 'Verifying',
  'Worker 模型服务提示额度已耗尽，当前任务和文件已保留。恢复额度后发送消息继续。': 'The Sidekick provider reported exhausted quota; the task and files are kept. Send a message to continue once quota is back.',
  '等待反馈': 'Needs your input', 'Worker 已达到本任务的执行次数上限，现有结果已保留。请查看会话中的未完成说明。': 'The Sidekick reached this task\'s step limit; its results are kept. See the unfinished notes in the conversation.',
  '就绪': 'Ready', '探索尚未完成，请查看会话中的阻塞说明；补充信息后会继续原 Worker。': 'Exploration is unfinished: see the blocker in the conversation; the same Sidekick continues once you add the information.',
  '分析': 'Analysing', '执行': 'Working', '修改': 'Revising', '审查': 'Reviewing',
  '请处理 DSH 的待确认操作。': 'Handle the pending DSH approval.', '请查看会话中的问题或阻塞说明。': 'See the question or blocker in the conversation.',
  '请在左侧边栏的 Fusion 面板查看调用额度。': 'See the Fusion panel in the left sidebar for the request quota.', '请查看 /fusion status 并核对中断的操作。': 'Check /fusion status and the interrupted operations.',
  '确认任务状态后，使用 /fusion resume 继续。': 'Confirm the task state, then continue with /fusion resume.',
  '未完成': 'Unfinished', '请查看会话中的错误和 /fusion status。': 'See the error in the conversation and /fusion status.',
  '完成状态尚未确认，请查看 /fusion status。': 'Completion is unconfirmed; see /fusion status.',
  '需要调整做法': 'Needs a different approach', '等待模型': 'Waiting for the model',
  '继续消息的投递结果尚未确认。检查会话后使用 /fusion recover 提交检查记录。': 'Delivery of the continuation is unconfirmed. Check the conversation, then use /fusion recover.',
}
const english = (text: string | null | undefined) => text == null ? text : EN[text] ?? text

/**
 * The role working right now: an in-flight request names it exactly (requests read
 * newest first), and between requests the phase does ('DIRECT' is the Lead writing).
 */
function activeRole(requests: readonly { role: Role; purpose: string; outcome: string }[], phase: Phase): Role | null {
  const running = requests.find(request => request.purpose === 'conversation' && request.outcome === 'entered')
  if (running) return running.role
  if (phase === 'WORKER_RUNNING' || phase === 'REWORK') return 'worker'
  if (phase === 'PLANNING' || phase === 'REVIEWING' || phase === 'DIRECT') return 'lead'
  return null
}

export function taskStage(state: TaskState, checking: boolean, workerStepLimitReached = false, workerQuotaExhausted = false): Pick<NonNullable<FusionStatus['task']>, 'stage' | 'detail' | 'attention'> {
  const control = state.control
  const value = (stage: string, detail: string | null = null, attention = false) => ({ stage, detail, attention })
  if (control.mode === 'stop-requested') return value('正在停止', '正在等待已启动的操作收尾。', true)
  if (control.recovering || control.outcomeUnknown) return value('等待检查', '请先核对中断的操作，再使用 /fusion recover 提交检查记录。', true)
  if (control.mode === 'cancelled') return value('已取消')
  if (control.pendingApprovalIds.length) return value('等待确认', '请在 DSH 的权限提示中处理待确认操作。', true)
  if (control.budgetBlocked) return value('等待额度', '请在左侧边栏的 Fusion 面板查看额度，处理后使用 /fusion resume。', true)
  if (control.mode === 'paused') return value('已暂停', '使用 /fusion status 查看状态，确认后可用 /fusion resume 继续。', true)
  if (control.mode === 'completed' && state.phase === 'COMPLETED') return value('完成')
  if (checking) return value('验证')
  if (workerQuotaExhausted && ['WORKER_RUNNING', 'REWORK', 'PLANNING', 'NEEDS_DECISION'].includes(state.phase)) {
    return value('等待额度', 'Worker 模型服务提示额度已耗尽，当前任务和文件已保留。恢复额度后发送消息继续。', true)
  }
  if (workerStepLimitReached && ['WORKER_RUNNING', 'REWORK', 'PLANNING', 'NEEDS_DECISION'].includes(state.phase)) {
    return value('等待反馈', 'Worker 已达到本任务的执行次数上限，现有结果已保留。请查看会话中的未完成说明。', true)
  }
  switch (state.phase) {
    case 'READY': return value('就绪')
    case 'PLANNING': return state.currentWorkOrder?.mode === 'explore' && state.exploration && state.exploration.status !== 'completed'
      ? value('等待反馈', '探索尚未完成，请查看会话中的阻塞说明；补充信息后会继续原 Worker。', true) : value('分析')
    case 'DIRECT': case 'WORKER_RUNNING': return value('执行')
    case 'REWORK': return value('修改')
    case 'REVIEWING': return value('审查')
    case 'WAITING_APPROVAL': return value('等待确认', '请处理 DSH 的待确认操作。', true)
    case 'WAITING_USER': case 'NEEDS_DECISION': return value('等待反馈', '请查看会话中的问题或阻塞说明。', true)
    case 'WAITING_BUDGET': return value('等待额度', '请在左侧边栏的 Fusion 面板查看调用额度。', true)
    case 'RECOVERING': return value('等待检查', '请查看 /fusion status 并核对中断的操作。', true)
    case 'PAUSED': return value('已暂停', '确认任务状态后，使用 /fusion resume 继续。', true)
    case 'STOPPING': return value('正在停止', null, true)
    case 'FAILED': return value('未完成', '请查看会话中的错误和 /fusion status。', true)
    case 'CANCELLED': return value('已取消')
    case 'COMPLETED': return value('等待检查', '完成状态尚未确认，请查看 /fusion status。', true)
  }
}

/** Reads existing durable facts only. Polling never constructs a runtime or calls a model. */
export function readFusionStatus(store: SqliteFusionStore, sessionId: string): FusionStatus {
  return store.statusSnapshot(index => readStatus(store, sessionId, index))
}

export function readFusionStatusAsync(store: SqliteFusionStore, sessionId: string, signal?: AbortSignal): Promise<FusionStatus> {
  return store.statusSnapshotAsync(index => readStatus(store, sessionId, index), signal)
}

function readStatus(store: SqliteFusionStore, sessionId: string, index: StatusIndex): FusionStatus {
  const binding = new BindingRepository(store).read(sessionId)?.binding
  const base: FusionStatus = { schemaVersion: 1, sessionId, selected: Boolean(binding?.selected), observedAt: new Date().toISOString() }
  if (!binding?.selected) return base
  const taskId = binding.taskId, state = store.load(taskId)
  if (!state || state.parent !== sessionId || state.profileDigest !== binding.profile.digest) throw new Error('Fusion 任务记录不一致，请检查存档')
  const { checking, ...facts } = index.read(taskId)
  const runtime = store.readDocument(`runtime:${taskId}`)?.value as { schemaVersion?: number; taskId?: string;
    workerStepStop?: { workOrderId?: string; requests: number; limit: number };
    workerFailure?: { workOrderId?: string; childId?: string; category?: string };
    takeover?: boolean; reviewHold?: { verdict: string }; briefRevision?: number } | undefined
  const collaboration = collaborationView(store, taskId)
  const stop = runtime?.workerStepStop
  const workerStepLimitReached = runtime?.schemaVersion === 1 && runtime.taskId === taskId && Boolean(stop
    && state.currentWorkOrder && stop.workOrderId === state.currentWorkOrder.id && stop.limit > 0 && stop.requests >= stop.limit)
  const failure = runtime?.workerFailure
  const workerQuotaExhausted = runtime?.schemaVersion === 1 && runtime.taskId === taskId && Boolean(failure
    && state.currentWorkOrder && failure.workOrderId === state.currentWorkOrder.id && failure.childId === state.acceptedChild
    && failure.category === 'quota-exhausted')
  const modelControl = readModelControl(store, binding)
  const waiting = modelControl && Object.entries(modelControl.waits).filter(([, wait]) => wait?.taskId === taskId)
  const modelStage = waiting?.length && state.control.mode !== 'completed' && state.control.mode !== 'cancelled' && !state.control.budgetBlocked && !checking && !state.control.recovering && !state.control.outcomeUnknown && !state.control.pendingApprovalIds.length
    ? { stage: waiting.some(([, wait]) => ['NO_PROGRESS', 'WORKFLOW_INCOMPLETE'].includes(wait!.code)) ? '需要调整做法' : '等待模型',
      detail: `${waiting.map(([role]) => role === 'lead' ? 'Lead' : 'Sidekick').join('、')} 已暂停。请查看原因后继续。`,
      detailEn: `${waiting.map(([role]) => role === 'lead' ? 'Lead' : 'Sidekick').join(' and ')} paused. See the reason, then continue.`, attention: true } : {}
  const pendingDelivery = modelControl?.operation && ['prepared', 'dispatching'].includes(modelControl.operation.state)
    ? { stage: '等待检查', detail: '继续消息的投递结果尚未确认。检查会话后使用 /fusion recover 提交检查记录。', attention: true } : {}
  const stage = { ...taskStage(state, checking, workerStepLimitReached, workerQuotaExhausted), ...modelStage, ...pendingDelivery }
  if (stage.stage === '执行' && state.phase === 'WORKER_RUNNING' && roleSeparated(binding) && !runtime?.takeover) {
    const recent = collaboration?.events.at(-1)
    if (runtime?.reviewHold) {
      stage.detail = '中途审查已暂停开发，等待处理。'
      Object.assign(stage, { detailEn: 'Development paused at a review checkpoint.' })
      stage.attention = true
    } else if (recent?.kind === 'checkpoint.due' || recent?.kind === 'progress.due') {
      stage.detail = '等待 Lead 审查当前进展。'
      Object.assign(stage, { detailEn: 'Waiting for Lead review.' })
    } else if (recent && ['question', 'proposal', 'blocked'].includes(recent.kind)) {
      stage.detail = 'Sidekick 已提出咨询，等待 Lead 答复。'
      Object.assign(stage, { detailEn: 'Sidekick is waiting for a Lead decision.' })
    } else {
      stage.detail = 'Lead 正在等待 Sidekick 执行完毕。'
      stage.attention = false
    }
  }
  // The composer's own permission control follows the conversation (Lead) session,
  // where Fusion's read-only confinement matches no configured preset. Report the
  // per-role modes so the UI can name the permission of the role that is working.
  const intent = roleSeparated(binding) ? readSandboxIntent(store, sessionId) : undefined
  const takeover = runtime?.schemaVersion === 1 && runtime.taskId === taskId && runtime.takeover === true
  const permissions = intent && { lead: takeover ? intent.mode : 'read-only' as const,
    worker: intent.mode, active: activeRole(facts.requests, state.phase) }
  const supervision = roleSeparated(binding) && state.phase === 'WORKER_RUNNING' && state.control.mode === 'running'
    && !stage.attention && state.currentWorkOrder?.mode === 'implement' && state.lease?.holder === state.acceptedChild
    && state.acceptedChild && runtime && !runtime.takeover && !runtime.reviewHold && !('submitted' in runtime && runtime.submitted)
    ? { orderId: state.currentWorkOrder.id, briefRevision: runtime.briefRevision ?? 0,
      queued: Boolean(supervisionClock(store, taskId, state.currentWorkOrder.id).value.manual) } : undefined
  // Never put the plan body or the approval digest into the polling response.
  const head = store.readDocument(`implementation-revision:${taskId}`)
  const plan = head?.value as { sessionId?: string; taskId?: string; id?: string; revision?: number; text?: string; expiresAt?: number } | undefined
  const pendingPlan = state.control.mode === 'running' && !state.control.recovering && !state.control.outcomeUnknown
    && (plan?.expiresAt === undefined || plan.expiresAt > Date.now())
    && plan?.sessionId === sessionId && plan.taskId === taskId && plan.id && plan.text && plan.revision && plan.revision === head?.revision
    && !store.readDocument(`implementation-review:${taskId}:${plan.id}`) ? { id: plan.id, revision: plan.revision } : undefined
  const costs = taskCosts(store, taskId, modelControl?.routes.lead ?? binding.profile.lead)
  return { ...base, task: { id: taskId, revision: state.revision, ...stage, stageEn: english(stage.stage)!,
    detailEn: 'detailEn' in stage && stage.detailEn ? stage.detailEn : english(stage.detail) ?? null, ...(modelControl ? { modelControl } : {}), verification: state.verification,
    ...(pendingPlan ? { pendingPlan, attention: true } : {}),
    ...(collaboration ? { collaboration } : {}), ...(supervision ? { supervision } : {}),
    workerId: state.acceptedChild ?? binding.workerId ?? null,
    models: { lead: modelControl?.routes.lead ?? binding.profile.lead, worker: modelControl?.routes.worker ?? binding.profile.worker, compactor: binding.profile.compactor?.route ?? null },
    ...(permissions ? { permissions } : {}),
    ...facts,
    ...costs,
    automatedChecks: Array.isArray((runtime as { checks?: unknown[] } | undefined)?.checks) && runtime?.taskId === taskId
      ? (runtime as { checks: unknown[] }).checks.length : null,
    pendingApprovals: state.control.pendingApprovalIds.length,
    recovering: state.control.recovering,
    outcomeUnknown: state.control.outcomeUnknown,
  } }
}

/**
 * What this task cost, and what the Sidekick saved against the Lead.
 *
 * Read from the recorded usage rows rather than accumulated at request time: a
 * cost figure that only appears while the Host is running would be absent from
 * every historical task, which is exactly where the user wants to compare.
 * The `usage` block the index already produces stays the authority on token
 * counts; this adds money and says how many requests it covers.
 */
function taskCosts(store: SqliteFusionStore, taskId: string, lead: { provider: string; model: string }): Pick<NonNullable<FusionStatus['task']>, 'cost'> {
  const overrides: PriceOverrides = readPriceSettings(store)
  const requests: { role: 'lead' | 'worker'; provider: string; model: string; ledger: UsageLedgerV2 }[] = []
  for (const id of store.listDocumentIds(`usage:${taskId}:`)) {
    const row = store.readDocument(id)?.value as NativeUsageRecord | undefined
    if (!row || row.schemaVersion !== 1 || !row.ledger) continue
    requests.push({ role: row.role, provider: row.ledger.key.provider, model: row.ledger.key.model, ledger: row.ledger })
  }
  const savings: Savings = computeSavings(requests, lead, overrides)
  return { cost: {
    // Never a bill: DSH reports no per-request billed amount, and subscription
    // routes are not billed per token. This is what the tokens would cost at list.
    apiEquivalentUsd: savings.actual.complete ? savings.actual.totalUsd : null,
    actualBilledUsd: null,
    leadEquivalentUsd: savings.leadEquivalentUsd,
    savedUsd: savings.savedUsd,
    savedPercent: savings.savedPercent,
    /** Requests included in the saving comparison (priced on both sides). */
    basis: savings.basis,
    priced: savings.actual.complete,
    unpriced: savings.actual.unpriced,
    incomplete: savings.actual.incomplete,
    unknown: savings.actual.unknown,
    /** Which models have no rate, so the panel can offer to add one. */
    unpricedModels: [...new Set(requests.filter(request => !priceCardFor(request.provider, request.model, overrides))
      .map(request => request.model))].slice(0, 8),
    checked: PRICE_CARDS_CHECKED,
  } }
}
