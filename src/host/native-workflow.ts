import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { digestOf } from '../digest.js'
import type { Role } from '../contracts.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import type { SessionBinding } from './bindings.js'
import { isShellTool } from './shell.js'
import { FUSION_SOURCE_KIND } from '../message-source.js'

export const enforcedWorkflow = (binding: SessionBinding) => binding.profile.workflowPolicy === 'enforced-v1' || binding.profile.workflowPolicy === 'enforced-v2' || binding.profile.workflowPolicy === 'enforced-v3'
/** v3 keeps every v2 mechanism and adds role separation (see native-role-sandbox). */
export const adaptiveWorkflow = (binding: SessionBinding) => binding.profile.workflowPolicy === 'enforced-v2' || binding.profile.workflowPolicy === 'enforced-v3'

export interface ProgressWindow {
  schemaVersion: 1
  milestone: string
  recent: string[]
  tinyRead?: { path: string; count: number }
}
export interface ProgressObservation {
  milestone: string
  fingerprint?: string
  tinyPath?: string
  role: Role
}

/**
 * Task-local workflow diagnostics: cheap, persisted counters of the round trips
 * that cost the Lead tokens. They are never a request ledger: a bridged
 * `agy_tool` replay repeats output the model already saw and is not counted.
 */
export interface WorkflowDiagnostics {
  schemaVersion: 1
  taskId: string
  /** Failed fusion_delegate validations that never produced a work order. */
  delegateFailures: number
  /** Consecutive identical successful read results within one milestone. */
  repeatedReads: number
  /** Effective checkpoint reviews: a reviewed verdict was recorded, not a stale refusal. */
  checkpointReviews: number
  /** Lead tool replies by delivery kind, counted separately. */
  waitSlices: number
  consultations: number
  userSteering: number
  /** Last successful read, to count identical consecutive reads in the same milestone. */
  lastRead?: { milestone: string; fingerprint: string }
}

export type BridgeDelegateFailure = 'unknown-wrapper' | 'ambiguous' | 'timed-out' | 'worker-inactive'

interface BridgeFailureRecord {
  schemaVersion: 1
  taskId: string
  role: 'lead'
  kind: BridgeDelegateFailure
  at: string
  repaired?: boolean
  resolved?: boolean
  /** Work order that owned the task when a sticky pause was recorded; a new one resolves it. */
  workOrderId?: string
  /** Latest human message sequence at the failure; a later human message allows plain-language continuation. */
  userSeq?: number
}

/** The bridge rejected the MCP wrapper before any handoff was dispatched. */
const UNKNOWN_WRAPPER_FAILURE = /^(?:Error: )?agy tool call_mcp_tool failed: unknown tool: "call_mcp_tool"(?: — check spelling)?$/
/** The MCP bridge call expired; the Host cannot know whether the tool ran or was merely queued. */
const BRIDGE_TIMEOUT_FAILURE = /^(?:Error: )?agy tool call_mcp_tool failed: MCP tool call to server "[^"]+" timed out after .*context deadline exceeded$/
/** `fusion_wait` refused because no Worker handoff is active; waiting again cannot change that. */
const NO_ACTIVE_WORKER = /^(?:Error: )?No active Worker handoff; send specific feedback before waiting again$/
/** Control tools whose bridged call may have executed before the bridge reported a timeout. */
const BRIDGE_CONTROL_TOOLS = new Set(['fusion_delegate', 'fusion_delegate_text', 'fusion_rework', 'fusion_wait'])

/**
 * Classifies a failed `agy_tool` replay that must pause the Lead instead of being retried:
 * only the exact unknown-wrapper rejection is repairable, a bridged control timeout or a
 * refused `fusion_wait` without an active handoff pauses without a Host repair.
 */
export function bridgeDelegateFailure(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): BridgeDelegateFailure | undefined {
  if (exec.name !== 'agy_tool') return undefined
  const tool = (exec.arguments as { tool?: unknown } | undefined)?.tool
  if (typeof tool !== 'string' || !BRIDGE_CONTROL_TOOLS.has(tool)) return undefined
  const text = result.content.map(block => block.type === 'text' ? block.text : '').join(' ').trim()
  // A refused fusion_wait is reported without the error flag by the Host tool layer.
  if (tool === 'fusion_wait' && NO_ACTIVE_WORKER.test(text)) return 'worker-inactive'
  if (!result.isError) return undefined
  if (UNKNOWN_WRAPPER_FAILURE.test(text)) return tool === 'fusion_delegate' || tool === 'fusion_delegate_text' ? 'unknown-wrapper' : undefined
  if (BRIDGE_TIMEOUT_FAILURE.test(text)) return 'timed-out'
  return tool === 'fusion_delegate' || tool === 'fusion_delegate_text' ? 'ambiguous' : undefined
}

export function observationFingerprint(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): string | undefined {
  if (exec.name !== 'agy_tool' || !result.isError) return undefined
  const text = result.content.map(block => block.type === 'text' ? block.text : '').join(' ')
  return text.includes('Workspace writer is ') && text.includes('this Agent is read-only')
    ? digestOf({ name: 'agy_tool', failure: 'workspace-writer-lease' }) : undefined
}

/** Results, not model explanations, drive this bounded and persistable detector. */
export function advanceProgress(previous: ProgressWindow | undefined, observation: ProgressObservation): { window: ProgressWindow; stalled: boolean } {
  const prior = previous?.milestone === observation.milestone ? previous : undefined
  const recent = [...(prior?.recent ?? []), observation.fingerprint ?? ''].slice(-8)
  const tinyRead = observation.tinyPath ? { path: observation.tinyPath,
    count: prior?.tinyRead?.path === observation.tinyPath ? prior.tinyRead.count + 1 : 1 } : undefined
  return { window: { schemaVersion: 1, milestone: observation.milestone, recent, ...(tinyRead ? { tinyRead } : {}) },
    stalled: Boolean(observation.fingerprint && recent.filter(item => item === observation.fingerprint).length >= 3
      || tinyRead && tinyRead.count >= (observation.role === 'lead' ? 12 : 32)) }
}

/** Only public execution results and durable task facts enter the workflow controller. */
export class NativeWorkflow {
  constructor(readonly store: SqliteFusionStore) {}

  milestone(binding: SessionBinding): string {
    const state = this.store.load(binding.taskId)!
    const runtime = this.store.readDocument(`runtime:${binding.taskId}`)?.value as { briefRevision?: number; submitted?: unknown; takeover?: boolean } | undefined
    const control = adaptiveWorkflow(binding) ? this.store.readDocument(`model-control:${binding.sessionId}`)?.value as { recoveryEpoch?: number } | undefined : undefined
    return digestOf({ order: state.currentWorkOrder?.id, revision: state.currentWorkOrder?.revision,
      brief: runtime?.briefRevision, submitted: runtime?.submitted, takeover: runtime?.takeover,
      phase: state.phase, report: state.validatedReport, review: state.reviewResult,
      ...(adaptiveWorkflow(binding) ? { recoveryEpoch: control?.recoveryEpoch ?? 0 } : {}) })
  }

  observe(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, binding: SessionBinding, role: Role, read: boolean): boolean {
    // Required recovery pagination and a live job wait must neither spend nor erase the window.
    if (exec.name === 'fusion_read_state' || exec.name === 'job_output') return false
    this.#observeBridgeHandoff(exec, result, binding, role)
    // A successful bridge wait slice is expected to repeat. Match the active
    // handoff so errors, stale receipts and unrelated reads remain observable.
    const tool = exec.name === 'agy_tool' ? (exec.arguments as { tool?: unknown } | undefined)?.tool : exec.name
    const text = result.content.find(block => block.type === 'text')?.text
    // Diagnostics are task-local counters, not a request ledger: a bridged
    // agy_tool replay repeats output the model already saw, so it is excluded.
    const counted = exec.name !== 'agy_tool'
    if (counted) this.#observeDiagnostics(exec, result, binding, role, tool, text)
    if (role === 'lead' && !result.isError && tool === 'fusion_wait') {
      if (text) {
        let reply: { status?: unknown; delivery?: unknown; childId?: unknown; messageId?: unknown } | undefined
        try { reply = JSON.parse(text) } catch { /* ordinary tool output */ }
        if (reply?.status === 'worker-running' && reply.delivery === 'wait-slice') {
          const state = this.store.load(binding.taskId)
          if (state?.phase === 'WORKER_RUNNING' && state.currentWorkOrder && state.control.mode === 'running'
            && state.acceptedChild && state.acceptedChild === reply.childId && state.acceptedMessageId === reply.messageId) return false
        }
        if (reply?.status === 'checks-running' && reply.delivery === 'wait-slice') {
          const state = this.store.load(binding.taskId)
          if (state?.phase === 'WORKER_RUNNING' && state.currentWorkOrder && state.control.mode === 'running'
            && state.acceptedChild && state.acceptedChild === reply.childId) return false
        }
      }
    }
    const id = `workflow-progress:${binding.taskId}:${exec.agent!.id}`, row = this.store.readDocument(id)
    const shell = isShellTool(exec.name) && !result.isError ? result.value as { exitCode?: unknown } : undefined
    const failed = result.isError || typeof shell?.exitCode === 'number' && shell.exitCode !== 0
    const args = exec.arguments as { file_path?: string; path?: string; limit?: number }
    const stable = observationFingerprint(exec, result)
    const fingerprint = stable
      ?? (failed || read || exec.name.startsWith('fusion_')
        ? digestOf({ name: exec.name, args: exec.arguments, error: result.isError, content: result.content }) : undefined)
    const milestone = this.milestone(binding)
    // Advancing through a file is real progress, however inefficient. Frozen v1
    // retains its old slicing detector; v2 only interrupts repeated outcomes.
    const tinyPath = !adaptiveWorkflow(binding) && !failed && exec.name === 'read' && typeof args.limit === 'number' && args.limit <= 2
      ? args.file_path ?? args.path : undefined
    // Only the Lead's repeated reads are a delegation concern; Worker reads are its own work.
    if (counted && role === 'lead' && read && !failed && fingerprint) this.#observeRepeatedRead(binding, milestone, fingerprint)
    const next = advanceProgress(row?.value as ProgressWindow | undefined, {
      milestone, fingerprint, tinyPath, role,
    })
    this.store.writeDocument(id, row?.revision ?? 0, next.window)
    return next.stalled
  }

  /** Task-local diagnostics counters for validation failures, checkpoint reviews and wait replies. */
  #observeDiagnostics(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, binding: SessionBinding,
    role: Role, tool: unknown, text: string | undefined): void {
    if (!text) return
    let reply: { status?: unknown; delivery?: unknown; verdict?: unknown } | undefined
    try { reply = JSON.parse(text) } catch { return /* ordinary tool output */ }
    // Only an actual Lead control reply counts: a Worker tool or an ordinary
    // message that happens to contain the same words is never a wait slice.
    if (role !== 'lead' || result.isError) return
    if (tool === 'fusion_checkpoint_review' && typeof reply?.verdict === 'string') {
      // Only a recorded verdict is effective; a stale refusal is not a review.
      this.#record(binding, current => ({ ...current, checkpointReviews: current.checkpointReviews + 1 }))
      return
    }
    if (tool !== 'fusion_wait' || !['worker-running', 'checks-running'].includes(String(reply?.status))) return
    if (reply?.delivery === 'wait-slice') {
      this.#record(binding, current => ({ ...current, waitSlices: current.waitSlices + 1 }))
    } else if (reply?.delivery === 'consultation') {
      this.#record(binding, current => ({ ...current, consultations: current.consultations + 1 }))
    } else if (reply?.delivery === 'user-steering') {
      this.#record(binding, current => ({ ...current, userSteering: current.userSteering + 1 }))
    }
  }

  /**
   * Count a fusion_delegate field-validation rejection at the site that rejects
   * it (before any work order exists), not every pre-order failure: a dispatch
   * failure after the order was persisted is an outcome, not a typo.
   */
  recordDelegateValidationFailure(binding: SessionBinding): void {
    this.#record(binding, current => ({ ...current, delegateFailures: current.delegateFailures + 1 }))
  }

  /** Count identical consecutive successful reads within the same durable milestone. */
  #observeRepeatedRead(binding: SessionBinding, milestone: string, fingerprint: string): void {
    this.#record(binding, current => {
      const same = current.lastRead?.milestone === milestone && current.lastRead.fingerprint === fingerprint
      return { ...current, repeatedReads: current.repeatedReads + (same ? 1 : 0), lastRead: { milestone, fingerprint } }
    })
  }

  /** Persisted task-local diagnostics counters (never a request ledger). */
  diagnostics(binding: SessionBinding): WorkflowDiagnostics {
    const value = this.store.readDocument(`workflow-diagnostics:${binding.taskId}`)?.value as Partial<WorkflowDiagnostics> | undefined
    return { schemaVersion: 1, taskId: binding.taskId, delegateFailures: value?.delegateFailures ?? 0,
      repeatedReads: value?.repeatedReads ?? 0, checkpointReviews: value?.checkpointReviews ?? 0,
      waitSlices: value?.waitSlices ?? 0, consultations: value?.consultations ?? 0, userSteering: value?.userSteering ?? 0,
      ...(value?.lastRead ? { lastRead: value.lastRead } : {}) }
  }

  #record(binding: SessionBinding, patch: (current: WorkflowDiagnostics) => WorkflowDiagnostics): void {
    const id = `workflow-diagnostics:${binding.taskId}`, row = this.store.readDocument(id)
    this.store.writeDocument(id, row?.revision ?? 0, patch(this.diagnostics(binding)))
  }

  /** Records a rejected bridge handoff (enforced-v3 Lead) until a work order exists. */
  #observeBridgeHandoff(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, binding: SessionBinding, role: Role): void {
    if (role !== 'lead' || binding.profile.workflowPolicy !== 'enforced-v3') return
    const state = this.store.load(binding.taskId)
    if (!state) return
    const failure = bridgeDelegateFailure(exec, result)
    if (failure) {
      const userSeq = exec.agent?.session.snapshotEvents().findLast(event => event.type === 'user/message'
        && (event.data.source === undefined || event.data.source.kind === 'user'))?.seq
      this.blockBridge(binding, failure, failure === 'unknown-wrapper' || failure === 'ambiguous' ? undefined : state.currentWorkOrder?.id, userSeq)
      return
    }
    // A non-sticky marker is cleared once a work order exists; a sticky pause clears only
    // when a new work order replaces the one recorded at the failure.
    if (state.currentWorkOrder && (exec.name === 'agy_tool' || exec.name.startsWith('fusion_'))) {
      this.clearBridgeForWorkOrder(binding, state.currentWorkOrder.id)
    }
  }

  /** One local replanning opportunity, not an immediate request for user intervention. */
  repairProgress(agent: Agent, binding: SessionBinding, role: Role): boolean {
    if (!adaptiveWorkflow(binding)) return false
    const id = `workflow-replan:${binding.taskId}:${agent.id}:${this.milestone(binding)}`
    if (this.store.readDocument(id)) return false
    this.store.writeDocument(id, 0, { schemaVersion: 1, role, at: new Date().toISOString() })
    const progressId = `workflow-progress:${binding.taskId}:${agent.id}`, row = this.store.readDocument(progressId)
    this.store.writeDocument(progressId, row?.revision ?? 0, { schemaVersion: 1, milestone: this.milestone(binding), recent: [] })
    agent.send(createUserMessage({ source: { kind: FUSION_SOURCE_KIND, form: 'notice', summary: 'Fusion 检测到重复结果，正在调整执行方式' },
      content: [{ type: 'text', text: 'The runtime detected repeated unchanged tool results. Use the evidence already collected and change the approach instead of repeating those calls. Continue the current task; delegate broad work if useful. Another unchanged cycle will pause this role without discarding progress.' }] }), 'next-step', false)
    return true
  }

  denyEffect(binding: SessionBinding): string {
    const id = `workflow-effect-denied:${binding.taskId}`
    if (!this.store.readDocument(id)) this.store.writeDocument(id, 0, { schemaVersion: 1, taskId: binding.taskId })
    return 'FUSION_LEAD_READ_ONLY: execution belongs to the Sidekick. Use fusion_delegate for workspace changes or commands; fusion_explore for investigation. Lead takeover requires a current implementation report and a recorded rework review.'
  }

  /**
   * Records a bridge failure. Sticky kinds (timed-out, worker-inactive) pause until a later
   * human message or a replaced work order; an unknown wrapper upgrades once to ambiguous.
   */
  blockBridge(binding: SessionBinding, kind: BridgeDelegateFailure,
    workOrderId?: string, userSeq?: number): void {
    const id = `workflow-stop:${binding.taskId}:bridge:blocked`, row = this.store.readDocument(id)
    const prior = row?.value as BridgeFailureRecord | undefined
    const record = (next: BridgeDelegateFailure): BridgeFailureRecord => ({ schemaVersion: 1, taskId: binding.taskId, role: 'lead',
      at: new Date().toISOString(), kind: next, ...(workOrderId ? { workOrderId } : {}), ...(userSeq === undefined ? {} : { userSeq }) })
    const sticky = kind === 'timed-out' || kind === 'worker-inactive'
    if (prior && prior.resolved !== true) {
      if (sticky) {
        if (prior.kind === kind) return
        this.store.writeDocument(id, row!.revision, record(kind))
        return
      }
      // unknown-wrapper and ambiguous never downgrade a sticky pause, and ambiguous is final.
      if (prior.kind !== 'unknown-wrapper' || kind === 'unknown-wrapper') return
      this.store.writeDocument(id, row!.revision, record(kind))
      return
    }
    this.store.writeDocument(id, row?.revision ?? 0, record(kind))
  }

  /** The unresolved bridge failure, whether its one Host repair was spent, and its resolution keys. */
  bridgeState(binding: SessionBinding): { failure: BridgeDelegateFailure; repaired: boolean
    workOrderId?: string; userSeq?: number } | undefined {
    const value = this.store.readDocument(`workflow-stop:${binding.taskId}:bridge:blocked`)?.value as BridgeFailureRecord | undefined
    if (!value || value.resolved === true) return undefined
    return { failure: value.kind, repaired: value.repaired === true,
      ...(value.workOrderId ? { workOrderId: value.workOrderId } : {}),
      ...(value.userSeq === undefined ? {} : { userSeq: value.userSeq }) }
  }

  bridgeBlocked(binding: SessionBinding): boolean {
    return this.bridgeState(binding) !== undefined
  }

  /** Clears a bridge marker once a work order actually exists and no sticky pause is active. */
  clearBridgeForWorkOrder(binding: SessionBinding, workOrderId: string): void {
    const state = this.bridgeState(binding)
    if (!state || (state.failure !== 'timed-out' && state.failure !== 'worker-inactive')) this.clearBridgeBlock(binding, workOrderId)
  }

  /** Marks the single Host repair as spent so no later user message or recovery epoch repeats it. */
  markBridgeRepaired(binding: SessionBinding): void {
    const id = `workflow-stop:${binding.taskId}:bridge:blocked`, row = this.store.readDocument(id)
    if (!row) return
    this.store.writeDocument(id, row.revision, { ...row.value as BridgeFailureRecord, repaired: true })
  }

  /** A work order clears the block. */
  clearBridgeBlock(binding: SessionBinding, workOrderId?: string): void {
    const id = `workflow-stop:${binding.taskId}:bridge:blocked`, row = this.store.readDocument(id)
    if (!row) return
    const value = row.value as BridgeFailureRecord
    if (value.resolved === true) return
    if (workOrderId && value.workOrderId && value.workOrderId !== workOrderId) return
    this.store.writeDocument(id, row.revision, { ...value, resolved: true })
  }

  deniedEffect(binding: SessionBinding): boolean { return Boolean(this.store.readDocument(`workflow-effect-denied:${binding.taskId}`)) }

  /** At most one repair generation per role and durable milestone, surviving reloads. */
  repairStop(agent: Agent, binding: SessionBinding, role: Role, instruction: string, consultationSeq?: number): boolean {
    const key = consultationSeq === undefined ? this.milestone(binding) : `consultation:${consultationSeq}`
    const id = `workflow-stop:${binding.taskId}:${agent.id}:${key}`
    if (this.store.readDocument(id)) return false
    this.store.writeDocument(id, 0, { schemaVersion: 1, role, at: new Date().toISOString() })
    agent.send(createUserMessage({ source: { kind: FUSION_SOURCE_KIND, form: 'notice', summary: 'Fusion 工作流尚未完成' },
      content: [{ type: 'text', text: instruction }] }), 'next-step', false)
    return true
  }
}
