import { bi } from '../bilingual.js'
import { digestOf } from '../digest.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, UserMessage } from '@deepseek-ai/dsh-llm'
import { TaskId, type PhysicalRoute, type Role } from '../contracts.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { BindingRepository, type SessionBinding } from './bindings.js'
import { adaptiveWorkflow, enforcedWorkflow } from './native-workflow.js'
import { isShellTool } from './shell.js'
import { unsettledContinuationError, TRANSIENT_WORKER_WAIT_CODES } from './worker-terminal.js'
import { FUSION_SOURCE_KIND } from '../message-source.js'
import { isRecoveryMessage } from './native-plan.js'

const LEAD_RECOVERABLE = ['WORKFLOW_INCOMPLETE', 'NO_PROGRESS', 'UNKNOWN', ...TRANSIENT_WORKER_WAIT_CODES]
const LEAD_RECOVERIES = 2
/**
 * Stops a human retry cannot fix: the account has to change first. A new user
 * message lifts the other pauses (a timeout, a transport failure, an unknown
 * error), because re-asking in this conversation is an explicit local
 * continuation, never the automatic retry these waits exist to prevent.
 */
const HARD_WAIT = /QUOTA|CREDENTIAL/i

/** A wait's provider retry hint is still in the future. */
function beforeRetry(wait: { retryNotBefore?: string } | undefined, now = Date.now()): boolean {
  const at = wait?.retryNotBefore ? Date.parse(wait.retryNotBefore) : NaN
  return Number.isFinite(at) && now < at
}

/** Whether a model wait is a hard stop that only a route or account change clears. */
export function hardWait(code: string): boolean {
  return HARD_WAIT.test(code)
}

export interface FailureDetail {
  code: string
  /** Sanitized provider code before normalization, kept for diagnosis. */
  originalCode?: string
  /** HTTP status parsed from the failure or its wrapper text. */
  status?: number
}

const SAFE_CODE = /^[A-Z0-9_]{1,40}$/
/** Explicit HTTP wording anywhere in the wrapper (`HTTP 408`, `http status 502`). */
const INLINE_HTTP_STATUS = /\bhttp(?:\s+status)?\s*(\d{3})\b/i
/** A provider wrapper that names the status in parentheses: `request failed (408)`. */
const WRAPPED_STATUS = /\b(?:failed|status|error)\s*\((\d{3})\)/i
/** A bare leading status is only trusted when its wrapper text names a timeout. */
const LEADING_TIMEOUT_STATUS = /^(?:error:\s*)?(\d{3})\s*[:\-–—]\s*(?:timed?\s+out|timeout)\b/i

/** Statuses a provider wrapper may flatten into a generic code. */
function statusCode(status: number, text: string): string | undefined {
  if (status === 408) return 'TIMEOUT'
  if (status === 504) return 'TIMEOUT'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 502 || status === 503) return 'SERVER'
  if (status === 400 || status === 413) return 'INVALID_REQUEST'
  // A bare status without wrapper text is only trusted for explicit HTTP wording.
  return /\bhttp\b/i.test(text) ? `HTTP_${status}` : undefined
}

/**
 * Normalize transport/provider wrappers that hide an HTTP failure behind another
 * code (the incident's `408: Timed out reading request body` arrived as
 * INVALID_REQUEST). Only a real HTTP status or explicit timeout wording matches;
 * incidental digits such as `request parameter 408` never do.
 * @param failure - Provider failure with its optional status and wrapper message.
 * @returns The normalized code plus the sanitized original code and HTTP status.
 */
export function normalizeFailure(failure: { code?: string; message?: string; status?: number }): FailureDetail {
  const code = failure.code ?? 'UNKNOWN'
  const originalCode = SAFE_CODE.test(code) ? code : undefined
  const message = failure.message ?? ''
  const match = INLINE_HTTP_STATUS.exec(message) ?? WRAPPED_STATUS.exec(message) ?? LEADING_TIMEOUT_STATUS.exec(message.trim())
  const status = failure.status ?? (match ? Number(match[1]) : undefined)
  const keep = (next: string): FailureDetail => ({
    code: next,
    ...(originalCode && originalCode !== next ? { originalCode } : {}),
    ...(status !== undefined ? { status } : {}),
  })
  if (hardWait(code)) return keep(code)
  if (status !== undefined) {
    const wrapped = statusCode(status, message)
    if (wrapped) return keep(wrapped)
  }
  // A statusless INVALID_REQUEST keeps its real code: incidental timeout wording
  // in an argument error must not turn it into a retryable TIMEOUT.
  return { code, ...(originalCode && originalCode !== code ? { originalCode } : {}), ...(status !== undefined ? { status } : {}) }
}

/** Normalized failure code only; see `normalizeFailure` for the retained original code/status. */
export function normalizeFailureCode(failure: { code?: string; message?: string; status?: number }): string {
  return normalizeFailure(failure).code
}

/**
 * The waits left after the user explicitly continues this task.
 *
 * Only recoverable waits for this task are lifted; hard stops, provider retry
 * windows and waits belonging to another task remain untouched. A paused
 * Sidekick still stays behind the bounded `leadRecover` path.
 * @param waits - Durable per-role waits of the current control record.
 * @param taskId - The task the user is continuing.
 * @returns The next waits, or undefined when nothing is clearable.
 */
export function userContinuationWaits(waits: ModelControl['waits'], taskId: string, now = Date.now()): ModelControl['waits'] | undefined {
  const lead = waits.lead
  if (lead?.taskId !== taskId || hardWait(lead.code) || beforeRetry(lead, now)) return undefined
  const { lead: _lifted, ...rest } = waits
  return rest
}

/**
 * The waits left after an explicit recovery message on this task.
 *
 * Both roles' recoverable waits for the current task are lifted; hard stops,
 * provider retry windows, non-recoverable codes and other tasks' waits stay.
 * @param waits - Durable per-role waits of the current control record.
 * @param taskId - The task the user is recovering.
 * @param now - Clock for provider retry windows.
 * @returns The next waits, or undefined when nothing is clearable.
 */
export function recoveryContinuationWaits(waits: ModelControl['waits'], taskId: string, now = Date.now()): ModelControl['waits'] | undefined {
  let changed = false
  const next: ModelControl['waits'] = {}
  for (const [role, wait] of Object.entries(waits) as [Role, ModelControl['waits'][Role]][]) {
    if (!wait) continue
    const lift = wait.taskId === taskId && !hardWait(wait.code) && !beforeRetry(wait, now)
      && (role === 'lead' || LEAD_RECOVERABLE.includes(wait.code))
    if (lift) { changed = true; continue }
    next[role] = wait
  }
  return changed ? next : undefined
}

/**
 * Whether an inbox message is an explicit human continuation rather than an
 * automatic wake. A real user source or a local continue control counts; a
 * message without a source counts only when it carries nonempty text (legacy
 * native messages), and an empty or synthetic source is never human.
 */
export function explicitContinuation(message: { source?: { kind?: string }; content?: readonly { type?: string; text?: string }[] }): boolean {
  if (message.source === undefined) return (message.content ?? []).some(block => block.type === 'text' && Boolean(block.text?.trim()))
  return message.source.kind === 'user' || buttonContinuation(message)
}

/** Where a continuation intent came from: a local button, plain chat text, or a native notice. */
export type ContinuationKind = 'button' | 'chat'

/** Whether a message is a Fusion control continuation (button) rather than chat text. */
function buttonContinuation(message: { source?: { kind?: string } }): boolean {
  return message.source?.kind === 'composer-plus-continue' || message.source?.kind === 'plugin:composer-plus-continue'
}

/**
 * Whether a human message is a pure recovery intent: an explicit button or an
 * empty message, or plain text that asks to continue without changing scope.
 * Scope changes ("继续，但改成 28px"), attachments and other human instructions
 * are ordinary input and never clear a Worker wait.
 */
export function recoveryIntent(message: { source?: { kind?: string }; content?: readonly { type?: string; text?: string }[] }): ContinuationKind | undefined {
  if (!explicitContinuation(message)) return undefined
  const blocks = message.content ?? []
  // An attachment makes the message ordinary input even from the continue control.
  if (blocks.some(block => block.type !== 'text')) return undefined
  if (buttonContinuation(message) || !blocks.length) return 'button'
  return isRecoveryMessage(message) ? 'chat' : undefined
}

/** Durable marker that one delivered intent already consumed a resume. */
export const resumeConsumed = (store: SqliteFusionStore, taskId: string, operationId: string): boolean =>
  Boolean(store.readDocument(`workflow-worker-resume:${taskId}:${operationId}`))

/** Consume the durable one-shot marker for a delivered intent; false when already consumed. */
export function consumeResume(store: SqliteFusionStore, taskId: string, operationId: string, causeId: string, childId?: string): boolean {
  if (resumeConsumed(store, taskId, operationId)) return false
  store.writeDocument(`workflow-worker-resume:${taskId}:${operationId}`, 0, { schemaVersion: 1, operationId,
    ...(childId ? { childId } : {}), causeId, at: new Date().toISOString() })
  return true
}
/** Highest seq of a pause or stop request, so a schedule cannot outlive a later pause. */
function pauseSeq(store: SqliteFusionStore, taskId: string): number {
  return store.events(TaskId(taskId)).reduce((max, event) => event.type === 'task/paused' || event.type === 'task/stop-requested'
    ? Math.max(max, event.seq) : max, 0)
}

/** A continuation whose delivery outcome is not yet confirmed is a barrier for every entry point. */
export function pendingDelivery(view: { operation?: ModelControl['operation'] } | undefined): boolean {
  return Boolean(view?.operation && ['prepared', 'dispatching'].includes(view.operation.state))
}

export interface ModelControl {
  schemaVersion: 1
  sessionId: string
  profileDigest: string
  epoch: number
  recoveryEpoch?: number
  /** Lead-cleared recoverable Worker waits for the current task (bounded). */
  leadRecoveries?: { taskId: string; count: number }
  routes: Record<Role, PhysicalRoute>
  waits: Partial<Record<Role, { taskId: string; code: string; at: string; retryNotBefore?: string; quotaResetAt: null;
    /** Sanitized provider code before normalization, for diagnosis. */
    originalCode?: string
    /** HTTP status parsed from the failure or its wrapper text. */
    status?: number }>>
  operation?: { id: string; taskId: string; state: 'prepared' | 'dispatching' | 'delivered' | 'failed'; message?: UserMessage; error?: string
    /** Child the delivered intent was bound to, so a stale intent cannot resume a different child. */
    childId?: string }
  schedule?: { id: string; taskId: string; epoch: number; dueAt: string; userSeq: number; state: 'scheduled' | 'cancelled' | 'fired' | 'failed'; reason?: string
    /** Control mode and pause/stop epoch when the user created the schedule. */
    mode?: string; pauseSeq?: number }
}
export interface ControlView extends ModelControl { revision: number }
export function readModelControl(store: SqliteFusionStore, binding: SessionBinding): ControlView | undefined {
  if (binding.profile.interactionMode !== 'model-like') return undefined
  const row = store.readDocument(`model-control:${binding.sessionId}`)
  if (!row) return { schemaVersion: 1, revision: 0, sessionId: binding.sessionId, profileDigest: binding.profile.digest,
    epoch: 0, routes: { lead: binding.profile.lead, worker: binding.profile.worker }, waits: {} }
  const value = row.value as ModelControl
  if (value.schemaVersion !== 1 || value.sessionId !== binding.sessionId || value.profileDigest !== binding.profile.digest
    || !Number.isSafeInteger(value.epoch) || value.epoch < 0 || !value.routes?.lead || !value.routes.worker || !value.waits) {
    throw new Error('Fusion model control requires reconciliation')
  }
  return { ...value, revision: row.revision }
}

interface Callbacks {
  owner(agent: Agent): { binding: SessionBinding; role: Role } | undefined
  resolve(sessionId: string): Promise<Agent>
  pause(agent: Agent): Promise<void>
  resume(agent: Agent): Promise<void>
  settled(binding: SessionBinding): boolean
}

/** Durable local controls. No provider polling, synthetic user identity, or silent routing fallback. */
export class NativeModelControl {
  readonly #bindings: BindingRepository
  readonly #locks = new Set<string>()
  readonly #pending = new Set<Promise<void>>()
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #dispose: (() => void)[] = []
  #closed = false
  constructor(readonly ctx: Context, readonly store: SqliteFusionStore, readonly callbacks: Callbacks) {
    this.#bindings = new BindingRepository(store)
    this.#dispose.push(ctx.on('agent/request-error', async (payload, next) => {
      const owner = callbacks.owner(payload.agent)
      if (owner?.binding.profile.interactionMode !== 'model-like') return next()
      const normalized = normalizeFailure(payload.failure)
      const failure = normalized.code === payload.failure.code ? payload.failure : { ...payload.failure, code: normalized.code }
      const quota = ['QUOTA', 'QUOTA_EXHAUSTED', 'INSUFFICIENT_QUOTA', 'USAGE_LIMIT_REACHED'].includes(normalized.code)
      if (!quota) {
        const action = await next()
        if (!action && !payload.signal.aborted) this.failure(owner.binding, owner.role, failure, normalized)
        return action
      }
      this.failure(owner.binding, owner.role, failure, normalized)
      payload.agent.cancel({ kind: 'hook', reason: 'Fusion provider quota requires local continuation' }, { keepInbox: true })
      return undefined
    }, { prepend: true }))
    this.#dispose.push(ctx.on('session/event', (session, event) => {
      const messages = event.type === 'user/message' ? [event.data]
        : event.type === 'agent/inbox/spliced' ? event.data.inserted : []
      const humans = messages.filter(explicitContinuation)
      if (!humans.length) return
      const binding = this.#bindings.read(session.id)?.binding
      if (!binding?.selected || binding.profile.interactionMode !== 'model-like') return
      let view = readModelControl(store, binding)!
      // Any new human message, not only a continuation, supersedes a schedule.
      if (view.schedule?.state === 'scheduled' && event.seq > view.schedule.userSeq) this.cancel(binding, bi('新的用户消息已取消定时继续', 'A new user message cancelled the scheduled continuation'))
      view = readModelControl(store, binding)!
      // A delivery whose outcome is still unconfirmed is a barrier: never clear a
      // wait, record a new intent, or let an ordinary message bypass the check.
      if (this.#locks.has(session.id) || pendingDelivery(view)) return
      const { taskId } = binding, worker = view.waits.worker
      // Approval, recovery, budget, stop and unsettled effects gate every intent;
      // an ordinary message never bypasses them or clears a Worker wait.
      if (!this.admission(binding, view, taskId, { explicit: true }).ok) return
      const kinds = humans.map(message => recoveryIntent(message))
      const retry = kinds.every(kind => kind !== undefined)
      // A hard Lead wait (quota/credential) blocks the whole task: a chat message
      // must not record a Worker retry intent or lift anything until the Lead's
      // account is fixed or the route changes.
      const leadHard = view.waits.lead?.taskId === taskId && hardWait(view.waits.lead.code)
      if (leadHard) return
      // The Lead's provider retry window also blocks a chat retry; only the
      // explicit continue button (runContinue with a route change) may bypass it.
      const leadRetry = view.waits.lead?.taskId === taskId && beforeRetry(view.waits.lead)
      if (leadRetry) return
      // A plain chat retry records the already-delivered human message as the one
      // continuation intent, instead of sending a synthetic second turn. A button
      // intent has no chat message, so it stays behind `runContinue`'s single
      // delivery. Duplicate or parallel intents reuse the same recorded id.
      if (retry && adaptiveWorkflow(binding) && worker?.taskId === taskId && LEAD_RECOVERABLE.includes(worker.code)) {
        const state = store.load(taskId)
        if (state?.control.mode === 'running' && state.acceptedChild && !state.lease && state.phase === 'WORKER_RUNNING') {
          // Both a native continue button and chat text are already in the inbox;
          // record that message as the one delivered intent, never a synthetic second turn.
          const id = `chat:${humans[0]!.id}`
          if (view.operation?.id === id) return
          this.write({ ...view, waits: recoveryContinuationWaits(view.waits, taskId) ?? {},
            recoveryEpoch: (view.recoveryEpoch ?? 0) + 1,
            operation: { id, taskId, state: 'delivered', childId: state.acceptedChild } })
          this.resetProgress(taskId)
          return
        }
      }
      // A chat message only lifts this task's recoverable Lead wait; the Worker wait
      // is never cleared here unless the delivered intent above was recorded. A hard
      // Lead wait (quota/credential) stays put: only a route change clears it.
      const lifted = userContinuationWaits(view.waits, taskId)
      if (lifted) this.write({ ...view, waits: lifted, recoveryEpoch: (view.recoveryEpoch ?? 0) + 1 })
    }))
    this.#dispose.push(ctx.on('tools/result', (exec, result) => {
      const owner = exec.agent && callbacks.owner(exec.agent)
      if (owner?.binding.profile.interactionMode !== 'model-like') return undefined
      if (enforcedWorkflow(owner.binding)) return undefined
      const id = `progress:${owner.binding.taskId}:${exec.agent!.id}`, row = store.readDocument(id)
      const prior = row?.value as { fingerprint?: string; count?: number } | undefined
      const shell = isShellTool(exec.name) && !result.isError ? result.value as { exitCode?: unknown; stdout?: unknown; stderr?: unknown } : undefined
      const failedShell = typeof shell?.exitCode === 'number' && shell.exitCode !== 0
      const fingerprint = result.isError || failedShell ? digestOf({ name: exec.name, args: exec.arguments,
        outcome: failedShell ? { exitCode: shell!.exitCode, stdout: shell!.stdout, stderr: shell!.stderr } : result.content }) : undefined
      const count = fingerprint && fingerprint === prior?.fingerprint ? (prior.count ?? 0) + 1 : fingerprint ? 1 : 0
      store.writeDocument(id, row?.revision ?? 0, { fingerprint, count })
      if (count >= 3) this.failure(owner.binding, owner.role, { code: 'NO_PROGRESS', message: 'Three unchanged failed tool attempts; a changed approach is required' })
      return undefined
    }))
    for (const binding of this.#bindings.selected()) this.arm(binding)
  }
  reset(binding: SessionBinding) {
    if (binding.profile.interactionMode !== 'model-like') return
    const id = `model-control:${binding.sessionId}`, row = this.store.readDocument(id)
    this.store.writeDocument(id, row?.revision ?? 0, { schemaVersion: 1, sessionId: binding.sessionId,
      profileDigest: binding.profile.digest, epoch: 0, routes: { lead: binding.profile.lead, worker: binding.profile.worker }, waits: {} })
  }
  write(view: ControlView) {
    const { revision, ...value } = view
    return this.store.writeDocument(`model-control:${view.sessionId}`, revision, value)
  }
  route(binding: SessionBinding, role: Role): PhysicalRoute { return readModelControl(this.store, binding)?.routes[role] ?? binding.profile[role] }
  waiting(binding: SessionBinding, role: Role) {
    const wait = readModelControl(this.store, binding)?.waits[role]
    return wait?.taskId === binding.taskId ? wait : undefined
  }
  /**
   * Clear a role wait the Lead can resolve itself by sending a new instruction: a missing report or
   * transition (WORKFLOW_INCOMPLETE), a repeated unchanged result (NO_PROGRESS), an unclassified
   * error (UNKNOWN) or a transient provider failure (SERVER/TIMEOUT/TRANSPORT/RATE_LIMIT/EMPTY_RESPONSE).
   * At most LEAD_RECOVERIES per task; quota and credential stops are never cleared here.
   */
  leadRecover(binding: SessionBinding, role: Role): boolean {
    const view = readModelControl(this.store, binding)
    const wait = view?.waits[role]
    if (!view || !wait || wait.taskId !== binding.taskId || !LEAD_RECOVERABLE.includes(wait.code)) return false
    // An unconfirmed delivery is a barrier: the Lead must reconcile it before clearing anything.
    if (pendingDelivery(view)) return false
    // The same safety gates as every other intent: never clear a wait while an effect,
    // an inspection, or an approval still holds the task.
    if (!this.callbacks.settled(binding)) return false
    // A provider retry hint is respected: recovering before it would spend the bound and retry too early.
    if (beforeRetry(wait)) return false
    const used = view.leadRecoveries?.taskId === binding.taskId ? view.leadRecoveries.count : 0
    if (used >= LEAD_RECOVERIES) return false
    const { [role]: _cleared, ...waits } = view.waits
    this.write({ ...view, waits, recoveryEpoch: (view.recoveryEpoch ?? 0) + 1, leadRecoveries: { taskId: binding.taskId, count: used + 1 } })
    return true
  }
  /** The role stalled again after the Lead already redirected it LEAD_RECOVERIES times this task. */
  recoveriesExhausted(binding: SessionBinding, role: Role): boolean {
    const view = readModelControl(this.store, binding), wait = view?.waits[role]
    if (!view || !wait || wait.taskId !== binding.taskId || !LEAD_RECOVERABLE.includes(wait.code)) return false
    return (view.leadRecoveries?.taskId === binding.taskId ? view.leadRecoveries.count : 0) >= LEAD_RECOVERIES
  }
  /** Only a claimed human turn, never a timer or a model wake, can resume a pause. */
  admitChat(binding: SessionBinding, retry: boolean): boolean {
    if (this.#closed || this.#locks.has(binding.sessionId)) return false
    const view = readModelControl(this.store, binding)
    if (!view) return this.callbacks.settled(binding)
    const taskId = binding.taskId
    if (!this.admission(binding, view, taskId, { explicit: true }).ok) return false
    const lead = view.waits.lead
    if (lead?.taskId === taskId && (beforeRetry(lead) || (hardWait(lead.code) && !retry))) return false
    const waits = { ...view.waits }
    if (lead?.taskId === taskId) delete waits.lead
    if (retry && waits.worker?.taskId === taskId && hardWait(waits.worker.code) && !beforeRetry(waits.worker)) delete waits.worker
    if (waits.lead !== lead || waits.worker !== view.waits.worker) {
      this.write({ ...view, waits, recoveryEpoch: (view.recoveryEpoch ?? 0) + 1 })
    }
    return true
  }
  blocked(binding: SessionBinding, role: Role): string | undefined {
    const view = readModelControl(this.store, binding)
    if (pendingDelivery(view)) return 'Fusion continuation is pending local delivery confirmation'
    return view?.waits[role]?.taskId === binding.taskId ? `${role} is paused (${view.waits[role]!.code})` : undefined
  }
  /** A fresh claimed message supersedes an interrupted local delivery; never send the old one. */
  settlePriorDelivery(agent: Agent, binding: SessionBinding): boolean {
    if (this.#closed || this.#locks.has(binding.sessionId)) return false
    const view = readModelControl(this.store, binding)
    if (!pendingDelivery(view)) return true
    const operation = view!.operation!
    if (operation.taskId !== binding.taskId || !this.callbacks.settled(binding)) return false
    const evidence = this.store.putArtifact(binding.taskId, Buffer.from(JSON.stringify({
      kind: 'native-inbox-inspection', operationId: operation.id, messageId: operation.message?.id,
      through: agent.session.snapshotEvents().at(-1)?.seq, replayed: false,
    })), 'application/json')
    this.reconcileDelivery(agent, binding, evidence.id)
    return true
  }
  reconcileDelivery(agent: Agent, binding: SessionBinding, evidenceId: string) {
    const view = readModelControl(this.store, binding), operation = view?.operation
    if (!view || !operation || !['prepared', 'dispatching'].includes(operation.state)) return
    const delivered = operation.message && agent.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => message.id === operation.message!.id))
    this.write({ ...view, operation: { ...operation, state: delivered ? 'delivered' : 'failed',
      error: `Delivery inspected; evidence ${evidenceId}. No automatic replay.` } })
  }
  failure(binding: SessionBinding, role: Role, failure: LlmFailure, detail: FailureDetail = normalizeFailure(failure)) {
    const view = readModelControl(this.store, binding)!
    const ms = failure.providerRetryAfterMs
    this.write({ ...view, waits: { ...view.waits, [role]: { taskId: binding.taskId, code: detail.code,
      at: new Date().toISOString(), quotaResetAt: null,
      ...(detail.originalCode ? { originalCode: detail.originalCode } : {}),
      ...(detail.status !== undefined ? { status: detail.status } : {}),
      ...(ms !== undefined && Number.isFinite(ms) && ms >= 0 && ms < 8.64e15 - Date.now()
        ? { retryNotBefore: new Date(Date.now() + ms).toISOString() } : {}) } },
      ...(view.schedule ? { schedule: { ...view.schedule, state: 'cancelled', reason: bi('模型仍不可用；不会重复自动请求', 'The model is still unavailable; no further automatic request') } } : {}) })
    this.clearTimer(binding.sessionId)
  }
  private require(sessionId: string, taskId: string, revision: number) {
    const saved = this.#bindings.read(sessionId)
    if (!saved?.binding.selected || saved.binding.taskId !== taskId) throw new Error(bi('任务已变化，请刷新状态', 'The task changed; refresh the status'))
    const view = readModelControl(this.store, saved.binding)
    if (!view || view.revision !== revision) throw new Error(bi('恢复状态已变化，请刷新后重试', 'The recovery state changed; refresh and retry'))
    if (this.store.load(saved.binding.taskId)?.control.mode === 'completed') throw new Error(bi('任务已经完成', 'The task is already finished'))
    return { binding: saved.binding, view, bindingRevision: saved.revision }
  }
  private userSeq(agent: Agent) { return agent.session.snapshotEvents().findLast(event => event.type === 'user/message'
    && (!event.data.source || event.data.source.kind === 'user') || event.type === 'agent/inbox/spliced'
    && event.data.inserted.some(message => !message.source || message.source.kind === 'user'))?.seq ?? 0 }
  cancel(binding: SessionBinding, reason = bi('已取消定时继续', 'Scheduled continuation cancelled')) {
    const view = readModelControl(this.store, binding)
    if (view?.schedule?.state === 'scheduled') this.write({ ...view, schedule: { ...view.schedule, state: 'cancelled', reason } })
    this.clearTimer(binding.sessionId)
  }
  async schedule(sessionId: string, taskId: string, revision: number, dueAt: string) {
    const time = Date.parse(dueAt)
    if (!Number.isFinite(time) || time <= Date.now()) throw new Error(bi('请选择未来的继续时间', 'Choose a time in the future'))
    const { binding } = this.require(sessionId, taskId, revision)
    const agent = await this.callbacks.resolve(sessionId)
    const { view } = this.require(sessionId, taskId, revision)
    if (agent.status !== 'idle' || !this.callbacks.settled(binding)) throw new Error(bi('等待当前操作停止并核对结果后再设置定时继续', 'Wait for the current operation to stop and check it before scheduling'))
    if (view.operation && ['prepared', 'dispatching'].includes(view.operation.state)) throw new Error(bi('请先检查上次继续操作的投递结果', 'Check the delivery of the last continuation first'))
    if (!Object.values(view.waits).some(wait => wait?.taskId === taskId)) throw new Error(bi('只有等待模型恢复的任务可以定时继续', 'Only a task waiting for its model can be scheduled'))
    // A scheduled continuation must respect both roles' retry times.
    if (Object.values(view.waits).some(wait => wait?.taskId === taskId && beforeRetry(wait, time))) {
      throw new Error(bi('该时间早于服务商建议的重试时间', 'That time is earlier than the provider retry hint'))
    }
    this.write({ ...view, schedule: { id: randomUUID(), taskId, epoch: view.epoch, dueAt: new Date(time).toISOString(),
      userSeq: this.userSeq(agent), state: 'scheduled', mode: this.store.load(TaskId(taskId))?.control.mode,
      pauseSeq: pauseSeq(this.store, taskId) } })
    this.arm(binding)
  }
  continue(sessionId: string, taskId: string, revision: number, change?: { role: Role; route: PhysicalRoute }, scheduledId?: string): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('Fusion runtime is closing'))
    const pending = this.runContinue(sessionId, taskId, revision, change, scheduledId)
    this.#pending.add(pending)
    void pending.finally(() => this.#pending.delete(pending)).catch(() => undefined)
    return pending
  }
  /**
   * Shared admission for the button, switch-role, schedule and auto paths.
   * `explicit` intents (a local button, switch-role, chat) may clear a hard or
   * backing-off wait for this task and start from a paused task; `auto` intents
   * (scheduled fire) must find the task still running, no hard stop and no
   * active provider retry window. Returns the reason a new intent cannot be
   * admitted, or ok when the caller may prepare one.
   */
  admission(binding: SessionBinding, view: ControlView, taskId: string, opts: { explicit: boolean; change?: { role: Role }; now?: number }):
    { ok: false; reason: string } | { ok: true } {
    if (pendingDelivery(view)) return { ok: false, reason: bi('上次继续操作的投递结果未知；请检查会话，不会自动重复发送', 'Delivery of the last continuation is unknown; check the conversation. Nothing is resent automatically') }
    const now = opts.now ?? Date.now()
    for (const [role, wait] of Object.entries(view.waits) as [Role, ModelControl['waits'][Role]][]) {
      if (!wait || wait.taskId !== taskId) continue
      // Only an explicit local intent may clear a hard stop; a quota or credential
      // limit is never resumed automatically.
      if (hardWait(wait.code)) {
        if (!opts.explicit) return { ok: false, reason: bi('额度或凭据限制不会自动恢复', 'A quota or credential stop is not resumed automatically') }
        continue
      }
      // A transient wait keeps its provider retry window even for a local retry: only a
      // route change for that same role starts over with a different account.
      if (beforeRetry(wait, now) && opts.change?.role !== role) return { ok: false, reason: bi('服务商建议的重试时间尚未到达', 'The provider retry time has not arrived yet') }
    }
    const state = this.store.load(binding.taskId)
    // A task record may not exist yet (a bare control fixture); then only the waits gate.
    if (state) {
      if (state.control.mode === 'completed' || state.control.mode === 'cancelled') return { ok: false, reason: bi('任务已结束', 'The task has ended') }
      if (state.control.mode === 'stop-requested') return { ok: false, reason: bi('用户已请求停止该任务', 'The user requested that this task stop') }
      if (state.control.recovering || state.control.outcomeUnknown) return { ok: false, reason: bi('上次操作的结果尚未确认，不会重复执行', 'The previous result is uncertain; nothing will be replayed') }
      if (state.control.pendingApprovalIds.length) return { ok: false, reason: bi('还有待处理的原生审批，继续不会代替批准', 'A native approval is pending; continuing does not approve it') }
      if (state.control.budgetBlocked) return { ok: false, reason: bi('预算已阻止继续', 'The budget blocks continuing') }
      if (!opts.explicit && state.control.mode !== 'running') return { ok: false, reason: bi('用户主动暂停或停止了任务，自动继续不会恢复它', 'The user paused or stopped the task; an automatic continuation does not resume it') }
    }
    // An explicit local intent may lift a pause; it must still find the writer quiescent.
    if (!this.callbacks.settled(binding)) return { ok: false, reason: bi('当前操作尚未静止，请先核对结果', 'The current operation has not settled; check its result first') }
    return { ok: true }
  }
  private async runContinue(sessionId: string, taskId: string, revision: number, change?: { role: Role; route: PhysicalRoute }, scheduledId?: string) {
    if (this.#locks.has(sessionId)) throw new Error(bi('当前会话正在恢复，请稍候', 'This conversation is recovering; please wait'))
    this.#locks.add(sessionId)
    try {
      const initial = this.require(sessionId, taskId, revision)
      const agent = await this.callbacks.resolve(sessionId)
      const userSeq = this.userSeq(agent)
      let { view, binding } = this.require(sessionId, taskId, revision)
      if (pendingDelivery(view)) {
        const messageId = view.operation!.message?.id
        const delivered = messageId && agent.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'
          && event.data.inserted.some(message => message.id === messageId))
        if (delivered) { this.write({ ...view, operation: { ...view.operation!, state: 'delivered' } }); return }
        throw new Error(bi('上次继续操作的投递结果未知；请检查会话，不会自动重复发送', 'Delivery of the last continuation is unknown; check the conversation. Nothing is resent automatically'))
      }
      const scheduled = Boolean(scheduledId)
      const schedule = view.schedule
      // A schedule is bound to the control mode and pause epoch it was created in:
      // a task paused or stopped after scheduling never resumes from the timer, while
      // a running task retrying a quota wait once still does.
      const scheduledState = this.store.load(TaskId(taskId))
      const pausedAfterSchedule = Boolean(scheduledState && scheduledState.control.mode !== 'running')
        || schedule?.mode !== scheduledState?.control.mode || schedule?.pauseSeq !== pauseSeq(this.store, taskId)
      if (scheduled && (!schedule || schedule.id !== scheduledId || schedule.state !== 'scheduled'
        || schedule.epoch !== view.epoch || schedule.userSeq !== userSeq || agent.status !== 'idle'
        || pausedAfterSchedule
        || Object.values(view.waits).some(wait => wait?.taskId === taskId && beforeRetry(wait)))) {
        this.cancel(binding, bi('任务状态已变化，定时继续已取消', 'The task changed; the scheduled continuation was cancelled')); return
      }
      // Every `runContinue` intent is user-initiated (button, role switch or a user-created schedule);
      // a schedule already passed its own epoch/retry guards above and may retry a hard wait once.
      const admitted = this.admission(binding, view, taskId, { explicit: true, change })
      if (!admitted.ok) throw new Error(admitted.reason)
      // Native pause drains both agents and native effects before committing a route.
      await this.callbacks.pause(agent)
      const current = this.#bindings.read(sessionId)
      if (current?.revision !== initial.bindingRevision || this.userSeq(agent) !== userSeq) throw new Error(bi('暂停期间任务或用户消息已变化，请刷新', 'The task or messages changed while paused; refresh'))
      ;({ view, binding } = this.require(sessionId, taskId, revision))
      if (!this.callbacks.settled(binding)) {
        const text = unsettledContinuationError(Boolean(change))
        throw new Error(bi(text.zh, text.en))
      }
      const state = this.store.load(binding.taskId)
      const operation = { id: randomUUID(), taskId, state: 'prepared' as const, ...(state?.acceptedChild ? { childId: state.acceptedChild } : {}) }
      const message = createUserMessage({ content: [{ type: 'text', text: `Continue the existing Fusion task ${taskId} from its saved state. Read fusion_read_state if needed. Preserve accepted constraints and inspect uncertain effects before replay. Local continuation operation: ${operation.id}.` }],
        source: { kind: FUSION_SOURCE_KIND, form: 'notice', summary: bi('继续当前任务', 'Continue the current task') } })
      view = { ...view, epoch: view.epoch + (change ? 1 : 0), recoveryEpoch: (view.recoveryEpoch ?? 0) + 1,
        routes: change ? { ...view.routes, [change.role]: change.route } : view.routes,
        waits: change ? Object.fromEntries(Object.entries(view.waits).filter(([role]) => role !== change.role)) : {},
        operation: { ...operation, message },
        ...(view.schedule ? { schedule: { ...view.schedule, state: scheduled ? 'fired' : 'cancelled' } } : {}) }
      view.revision = this.write(view)
      this.resetProgress(taskId)
      this.clearTimer(sessionId)
      try {
        await this.callbacks.resume(agent)
        if (this.#closed || this.userSeq(agent) !== userSeq) throw new Error(bi('恢复期间出现新消息或插件已退出', 'A new message arrived or the plugin exited during recovery'))
        view = { ...view, operation: { ...view.operation!, state: 'dispatching' } }
        view.revision = this.write(view)
        agent.send(message, 'next-turn', true)
        const delivered = agent.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'
          && event.data.inserted.some(item => item.id === message.id))
        if (!delivered) throw new Error(bi('继续消息未获得原生收件箱确认；不会自动重发', 'The native inbox did not confirm the continuation; it is not resent automatically'))
        this.write({ ...view, operation: { ...view.operation!, state: 'delivered' } })
      } catch (error) {
        if (view.operation?.state === 'prepared') this.write({ ...view, operation: { ...view.operation, state: 'failed', error: String(error) } })
        throw error
      }
    } finally { this.#locks.delete(sessionId) }
  }
  private resetProgress(taskId: string) {
    for (const id of this.store.listDocumentIds(`progress:${taskId}:`)) {
      const row = this.store.readDocument(id)!
      this.store.writeDocument(id, row.revision, { count: 0 })
    }
    for (const id of this.store.listDocumentIds(`workflow-progress:${taskId}:`)) {
      const row = this.store.readDocument(id)!
      this.store.writeDocument(id, row.revision, { schemaVersion: 1, milestone: '', recent: [] })
    }
  }
  private clearTimer(sessionId: string) { clearTimeout(this.#timers.get(sessionId)); this.#timers.delete(sessionId) }
  private arm(binding: SessionBinding) {
    this.clearTimer(binding.sessionId)
    if (this.#closed || binding.profile.interactionMode !== 'model-like') return
    const view = readModelControl(this.store, binding)!, schedule = view.schedule
    if (schedule?.state !== 'scheduled') return
    // A restored or existing schedule still respects every role's provider hint.
    const delay = Math.max(0, Date.parse(schedule.dueAt) - Date.now(),
      ...Object.values(view.waits).map(wait => wait?.taskId === schedule.taskId && beforeRetry(wait)
        ? Date.parse(wait.retryNotBefore!) - Date.now() : 0))
    const timer = setTimeout(() => {
      this.#timers.delete(binding.sessionId)
      const current = this.#bindings.read(binding.sessionId)?.binding
      if (!current?.selected || current.taskId !== schedule.taskId || this.store.load(current.taskId)?.control.mode === 'completed') {
        if (current?.selected && current.profile.interactionMode === 'model-like') this.cancel(current, bi('任务已结束或切换', 'The task ended or changed'))
        return
      }
      if (delay > 60_000) { this.arm(current); return }
      const fresh = readModelControl(this.store, current)!
      void this.continue(current.sessionId, current.taskId, fresh.revision, undefined, schedule.id).catch(error => {
        const latest = readModelControl(this.store, current)!
        if (latest.schedule?.id === schedule.id && latest.schedule.state === 'scheduled') this.write({ ...latest,
          schedule: { ...latest.schedule, state: 'failed', reason: String(error) } })
      })
    }, Math.min(delay, 60_000))
    timer.unref(); this.#timers.set(binding.sessionId, timer)
  }
  async close() {
    this.#closed = true
    for (const id of this.#timers.keys()) this.clearTimer(id)
    this.#dispose.forEach(dispose => dispose())
    await Promise.allSettled(this.#pending)
  }
}
