import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { bi } from '../bilingual.js'
import { FUSION_SOURCE_KIND } from '../message-source.js'
import { NativeWorkerNotices } from './native-worker-notices.js'
import { SessionId as NativeSessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AuthorityAction, Digest, ExplorationReport, ForemanAssessment, ForemanDisposition, ForemanFinding, FusionEvent, PairProfile, PhysicalRoute, PlanReviewCandidate, PlanReviewCheckDefinition, PlanReviewRecord, RequirementCoverage, Role, RuntimeHandle, TaskId, WorkerReport, WorkOrder } from '../contracts.js'
import { EpochId, OperationId, PUBLICATION_PROHIBITION, SessionId, SnapshotId, TaskId as asTaskId, WorkOrderId } from '../contracts.js'
import { FOREMAN_AUTO_RETRIES, FOREMAN_INTERRUPTED_RETRIES, FOREMAN_MAX_PLAN_REVIEWS, foremanUnavailableIsRetryable, candidateDigest, planDrift, semanticCandidateProjection, assertValidPlanReviewCandidate, lintPlanReviewCandidate, collectForemanFindings, formatForemanFindings, foremanAssessmentSchema, planReviewGateDecision, FOREMAN_MAX_REVIEW_ROUNDS, type PlanReviewModule, type PlanReviewOutcome } from '../plan-review.js'
import { NativePlanReviewService } from './plan-review.js'
import { PlanReviewJobs, planReviewJobs, type PlanReviewJob } from './plan-review-jobs.js'
import { digestOf } from '../digest.js'
import { WorkspaceWriteLease } from '../execution/write-lease.js'
import type { LeaseRecord } from '../execution/write-lease.js'
import type { ResolvedProfile } from '../profile/resolve.js'
import { appendCapturedReviewResult, persistReviewRequest } from '../review/dispatch.js'
import { classifyReview } from '../review/protocol.js'
import { assertCurrentSubject } from '../review/ticket.js'
import { StatusPending } from '../task/status-index.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import type { TaskState } from '../task/state.js'
import type { DeletionBlocker } from '../task/deletion.js'
import { BindingRepository, revisedReviewerProfile } from './bindings.js'
import type { SessionBinding } from './bindings.js'
import { BASELINE_PARSERS, MAX_CHECK_SECONDS, TEST_PARSERS, checkCommandUnavailable, checkPrograms, freezeChecks, probeMissingPrograms, runBaselineChecks, runNativeChecks } from './native-checks.js'
import type { CheckDefinition, FrozenCheck } from './native-checks.js'
import { captureNativeReviewRequest, nativeReviewProof } from './native-review.js'
import { NativeFusionScopes } from './native-scopes.js'
import { NativeContextGuard } from './native-context.js'
import { NativeModelControl, readModelControl } from './native-model-control.js'
import { installCompactionRouting } from './compaction-routing.js'
import { adaptiveWorkflow, enforcedWorkflow, NativeWorkflow } from './native-workflow.js'
import { NativeRoleSandbox, roleSeparated } from './native-role-sandbox.js'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { NativeOnDemandContext } from './native-on-demand-context.js'
import { NativeTaskContext } from './native-task-context.js'
import { NativeApprovals } from './native-approvals.js'
import { NativeEffects } from './native-effects.js'
import { isShellTool, nativeShellTool } from './shell.js'
import { observeNativeUsage } from './native-usage.js'
import { NativeAuxiliaryRequests } from './native-auxiliary.js'
import { NativeCacheKeepalive } from './native-keepalive.js'
import type { KeepaliveClock } from './native-keepalive.js'
import { hasStartActivation } from './subagent-seam.js'
import { NativeWorkerTransport } from './native-worker.js'
import { NativeFusionActivity } from './native-activity.js'
import { captureExploration, citedEvidenceChanged } from './native-exploration.js'
import { workspaceWriterDenial } from './workspace-guard.js'
import { absentWorkerOutcome, boundedWorkerText, workerNoReportCause, workerStopExplanation, workerUnreachableFor, workerUnreachableReply } from './worker-terminal.js'
import { parseTextReport, textReportInstruction, textReportRepair } from './text-report.js'
import { resolveModelOutputLimits } from './model-output.js'
import { assertWorkerBriefRequest, captureWorkerBrief, workerToolBriefProblem } from './native-worker-brief.js'
import { changedPaths, grantOf, pathAllowed, snapshotWorkspace, workspacePath, workspaceRelative } from './workspace.js'
import type { WorkspaceSnapshot } from './workspace.js'
import { captureChangeBase, captureLaterChangeBase, saveChangeManifest } from './change-evidence.js'
import { CachePolicy } from './cache-policy.js'
import type { ChangeBase } from './change-evidence.js'
import { evidencePage } from './evidence-page.js'
import { readNativeEvidence } from './native-evidence.js'
import { isRouteTransportName, registeredRouteTransport, routeTransportName, withRouteTransport } from './route-transport.js'
import type { AcpWorkerFacts } from './acp/bridge.js'
import { isRead, READ_TOOLS } from './read-tools.js'
import { backgroundHandoffNeedsInspection, completedToolProblem, dispatchAwaitsInspection, gatedDispatchProblem, gatedTurnStopped, staleRecoveryGate, workerSubmittedProblem } from './task-gates.js'
import { AUTHORITY_ACTIONS, AUTHORITY_DENIED, workerAuthorityProblem } from './authority.js'
import { FusionError, LEASE_BUSY } from '../errors.js'

/**
 * A bounded, factual rendering of the exploration the Lead collected: what was read, the
 * line ranges, and what the excerpts say. It deliberately carries no Lead commentary — the
 * reviewer is meant to judge the plan against fresh evidence, not to inherit the Lead's
 * framing of it.
 */
function describeExploration(report: ExplorationReport, limit = 4_000): string {
  const lines = [`Exploration summary: ${report.summary}`, `Workspace snapshot: ${report.snapshot}`]
  for (const source of report.sources) {
    lines.push(`- ${source.path}:${source.startLine}-${source.endLine} (file ${source.fileDigest.slice(0, 12)})`)
  }
  if (report.unresolved.length) lines.push(`Unresolved during exploration: ${report.unresolved.join('; ')}`)
  const text = lines.join('\n')
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated]`
}

function formatForemanConcerns(assessment: ForemanAssessment, round: number, mode: 'implement' | 'text' = 'implement'): string {
  const findings = collectForemanFindings(assessment)
  // The plan was submitted through one of two tools; naming the wrong one sends the Lead to a
  // schema that cannot carry a text plan's disposition, which is the dead end this answers.
  const tool = mode === 'text' ? 'fusion_delegate_text' : 'fusion_delegate'
  const lines: string[] = [
    `Foreman plan review raised concerns on candidate work order (round ${round}). The Worker was NOT dispatched.`,
    `Address each finding by re-invoking ${tool} with updated candidate fields (if accepting) and foremanDispositions for every finding ID:`,
    '',
  ]
  for (const f of findings) {
    lines.push(`- [${f.id}] (${f.category}, ${f.severity}): ${f.message}`)
    if (f.suggestedCorrection) {
      lines.push(`  Suggested correction: ${f.suggestedCorrection}`)
    }
    for (const citation of f.evidence ?? []) {
      lines.push(`  Evidence: ${citation.path}:${citation.startLine}-${citation.endLine}`)
    }
  }
  if (findings.some(f => f.severity === 'blocking-concern')) {
    lines.push('', 'A blocking concern cannot be overridden: revise the plan and answer it with action "accepted", or ask the user how to proceed.')
  } else if (findings.length > 0) {
    // Advice, not a verdict: the reviewed candidate can be dispatched unchanged once every
    // warning is answered, and rebuilding the candidate to say so only risks a digest drift.
    lines.push('', 'Every finding is a warning: you may also answer all of them with fusion_resume_plan(foremanDispositions) '
      + '(action "overridden" with a reason) to dispatch this exact reviewed plan unchanged. '
      + `Re-invoke ${tool} only when you accept a finding and change the plan.`)
  }
  return lines.join('\n')
}
/** The pause the Host records when a Lead turn ends while its background handoff was live. */
const BACKGROUND_HANDOFF_PAUSE = 'Lead turn stopped during a background handoff'

const textOutput = { schema: { type: 'string' as const }, render: (_args: unknown, text: string) => [{ type: 'text' as const, text }] }
const stringList = { type: 'array' as const, items: { type: 'string' as const }, required: true as const }
const optionalStringList = { type: 'array' as const, items: { type: 'string' as const } }
const FUSION_TOOLS = new Set(['fusion_read_state', 'fusion_plan_discussion', 'fusion_resume_plan', 'fusion_delegate_text', 'fusion_explore', 'fusion_delegate', 'fusion_rework', 'fusion_wait', 'fusion_review_result', 'fusion_submit_result', 'fusion_takeover', 'fusion_finish_direct', 'fusion_read_evidence', 'fusion_declare_runtime'])
const WORKER_FUSION_TOOLS = new Set(['fusion_submit_result', 'fusion_read_state', 'fusion_read_evidence', 'fusion_declare_runtime'])
interface ForemanRecovery {
  commandId: string
  candidateDigest: Digest
  round: number
  failureWorkOrderId: WorkOrder['id']
  action: 'retry' | 'skip'
  route?: PhysicalRoute
  note?: string
}
interface ExplorationGrant { commandId: string; scope: string; used?: true }
interface PlanningDiscussion { openedAt: number; finalizedAt?: number }
/**
 * What a review was given, so `fusion_resume_plan` can hand it back without the model
 * reproducing it.
 *
 * `candidate` is the exact object the reviewer audited. Storing the arguments alone was enough
 * while every input was frozen, but the candidate is rebuilt from the live workspace, so the
 * saved body is what lets a retry tell "the plan changed" from "the code moved" (see
 * {@link planDrift}). Documents written by older versions have no `candidate`.
 */
interface FrozenPlanInput {
  sourceSeq: number
  args: DelegateInput
  mode: 'text' | 'implement'
  candidate?: PlanReviewCandidate
}
const FOREMAN_BLOCKED = 'Foreman review unavailable; Sidekick dispatch is blocked. Ask the user to use /fusion foreman-retry, /fusion foreman-model <provider/model>, or /fusion foreman-skip <reason>. Then call fusion_resume_plan for the exact saved plan.'

/**
 * What `fusion_delegate` says when the review was dispatched instead of awaited.
 *
 * The Lead's turn ends here: the verdict arrives as a notice, and `fusion_resume_plan` is
 * what reuses the exact candidate without asking the model to reproduce it.
 */
function reviewDispatchedReply(round: number, route: PhysicalRoute): string {
  return bi(
    `计划审查已派发（第 ${round} 轮，${route.provider}/${route.model}）。工长在后台审完会把结论作为通知发回本会话；收到通知后调用 fusion_resume_plan 复用这份定稿计划，不要重新提交新的候选，也不要在此之前派工。`,
    `Plan review dispatched (round ${round}, ${route.provider}/${route.model}). The Foreman finishes in the background and sends its verdict back to this conversation as a notice; call fusion_resume_plan with the exact finalized plan when it arrives. Do not submit a new candidate or dispatch a Sidekick before then.`,
  )
}

/** A review that was started in the background: its verdict arrives as a notice. */
type DispatchedPlanReview = { readonly kind: 'dispatched'; readonly round: number; readonly route: PhysicalRoute }
export interface CoordinatorOptions {
  profile: ResolvedProfile
  workerTools: readonly string[]
  /** Must validate existing authorization and durably reserve this actual request. */
  authorizeRequest(agent: Agent, binding: SessionBinding, role: Role, turn: number, step: number): void
  /** Actual native stream admission, including auxiliary compaction calls. */
  resumeAuthorization?(binding: SessionBinding): string
  reserveRequest?(request: GenerateOptions, binding: SessionBinding, role: Role): void
  leaseRoot?: string
  maxWorkerSteps?: number
  maxReworkRounds?: number
  commandMaxSeconds?: number
  /** Test clock only; production retains the recovered fixed schedule. */
  keepaliveClock?: KeepaliveClock
  /** Optional plan review service factory for testing/custom auditor injection. */
  planReview?: (agent: Agent, binding: SessionBinding) => PlanReviewModule
  /**
   * The ACP route names this deployment configured. A Worker dispatched on one
   * runs as an agent process whose only Host tools arrive through the ACP bridge;
   * everything else is a model route. Read per dispatch, never cached by callers.
   */
  acpRoutes?(): ReadonlySet<string>
  /**
   * The reviewer the session's combo names now, read at each task rollover.
   *
   * A saved combo change has to reach a session that is already selected, or the settings
   * page silently describes a reviewer nobody uses. Only the reviewer may move: the Lead
   * route is pinned to the user's own model choice and the Sidekick route owns a persistent
   * Worker session, so those still require a new session. `undefined` means "no saved combo
   * for this binding, keep what is frozen"; `{ foreman: undefined }` means the combo no
   * longer configures a reviewer.
   */
  currentReviewer?(binding: SessionBinding): { foreman: PairProfile['foreman'] } | undefined
  /**
   * Whether an ACP route refuses every Host tool to a text order. `AcpToolBridge`
   * answers `undefined` from its grant decision for `mode: 'text'`, so with the
   * bridge installed a text order there cannot even reach `fusion_submit_result`,
   * let alone a file tool. The plugin wires this to its own install state.
   */
  grantsNoToolsInText?: boolean
}
interface RuntimeRecord {
  schemaVersion: 1
  taskId: TaskId
  root: string
  base: WorkspaceSnapshot
  /** Exact pre-edit bytes; absent on tasks delegated by earlier plugin versions. */
  changeBase?: ChangeBase
  checks: readonly FrozenCheck[]
  reworkRounds: number
  /** Pre-report feedback, bounded separately; absent on older persisted tasks. */
  continuationRounds?: number
  /** Omitted on pre-steering records; those requests begin at revision zero. */
  briefRevision?: number
  background?: boolean
  submitted?: { summary: string; unresolved: string[]; status: WorkerReport['status'] }
  /**
   * This report arrived as the strictly-bound `fusionTextReport` block of a
   * text-only order, because its route could call no Host tool. The review path
   * is unchanged; the provenance only keeps the Lead from presenting prose as a
   * tool-verified submission.
   */
  textReport?: true
  explorationSubmitted?: ExplorationReport
  verification?: 'unverified' | 'partial' | 'verified'
  verificationReasons?: readonly string[]
  completedTurn?: number
  takeover?: boolean
  /** enforced-v3: why the Host unlocked takeover, and how many Lead write turns it has used. */
  escalation?: string
  leadSubmissions?: number
  /** A quiescent Worker cannot admit more requests for this frozen order. */
  workerStepStop?: { workOrderId: WorkOrderId; requests: number; limit: number }
  workerFailure?: { workOrderId: WorkOrderId; childId: string; eventSeq: number; userSeq: number;
    category: 'quota-exhausted' | 'provider-error'; code?: string }
  /** A user-authorized retry must not rediscover the same retained native error. */
  workerFailureClearedThrough?: { childId: string; eventSeq: number }
  /**
   * The Worker for this frozen order was dispatched a tool table it never called,
   * so its route cannot reach `fusion_submit_result` and the order can never be
   * reported. Recorded once the Host observes it, so the task stops presenting the
   * handoff as live (session-16660dfd: the task stayed WORKER_RUNNING with no way
   * forward, because only a settle could rediscover a fact already known).
   */
  workerUnreachable?: { workOrderId: WorkOrderId; childId: string; provider: string; model: string
    /** The order's mode, so a re-report knows whether the text protocol applied. */
    mode?: WorkOrder['mode']
    /** The Worker's own words from the captured request, already cut to `WORKER_QUOTE_MAX`. */
    workerText?: string
    /** Whether `workerText` was cut when it was stored, so every re-report says so. */
    workerTextTruncated?: boolean
    /** Why a text-protocol block was refused, when the Worker sent one and it did not bind. */
    textReportRejected?: string }
  /**
   * C: the workspace audit of a text order, which carries no evidence base of its
   * own. `read-only` means this Host capped the Worker route so it could not
   * write; `unverified` means the route runs its own file tools under the
   * deployment's permission mode and the audit is the only witness.
   */
  workspace?: { mode: 'read-only' | 'unverified'; start?: WorkspaceSnapshot
    /** Filled at report time when the workspace a text order started from has moved. */
    drift?: { changed: readonly string[]; truncated?: boolean } }
}
/** C: how many changed paths one text-order workspace audit may report. */
const TEXT_ORDER_WORKSPACE_MAX = 40
const STUB_REVIEW = /^(?:placeholder|todo|tbd|n\/?a|none|ok|okay|lgtm|done|accept(?:ed)?|looks good|fine|test)\.?$/i

/** At least a sentence that is not a stock stub. */
export function substantiveReview(reason: string): boolean {
  const text = reason.trim()
  return text.length >= 20 && !STUB_REVIEW.test(text)
}

/** Whether one logged step belongs to the order that started at `start` (absent = judge the whole log). */
function atOrAfter(start: { turn: number; step: number } | undefined, step: { turn: number; step: number }): boolean {
  return start === undefined || step.turn > start.turn || step.turn === start.turn && step.step >= start.step
}

/**
 * What the conversation says when Fusion rejects a step before any request.
 * It gives the reason the user can act on: the same pause that made every later
 * turn end at once, plus the local controls that actually lift it.
 * @param role - Role whose next request the gate refused.
 * @param reason - The Host's own gate explanation.
 * @param reconcile - The gate is the interrupted-effects one, which the recovery panel's
 *   own controls cannot lift. That panel disables "Continue once" while it waits for the
 *   inspection (`FusionRecovery` disables its fieldset on `recovering`), so advice to use it
 *   sent the user in a circle: every click queued another empty continuation and every turn
 *   ended at once (session-6fdb5c73). Name the command that does lift it.
 */
export function blockedNoticeText(role: Role, reason: string, reconcile = false): string {
  const who = role === 'lead' ? 'Lead' : 'Sidekick'
  if (reconcile) {
    return bi(
      `Fusion 没有把这一轮发给模型：上一个 Host 被替换时还有未核对的落盘/进程操作，${who} 在核对完成前不会继续（${reason}）。此时「继续一次」、换模型、再发一条消息都不会生效；请先在本会话提交核对记录：/fusion recover <检查记录>（提示还有未收尾的命令时用 /fusion recover --effects-stopped <检查记录>），再用 /fusion resume 继续。`,
      `Fusion did not send this turn to the model: the previous Host was replaced while file/process effects were still unreconciled, so ${who} stays stopped until they are inspected (${reason}). Continuing, a route change and another message do nothing in this state; record the inspection first: /fusion recover <inspection note> (add --effects-stopped when it reports unfinished commands), then continue with /fusion resume.`,
    )
  }
  return bi(
    `Fusion 没有把这一轮发给模型：${who} 当前被暂停（${reason}）。在 Fusion 状态面板点「继续一次」，或直接再发一条消息继续；只有额度或凭据类错误需要先更换模型。`,
    `Fusion did not send this turn to the model: ${who} is paused (${reason}). Continue from the Fusion status panel ("Continue once"), or send another message; only quota and credential stops need a route change first.`,
  )
}

type LooseCheck = { command: string; id?: string; description?: string; parser?: CheckDefinition['parser']; kind?: CheckDefinition['kind'];
  timeoutSeconds?: number; definitionPaths?: readonly string[]; baseline?: CheckDefinition['baseline']; independent?: boolean }

/** Fill the defaults a Lead may omit; an explicit test kind without a parser still fails in freezeChecks. */
export function normalizeChecks(raw: readonly LooseCheck[]): CheckDefinition[] {
  return raw.map((check, index) => {
    const parser = check.parser ?? (check.kind === 'test' ? undefined : 'exit-code')
    const kind = check.kind ?? (parser && parser !== 'exit-code' ? 'test' : 'static-check')
    return { id: check.id?.trim() || `check-${index + 1}`, description: check.description?.trim() || check.command,
      command: check.command, kind, parser: parser as CheckDefinition['parser'], definitionPaths: check.definitionPaths ?? [],
      ...(check.timeoutSeconds === undefined ? {} : { timeoutSeconds: check.timeoutSeconds }),
      ...(check.baseline === undefined ? {} : { baseline: check.baseline }),
      ...(check.independent === true ? { independent: true } : {}) }
  })
}

/** Consecutive read-only calls allowed before a model must act; the Lead delegates broad reading. */
export const READ_STREAK: Record<Role, number> = { lead: 25, worker: 60 }

/** A few lines stay natural for the Lead; anything larger goes to the Sidekick. */
export const LEAD_DIRECT_WRITE = { perCall: 30, perTask: 80 } as const

const lineCount = (text: unknown) => typeof text === 'string' && text.length ? text.split('\n').length : 0

/** Lines a Lead tool call would write; 0 for reads and ordinary commands. */
export function directWriteLines(exec: Readonly<ToolExecution>): number {
  const args = (exec.arguments ?? {}) as Record<string, unknown>
  if (exec.name === 'write') return lineCount(args.content)
  if (exec.name === 'edit') return lineCount(args.new_string)
  if (exec.name === 'str_replace_editor') return lineCount(args.file_text) || lineCount(args.new_str)
  if (isShellTool(exec.name) && typeof args.command === 'string') {
    // Heredocs/here-strings and redirected multi-line scripts are file writing by another name;
    // pwsh write cmdlets (Set-Content/Out-File/...) count at least the command itself.
    const writes = /<<-?\s*['"]?\w+/.test(args.command) || /[@]["']\s*\r?\n/.test(args.command)
      || (/(^|[^>&0-9])>{1,2}\s*[^\s&|]/.test(args.command) && args.command.includes('\n'))
      || /\b(Set-Content|Add-Content|Out-File|Tee-Object)\b/i.test(args.command)
    return writes ? Math.max(1, lineCount(args.command)) : 0
  }
  return 0
}

/**
 * The Worker is the cheap model: a real task needs room to explore, run and fix.
 * Stopping it early pushes work back to the expensive Lead or the user.
 */
export const DEFAULT_POLICY = { maxWorkerSteps: 150, maxReworkRounds: 3, commandMaxSeconds: 600 } as const

/**
 * A declared runtime outlives the Worker's report, so the Host bounds its life: a
 * forgotten dev server must not survive the task. Long builds stay under the
 * ordinary command deadline instead of this one.
 */
export const DEFAULT_RETAINED_MINUTES = 30
export const MAX_RETAINED_MINUTES = 240

interface DelegateInput {
  goal: string; brief: string; constraints: string[]; allowedPaths: string[]; checks: CheckDefinition[]
  block?: boolean
  /** Verbatim quotes of the user's hard requirements; frozen as user-provenance constraints. */
  requirements?: string[]
  /** Authority actions the Lead grants for this work order; anything else stays refused on the Worker's shell. */
  authority?: readonly string[]
  /** Let the Worker declare a background process that outlives its report (dev server, watcher). */
  preserveRuntime?: boolean
  /** Lead-authored explicit decisions for this plan. Non-empty strings. */
  decisions?: string[]
  /** Lead-authored unresolved uncertainties or assumptions. Non-empty strings. */
  uncertainties?: string[]
  /** Mapping from 0-based requirement indexes to implementation notes and acceptance check IDs. */
  requirementCoverage?: RequirementCoverage[]
  /** Dispositions addressing Foreman plan review findings from a previous round. */
  foremanDispositions?: ForemanDisposition[]
}

/** Whitespace-insensitive, otherwise exact: a requirement must be the user's own words. */
export const normalizeQuote = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Literal code spans (`like this`) a requirement asks for; a candidate that omits them gets flagged. */
export const literalSpans = (text: string) => [...new Set([...text.matchAll(/`([^`\n]{2,120})`/g)].map(match => match[1]!))]

/**
 * The enforced-v3 Lead's fixed catalog (order is part of the cached prompt prefix).
 *
 * It carries the same inspection and editing tools a normal agent has — read, search, shell,
 * write, edit — because discipline is the prompt's job and the Host's job is the concurrency
 * boundary, not a capability cap. `job_kill` comes with them: the Lead may now start a
 * background command, and the message that stops a handoff while one is running names
 * `job_output`/`job_kill` as the way out, so the way out has to be callable. What stays out is
 * the Sidekick's own protocol: submitting a report, finishing directly, declaring a runtime, or
 * taking over before the Host unlocks it.
 */
const SEPARATED_LEAD_TOOLS: readonly string[] = [...new Set([...READ_TOOLS, nativeShellTool, 'write', 'edit', 'job_kill', ...[...FUSION_TOOLS].filter(name =>
  !['fusion_takeover', 'fusion_submit_result', 'fusion_finish_direct', 'fusion_declare_runtime'].includes(name))])]

/** Test files by common conventions (Python, JS/TS, Go, Rust and generic test directories). */
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)conftest\.py$/i

export interface RewrittenTest {
  path: string
  /** Original lines no longer present in the file. */
  removedLines?: number
  deleted?: boolean
  /** Widened into scope after the change: no original bytes exist to compare against. */
  unavailableBase?: boolean
}

/**
 * Existing test files whose original lines were removed or changed (pure additions are not listed). A Worker
 * that rewrites an old test to fit its change hides a regression the maintainers' test would catch
 * (round 4, canvasapi): the Lead must look at these before accepting.
 */
export function rewrittenTests(store: SqliteFusionStore, taskId: TaskId, root: string, changeBase: ChangeBase | undefined, changes: readonly string[]): RewrittenTest[] {
  if (!changeBase) return []
  return changes.filter(path => TEST_FILE.test(path)
    && (Object.hasOwn(changeBase.contents, path) || changeBase.unavailable?.includes(path))).flatMap((path): RewrittenTest[] => {
    // Widened after the Worker had already changed it: there are no original lines to compare,
    // so the Lead is told to look at the file instead of the Host silently clearing the gate.
    if (!Object.hasOwn(changeBase.contents, path)) return [{ path, unavailableBase: true }]
    const original = Buffer.from(store.readArtifacts(taskId, [changeBase.contents[path]!.id])[0]!).toString('utf8')
    let current = ''
    try { current = readFileSync(workspacePath(root, path), 'utf8') } catch { return [{ path, removedLines: original.split('\n').filter(line => line.trim()).length, deleted: true }] }
    const remaining = new Map<string, number>()
    for (const line of current.split('\n')) if (line.trim()) remaining.set(line.trim(), (remaining.get(line.trim()) ?? 0) + 1)
    let removed = 0
    for (const line of original.split('\n')) {
      const key = line.trim(); if (!key) continue
      const count = remaining.get(key) ?? 0
      if (count) remaining.set(key, count - 1); else removed++
    }
    return removed ? [{ path, removedLines: removed }] : []
  })
}

/** Rework rounds after which a still-failing work order unlocks Lead takeover (enforced-v3). */
export const ESCALATE_AFTER_REWORKS = 2
/** Lead takeover submissions allowed per escalated work order. */
export const MAX_LEAD_SUBMISSIONS = 3

/** Native AgentLoop owns work; optional auxiliary calls use the public LLM service. */
export class FusionCoordinator {
  readonly bindings: BindingRepository
  readonly scopes: NativeFusionScopes
  readonly transport: NativeWorkerTransport
  readonly activity: NativeFusionActivity
  readonly leases: WorkspaceWriteLease
  readonly taskContext: NativeTaskContext
  readonly onDemand: NativeOnDemandContext
  readonly approvals: NativeApprovals
  readonly effects: NativeEffects
  readonly keepalive: NativeCacheKeepalive
  /** Per-model cache keepalive settings, evidence and defaults (shared with the settings API). */
  readonly cachePolicy: CachePolicy
  readonly #auxiliary = new NativeAuxiliaryRequests()
  readonly #dispose: (() => void)[] = []
  readonly #nestedChecks = new Map<string, { agent: Agent; parent: symbol }>()
  /**
   * Whether one call is a frozen acceptance check Fusion dispatched itself.
   *
   * 0.2.1 tags it with the enclosing call's opaque `parent` token, and that is what these
   * gates compare. 0.2.2 dispatches through a raw batch, which carries no such token, so the
   * call arrives looking exactly like a model-direct one. The registration is keyed by the
   * exact call id Fusion generated, which only Fusion can produce, so identity of the call is
   * the durable part of the proof and the token is the part that is version-dependent.
   */
  #isNestedCheck(exec: Readonly<ToolExecution>): boolean {
    const nested = this.#nestedChecks.get(exec.callId)
    if (nested === undefined || nested.agent !== exec.agent) return false
    return nested.parent === exec.parent || exec.parent === undefined
  }
  /**
   * The Foreman's own audit calls, keyed by the id the review generated for that call.
   *
   * A plan review runs on the Lead's Agent, so its shell command arrives at these gates
   * looking exactly like the Lead acting on the workspace. It is not: the reviewer reads and
   * runs the checks an acceptance claim names, and it never owns the workspace. Reading it as
   * the Lead had three concrete costs — a write lease taken on the Lead's behalf refused the
   * Sidekick's dispatch with `LEASE_BUSY`; a command that was cut off marked the Lead's effect
   * `outcome-unknown` and put the task in `RECOVERING`; and its failures counted against the
   * Lead's own no-progress window.
   *
   * Only the review service can mint these ids (`foreman:<taskId>-<n>`), and it registers the
   * exact id around the one dispatch it makes, so this exempts that call and nothing else.
   */
  readonly #foremanCalls = new Map<string, { agent: Agent; taskId: TaskId }>()
  /** Whether this call is the Foreman's audit of the workspace rather than the Lead's own. */
  #isForemanCall(exec: Readonly<ToolExecution>): boolean {
    const entry = this.#foremanCalls.get(exec.callId)
    return entry !== undefined && entry.agent === exec.agent
  }
  /**
   * Run one Foreman tool call outside the Lead's own gates.
   *
   * The registration is scoped to the dispatch, so a finished call leaves nothing behind —
   * including a call whose command was cancelled, which is exactly the case that used to leave
   * a task in `RECOVERING` forever.
   */
  async #runForemanTool<T>(agent: Agent, taskId: TaskId, callId: string, run: () => Promise<T>): Promise<T> {
    const prior = this.#foremanCalls.get(callId)
    this.#foremanCalls.set(callId, { agent, taskId })
    try { return await run() } finally {
      if (prior === undefined) this.#foremanCalls.delete(callId)
      else this.#foremanCalls.set(callId, prior)
    }
  }
  readonly #reads = new Map<string, number>()
  readonly #held = new Map<TaskId, LeaseRecord>()
  readonly #installErrors = new Map<string, string>()
  readonly #trackingErrors = new Map<TaskId, string>()
  readonly #leadMutations = new Map<TaskId, symbol>()
  /**
   * The user-message seq of a gated Lead turn that already tried to start an effect. Keyed by the
   * user message, so the next user message clears it without any other bookkeeping.
   */
  readonly #gatedEffect = new Map<TaskId, number>()
  readonly #stoppingTasks = new Map<TaskId, number>()
  readonly #backgroundStops = new Map<TaskId, Promise<void>>()
  readonly #statusAbort = new AbortController()
  readonly #reviewJobs: PlanReviewJobs
  #closing = false

  readonly modelControl: NativeModelControl
  readonly workflow: NativeWorkflow
  readonly roleSandbox: NativeRoleSandbox

  constructor(readonly ctx: Context, readonly store: SqliteFusionStore, readonly options: CoordinatorOptions) {
    this.#reviewJobs = planReviewJobs(ctx)
    this.bindings = new BindingRepository(store)
    this.workflow = new NativeWorkflow(store)
    this.roleSandbox = new NativeRoleSandbox(ctx, store, id => this.bindings.read(id)?.binding)
    this.transport = new NativeWorkerTransport(ctx)
    this.activity = new NativeFusionActivity(ctx, store)
    this.leases = new WorkspaceWriteLease(options.leaseRoot)
    this.taskContext = new NativeTaskContext(store, id => ctx.agents.get(NativeSessionId(id)))
    this.onDemand = new NativeOnDemandContext(store, this.taskContext)
    const notices = new NativeWorkerNotices(store)
    this.scopes = new NativeFusionScopes({
      route: (binding, role) => this.modelControl?.route(binding, role) ?? binding.profile[role],
      // A session id can outlive the Agent object that owned it: resume hands the
      // id to a fresh Agent while the previous one keeps its last phase. Only the
      // registry can say which object is live, and a retired holder must be
      // replaceable instead of blocking every later install (session-a5409fb4).
      live: agent => this.ctx.agents.get(NativeSessionId(agent.id)) === agent,
      beforeTurn: (agent, binding, role) => {
        const previous = this.state(binding.taskId)
        if (role !== 'lead' || previous.control.mode !== 'completed') return binding
        // Adopt the known completed child of pre-workerId bindings once.
        if (!binding.workerId && previous.acceptedChild) this.bindings.assignWorker(agent.id, binding.taskId, previous.acceptedChild)
        const nextTask = asTaskId(randomUUID())
        // A combo names the reviewer, and the reviewer owns no session: adopt a changed one
        // for the successor task instead of rewriting the identity this task's records were
        // frozen with. The Lead and Sidekick routes stay frozen — only a new session may
        // change those, because the Sidekick route owns a persistent Worker session.
        const named = this.options.currentReviewer?.(binding)
        const revised = named === undefined ? undefined : revisedReviewerProfile(binding.profile, binding.prompts, named.foreman)
        this.#createTask(agent, nextTask, { profile: revised ?? binding.profile, prompts: binding.prompts }, binding.taskId)
        const grantId = `explore-grant:${binding.taskId}`, grantRow = store.readDocument(grantId)
        const grant = grantRow?.value as ExplorationGrant | undefined
        if (grant && !grant.used) {
          store.writeDocument(grantId, grantRow!.revision, { ...grant, used: true })
          store.writeDocument(`explore-grant:${nextTask}`, 0, grant)
        }
        return this.bindings.rollover(agent.id, binding.taskId, nextTask, revised)
      },
      taskContext: (agent, binding, role) => binding.profile.interactionMode === 'model-like'
        ? this.onDemand.message(agent, binding, role) : this.taskContext.message(agent, binding, role),
      beforeStep: (agent, binding, role) => {
        if (role !== 'lead') return
        notices.projectHistory(agent, binding)
        this.#acknowledgeUserRetry(agent, binding.taskId)
      },
      projectMessage: (agent, binding, role, message) => role === 'lead' ? notices.project(agent, binding, message) : message,
      canAccess: (agent, binding, role, readOnly) => this.#accessBlocked(agent, binding, role, { readOnly: readOnly === true }),
      prepareRequest: (_agent, binding, _role, signal) => this.#prepareStatus(binding.taskId, signal),
      canRequest: (agent, binding, role) => this.#requestBlocked(agent, binding, role),
      blockedNotice: (agent, binding, role, reason) => this.#announceBlocked(agent, binding, role, reason),
      canExecute: (exec, binding, role) => this.#toolBlocked(exec, binding, role),
      modelLimits: (provider, model) => resolveModelOutputLimits(this.ctx, provider, model),
      beforeRequest: (agent, turn, step, binding, role) => {
        this.options.authorizeRequest(agent, binding, role, turn, step)
        this.roleSandbox.ensure(agent, binding, role)
        const state = this.state(binding.taskId)
        if (role === 'lead' && state.activeReviewTicket) captureNativeReviewRequest(store, agent, turn, step, state.activeReviewTicket)
        if (role === 'worker') {
          try { captureWorkerBrief(store, binding.taskId, agent, turn, step, this.#runtime(binding.taskId).briefRevision ?? 0) }
          catch (error) { this.#trackingFailed(agent, `Worker brief tracking failed: ${String(error)}`); throw error }
        }
      },
      installTools: (scope, agent, _binding, role) => this.#tools(scope, agent, role),
      // The Worker's reporting contract survives its ceiling. Declaring a retained
      // runtime is part of submitting an implementation report, so it appears only
      // while an implementation order is current — an explore or text order must
      // not gain a tool its mode forbids.
      alwaysTools: (binding, role) => {
        if (role !== 'worker') return []
        const mode = this.state(binding.taskId).currentWorkOrder?.mode ?? 'implement'
        return mode === 'implement'
          ? ['fusion_read_state', 'fusion_read_evidence', 'fusion_submit_result', 'fusion_declare_runtime']
          : ['fusion_read_state', 'fusion_read_evidence', 'fusion_submit_result']
      },
      readOnlyTools: (agent, binding, role) => {
        const ceiling = this.#roleCeiling(agent, binding, role)
        // A bridge route (Antigravity's agy) can only answer under its own
        // transport, so any role that must call tools needs it in the table —
        // the Lead to delegate and review, the Worker to report. A finished task
        // may call nothing, so its ceiling keeps the exact shape.
        //
        // A text order used to keep its shape for the Worker too, on the reading
        // that "a text delegation answers in prose". A bridge route makes that
        // reading false: agy runs its own loop with its own file and shell tools
        // whatever this Host advertises, so withholding the transport does not
        // keep the order quiet — it only removes the step boundary the adapter
        // cuts on. The whole order then collapses into ONE opaque span: no tool
        // cards, no usage samples (so no token, context or cache readout in the
        // session), and nothing surfaces until the route's own print timeout
        // while the workspace changes underneath. The executable ceiling stays
        // empty in text mode; only the replay transport is added, and
        // `canExecute` still refuses every other tool there.
        if (ceiling === undefined) return ceiling
        const needsTransport = role === 'worker' || ceiling.length > 0
        return needsTransport ? withRouteTransport(ceiling, this.#routeTransport(binding, role)) : ceiling
      },
    })
    this.approvals = new NativeApprovals(ctx, store, { owner: agent => this.owner(agent),
      state: id => this.state(id),
      pending: (id, approval) => { this.append(id, 'approval/pending', { approval }) },
      answered: (id, approvalId, state) => { this.append(id, 'approval/answered', { approvalId, state }) },
      failed: (agent, error) => this.#trackingFailed(agent, `Fusion approval tracking failed: ${String(error)}`) })
    this.#dispose.push(this.approvals.install())
    this.#dispose.push(this.roleSandbox.install())
    this.effects = new NativeEffects(ctx, store, { owner: agent => this.owner(agent),
      // A bridge-route transport replays a step its own loop already executed, so
      // it is never an outstanding effect this Host must settle.
      track: exec => !isRead(exec) && !FUSION_TOOLS.has(exec.name) && !isRouteTransportName(exec.name) && !this.#isForemanCall(exec),
      backgroundMaxMs: (_exec, binding) => binding.profile.interactionMode === 'model-like' ? null : (this.state(binding.taskId).currentWorkOrder?.policy.commandMaxSeconds ?? this.options.commandMaxSeconds ?? DEFAULT_POLICY.commandMaxSeconds) * 1000,
      failed: (agent, error) => this.#trackingFailed(agent, `Fusion native effect tracking failed: ${String(error)}`) })
    this.#dispose.push(this.effects.install())
    this.#dispose.push(ctx.on('tools/execute', async (exec, next) => {
      const owner = exec.agent && this.owner(exec.agent)
      if (owner?.role !== 'lead' || !FUSION_TOOLS.has(exec.name) || isRead(exec)) return next()
      const taskId = owner.binding.taskId
      if (this.#leadMutations.has(taskId)) throw new Error('Another Fusion control call is active; issue delegation, steering, wait and takeover sequentially')
      this.#leadMutations.set(taskId, exec.token)
      try { return await next() }
      finally { if (this.#leadMutations.get(taskId) === exec.token) this.#leadMutations.delete(taskId) }
    }))
    // An observer exception is contained by native AgentRegistry. Root backstops
    // prevent a partially installed child from reaching either tools or an LLM.
    this.#dispose.push(ctx.on('agent/created', async ({ agent }) => { this.#attachKnown(agent); }))
    // A scope belongs to the plugin generation that installed it, and `agent/created` is the
    // only edge that installs one for a resumed session. A module reload passes that edge for
    // an already-live Agent: the old generation cancels its turn as "Fusion runtime is
    // unloading" and the new one starts without a scope, so the very next turn died in two
    // milliseconds with "Fusion Agent scope is not ready" and no way out the user could read
    // (session-8d577e34). Rebuild it at the running reservation, which is the documented place
    // to select a route and the last point before prompt assembly reads the role. An Agent
    // whose stale entry cannot be detached keeps it; `#assertScope` names that failure and the
    // command that retries it under quiescence.
    this.#dispose.push(ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' || this.scopes.ready(agent) || !this.owner(agent)) return
      try { this.scopes.detach(agent) } catch { /* a running Agent keeps its stale entry */ }
      this.#attachKnown(agent)
      // The running reservation is the documented place to select a route, and the listener
      // this install just registered cannot run for the turn already starting.
      this.scopes.pinRoute(agent)
    }))
    this.#dispose.push(ctx.tools.guard(exec => {
      if (!exec.agent) return undefined
      const owner = this.owner(exec.agent)
      // The lease governs Fusion's own Lead and Worker only. Another session in
      // the same directory is not made read-only by a Fusion writer.
      if (!owner) return undefined
      // A bridge route's transport only replays a step the route already ran, so this guard
      // must not read it as the Worker's own next dispatch: `assertReady` answers with the
      // post-submit refusal, which landed on the very card that reports the submission and
      // ended the Worker turn as `blocked` (session-a1899929).
      const replayed = this.#isTransportReplay(exec, owner.binding, owner.role)
      if (!replayed) {
        // A gated Lead may still read; only effects are closed, so pass that through.
        const readOnly = this.#readOnlyDispatch(exec, owner.role)
        try { this.#assertScope(exec.agent, readOnly) } catch (error) {
          this.#noteGatedEffect(exec, owner.binding, owner.role, readOnly)
          return String(error)
        }
      }
      const cwd = exec.agent.session.header.cwd
      // A transport replay is presentation, not an effect: the route already executed the
      // real call inside its own loop, and this Host never sees that call. Holding the write
      // lease against the replay cannot stop that write, but it did refuse every Lead tool
      // card — including `fusion_read_state`, `fusion_wait` and read-only shell commands —
      // while the Sidekick ran (session-977ccd80: the Lead could neither observe the Worker
      // nor wait for its report, and the turn ended `blocked`). The inner Fusion tools that DO
      // pass through this Host are still guarded under their own names.
      return workspaceWriterDenial({
        fusionOwned: true,
        exempt: replayed || isRead(exec) || FUSION_TOOLS.has(exec.name) || exec.name === 'run_code' || this.#isForemanCall(exec),
        cwd,
        leaseHolder: cwd ? this.leases.current(cwd)?.holder : undefined,
        agentId: SessionId(exec.agent.id),
      })
    }))
    this.cachePolicy = new CachePolicy(store)
    this.keepalive = new NativeCacheKeepalive(ctx, store, this.#auxiliary, {
      owner: agent => this.owner(agent), allowed: (agent, owner) => {
        const state = this.state(owner.binding.taskId)
        if (digestOf(this.modelControl?.route(owner.binding, owner.role) ?? owner.binding.profile[owner.role]) !== digestOf(owner.binding.profile[owner.role])) return false
        try { if (state.control.mode !== 'running' || this.#requestBlocked(agent, owner.binding, owner.role)) return false }
        catch (error) { if (error instanceof StatusPending) return false; throw error }
        if (agent.status === 'running') return true
        if (owner.role !== 'lead') return false
        const childId = state.acceptedChild ?? state.reservedChild
        const child = childId && ctx.agents.get(NativeSessionId(childId))
        return Boolean(child && child.status === 'running')
      }, failed: (agent, reason) => this.#trackingFailed(agent, reason),
      policy: (owner, provider, model) => {
        const policy = this.cachePolicy.resolve(provider, model, owner.role, owner.binding.profile.cacheKeepalive?.[owner.role])
        return { mode: policy.mode, intervalMs: policy.intervalSeconds * 1000 }
      },
      observe: (owner, provider, model, sample) => this.cachePolicy.observe(provider, model, sample,
        this.cachePolicy.resolve(provider, model, owner.role, owner.binding.profile.cacheKeepalive?.[owner.role]).intervalSeconds),
    }, options.keepaliveClock)
    this.#dispose.push(observeNativeUsage(ctx, store, agent => {
      const owner = this.owner(agent)
      return owner ? { taskId: owner.binding.taskId, role: owner.role } : undefined
    }, this.#auxiliary))
    const context = new NativeContextGuard(ctx, store, agent => this.owner(agent), (owner, reason) => {
      if (this.state(owner.binding.taskId).control.mode === 'running') this.append(owner.binding.taskId, 'task/paused', { reason })
    }, this.taskContext, this.#auxiliary, (binding, role) => this.modelControl.route(binding, role))
    this.#dispose.push(context.install((_agent, owner, request) => {
      options.reserveRequest?.(request, owner.binding, owner.role)
    }, (agent, request) => {
      // A request is not an effect: a gated Lead keeps reading and answering.
      this.#assertScope(agent, this.owner(agent)?.role === 'lead')
      this.keepalive.assertRequest(agent, request)
      const owner = this.owner(agent)
      if (owner && owner.binding.profile.interactionMode !== 'model-like') this.taskContext.assertPresent(agent, owner.binding, owner.role, request)
      if (owner?.role === 'worker' && owner.binding.profile.interactionMode !== 'model-like') assertWorkerBriefRequest(store, owner.binding.taskId, request)
    }))
    this.modelControl = new NativeModelControl(ctx, store, {
      owner: agent => this.owner(agent),
      resolve: async id => {
        const live = ctx.agents.get(NativeSessionId(id))
        if (live) return live
        const sessionController = ctx.get('sessionController') as { resolveAgent: (id: unknown) => Promise<any> } | undefined
        if (sessionController) {
          const result = await sessionController.resolveAgent(NativeSessionId(id))
          if ('error' in result) throw new Error(result.error.message)
          return result.agent
        }
        throw new Error(`Agent ${id} not found`)
      },
      pause: agent => this.pause(agent), resume: agent => this.resume(agent, options.resumeAuthorization?.(this.bindings.read(agent.id)!.binding) ?? 'native-account'),
      settled: binding => { const state = this.state(binding.taskId); return !this.effects.pending(binding.taskId).length
        && !state.control.recovering && !state.control.outcomeUnknown && !state.control.pendingApprovalIds.length },
      stopAuxiliary: binding => { void this.keepalive.stopTask(binding.taskId, 'provider-unavailable') },
    })
    this.#dispose.push(installCompactionRouting(ctx, {
      owner: agent => this.owner(agent), route: (binding, role) => this.modelControl.route(binding, role),
      epoch: binding => readModelControl(store, binding)?.epoch ?? 0,
    }))
    this.#dispose.push(ctx.on('tools/result', (exec, result) => {
      const owner = exec.agent && this.owner(exec.agent)
      if (!owner || !enforcedWorkflow(owner.binding)) return
      // The reviewer's own reading is not the Lead's progress: counting it would let a review
      // that keeps failing commands look like a Lead that keeps making progress, and it would
      // reset the very window that notices a Lead going in circles.
      if (this.#isForemanCall(exec)) return
      try {
        if (this.workflow.observe(exec, result, owner.binding, owner.role, isRead(exec))) {
          if (!this.workflow.repairProgress(exec.agent!, owner.binding, owner.role)) this.modelControl.failure(owner.binding, owner.role, { code: 'NO_PROGRESS', message: 'Repeated unchanged results after a local replanning opportunity' })
        }
      } catch (error) { this.#trackingFailed(exec.agent!, `Workflow observation failed: ${String(error)}`) }
    }))
    this.#dispose.push(ctx.on('agent/turn-stopping', ({ agent, signal }) => {
      const owner = this.owner(agent)
      if (!owner || !enforcedWorkflow(owner.binding) || signal.aborted || this.#accessBlocked(agent, owner.binding, owner.role)) return
      const { binding, role } = owner, state = this.state(binding.taskId)
      let instruction: string | undefined
      if (role === 'lead' && state.phase === 'REVIEWING') instruction = 'The current report has not been accepted. Inspect its evidence and call fusion_review_result; failed checks cannot be accepted. Use needs-decision for a genuine missing user decision.'
      else if (role === 'lead' && adaptiveWorkflow(binding) && state.phase === 'REWORK') instruction = 'Your review requires a correction. Send the specific feedback to the same Sidekick through fusion_rework; do not end the task before the correction and its checks. If a real user decision is missing, explain it explicitly.'
      else if (role === 'worker' && state.currentWorkOrder && !this.#runtime(binding.taskId).submitted) {
        // A text order whose Worker already emitted a valid, bound text report has
        // reported: sending the repair instruction would spend a whole generation
        // asking for what is on the table (session-6113b527 spent its second step
        // explaining it could not submit).
        if (state.currentWorkOrder.mode === 'text' && this.#pendingTextReport(agent, binding)) return
        instruction = state.currentWorkOrder.mode === 'text'
          ? textReportRepair({ ...state.currentWorkOrder, briefRevision: this.#runtime(binding.taskId).briefRevision ?? 0 })
          : 'Submit the current work through fusion_submit_result with its actual status and unresolved requirements. Prose alone cannot complete this work order.'
      }
      else if (role === 'lead' && !state.currentWorkOrder && this.workflow.deniedEffect(binding)) instruction = 'A requested effect was blocked and has not executed. Delegate it through fusion_delegate, or explain the blocker. This task cannot be recorded as completed by a text-only response.'
      if (!instruction) return
      if (!this.workflow.repairStop(agent, binding, role, instruction)) this.modelControl.failure(binding, role, {
        code: 'WORKFLOW_INCOMPLETE', message: 'The required workflow transition is still missing after one repair opportunity',
      })
    }))
    this.keepalive.install()
    this.#dispose.push(ctx.on('session/event', (session, event) => {
      if (event.type !== 'compaction/end') return
      const agent = ctx.agents.get(NativeSessionId(session.id)), owner = agent && this.owner(agent)
      if (!agent || owner?.binding.profile.interactionMode !== 'model-like') return
      const message = this.onDemand.message(agent, owner.binding, owner.role)
      if (message) agent.session.append('user/message', message, { surfaceOp: 'append' })
    }))
    this.#dispose.push(ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message') return
      const source = event.data.source as { kind: string; name?: string } | undefined
      // Slash invocations commit a trusted skill source. The common grilling
      // entry points open the discussion even if the Lead forgets the tool;
      // other interactive skills declare it through fusion_plan_discussion.
      if (source?.kind === 'skill-invocation' && ['grill-me', 'grilling'].includes(source.name ?? '')) {
        const binding = this.bindings.read(session.id)?.binding
        if (!binding?.selected) return
        const state = this.state(binding.taskId)
        if (state.control.mode !== 'running' || state.currentWorkOrder && state.currentWorkOrder.mode !== 'explore') return
        const id = `plan-discussion:${binding.taskId}`, row = store.readDocument(id)
        const prior = row?.value as PlanningDiscussion | undefined
        if (!prior || prior.finalizedAt !== undefined) store.writeDocument(id, row?.revision ?? 0, { openedAt: event.seq } satisfies PlanningDiscussion)
        return
      }
      if (source && source.kind !== 'user') return
      const binding = this.bindings.read(session.id)?.binding
      if (!binding?.selected) return
      const id = `task-index:${binding.taskId}`, row = store.readDocument(id)
      const value = row?.value as { title?: string } | undefined
      const title = event.data.content.filter(block => block.type === 'text').map(block => block.text).join(' ').trim().replace(/\s+/g, ' ').slice(0, 160)
      if (row && value?.title === '对话任务' && title) store.writeDocument(id, row.revision, { ...value, title })
    }))
    this.#dispose.push(ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      const binding = this.bindings.read(session.id)?.binding
      if (!binding?.selected) return
      const state = this.state(binding.taskId)
      if (event.data.reason.kind !== 'completed') {
        if (state.currentWorkOrder && this.#runtime(binding.taskId).background) {
          const parent = ctx.agents.get(NativeSessionId(session.id))
          if (parent) void this.#stopBackground(parent, binding)
        }
        return
      }
      if (state.currentWorkOrder || state.pendingPlanReview || state.latestPlanReview || state.control.mode !== 'running' || this.modelControl.blocked(binding, 'lead')) return
      const discussion = store.readDocument(`plan-discussion:${binding.taskId}`)?.value as PlanningDiscussion | undefined
      if (discussion && discussion.finalizedAt === undefined) return
      if (state.lease && binding.profile.interactionMode !== 'model-like') return
      if (this.effects.pending(binding.taskId).length) return
      try {
        this.#release(binding.taskId)
        this.append(binding.taskId, 'intent/chosen', { intent: 'DIRECT' })
        // A direct conversational answer has no verified source artifact.
        this.append(binding.taskId, 'task/completed', { verification: 'unverified',
          snapshot: SnapshotId(`conversation:${digestOf({ sessionId: session.id, turn: event.data.turn, eventSeq: event.seq })}`) })
      } catch (error) { this.#installErrors.set(session.id, String(error)) }
    }))
    // HMR / cold boot preserves bindings. Active effects require reconciliation;
    // no old prepared outbox is blindly dispatched again.
    for (const binding of this.bindings.selected()) {
      const state = this.state(binding.taskId)
      if (state.pendingPlanReview) {
        const pending = state.pendingPlanReview
        const record: PlanReviewRecord = {
          schemaVersion: 1,
          taskId: binding.taskId,
          workOrderId: pending.workOrderId,
          candidateDigest: pending.candidateDigest,
          round: pending.round,
          route: pending.route,
          requestedAt: pending.requestedAt,
          completedAt: new Date().toISOString(),
          outcome: 'unavailable',
          unavailableReason: 'interrupted plan review',
          durationMs: 0,
        }
        this.append(binding.taskId, 'plan-review/unavailable', {
          workOrderId: pending.workOrderId,
          candidateDigest: pending.candidateDigest,
          round: pending.round,
          reason: 'interrupted plan review',
          record,
        })
      }
      // A lease left by a process that no longer exists is not a lock, it is debris. Left in
      // place it refuses every write in this workspace, in every session, forever — the audit
      // in session-20b3fa52 ended with the Host process gone and its record still naming it,
      // and the next session could not delegate at all. The record is only dropped when the
      // writer is provably gone and its task left no unfinished command; otherwise the task
      // keeps the lease and still owes the human inspection below.
      const recordedLease = (() => {
        if (!state.lease) return undefined
        try { return this.leases.current(state.lease.workspaceId) } catch { return undefined }
      })()
      const abandoned = state.lease && recordedLease
        && recordedLease.holder === state.lease.holder && recordedLease.generation === state.lease.generation
        ? this.#abandonedLease(recordedLease) : undefined
      if (abandoned && recordedLease) {
        this.leases.release(recordedLease)
        this.append(binding.taskId, 'lease/released', { workspaceId: recordedLease.workspaceId, generation: recordedLease.generation })
        this.ctx.logger.warn(`[dsh-fusion] released a workspace lease left by ${recordedLease.holder} (pid ${recordedLease.pid}): ${abandoned}`)
      }
      // A recorded Worker stop is the Host's own note that the handoff ended; it decides two of
      // the traces below (a still-queued dispatch and a `background` flag), because both describe
      // a handoff rather than an effect.
      const workerStopped = this.modelControl.waiting(binding, 'worker') !== undefined
      const pendingDispatch = this.store.outbox(binding.taskId).some(row => row.kind === 'native-worker'
        && dispatchAwaitsInspection(row.state, workerStopped))
      const uncertainCheck = this.store.listDocumentIds(`check-invocation:${binding.taskId}:`).some(id => {
        const row = this.store.readDocument(id)?.value as { evidence?: { state?: string } } | undefined
        return row?.evidence?.state === 'started' || row?.evidence?.state === 'outcome-unknown'
      })
      const interruptedCompaction = this.store.listDocumentIds(`context-recovery:${binding.taskId}:`).some(id =>
        (this.store.readDocument(id)?.value as { state?: string } | undefined)?.state === 'started')
      const interruptedApproval = this.store.listDocumentIds(`native-approval:${binding.taskId}:`).some(id =>
        (this.store.readDocument(id)?.value as { state?: string } | undefined)?.state === 'pending')
      // A retained runtime left by an earlier Host is a live process this process
      // did not start. It is never adopted: recovery must see it, and the user must
      // have stopped it before the task continues.
      const interruptedEffect = this.effects.pending(binding.taskId).length > 0
        || this.effects.strandedRetained(binding.taskId).length > 0
      const uncertainBrief = this.store.listDocumentIds(`worker-delivery:${binding.taskId}:`).some(id =>
        (this.store.readDocument(id)?.value as { state?: string } | undefined)?.state === 'prepared')
      // `background` only says the last handoff did not block the Lead's turn. It is evidence
      // of live work only while the task could still have some: still running, no report in,
      // and no Worker stop recorded for this task. Reading it as evidence otherwise armed this
      // gate on a task whose Sidekick had already stopped on a provider error, and then every
      // later message ended before reaching the model (session-6fdb5c73). The checks above still
      // speak for themselves.
      const detachedWorker = backgroundHandoffNeedsInspection(
        this.store.readDocument(`runtime:${binding.taskId}`)?.value as RuntimeRecord | undefined,
        state.control,
        workerStopped,
      )
      const unfinished = Boolean(state.lease && !abandoned || pendingDispatch || uncertainCheck || interruptedCompaction
        || interruptedApproval || interruptedEffect || uncertainBrief || detachedWorker || state.pendingApprovalIds.length)
      if (unfinished && state.control.mode !== 'completed' && !state.control.recovering) {
        this.append(binding.taskId, 'recovery/needed', { reason: 'Host runtime was replaced with a recorded writer, pending dispatch/approval, uncertain check, unfinished compaction or a runtime it did not start' })
      } else if (staleRecoveryGate({
        recovering: state.control.recovering,
        unfinished,
        mode: state.control.mode,
        // A pause the Host recorded while a background handoff was live is not "nothing to inspect":
        // it is the Host saying a child may still be running, so only an inspection may open it.
        handoffStop: this.store.events(binding.taskId).some(event => event.type === 'task/paused'
          && (event.payload as { reason?: string }).reason === BACKGROUND_HANDOFF_PAUSE),
      })) {
        // The gate is armed but this Host found nothing left to inspect. Keeping it would refuse
        // every request — a message, "continue", a route change — with no way forward except a
        // note nobody can write meaningfully, which is exactly how session-6fdb5c73 died. Record
        // the check this Host just performed and open the gate; a real interruption stays closed
        // above, because it sets `unfinished`.
        this.#healStaleRecovery(binding, state)
      }
    }
    for (const agent of ctx.agents.list()) this.#attachKnown(agent)
  }

  /**
   * Open a gate that this Host's own startup check just disproved.
   *
   * `reconcile()` is the human command, and it stays human: it attests that interrupted
   * commands and child processes were stopped. This is the narrower case where there is nothing
   * to attest — no lease, no prepared dispatch, no uncertain check, no pending approval, no
   * unfinished compaction or native effect, no recorded handoff to inspect. The evidence written
   * here says exactly that and nothing more, so the audit trail still explains why the gate
   * opened. Never throws: a failed heal leaves the gate closed, which is the safe direction.
   */
  #healStaleRecovery(binding: SessionBinding, state: TaskState): void {
    try {
      const runtime = this.store.readDocument(`runtime:${binding.taskId}`)?.value as RuntimeRecord | undefined
      const evidence = this.store.putArtifact(binding.taskId, Buffer.from(JSON.stringify({
        schemaVersion: 1,
        kind: 'host-startup-inspection',
        note: 'No unfinished native work was found at startup: no live lease, prepared dispatch, uncertain check, pending approval, unfinished compaction, unfinished native effect or recorded handoff remained to inspect.',
        phase: state.phase,
        mode: state.control.mode,
        at: new Date().toISOString(),
      })), 'application/json')
      const snapshot = runtime?.root
        ? (() => { try { return snapshotWorkspace(runtime.root).id } catch { return SnapshotId(`startup:${randomUUID()}`) } })()
        : SnapshotId(`startup:${randomUUID()}`)
      this.append(binding.taskId, 'recovery/reconciled', { snapshot, evidenceRef: evidence.id })
      this.ctx.logger.info(`[dsh-fusion] opened a stale recovery gate on ${binding.taskId}: nothing was left to inspect (evidence ${evidence.id})`)
    } catch (error) {
      this.ctx.logger.warn(`[dsh-fusion] stale recovery check failed for ${binding.taskId}: ${String(error)}`)
    }
  }

  get auxiliary(): NativeAuxiliaryRequests {
    return this.#auxiliary
  }

  state(id: TaskId): TaskState {
    const state = this.store.load(id)
    if (!state) throw new Error('Fusion task is missing; reconcile durable state')
    return state
  }

  /**
   * Why a task still owns live work in this Host process, or `undefined` when it
   * owns none. This answers the deletion question that persisted state cannot:
   * `control.mode` and `phase` only ever record what a running process last
   * appended, so a task whose process was replaced keeps `mode: 'running'`
   * forever. The registries below are the truth about what runs *now*.
   *
   * Read-only and side-effect free: it may be called from the delete route.
   */
  liveWork(id: TaskId): DeletionBlocker | undefined {
    if (this.#stoppingTasks.has(id) || this.#backgroundStops.has(id)) return 'job'
    if (this.#held.get(id)?.taskId === id) return 'lease'
    if (this.effects.live(id)) return 'tool'
    const state = this.store.load(id)
    // A Lead session outlives the task: rollover rebinds it to a successor, so only
    // `owner()` can say whether its current turn belongs to *this* task. Crediting a
    // rolled-over Lead would make every earlier record in the session undeletable.
    const lead = state && this.ctx.agents.get(NativeSessionId(state.parent))
    if (lead && lead.status !== 'idle' && this.owner(lead)?.binding.taskId === id) return 'agent'
    // A Worker is created for one task and dies with it, so naming it is enough.
    // Asking `owner()` here would miss a Worker whose parent already rolled over.
    const workerId = state?.acceptedChild ?? state?.reservedChild
    const worker = workerId && this.ctx.agents.get(NativeSessionId(workerId))
    if (worker && worker.status !== 'idle') return 'agent'
    return undefined
  }

  append<T extends FusionEvent['type']>(id: TaskId, type: T, payload: Extract<FusionEvent, { type: T }>['payload']): TaskState {
    const state = this.state(id)
    const event = { schemaVersion: 1, id: randomUUID(), taskId: id, seq: state.seq + 1, revision: state.revision,
      createdAt: new Date().toISOString(), causeId: 'native-fusion', type, payload } as Extract<FusionEvent, { type: T }>
    const next = this.store.append(id, state.revision, [event])
    const parent = this.ctx.agents.get(NativeSessionId(next.parent))
    if (parent && this.scopes.get(parent)?.binding.taskId === id) this.scopes.refreshTools(parent)
    if (next.control.mode !== 'running' || next.control.budgetBlocked || next.control.recovering
      || next.control.outcomeUnknown || next.control.pendingApprovalIds.length) void this.keepalive?.stopTask(id, 'task-gated')
    return next
  }

  owner(agent: Agent): { binding: SessionBinding; role: Role } | undefined {
    const selected = this.bindings.read(agent.id)?.binding
    if (selected?.selected) return { binding: selected, role: 'lead' }
    const row = this.store.readDocument(`child:${agent.id}`)?.value as { parent?: unknown; taskId?: unknown } | undefined
    if (!row || row.parent !== agent.session.header.parentSession || typeof row.parent !== 'string') return undefined
    const binding = this.bindings.read(row.parent)?.binding
    return binding?.selected && binding.taskId === row.taskId ? { binding, role: 'worker' } : undefined
  }

  /**
   * Refuse a dispatch this Agent has no ready Fusion scope for, and say what to do about it.
   *
   * The bare "scope is not ready" named nothing a user could act on: in session-8d577e34 a
   * module reload left the resumed Agent without a scope, the turn ended two milliseconds
   * after it started, and the only repair (`/fusion resume`) was mentioned nowhere. The
   * recorded install failure is the actual cause when there is one; `#installErrors` held it
   * while `assertReady` answered first with the generic refusal.
   */
  #assertScope(agent: Agent, readOnly = false): void {
    if (!this.scopes.ready(agent)) {
      const failed = this.#installErrors.get(agent.id)
      throw new Error('Fusion Agent scope is not ready; execution is blocked'
        + (failed === undefined ? '' : ` — the scope install failed: ${failed}`)
        + '. Run /fusion resume to install a new Fusion scope, or select another model and come back to this combo.')
    }
    this.scopes.assertReady(agent, readOnly)
  }

  /**
   * The ACP bridge's exact view of one live Agent: this task's Worker, its current work
   * order, and the route the Worker is actually dispatched on. Anything else — the Lead, a
   * session that is not a Fusion Worker, a task without a current work order, text mode —
   * answers `undefined`, which is how the bridge refuses to exist for that request.
   *
   * It fails closed on every gate that already stops the Worker's own turn: `#accessBlocked`
   * covers a paused/blocked/recovering/unknown/completed task, pending approval, an
   * exhausted budget, a stopping or closing runtime, the model-control waits and a
   * submitted report. Only the session this task actually dispatched (accepted, else
   * reserved) may hold a grant, and a task whose runtime record is gone owns no bridge at
   * all — a replaced or demoted Worker loses the capability instead of keeping it.
   *
   * An explicit accessor rather than the ACP module reaching into bindings and runtime
   * records: the coordinator owns which Agent is which role.
   */
  acpWorkerFacts(agent: Agent): AcpWorkerFacts | undefined {
    const owner = this.owner(agent)
    if (!owner || owner.role !== 'worker') return undefined
    try {
      if (this.#accessBlocked(agent, owner.binding, 'worker') !== undefined) return undefined
      const state = this.state(owner.binding.taskId)
      // The Worker this task dispatched, or the one reserved for its next dispatch. A
      // session that was rolled over, replaced or is a stranger to this task has no claim.
      const dispatched = owner.binding.workerId ?? state.acceptedChild ?? state.reservedChild
      if (dispatched === undefined || dispatched !== agent.id) return undefined
      const order = state.currentWorkOrder
      if (!order || order.mode === 'text') return undefined
      const runtime = this.#runtime(owner.binding.taskId)
      const route = this.modelControl.route(owner.binding, 'worker')
      return {
        dshSessionId: agent.id,
        taskId: owner.binding.taskId as unknown as string,
        workOrderId: order.id as unknown as string,
        workOrderRevision: order.revision,
        briefRevision: runtime.briefRevision ?? 0,
        mode: order.mode === 'explore' ? 'explore' : 'implement',
        route: { provider: route.provider, model: route.model },
      }
    }
    catch {
      // A task whose state or runtime record cannot be read owns no bridge. Failing closed
      // here is the only safe answer: this accessor grants tool authority.
      return undefined
    }
  }

  async select(agent: Agent, resolved: ResolvedProfile = this.options.profile): Promise<void> {
    this.transport.assertAvailable()
    if (agent.session.header.parentSession) throw new Error('Fusion selection is available on top-level sessions only')
    await agent.runMaintenance(async () => {
      this.selectBeforeAssembly(agent, resolved)
    })
  }

  /**
   * Re-pin this Agent's frozen physical route after a caller recorded the virtual selection.
   *
   * 0.2.2 fixes the route at step preparation, so the physical selection has to be the newest
   * one recorded before that read. A no-op while no Fusion scope is installed.
   */
  pinRoute(agent: Agent): void {
    this.scopes.pinRoute(agent)
  }

  /** Only at idle selection or native running reservation, before prompt assembly. */
  selectBeforeAssembly(agent: Agent, resolved: ResolvedProfile): void {
    if (agent.session.header.parentSession) throw new Error('Fusion requires a top-level session')
    this.transport.assertAvailable()
    if (this.bindings.read(agent.id)?.binding.selected) return
    const taskId = asTaskId(randomUUID())
    this.#createTask(agent, taskId, resolved)
    const binding = this.bindings.select(agent.id, taskId, resolved)
    this.modelControl.reset(binding)
    this.scopes.install(agent, binding, 'lead')
  }

  /**
   * `continues` names the task this one replaced. An automatic rollover keeps the
   * conversation's user-instruction boundary; only a fresh selection starts a new one.
   * A predecessor with no recorded boundary had the whole conversation in scope, so
   * the successor records 0 rather than re-narrowing to this rollover point — the
   * same conservative rule `render` applies to unrecorded tasks.
   */
  #createTask(agent: Agent, taskId: TaskId, resolved: ResolvedProfile, continues?: TaskId): void {
    this.store.create({ schemaVersion: 1, id: randomUUID(), taskId, seq: 1, revision: 1,
      type: 'task/created', createdAt: new Date().toISOString(), causeId: 'model-selector',
      payload: { parent: SessionId(agent.id), selection: { kind: 'profile', profileId: resolved.profile.id } } })
    this.append(taskId, 'profile/frozen', { digest: resolved.profile.digest, profileId: resolved.profile.id, version: resolved.profile.version })
    const inherited = continues === undefined ? undefined : this.taskContext.originSeq(continues) ?? 0
    this.taskContext.begin(agent, taskId, inherited)
  }

  async clear(agent: Agent): Promise<void> {
    const binding = this.bindings.read(agent.id)?.binding
    if (!binding?.selected) return
    if (agent.status !== 'idle') throw new Error('Stop the current turn before changing the execution profile')
    this.modelControl.cancel(binding, 'Fusion 已退出')
    await this.keepalive.stopTask(binding.taskId, 'selection-cleared')
    await this.#backgroundStops.get(binding.taskId)
    await agent.runMaintenance(async () => {
      const state = this.state(binding.taskId)
      const workerId = binding.workerId ?? state.acceptedChild
      const child = workerId && this.ctx.agents.get(NativeSessionId(workerId))
      await this.#stopJobs(binding.taskId, async () => {
        if (child) { await this.transport.release(agent, child.id); this.scopes.detach(child) }
      })
      if (this.#trackingErrors.has(binding.taskId) || state.control.recovering || state.control.outcomeUnknown) throw new Error('Reconcile the recorded effects before clearing Fusion')
      this.#release(binding.taskId)
      this.scopes.detach(agent)
      this.bindings.clear(agent.id)
      if (roleSeparated(binding)) this.roleSandbox.restore(agent)
    })
  }

  #attachKnown(agent: Agent): void {
    const owner = this.owner(agent)
    if (!owner) return
    try { this.scopes.install(agent, owner.binding, owner.role); this.#installErrors.delete(agent.id) }
    catch (error) { this.#installErrors.set(agent.id, String(error)) }
  }

  #trackingFailed(agent: Agent, reason: string): void {
    try {
      const taskId = this.owner(agent)?.binding.taskId
      if (!taskId) this.#installErrors.set(agent.id, reason)
      else {
        // Block both roles even if the store cannot persist the recovery gate.
        // This is cleared only after successful human reconciliation, without
        // hiding unrelated Agent-scope installation errors.
        this.#trackingErrors.set(taskId, reason)
        try {
          if (!this.state(taskId).control.recovering) this.append(taskId, 'recovery/needed', { reason })
        } catch (error) { this.#trackingErrors.set(taskId, `${reason}; recovery state could not be persisted: ${String(error)}`) }
      }
    } catch (error) { this.#installErrors.set(agent.id, `${reason}; task identity could not be read: ${String(error)}`) }
    finally { agent.cancel({ kind: 'hook', reason }, { keepInbox: true }) }
  }

  /**
   * @param opts.replayed The dispatch is a bridge route's transport replaying a step that
   * route already executed in its own loop, not a new request. It carries no authority
   * of its own, so the post-submit gate must not refuse it: the step that submits the
   * report is exactly the step the transport reports back, and refusing that card ended
   * the Worker turn as `blocked`, which DSH announced to the Lead as "declined the task"
   * although the report was persisted (session-a1899929). The Worker's NEXT request is
   * still gated here, which is what makes the Lead's delegation result settle.
   * @param opts.readOnly The dispatch only reads. A Lead whose task is paused or awaiting an
   * inspection may still read, inspect and answer — that cannot make a stopped task worse, and
   * refusing the whole turn left the user with a four-millisecond dead turn and no explanation
   * (session-6fdb5c73). Effects stay closed, and the turn stops after the first refused one so a
   * model cannot keep asking; see `gatedDispatchProblem` and `gatedTurnStopped`.
   */
  #accessBlocked(agent: Agent, binding: SessionBinding, role: Role,
    opts: { replayed?: boolean; readOnly?: boolean } = {}): string | undefined {
    const unavailable = this.modelControl?.blocked(binding, role)
    if (unavailable) return unavailable
    if (this.#closing) return 'Fusion runtime is closing'
    if (this.#stoppingTasks.has(binding.taskId)) return 'Fusion native effects are stopping'
    const failed = this.#installErrors.get(agent.id)
    if (failed) return failed
    const trackingFailure = this.#trackingErrors.get(binding.taskId)
    if (trackingFailure) return trackingFailure
    const state = this.state(binding.taskId), control = state.control
    if (control.mode === 'completed' && role === 'lead') return undefined // final explanation; tools remain read-only
    // Budget and a pending approval are decisions about the request itself, not about its effects.
    if (control.budgetBlocked || control.pendingApprovalIds.length) return `Fusion execution is gated: ${state.phase}`
    if (control.recovering || control.outcomeUnknown) {
      // An inspection gate has no panel control that lifts it, so a fresh turn gets to read and
      // answer instead of dying in milliseconds (session-6fdb5c73). Effects stay closed below.
      if (role !== 'lead') return `Fusion execution is gated: ${state.phase}`
      if (!opts.readOnly || this.#turnStartTime(agent) <= this.#gatedSince(binding.taskId)) {
        return gatedDispatchProblem({ role, readOnly: false, phase: state.phase, recovering: true })
      }
      // A refused effect already answered the question this turn asked; a further step could only
      // retry it (measured: seven requests where the turn used to send none).
      if (this.#gatedEffect.get(binding.taskId) === this.#latestUserSeq(agent)) {
        return gatedTurnStopped({ recovering: true, phase: state.phase })
      }
      return gatedDispatchProblem({ role, readOnly: true, phase: state.phase, recovering: true })
    }
    // A deliberate pause keeps stopping requests: the panel's "Continue once" and `/fusion resume`
    // are the way forward, and a message cannot know which of them the user meant.
    if (control.mode !== 'running') return `Fusion execution is gated: ${state.phase}`
    if (role === 'worker') {
      const runtime = this.#runtime(binding.taskId)
      const problem = workerSubmittedProblem(Boolean(runtime.submitted), opts.replayed === true)
      if (problem) return problem
    }
    return undefined
  }

  /**
   * A gate that rejects the next step never reaches the model, so the loop ends
   * the turn as `blocked` with nothing in the conversation. Write the reason
   * into the Lead's session once per gate state, so the user always learns why
   * the turn ended and how to continue instead of having to start a new
   * session. A gated Worker already reports through the Lead's delegation
   * result, so its own subagent transcript stays untouched.
   * Never throws: a notice failure must not become a second gate.
   */
  #announceBlocked(agent: Agent, binding: SessionBinding, role: Role, reason: string): void {
    if (role !== 'lead') return
    try {
      const view = readModelControl(this.store, binding)
      // The interrupted-effects gate has no panel control that lifts it, so the notice must
      // name `/fusion recover` instead of sending the user back to "Continue once".
      const reconcile = this.#needsReconcile(binding.taskId)
      // The control revision moves whenever a wait is lifted or added, so a
      // repeated attempt on the same state stays silent while a new gate speaks.
      const id = `blocked-notice:${binding.taskId}:${digestOf({ role, reason, reconcile, revision: view?.revision ?? 0 })}`
      if (this.store.readDocument(id)) return
      const message = createUserMessage({ source: { kind: FUSION_SOURCE_KIND, form: 'notice',
        summary: bi('Fusion 暂停了这一轮', 'Fusion stopped this turn') },
        content: [{ type: 'text', text: blockedNoticeText(role, reason, reconcile) }] })
      const event = agent.session.append('user/message', message, { surfaceOp: 'append' })
      this.store.writeDocument(id, 0, { schemaVersion: 1, taskId: binding.taskId, role, reason, reconcile, eventSeq: event.seq })
    } catch (error) { this.ctx.logger.warn(`[dsh-fusion] blocked-step notice failed: ${String(error)}`) }
  }

  /**
   * Say, where the user is reading, that this candidate was never audited.
   *
   * The status panel carries the reason, but it is easy to miss there. Put the reason
   * and the dispatch block in the transcript, which is also the Lead's context.
   */
  #announcePlanReviewUnavailable(agent: Agent, binding: SessionBinding, record: PlanReviewRecord, wake = false): void {
    try {
      // Each failed attempt has its own reason; replaying it must not speak twice.
      const id = `plan-review-notice:${binding.taskId}:${record.workOrderId}:${record.round}`
      if (this.store.readDocument(id)) return
      const reason = record.unavailableReason ?? bi('未记录原因', 'reason not recorded')
      const message = createUserMessage({ source: { kind: FUSION_SOURCE_KIND, form: 'notice',
        summary: bi('本次计划审查未生效', 'The plan review did not run') },
        content: [{ type: 'text', text: bi(
          `工长没有产出审查结论（${reason}），这份候选计划未经独立审查，尚未派工。`,
          `The Foreman produced no verdict (${reason}). This candidate has not been independently audited or dispatched.`) }] })
      // A detached review has no tool result to carry this, so the notice is what starts the
      // Lead's next turn; a synchronous one already returned the reason to the same turn.
      let eventSeq: number | undefined
      if (wake) agent.send(message, 'next-turn', true)
      else eventSeq = agent.session.append('user/message', message, { surfaceOp: 'append' }).seq
      this.store.writeDocument(id, 0, { schemaVersion: 1, taskId: binding.taskId,
        candidateDigest: record.candidateDigest, round: record.round, ...(eventSeq === undefined ? {} : { eventSeq }) })
    } catch (error) { this.ctx.logger.warn(`[dsh-fusion] plan-review notice failed: ${String(error)}`) }
  }

  /**
   * Say that a background review settled, and how the Lead continues.
   *
   * The turn that dispatched the review ended as soon as it was scheduled, so this notice is
   * what starts the next one. `agent.send(..., 'next-turn')` is the same wake the user
   * commands use; if the session is gone, the verdict is still in the ledger and in
   * `fusion_read_state`.
   */
  #announcePlanReviewSettled(agent: Agent, binding: SessionBinding, record: PlanReviewRecord): void {
    try {
      const id = `plan-review-verdict-notice:${binding.taskId}:${record.workOrderId}:${record.round}`
      if (this.store.readDocument(id)) return
      const assessment = record.assessment!
      const findings = collectForemanFindings(assessment)
      const blocking = findings.filter(finding => finding.severity === 'blocking-concern').length
      const reviewer = `${record.route.provider}/${record.route.model}`
      /**
       * The two verdicts need opposite instructions, and telling the Lead the wrong one costs a
       * whole turn: `fusion_resume_plan` replays the reviewed candidate, so on `concerns` it can
       * only hand the same findings back — the Lead then has to answer them in a second call.
       * Only an approval is resumed; a concern is answered, and answering it is what requests
       * the next round from the same call.
       *
       * The findings themselves belong in this sentence. This notice is the only thing that
       * starts the Lead's next turn, and the dispositions it must return are keyed by finding
       * id. Telling the Lead a count without the ids leaves it with nothing it can legally
       * answer, so it either guesses an id the Host rejects or re-submits the unchanged plan.
       */
      const findingsBlock = assessment.verdict === 'ready' ? '' : `\n\n${formatForemanFindings(findings).join('\n')}`
      // The plan was submitted through one of two tools; naming the other one sends the Lead to
      // a call that cannot carry this plan's disposition (or that rejects a text-only order).
      const submitted = this.store.readDocument(`foreman-input:${binding.taskId}:${record.workOrderId}`)?.value as FrozenPlanInput | undefined
      const tool = submitted?.mode === 'text' ? 'fusion_delegate_text' : 'fusion_delegate'
      // A warning-only round can be closed without rebuilding the candidate: answering the
      // reviewed plan's own findings is cheaper and cannot drift the digest.
      const warningHint = findings.length > 0 && blocking === 0
        ? bi(` 全部为 warning：也可以直接调用 fusion_resume_plan(foremanDispositions) 逐条 overridden 并说明理由，复用这份已审计划派工。`,
          ' Every finding is a warning: you may also answer all of them with fusion_resume_plan(foremanDispositions) — action "overridden" with a reason — to dispatch this exact reviewed plan unchanged.')
        : ''
      const text = (assessment.verdict === 'ready'
        ? bi(`工长审查完成（第 ${record.round} 轮，${reviewer}）：无异议，可以派工。调用 fusion_resume_plan 复用这份定稿计划派工，不要重新提交新的候选。`,
          `The plan review finished (round ${record.round}, ${reviewer}): ready — the plan may be dispatched. Call fusion_resume_plan to dispatch the exact finalized plan; do not submit a new candidate.`)
        : bi(`工长审查完成（第 ${record.round} 轮，${reviewer}）：${findings.length} 条意见需要处理${blocking ? `，其中 ${blocking} 条阻断` : ''}。`
          + `用 ${tool} 提交修订后的候选并附 foremanDispositions：阻断意见只能 accepted（同时改计划），warning 可以 accepted 也可以 overridden 并说明理由。`
          + '下一次审查由这次调用直接发起，不需要额外命令。',
          `The plan review finished (round ${record.round}, ${reviewer}): ${findings.length} finding(s) need an answer${blocking ? `, ${blocking} blocking` : ''}. `
          + `Submit the revised candidate through ${tool} with foremanDispositions: a blocking finding can only be accepted (and the plan changed with it); a warning may be accepted or overridden with a reason. `
          + 'The next review round is requested by that same call — no extra command is needed.') + warningHint) + findingsBlock
      const message = createUserMessage({ source: { kind: FUSION_SOURCE_KIND, form: 'notice',
        summary: bi('工长审查完成', 'The plan review finished') },
        content: [{ type: 'text', text }] })
      agent.send(message, 'next-turn', true)
      this.store.writeDocument(id, 0, { schemaVersion: 1, taskId: binding.taskId,
        candidateDigest: record.candidateDigest, round: record.round })
    } catch (error) { this.ctx.logger.warn(`[dsh-fusion] plan-review verdict notice failed: ${String(error)}`) }
  }

  /**
   * How many recorded restarts have already been resumed for this exact round.
   *
   * Counted from the ledger rather than kept in memory, because the thing being bounded is a
   * crash loop: an in-process counter would reset with every crash and never bound anything. A
   * resumed attempt leaves a second `unavailable` record for the same round (or an assessment),
   * so counting those records is counting the attempts.
   */
  #interruptedResumes(reviews: readonly PlanReviewRecord[], record: PlanReviewRecord): number {
    return reviews.filter(item => item.candidateDigest === record.candidateDigest
      && item.round === record.round && item.outcome === 'unavailable'
      && item.unavailableReason === 'interrupted plan review').length
  }

  /** Whether a task waits on human inspection of interrupted effects rather than on a pause. */
  #needsReconcile(taskId: TaskId): boolean {
    if (this.#trackingErrors.has(taskId)) return true
    const control = this.state(taskId).control
    return control.recovering || control.outcomeUnknown
  }

  async #prepareStatus(taskId: TaskId, signal?: AbortSignal): Promise<void> {
    const combined = signal ? AbortSignal.any([signal, this.#statusAbort.signal]) : this.#statusAbort.signal
    await this.store.statusSnapshotAsync(index => index.workerConversations(taskId), combined)
  }

  async #readyBinding(agent: Agent, role: Role, signal: AbortSignal): Promise<SessionBinding> {
    for (;;) {
      const before = this.#binding(agent, role)
      await this.#prepareStatus(before.taskId, signal)
      const current = this.#binding(agent, role)
      if (current.taskId === before.taskId) return current
    }
  }

  #requestBlocked(agent: Agent, binding: SessionBinding, role: Role): string | undefined {
    // A gated Lead still gets its turn: it reads what is recorded and says what it sees, while
    // every effectful tool stays closed (`#toolBlocked`). Only the Worker's own requests stop.
    const blocked = this.#accessBlocked(agent, binding, role, { readOnly: role === 'lead' })
    if (blocked) return blocked
    if (role === 'worker') {
      // The last admitted response may still contain tools or its report.
      // This count prevents another generation; it does not revoke that response.
      if (this.#workerStepLimit(binding.taskId)) return 'Worker step limit reached'
      if (this.#workerQuotaStop(binding.taskId)) return 'Worker provider quota exhausted; waiting for user input'
    }
    return undefined
  }

  #workerStepLimit(taskId: TaskId, limit = this.state(taskId).currentWorkOrder?.policy.maxWorkerSteps ?? DEFAULT_POLICY.maxWorkerSteps): { requests: number; limit: number } | undefined {
    if (this.bindings.read(this.state(taskId).parent)?.binding.profile.interactionMode === 'model-like') return undefined
    const requests = this.store.statusSnapshot(index => index.workerConversations(taskId), false)
    return requests >= limit ? { requests, limit } : undefined
  }

  #latestUserSeq(agent: Agent): number {
    return agent.session.snapshotEvents().findLast(event => event.type === 'user/message'
      && (event.data.source === undefined || event.data.source.kind === 'user'))?.seq ?? 0
  }

  /**
   * When the current turn started. A turn that began before the task stopped was planned against
   * a task that could still act, so it keeps stopping; a turn the user starts afterwards is the
   * one that may answer in read-only mode.
   */
  #turnStartTime(agent: Agent): number {
    return agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')?.time ?? 0
  }

  /** When the task stopped, so only a turn started afterwards may answer in read-only mode. */
  #gatedSince(taskId: TaskId): number {
    const stop = this.store.events(taskId).findLast(event =>
      event.type === 'task/paused' || event.type === 'recovery/needed' || event.type === 'task/stop-requested')
    return stop === undefined ? 0 : Date.parse(stop.createdAt)
  }

  /** One durable `worker-request:` row: the identity of a request and the brief it saw. */
  #workerRequestRows(taskId: TaskId, childId: string): { turn: number; step: number; briefRevision: number; workOrderId?: string }[] {
    const rows: { turn: number; step: number; briefRevision: number; workOrderId?: string }[] = []
    for (const id of this.store.listDocumentIds(`worker-request:${childId}:`)) {
      const row = this.store.readDocument(id)?.value as { schemaVersion?: number; taskId?: string; sessionId?: string
        turn?: number; step?: number; briefRevision?: number; workOrderId?: string } | undefined
      if (!row || row.schemaVersion !== 1 || row.taskId !== taskId || row.sessionId !== childId) continue
      if (!Number.isSafeInteger(row.turn) || !Number.isSafeInteger(row.step) || !Number.isSafeInteger(row.briefRevision)) continue
      rows.push({ turn: row.turn!, step: row.step!, briefRevision: row.briefRevision!, ...(row.workOrderId ? { workOrderId: row.workOrderId } : {}) })
    }
    return rows.sort((left, right) => left.turn - right.turn || left.step - right.step)
  }

  /**
   * The captured request that produced the Worker's current generation.
   *
   * A report or a quote may only come from the request that saw the *current* brief:
   * its row must name the current brief revision and work order. Rework keeps the
   * frozen order revision, so the brief revision is the only durable boundary between
   * the generation that already answered and the one that must answer again. No row
   * means no identity: this fails closed instead of widening to the whole log
   * (`workerToolBriefProblem`'s rule, applied to evidence rather than to a tool call).
   */
  #capturedWorkerRequest(binding: SessionBinding, childId: string | undefined):
  { turn: number; step: number; briefRevision: number } | undefined {
    const order = this.state(binding.taskId).currentWorkOrder, revision = this.#runtime(binding.taskId).briefRevision ?? 0
    if (!order || !childId) return undefined
    const row = this.#workerRequestRows(binding.taskId, childId)
      .filter(item => item.briefRevision === revision && item.workOrderId === order.id).at(-1)
    return row === undefined ? undefined : { turn: row.turn, step: row.step, briefRevision: row.briefRevision }
  }

  /** The one complete, non-interrupted assistant message of a captured request. */
  #capturedMessage<E extends { type: string; seq: number; data: unknown }>(events: readonly E[],
    request: { turn: number; step: number }): { seq: number; text: string } | undefined {
    for (const event of events) {
      if (event.type !== 'assistant/message') continue
      const data = event.data as { turn?: number; step?: number; interrupted?: boolean
        message?: { content: { type: string; text?: string }[] } }
      if (data.turn !== request.turn || data.step !== request.step || data.interrupted) continue
      const text = (data.message?.content ?? []).flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n')
      return text.trim() ? { seq: event.seq, text } : undefined
    }
    return undefined
  }

  /**
   * What the Worker was actually offered and what it dispatched, read from its own
   * session log so a disposed Worker still answers. `offered` comes from the request
   * header immediately before the captured message — the table that request really
   * received — never from this plugin's configured ceiling and never from an older
   * request. `dispatched` counts tool calls since the current order began, so an
   * earlier order's calls cannot vouch for this one. Without the captured identity or
   * the order boundary both counts fail closed to zero and keep the generic verdict.
   *
   * `captured` is the *only* message a text report or the quoted Worker words may come
   * from: the newest captured request of the current brief. `texts` lists every complete
   * message of that same brief for refusal diagnostics; an older step's valid block is
   * never a fallback for a captured request that produced no complete message.
   */
  async #workerToolEvidence(binding: SessionBinding, childId: string | undefined):
  Promise<{ offered: number; dispatched: number; texts: string[]; captured?: { seq: number; text: string }; briefRevision?: number }> {
    if (!childId) return { offered: 0, dispatched: 0, texts: [] }
    try {
      const order = this.state(binding.taskId).currentWorkOrder
      const request = this.#capturedWorkerRequest(binding, childId)
      const live = this.ctx.agents.get(NativeSessionId(childId))
      const events = live ? live.session.snapshotEvents() : (await this.ctx.sessionQuery.readSession(NativeSessionId(childId))).events
      const rows = this.#workerRequestRows(binding.taskId, childId)
      const start = order === undefined ? undefined : rows.filter(row => row.workOrderId === order.id)[0]
      const dispatched = start === undefined ? 0 : events.filter(event => event.type === 'tool/call' && atOrAfter(start, event.data)).length
      // Only the current brief's own requests may contribute text: an older brief's
      // answer (rework keeps the frozen order revision) is not evidence for this one.
      // `captured` is the newest request of that brief and the sole adoption candidate;
      // `texts` keeps every complete message for refusal diagnostics only.
      const current = order === undefined || request === undefined ? undefined
        : rows.filter(row => row.briefRevision === request.briefRevision && row.workOrderId === order.id)
      const captured = request === undefined ? undefined : this.#capturedMessage(events, request)
      const texts = current === undefined ? [] : current
        .flatMap(row => { const message = this.#capturedMessage(events, row); return message ? [message.text] : [] })
      const header = captured === undefined ? undefined
        : events.filter(event => event.type === 'request/header' && event.seq < captured.seq).at(-1)
      return { offered: header?.type === 'request/header' ? header.data.header.tools?.length ?? 0 : 0, dispatched, texts,
        ...(captured === undefined ? {} : { captured }), ...(request ? { briefRevision: request.briefRevision } : {}) }
    } catch { return { offered: 0, dispatched: 0, texts: [] } }
  }

  /**
   * Whether the Worker's captured message already carries a valid text report for the
   * current brief. The turn-stopping repair is skipped on `true`: the Worker has
   * reported in the only channel its route has, and asking again would spend a whole
   * generation (session-6113b527's second step explained it could not submit).
   */
  #pendingTextReport(agent: Agent, binding: SessionBinding): boolean {
    const order = this.state(binding.taskId).currentWorkOrder
    if (!order || order.mode !== 'text') return false
    const request = this.#capturedWorkerRequest(binding, agent.id)
    const message = request === undefined ? undefined : this.#capturedMessage(agent.session.snapshotEvents(), request)
    if (message === undefined || request === undefined) return false
    return parseTextReport(message.text, { ...order, briefRevision: request.briefRevision }).kind === 'report'
  }

  /**
   * Consume the strictly-bound text report of a text-only order, before the Host
   * calls the route unreachable.
   *
   * Only `mode: 'text'`, only the captured request of the current brief (order id,
   * frozen revision and brief revision must all match), and only that request's single
   * complete message. Plain prose, an older step's block or a stale brief's block never
   * answer for it — an older step of the same brief (its valid block included) is read
   * only to explain a refused block, never as a fallback when the captured request was
   * interrupted or produced no complete message. An adopted report takes the normal
   * path — `fusion_submit_result`'s report shape, the frozen (empty) check set, the
   * review ticket and Lead acceptance — so the protocol adds a delivery channel, not an
   * acceptance shortcut.
   */
  async #consumeTextReport(binding: SessionBinding): Promise<{ rejected?: string } | undefined> {
    const order = this.state(binding.taskId).currentWorkOrder
    if (!order || order.mode !== 'text' || this.#runtime(binding.taskId).submitted) return undefined
    const evidence = await this.#workerToolEvidence(binding, this.state(binding.taskId).acceptedChild)
    if (evidence.briefRevision === undefined) return undefined
    const context = { ...order, briefRevision: evidence.briefRevision }
    // Adoption is only ever the captured request's complete message. The newest complete
    // message in the same brief would adopt a report from a generation that already
    // answered and whose request is now interrupted (or produced no complete message).
    const captured = evidence.captured
    if (captured !== undefined) {
      const parsed = parseTextReport(captured.text, context)
      if (parsed.kind === 'report') {
        const runtime = this.#runtime(binding.taskId)
        this.#saveRuntime({ ...runtime, ...this.#textOrderWorkspaceRecord(runtime), submitted: parsed.submitted,
          textReport: true, workerUnreachable: undefined })
        this.ctx.logger.info(`[dsh-fusion] adopted the structured text report of work order ${order.id}`)
        return undefined
      }
    }
    // A refused block is diagnostic only, so any step of this brief may explain it.
    for (const text of [...evidence.texts].reverse()) {
      const parsed = parseTextReport(text, context)
      if (parsed.kind !== 'invalid') continue
      this.ctx.logger.warn(`[dsh-fusion] refused a text report for work order ${order.id}: ${parsed.reason}`)
      return { rejected: parsed.reason }
    }
    return undefined
  }

  /**
   * A Worker that never dispatched one tool call of the table it was offered
   * could not reach `fusion_submit_result` at all: its route ran the assignment
   * outside this Host's tool loop. That is an adapter/configuration mismatch, so
   * it is named instead of a generic incomplete turn the Lead would retry in vain.
   */
  async #unreachableTools(binding: SessionBinding, childId: string | undefined, rejected?: string): Promise<string | undefined> {
    const evidence = await this.#workerToolEvidence(binding, childId)
    if (workerNoReportCause({ requestedTools: evidence.offered, dispatchedToolCalls: evidence.dispatched }) !== 'unreachable-tools') return undefined
    const route = this.modelControl.route(binding, 'worker')
    // Only the captured request's message is quoted: an older step's words are not
    // evidence about the generation that stopped without a report.
    const last = evidence.captured?.text
    const quoted = last === undefined ? undefined : boundedWorkerText(last)
    const record = this.#recordWorkerUnreachable(binding, childId, route, last, rejected)
      ?? { ...route, childId: childId!, mode: this.state(binding.taskId).currentWorkOrder?.mode,
        ...(quoted === undefined ? {} : { workerText: quoted.text, workerTextTruncated: quoted.truncated }),
        ...(rejected ? { textReportRejected: rejected.slice(0, 300) } : {}) }
    return workerUnreachableReply(childId, record)
  }

  /**
   * Record that this order's Worker can never report, so every later entry point
   * agrees instead of waiting again. Without this the verdict lived only in the
   * tool result: `fusion_wait` refused because the lease was gone, `fusion_rework`
   * had no resident child to continue, and `fusion_delegate` refused because the
   * order still "owned" the task, leaving the task in WORKER_RUNNING with no exit
   * (session-16660dfd). The record is keyed by work order, so a replacement route
   * under a new order is judged on its own dispatch.
   *
   * Everything stored here is bounded: the Worker quote is cut to `WORKER_QUOTE_MAX`
   * at write time (with an honest truncation flag) and a refused report's reason is
   * capped, so "bounded" is true of the ledger and not only of the reply.
   */
  #recordWorkerUnreachable(binding: SessionBinding, childId: string | undefined,
    route: { provider: string; model: string }, workerText?: string, textReportRejected?: string): RuntimeRecord['workerUnreachable'] {
    const order = this.state(binding.taskId).currentWorkOrder
    if (!order || !childId) return undefined
    const runtime = this.#runtime(binding.taskId)
    const quoted = workerText === undefined ? undefined : boundedWorkerText(workerText)
    const record = { workOrderId: order.id, childId, provider: route.provider, model: route.model, mode: order.mode,
      ...(quoted === undefined ? {} : { workerText: quoted.text, workerTextTruncated: quoted.truncated }),
      ...(textReportRejected ? { textReportRejected: textReportRejected.slice(0, 300) } : {}) }
    if (digestOf(runtime.workerUnreachable ?? null) !== digestOf(record)) this.#saveRuntime({ ...runtime, workerUnreachable: record })
    return record
  }

  /** The recorded verdict for the current order, when it still owns the handoff. */
  #workerUnreachable(binding: SessionBinding): RuntimeRecord['workerUnreachable'] {
    // A task that has never delegated has no runtime record yet; that is simply
    // "no verdict", not a broken record.
    const row = this.store.readDocument(`runtime:${binding.taskId}`)?.value as RuntimeRecord | undefined
    if (!row || row.schemaVersion !== 1 || row.taskId !== binding.taskId) return undefined
    return workerUnreachableFor(this.state(binding.taskId).currentWorkOrder, row.workerUnreachable)
      ? row.workerUnreachable : undefined
  }

  /**
   * Stop the dead-end Worker and free its lease before the replacement order is
   * frozen. The route never reached a tool, so nothing it did is pending; a child
   * that is already gone is equally final. Refusing to wait here is the point:
   * the alternative was a frontier Lead turn blocked until the CLI exited.
   */
  async #stopUnreachableWorker(agent: Agent, binding: SessionBinding): Promise<void> {
    const childId = this.state(binding.taskId).acceptedChild
    if (childId) {
      const resident = this.ctx.agents.get(NativeSessionId(childId))
      if (resident && resident.session.header.parentSession === agent.id) {
        await this.#stopJobs(binding.taskId, () => this.transport.stop(agent, childId))
      }
    }
    if (this.effects.pending(binding.taskId).length) throw new Error('An unreachable Worker still has unfinished native effects; reconcile it before replacing the work order')
    this.#release(binding.taskId)
  }

  #clearWorkerFailure(taskId: TaskId): void {
    const runtime = this.store.readDocument(`runtime:${taskId}`)?.value as RuntimeRecord | undefined
    const failure = runtime?.workerFailure
    if (runtime && failure) this.#saveRuntime({ ...runtime, workerFailure: undefined,
      workerFailureClearedThrough: { childId: failure.childId, eventSeq: failure.eventSeq } })
  }

  #acknowledgeUserRetry(agent: Agent, taskId: TaskId): void {
    const runtime = this.store.readDocument(`runtime:${taskId}`)?.value as RuntimeRecord | undefined
    if (runtime?.workerFailure && this.#latestUserSeq(agent) > runtime.workerFailure.userSeq) this.#clearWorkerFailure(taskId)
  }

  #rememberWorkerFailure(agent: Agent, binding: SessionBinding): void {
    const state = this.state(binding.taskId), childId = state.acceptedChild
    const child = childId && this.ctx.agents.get(NativeSessionId(childId))
    if (!state.currentWorkOrder || !child || child.status !== 'idle' || this.effects.pending(binding.taskId).length) return
    const end = child.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    if (!end || end.type !== 'turn/end' || end.data.reason.kind !== 'error') return
    const runtime = this.#runtime(binding.taskId), cleared = runtime.workerFailureClearedThrough
    if (runtime.workerFailure?.childId === child.id && runtime.workerFailure.eventSeq === end.seq
      || cleared?.childId === child.id && cleared.eventSeq >= end.seq) return
    const error = end.data.reason.error
    // 429 alone also means transient concurrency/rate pressure. Only explicit
    // quota/billing exhaustion closes automatic continuation. Do not project raw
    // upstream text (which may contain account details) into another model.
    const code = error.code && /^[A-Z0-9_-]{1,64}$/i.test(error.code) ? error.code : undefined
    const quota = ['QUOTA', 'INSUFFICIENT_QUOTA', 'BILLING_HARD_LIMIT_REACHED'].includes(code?.toUpperCase() ?? '')
      || code === 'RATE_LIMIT' && /insufficient_quota|billing_hard_limit_reached|\bquota\s+(?:exceeded|exhausted)\b|Token Plan 用量上限/i.test(error.message)
    this.#saveRuntime({ ...runtime, workerFailure: { workOrderId: state.currentWorkOrder.id, childId: child.id,
      eventSeq: end.seq, userSeq: this.#latestUserSeq(agent), category: quota ? 'quota-exhausted' : 'provider-error', ...(code ? { code } : {}) } })
  }

  #workerQuotaStop(taskId: TaskId): RuntimeRecord['workerFailure'] | undefined {
    const state = this.state(taskId), runtime = this.store.readDocument(`runtime:${taskId}`)?.value as RuntimeRecord | undefined
    const failure = runtime?.workerFailure
    return failure?.category === 'quota-exhausted' && failure.workOrderId === state.currentWorkOrder?.id
      && failure.childId === state.acceptedChild ? failure : undefined
  }

  #recordWorkerStepStop(taskId: TaskId, spent: { requests: number; limit: number }): void {
    const state = this.state(taskId), child = state.acceptedChild && this.ctx.agents.get(NativeSessionId(state.acceptedChild))
    // An admitted final response or native effect may still be settling.
    // Do not label it stopped, interrupt it, or alter its report.
    if (!state.currentWorkOrder || child && child.status !== 'idle' || this.effects.pending(taskId).length) return
    const runtime = this.#runtime(taskId)
    const workerStepStop = { workOrderId: state.currentWorkOrder.id, ...spent }
    if (digestOf(runtime.workerStepStop ?? null) !== digestOf(workerStepStop)) this.#saveRuntime({ ...runtime, workerStepStop })
  }

  #assertWorkerCapacity(taskId: TaskId, limit?: number): void {
    const spent = this.#workerStepLimit(taskId, limit)
    if (!spent) return
    this.#recordWorkerStepStop(taskId, spent)
    throw new Error(`Worker step limit reached (${spent.requests}/${spent.limit}); no feedback or new work order was sent. Existing reports and counters are retained. Do not retry Worker feedback; collect any still-settling response with fusion_wait, explain unfinished work, and await a user decision.`)
  }

  /**
   * The transport this role's route needs to hand a step back, when this Host
   * registers it. A bridge route (Antigravity's agy) runs its own loop and can
   * only answer under its own transport name, so a ceiling without it makes
   * every advertised tool unreachable. Nothing is invented: an unregistered
   * transport is skipped (see `route-transport.ts`).
   */
  #routeTransport(binding: SessionBinding, role: Role): string | undefined {
    return registeredRouteTransport(this.ctx, this.modelControl.route(binding, role).provider)
  }

  /**
   * Whether this dispatch is a bridge route's own transport replaying a step that route
   * already executed in its own loop (`agy_tool` for Antigravity). Such a call is
   * presentation, not a new request: it re-runs nothing and carries no authority, so no
   * Fusion gate may read it as the Worker asking for more work.
   */
  #isTransportReplay(exec: Readonly<{ name: string }>, binding: SessionBinding, role: Role): boolean {
    return isRouteTransportName(exec.name) && this.#routeTransport(binding, role) === exec.name
  }

  /**
   * Whether a text order's Worker route is told to stay read-only.
   *
   * A text order has no workspace by contract, but a bridge route (Antigravity's
   * agy, or an ACP agent) runs its own loop and its own file tools, so the
   * contract only holds if the route itself is capped. The ACP bridge never
   * issues a tool grant for `mode: 'text'` (`AcpToolBridge.#decision` answers
   * `undefined`), so a text order dispatched over an ACP route is read-only for
   * real. The built-in Antigravity side currently launches agy with the
   * configured permission mode, so a text order there is reported `unverified`
   * until that changes.
   */
  #capsTextOrder(binding: SessionBinding): boolean {
    return this.options.grantsNoToolsInText === true && this.acpRunsWorker(binding)
  }

  /** Whether this task's Worker is dispatched over an ACP route (an agent process, not a model route). */
  acpRunsWorker(binding: SessionBinding): boolean {
    return this.options.acpRoutes?.().has(this.modelControl.route(binding, 'worker').provider) === true
  }

  /**
   * C: the workspace a text order starts from, or `undefined` when the order has
   * no cwd to watch. The order itself carries an empty evidence base on purpose
   * (it has no allowed paths), so the audit keeps its own snapshot.
   */
  #workspaceAtOrderStart(agent: Agent): WorkspaceSnapshot | undefined {
    const cwd = agent.session.header.cwd
    if (!cwd) return undefined
    try { return snapshotWorkspace(cwd) } catch { return undefined }
  }

  /**
   * C: the runtime fields a report must carry when it closes a text order whose
   * workspace moved. Never a gate on the report itself — the report is the only
   * account the Lead gets, so it is delivered and the drift rides along.
   */
  #textOrderWorkspaceRecord(runtime: RuntimeRecord): Pick<RuntimeRecord, 'workspace'> {
    const audit = runtime.workspace
    if (audit === undefined) return {}
    const drift = this.#textOrderWorkspaceDrift(runtime)
    if (drift === undefined) return {}
    this.ctx.logger.warn(`[dsh-fusion] text order ${this.state(runtime.taskId).currentWorkOrder?.id} moved its workspace (${audit.mode}): ${drift.changed.join(', ')}`)
    return { workspace: { ...audit, drift } }
  }

  /**
   * C: compare the workspace a text order started from with the one it ended on.
   * Returns the paths that changed, or `undefined` when the order kept its
   * promise or there is nothing to compare. Bounded so a route that rebuilt a
   * whole tree cannot bloat the record it is reported in.
   */
  #textOrderWorkspaceDrift(runtime: RuntimeRecord): { changed: string[]; truncated: boolean } | undefined {
    const start = runtime.workspace?.start
    if (start === undefined || this.state(runtime.taskId).currentWorkOrder?.mode !== 'text') return undefined
    if (!existsSync(start.root)) return undefined
    let now: WorkspaceSnapshot
    try { now = snapshotWorkspace(start.root) } catch { return undefined }
    const changed = changedPaths(start, now)
    if (changed.length === 0) return undefined
    return { changed: changed.slice(0, TEXT_ORDER_WORKSPACE_MAX), truncated: changed.length > TEXT_ORDER_WORKSPACE_MAX }
  }

  /**
   * The Worker's full request ceiling: the configured tools plus the transport
   * its route needs. Start-time `toolFilter` (0.2.0) and the scope restriction
   * (0.2.1) both read it, so the transport cannot be lost on either host.
   */
  #workerCeiling(binding: SessionBinding): readonly string[] {
    return withRouteTransport(this.options.workerTools, this.#routeTransport(binding, 'worker'))
  }

  /**
   * One role's capability ceiling before any route transport is added. `undefined`
   * means "no narrowing"; an empty array means "this role may call nothing".
   */
  #roleCeiling(agent: Agent, binding: SessionBinding, role: Role): readonly string[] | undefined {
    const state = this.state(binding.taskId)
    // enforced-v3 keeps its fixed catalog (prompt cache); the guard refuses tools on a completed task.
    if (role === 'lead' && adaptiveWorkflow(binding) && state.control.mode === 'completed' && !roleSeparated(binding)) return []
    if (role === 'worker') {
      if (state.currentWorkOrder?.mode === 'text') return []
      if (state.currentWorkOrder?.mode === 'explore') return this.options.workerTools.filter(name => READ_TOOLS.has(name))
      // Implement mode. 0.2.0 keeps `undefined`: `startContinuable` still
      // sends `toolFilter`, and returning an array here would also call
      // `presentAs('native')` in NativeFusionScopes. 0.2.1 has no start-time
      // toolFilter, so the array is the ceiling. The scope is installed at
      // `agent/created`, before the child's first request, and that array
      // also presents the Worker natively, as the read-only modes already were.
      // The deny-only guard stays the second gate on both hosts.
      return hasStartActivation(this.ctx.subagents) ? [...this.options.workerTools] : undefined
    }
    const lease = this.#held.get(binding.taskId)
    if (roleSeparated(binding)) return this.#leadWriter(binding, agent) ? undefined : this.#separatedLeadTools(state, binding)
    if (enforcedWorkflow(binding)) {
      if (adaptiveWorkflow(binding) && !state.currentWorkOrder) return undefined
      const takeover = state.currentWorkOrder && this.#runtime(binding.taskId).takeover
      if (takeover && lease?.holder === SessionId(agent.id) && this.leases.stillHeld(lease)) return undefined
      return [...READ_TOOLS, ...FUSION_TOOLS].filter(name => {
        if (adaptiveWorkflow(binding) && state.currentWorkOrder) {
          // Do not offer new handoffs while this persistent Worker owns the
          // task. The delegate method remains the hard guard for forged calls.
          if (name === 'fusion_delegate_text' || name === 'fusion_explore') return false
          if (name === 'fusion_delegate' || name === 'fusion_finish_direct') return state.currentWorkOrder.mode === 'explore'
            && state.phase === 'PLANNING' && state.exploration?.status === 'completed'
          if (name === 'fusion_review_result') return state.phase === 'REVIEWING'
          if (name === 'fusion_wait') return state.phase === 'WORKER_RUNNING'
        }
        return name !== 'fusion_submit_result' && name !== 'fusion_declare_runtime'
        && (name !== 'fusion_takeover' || state.currentWorkOrder?.mode !== 'text'
          && state.currentWorkOrder?.mode !== 'explore' && state.reviewResult?.decision === 'rework')
      })
    }
    if (binding.profile.interactionMode === 'model-like' && !state.currentWorkOrder) return undefined
    return state.control.mode === 'running' && lease?.holder === SessionId(agent.id) && this.leases.stillHeld(lease)
      ? undefined : [...READ_TOOLS, ...FUSION_TOOLS]
  }

  /**
   * Whether this dispatch only reads.
   *
   * A Lead shell is no longer read-only by construction: the Lead runs in the user's own mode,
   * so a command can write. It therefore counts as an effect, which is what keeps a gated
   * (paused, interrupted or completed) turn from running one.
   */
  #readOnlyDispatch(exec: Readonly<ToolExecution>, role: Role): boolean {
    return role === 'lead' && isRead(exec)
  }

  /**
   * Record that a gated Lead turn asked for an effect and was refused, so its next step stops
   * instead of retrying (measured: seven requests where the turn used to send none). Both the
   * tool gate and the global guard can refuse, so both call this.
   */
  #noteGatedEffect(exec: Readonly<ToolExecution>, binding: SessionBinding, role: Role, readOnly: boolean): void {
    if (role !== 'lead' || readOnly || !exec.agent) return
    const control = this.state(binding.taskId).control
    if (control.mode === 'running' && !control.recovering && !control.outcomeUnknown) return
    this.#gatedEffect.set(binding.taskId, this.#latestUserSeq(exec.agent))
  }

  #toolBlocked(exec: Readonly<ToolExecution>, binding: SessionBinding, role: Role): string | undefined {
    if (!exec.agent) return 'Fusion tools require a native Agent'
    /**
     * The Foreman's audit is not the Lead acting.
     *
     * Every gate below describes a role doing work on the workspace: the phase gate, the
     * role-separation gate, the workflow deny, the Lead write boundary, and the rule that the
     * Lead acquires the write lease before an effectful tool. A plan review satisfies none of
     * them by construction — it reads and runs the checks an acceptance claim names, and it
     * must not leave a lease, an intent or an effect behind for the Sidekick's dispatch to
     * trip over. The review service registers the exact call id it is about to dispatch, so
     * this only ever exempts the reviewer's own calls.
     */
    if (this.#isForemanCall(exec)) return undefined
    // A bridge route (Antigravity's agy) reports each step it ran inside its own loop through
    // its transport (`agy_tool`), which only replays the recorded output. Resolve that once:
    // the post-submit gate below must not refuse the very card that reports the submission.
    const replayed = this.#isTransportReplay(exec, binding, role)
    const readOnly = this.#readOnlyDispatch(exec, role)
    const blocked = this.#accessBlocked(exec.agent, binding, role, { replayed, readOnly })
    if (blocked) {
      this.#noteGatedEffect(exec, binding, role, readOnly)
      return blocked
    }
    if (binding.profile.interactionMode === 'model-like' && !enforcedWorkflow(binding)) {
      const stalled = this.#readStreak(exec, role)
      if (stalled) return stalled
    }
    const state = this.state(binding.taskId)
    if (exec.name === 'job_list') return 'Use the recorded job id; Fusion does not expose jobs outside the current task'
    if (exec.name === 'job_output' || exec.name === 'job_kill') {
      const issue = this.effects.jobProblem(exec, binding.taskId)
      if (issue) return issue
    }
    if (state.control.mode === 'completed') {
      // A completed task still owes the user its closing explanation, and that explanation may
      // need one last read to be true. Keep exactly what the running read-only Lead could do —
      // read tools, and a shell the role sandbox still resolves read-only and confines, which
      // `#separatedLeadGuard` then re-checks — and close everything that could start or change
      // work. Refusing all of it made the Lead answer "unverified" from memory
      // (session-a1899929), and contradicted the note on the gate above.
      const problem = completedToolProblem({
        role,
        read: isRead(exec),
        shell: role === 'lead' && isShellTool(exec.name),
      })
      if (problem) return problem
    }
    if (role === 'lead' && ['fusion_delegate', 'fusion_delegate_text', 'fusion_explore', 'fusion_rework', 'fusion_takeover'].includes(exec.name) && this.modelControl.waiting(binding, 'worker')
      // A Worker that stopped without its report, looped, or hit an unclassified error can be redirected by the
      // Lead with a new instruction (bounded); quota and credential stops still need the user.
      && !(exec.name === 'fusion_takeover' && this.#escalation(binding))
      && !(exec.name !== 'fusion_takeover' && this.modelControl.leadRecover(binding, 'worker'))) {
      return 'Sidekick is unavailable; preserve its task and use the local Fusion controls to continue or replace its model. Do not retry delegation or take over automatically.'
    }
    // A bridge route reports each step through its transport (`agy_tool`), which only
    // replays the recorded output. It carries no authority of its own: the real call was
    // dispatched inside the bridge, where the agent-scope guard applied first. So it must
    // not be refused as an unconfigured tool, counted as a read-only violation or a
    // stale-brief action, or made to hold the write lease — every role and mode that
    // reports back (a Lead delegating, a Worker exploring or implementing) needs it, and
    // losing it silently degrades the turn to prose (WORKER_TOOLS_UNREACHABLE).
    if (replayed) return undefined
    if (role === 'worker' && !isRead(exec)) {
      const problem = workerToolBriefProblem(this.store, binding.taskId, exec, this.#runtime(binding.taskId).briefRevision ?? 0,
        this.#routeTransport(binding, role))
      if (problem) return problem
    }
    if (role === 'worker' && state.currentWorkOrder?.mode === 'text' && !WORKER_FUSION_TOOLS.has(exec.name)) return 'Text delegation has no external tools; prepare the result from the supplied material'
    if (role === 'worker' && state.currentWorkOrder?.mode === 'explore'
      && !isRead(exec) && exec.name !== 'fusion_submit_result') {
      return 'Exploration is read-only: use file search/read tools and fusion_submit_result with source ranges; no shell, edits or run_code'
    }
    // The Sidekick's ceiling also holds at execution. A tool another plugin registers on the
    // Worker itself survives both the 0.2.0 start-time toolFilter and the 0.2.1 scope restriction.
    if (role === 'worker' && !this.options.workerTools.includes(exec.name) && !WORKER_FUSION_TOOLS.has(exec.name)) {
      return `${exec.name} is outside the Sidekick's configured tools (${this.options.workerTools.join(', ')})`
    }
    if (binding.profile.interactionMode === 'model-like' && !isRead(exec)) {
      const restore = this.onDemand.blocked(exec.agent, binding)
      if (restore) return restore
    }
    if (roleSeparated(binding) && role === 'lead') {
      const separated = this.#separatedLeadGuard(exec, binding)
      if (separated !== false) return separated
    }
    if (enforcedWorkflow(binding) && role === 'lead' && !isRead(exec) && !FUSION_TOOLS.has(exec.name)
      && (!adaptiveWorkflow(binding) || state.currentWorkOrder)) {
      const check = isShellTool(exec.name) && this.#isNestedCheck(exec)
      const takeover = state.currentWorkOrder && this.#runtime(binding.taskId).takeover
      if (!check && !takeover) return this.workflow.denyEffect(binding)
    }
    if (isRead(exec) || FUSION_TOOLS.has(exec.name) || exec.name === 'run_code') return undefined
    if (binding.profile.interactionMode === 'model-like' && !enforcedWorkflow(binding) && role === 'lead') {
      const refused = this.#leadWriteBoundary(exec, binding)
      if (refused) return refused
    }
    if (binding.profile.interactionMode === 'model-like' && role === 'lead' && !state.currentWorkOrder && !this.#held.has(binding.taskId)) {
      const root = exec.agent.session.header.cwd
      // No workspace is required for conversational or non-file native tools.
      // Filesystem/shell effects need an identified resource to coordinate.
      if (!root && (isShellTool(exec.name) || ['write', 'edit', 'str_replace_editor'].includes(exec.name))) return 'This native file operation needs a workspace'
      if (!root) return undefined
      this.append(binding.taskId, 'intent/chosen', { intent: 'DIRECT' })
      try { this.#acquire(binding, root, exec.agent.id, OperationId(randomUUID())) }
      catch (error) { return String(error) }
    }
    const lease = this.#held.get(binding.taskId)
    if (!lease || lease.holder !== SessionId(exec.agent.id) || !this.leases.stillHeld(lease)) return 'Acquire the workspace write lease before effectful tools'
    if (['write', 'edit', 'str_replace_editor'].includes(exec.name)) {
      const args = exec.arguments as { file_path?: unknown; path?: unknown }, raw = args.file_path ?? args.path
      if (typeof raw !== 'string') return 'A native edit must identify its workspace path'
      const path = workspaceRelative(lease.workspaceId, raw)
      if (path === undefined) return `Path escapes the workspace: ${JSON.stringify(raw)} is outside the project root ${lease.workspaceId}`
      try { workspacePath(lease.workspaceId, path) } catch (error) { return String(error) }
      if (state.currentWorkOrder && !pathAllowed(path, state.currentWorkOrder.allowedPaths)) return 'The edit is outside frozen allowedPaths'
    }
    if (isShellTool(exec.name)) {
      const args = exec.arguments as { workdir?: string; run_in_background?: boolean; command?: unknown }
      // Holding the write lease is not publication authority: commits, pushes, tags, releases, pull
      // requests and CI runs are the Lead's, unless this work order granted that exact action.
      if (role === 'worker' && typeof args.command === 'string') {
        const authority = workerAuthorityProblem(args.command, state.currentWorkOrder?.authority ?? [])
        if (authority) return authority
      }
      if (args.run_in_background) {
        const issue = this.effects.backgroundProblem(exec)
        if (issue) return issue
      }
      if (args.workdir) {
        const dir = workspaceRelative(lease.workspaceId, args.workdir)
        if (dir === undefined) return `Shell commands run inside the project root ${lease.workspaceId}; workdir ${JSON.stringify(args.workdir)} is outside it. Omit workdir or pass a directory inside the project.`
        try { if (dir) workspacePath(lease.workspaceId, dir) } catch (error) { return String(error) }
      }
      if (role === 'lead' && state.intent === 'DELEGATE' && !this.#runtime(binding.taskId).takeover
        && !this.#isNestedCheck(exec)) {
        return 'Lead is reviewing; use the native acceptance checks or request takeover'
      }
    }
    return undefined
  }

  /**
   * Prompts alone did not stop a capable Lead from writing whole implementations
   * itself (A/B 2026-09-24: zero delegations). The Lead stays a normal model for
   * conversation, lookups, commands and small edits; larger writing is refused
   * with a pointer to the Sidekick, which is the point of pairing a cheaper model.
   */
  #leadWriteBoundary(exec: Readonly<ToolExecution>, binding: SessionBinding): string | undefined {
    const lines = directWriteLines(exec)
    if (!lines) return undefined
    const key = `lead-direct:${binding.taskId}`, prior = this.store.readDocument(key)
    const spent = (prior?.value as { lines?: number } | undefined)?.lines ?? 0
    if (lines > LEAD_DIRECT_WRITE.perCall || spent + lines > LEAD_DIRECT_WRITE.perTask) {
      return `Direct Lead writing is for small edits (this call ${lines} lines; this task ${spent}/${LEAD_DIRECT_WRITE.perTask} lines, at most ${LEAD_DIRECT_WRITE.perCall} per call). `
        + 'You are the more expensive model: delegate this implementation to the Sidekick with fusion_delegate (goal, constraints, allowedPaths, checks), then review its result. '
        + 'If the user explicitly requires you to write it yourself, explain that Fusion hands larger writing to its Sidekick and that a single model can be selected instead.'
    }
    this.store.writeDocument(key, prior?.revision ?? 0, { schemaVersion: 1, taskId: binding.taskId, lines: spent + lines })
    return undefined
  }

  /**
   * Successful calls can loop too (seen live: a Lead read a file one line per
   * call for 130+ calls). Consecutive reads with no action in between are
   * refused past a role-specific bound, so the model must decide with what it has.
   */
  #readStreak(exec: Readonly<ToolExecution>, role: Role): string | undefined {
    const id = exec.agent!.id, limit = READ_STREAK[role]
    // Recovery paging and waiting on a job are required steps, not browsing: neither counts nor resets.
    if (exec.name === 'fusion_read_state' || exec.name === 'job_output') return undefined
    if (!isRead(exec)) { this.#reads.delete(id); return undefined }
    const count = (this.#reads.get(id) ?? 0) + 1
    this.#reads.set(id, count)
    if (count <= limit) return undefined
    return `${count - 1} consecutive read-only calls without any other action. Stop reading and act on what you already know: `
      + (role === 'lead' ? 'answer, delegate or record fusion_review_result with the evidence you have. Broad reading belongs to the Sidekick.'
        : 'implement, run the check, or submit your report with what remains unresolved.')
  }

  /**
   * enforced-v3 role separation, carried by the prompt and one concurrency rule.
   *
   * The Lead runs with the user's own permissions: it reads, searches, runs commands and may
   * write, because the expensive model is expected to follow the delegation rule in its prompt
   * rather than be fenced out of the workspace. The Host enforces what a prompt cannot: one
   * writer per workspace, so a Lead write or command that could change files is refused while
   * the Sidekick holds the lease (by the writer guard, for both roles alike). The Sidekick's
   * own protocol tools — submitting a report, finishing directly, taking over before the Host
   * unlocks it — stay closed to the Lead.
   */
  #separatedLeadTools(_state: TaskState, binding: SessionBinding): readonly string[] {
    // One catalog for the whole conversation. Tools sit in the prompt prefix, so a phase-dependent catalog
    // reset the frontier model's prompt cache at every handoff and review (round 4: 12 changes in one task,
    // Lead cache hit 69% against 94% alone). Phase rules stay enforced where they belong: in each tool and
    // the guard, whose refusals say what to do instead. Takeover appears only once the Host unlocks it.
    return this.#escalation(binding) ? [...SEPARATED_LEAD_TOOLS, 'fusion_takeover'] : SEPARATED_LEAD_TOOLS
  }

  /**
   * The authority actions this work order grants. Absent means none: the Sidekick
   * may change files inside allowedPaths, but commits, pushes, tags, publishes,
   * releases, pull requests and CI runs stay with the Lead, which owns the
   * user-facing consequences. The grant is frozen with the order: a rework brief
   * cannot widen it by what it says, and the Lead widens it only by naming the
   * action explicitly, which is recorded as an amendment to the same order.
   */
  #authorityGrant(requested: readonly string[] | undefined, mode: 'explore' | 'implement' | 'text'): readonly AuthorityAction[] {
    if (!requested?.length) return []
    const unknown = requested.filter(action => !AUTHORITY_ACTIONS.includes(action as AuthorityAction))
    if (unknown.length) throw new Error(`Unknown authority action(s): ${unknown.join(', ')}. Allowed: ${AUTHORITY_ACTIONS.join(', ')}.`)
    if (mode !== 'implement') throw new Error('Authority grants belong to implementation work: exploration and text-only orders run no shell commands.')
    return [...new Set(requested as readonly AuthorityAction[])]
  }

  /** undefined = allow now, string = refuse, false = not decided here (continue the ordinary guard). */
  #separatedLeadGuard(exec: Readonly<ToolExecution>, binding: SessionBinding): string | undefined | false {
    // A Host-unlocked takeover holding the lease is an ordinary single writer: lease, allowedPaths and checks apply.
    if (this.#leadWriter(binding, exec.agent!)) return exec.name === 'fusion_finish_direct' ? 'Submit the correction with fusion_submit_result; the frozen checks decide' : false
    if (exec.name === 'fusion_takeover' && this.#escalation(binding)) return false
    if (exec.name === 'fusion_takeover') {
      return `FUSION_LEAD_TAKEOVER_LOCKED: takeover unlocks only when the Host sees the Sidekick cannot finish: ${ESCALATE_AFTER_REWORKS} rework rounds with checks still failing (after you record a rework review), its step limit, or repeated stalls. Until then send corrections with fusion_rework.`
    }
    // The Sidekick's protocol is not the Lead's: a report is what the Worker submits, and
    // finishing directly closes the user's task, so neither can be forged from this side.
    if (exec.name === 'fusion_submit_result' || exec.name === 'fusion_finish_direct') {
      return 'FUSION_SIDEKICK_PROTOCOL: a report or a direct finish is the Sidekick\'s own submission. Send corrections to the same Sidekick with fusion_rework, or answer the user directly.'
    }
    if (isRead(exec) || FUSION_TOOLS.has(exec.name)) return false
    if (isShellTool(exec.name) && this.#isNestedCheck(exec)) return false
    // Everything else runs with the user's permissions. The only boundary left is the
    // workspace write lease, and `workspaceWriterDenial` enforces it for both roles.
    return false
  }

  /**
   * enforced-v3 escalation: why the Host lets the Lead take over the current implementation, from objective
   * state only. A persistent failure after ESCALATE_AFTER_REWORKS rework rounds, the Worker's step limit, or a
   * Worker that stalled again after the Lead's bounded redirects. Quota and credential stops stay with the user.
   */
  #escalation(binding: SessionBinding): string | undefined {
    // Consulted on every Lead request: an unreadable record means no takeover, never a failed request.
    try { return this.#escalationOf(binding) } catch { return undefined }
  }

  #escalationOf(binding: SessionBinding): string | undefined {
    if (!roleSeparated(binding)) return undefined
    const state = this.state(binding.taskId), order = state.currentWorkOrder
    if (!order || order.mode !== 'implement' || state.control.mode === 'completed' || !this.store.readDocument(`runtime:${binding.taskId}`)) return undefined
    const runtime = this.#runtime(binding.taskId)
    if (runtime.takeover) return (runtime.leadSubmissions ?? 0) < MAX_LEAD_SUBMISSIONS && !this.#held.has(binding.taskId) ? runtime.escalation : undefined
    if (runtime.workerStepStop?.workOrderId === order.id) return 'worker-step-limit'
    if (this.modelControl.recoveriesExhausted(binding, 'worker')) return 'worker-stalled'
    if (runtime.submitted && state.reviewResult?.decision === 'rework' && runtime.reworkRounds >= ESCALATE_AFTER_REWORKS
      && runtime.verification !== 'verified') return 'checks-still-failing'
    return undefined
  }

  /** The Lead currently writes through a takeover and holds the lease. */
  #leadWriter(binding: SessionBinding, agent: Agent): boolean {
    if (!roleSeparated(binding) || !this.store.readDocument(`runtime:${binding.taskId}`)) return false
    const lease = this.#held.get(binding.taskId)
    try { return Boolean(this.#runtime(binding.taskId).takeover && lease?.holder === SessionId(agent.id) && this.leases.stillHeld(lease)) }
    catch { return false }
  }

  #runtime(id: TaskId): RuntimeRecord {
    const row = this.store.readDocument(`runtime:${id}`)?.value as RuntimeRecord | undefined
    if (!row || row.schemaVersion !== 1 || row.taskId !== id || !row.root || !Array.isArray(row.checks)) throw new Error('Fusion runtime record is missing or incompatible')
    return row
  }

  #candidate(runtime: RuntimeRecord): WorkspaceSnapshot {
    return this.state(runtime.taskId).currentWorkOrder?.mode === 'text'
      ? { ...runtime.base, id: SnapshotId(`text:${digestOf({ order: this.state(runtime.taskId).currentWorkOrder, brief: runtime.briefRevision, submitted: runtime.submitted })}`) }
      : snapshotWorkspace(runtime.root)
  }

  #saveRuntime(row: RuntimeRecord): void {
    const key = `runtime:${row.taskId}`, prior = this.store.readDocument(key)
    this.store.writeDocument(key, prior?.revision ?? 0, row)
  }

  #binding(agent: Agent, role: Role): SessionBinding {
    const owner = this.owner(agent)
    if (!owner || owner.role !== role) throw new Error('Fusion role identity mismatch')
    this.#assertScope(agent)
    return owner.binding
  }

  #acquire(binding: SessionBinding, root: string, holder: string, operationId: ReturnType<typeof OperationId>): void {
    const input = { cwd: root, holder: SessionId(holder), taskId: binding.taskId, operationId }
    let lease: LeaseRecord
    try {
      lease = this.leases.acquire(input)
    } catch (error) {
      // A writer that died mid-turn leaves its record behind, and that record is not a lock
      // any more: nothing can release it, and it refuses every later write in the workspace.
      // Taking it over here is what makes the workspace usable again after a crash rather
      // than after a manual edit of the lease registry.
      const prior = error instanceof FusionError && error.code === LEASE_BUSY ? this.leases.current(root) : undefined
      const basis = prior ? this.#abandonedLease(prior) : undefined
      if (!prior || !basis) throw error
      lease = this.leases.reclaim(prior, input)
      this.ctx.logger.warn(`[dsh-fusion] reclaimed an abandoned workspace lease from ${prior.holder} (pid ${prior.pid}): ${basis}`)
      this.append(binding.taskId, 'lease/reclaimed', { workspaceId: lease.workspaceId, generation: lease.generation,
        priorHolder: prior.holder, priorOwner: prior.owner, priorPid: prior.pid, basis })
    }
    this.#held.set(binding.taskId, lease)
    try { this.append(binding.taskId, 'lease/acquired', { lease }) }
    catch (error) { this.leases.release(lease); this.#held.delete(binding.taskId); throw error }
  }

  /**
   * Why a recorded writer can no longer be writing, or `undefined` while it might be.
   *
   * A dead pid is not proof by itself. The kernel recycles ids, so the lease carries the
   * moment its process started and `WorkspaceWriteLease#alive` compares that; and a command
   * the writer started can outlive it, so an unsettled native effect in its task keeps the
   * lease refused. Anything this Host cannot prove is treated as still writing.
   */
  #abandonedLease(lease: LeaseRecord): string | undefined {
    if (this.leases.alive(lease)) return undefined
    try {
      const unfinished = this.effects.pending(lease.taskId).length + this.effects.strandedRetained(lease.taskId).length
      if (unfinished) return undefined
    } catch {
      // An unreadable effect journal is not evidence that no command is running.
      return undefined
    }
    return `the process that wrote it (pid ${lease.pid}) is gone and its task left no unfinished native effect`
  }

  #release(id: TaskId): void {
    const lease = this.#held.get(id)
    if (!lease) return
    this.leases.release(lease)
    this.append(id, 'lease/released', { workspaceId: lease.workspaceId, generation: lease.generation })
    this.#held.delete(id)
  }

  async #stopJobs(taskId: TaskId, stopChild?: () => Promise<unknown>): Promise<void> {
    this.#stoppingTasks.set(taskId, (this.#stoppingTasks.get(taskId) ?? 0) + 1)
    try {
      // A review belongs to the task it audits: stopping the task stops its audit too, and
      // the settle path records that as an explicit unavailable verdict.
      this.#reviewJobs.cancel(taskId, 'the task stopped while its plan review was running')
      await this.effects.stopJobs(taskId); await stopChild?.()
    }
    finally {
      const remaining = this.#stoppingTasks.get(taskId)! - 1
      if (remaining) this.#stoppingTasks.set(taskId, remaining)
      else this.#stoppingTasks.delete(taskId)
    }
  }

  /** A detached native child remains a recorded writer until wait/takeover/stop. */
  #stopBackground(agent: Agent, binding: SessionBinding): Promise<void> {
    const previous = this.#backgroundStops.get(binding.taskId)
    if (previous) return previous
    const pending = (async () => {
      try {
        const state = this.state(binding.taskId)
        if (state.control.mode === 'running') this.append(binding.taskId, 'task/paused', { reason: BACKGROUND_HANDOFF_PAUSE })
        const childId = state.acceptedChild ?? state.reservedChild
        const child = childId && this.ctx.agents.get(NativeSessionId(childId))
        if (child) { await this.#stopJobs(binding.taskId, () => this.transport.stop(agent, child.id)) }
        else if (state.lease) throw new Error('Background Worker is absent with a recorded writer; reconcile before releasing')
        if (this.effects.pending(binding.taskId).length) throw new Error('Background stop left unfinished native effects; inspection is required')
        this.#release(binding.taskId)
        this.#saveRuntime({ ...this.#runtime(binding.taskId), background: false })
      } catch (error) { this.#trackingFailed(agent, `Background Worker stop requires recovery: ${String(error)}`) }
    })().finally(() => { this.#backgroundStops.delete(binding.taskId) })
    this.#backgroundStops.set(binding.taskId, pending)
    return pending
  }

  /**
   * Declare one running background job as a runtime this work order keeps alive.
   * The Worker names the job, the Host keeps the identity it recorded at start and
   * bounds its life; nothing here lets a model adopt a process it did not start.
   */
  #declareRuntime(agent: Agent, args: { job_id?: unknown; purpose?: unknown; max_minutes?: unknown }): string {
    const binding = this.#binding(agent, 'worker'), state = this.state(binding.taskId), order = state.currentWorkOrder
    if (!order || order.mode !== 'implement') throw new Error('A declared runtime belongs to a running implementation work order')
    if (!order.preserveRuntime) {
      throw new Error('This work order does not preserve runtimes. Stop the job with job_kill before submitting, or ask the Lead to delegate again with preserveRuntime.')
    }
    const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : ''
    if (!jobId) throw new Error('A declared runtime needs the job id the native shell returned for run_in_background')
    const purpose = typeof args.purpose === 'string' ? args.purpose.trim() : ''
    if (purpose.length < 8) throw new Error('Record what the process is for (at least 8 characters); the next brief decides from it whether to reuse the process')
    const minutes = args.max_minutes === undefined ? DEFAULT_RETAINED_MINUTES : args.max_minutes
    if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_RETAINED_MINUTES) {
      throw new Error(`A declared runtime lives 1–${MAX_RETAINED_MINUTES} minutes (got ${String(minutes)})`)
    }
    const handle = this.effects.retain(binding.taskId, jobId, { agentId: agent.id, workOrderId: order.id, purpose, maxMs: minutes * 60_000 })
    this.append(binding.taskId, 'runtime/declared', { jobId: handle.jobId, purpose, deadlineAt: handle.deadlineAt })
    return JSON.stringify({ status: 'runtime-declared', jobId: handle.jobId, purpose,
      deadlineAt: handle.deadlineAt === null ? null : new Date(handle.deadlineAt).toISOString(),
      next: 'Submit your report when the remaining work is done. The Host keeps this process until the task completes, the task pauses or is taken over, its deadline elapses or the Host shuts down; a later handoff of this work order is told it is still running.' })
  }

  /**
   * The runtime-state lines a next brief needs. The Host tears down a Worker's
   * processes when its handoff ends — a background job is owned by the Worker's
   * Agent scope, and that scope is disposed with the turn — so a declared runtime
   * is reported with its recorded state instead of being silently restarted: the
   * brief says what the previous handoff left behind and whether it is still there.
   */
  #retainedNote(taskId: TaskId): string | undefined {
    const ids = this.store.listDocumentIds(`runtime-handle:${taskId}:`)
    if (!ids.length) return undefined
    const rows = ids.map(id => this.store.readDocument(id)!.value as RuntimeHandle & { state?: string })
      .filter(row => row.schemaVersion === 1 && row.taskId === taskId)
    if (!rows.length) return undefined
    const live = this.effects.retained(taskId)
    return 'Processes the previous handoff declared (a Worker\'s background jobs are stopped when its handoff ends; '
      + 'start one again only if you still need it, and declare it again so the Host can report it later):\n'
      + rows.map(row => {
        const now = live.find(item => item.jobId === row.jobId)
        return `- ${row.purpose} (cwd ${row.cwd}) [${now ? `running as job ${row.jobId}` : row.state ?? 'ended'}]`
      }).join('\n')
  }

  #runningReply(binding: SessionBinding, delivery: string): string {
    const state = this.state(binding.taskId)
    return JSON.stringify({ status: 'worker-running', childId: state.acceptedChild, messageId: state.acceptedMessageId,
      briefRevision: this.#runtime(binding.taskId).briefRevision ?? 0, delivery,
      mode: state.currentWorkOrder?.mode ?? 'implement',
      next: state.currentWorkOrder?.mode === 'explore'
        ? 'The Worker is exploring read-only with no write lease. Continue read-only analysis, use fusion_rework for more facts, or fusion_wait to collect the source findings before planning implementation.'
        : 'The Worker retains write ownership. Continue read-only work, use fusion_rework to steer the same Worker, or call fusion_wait for its report and native checks.' })
  }

  /** A disposed Worker is a terminal persisted state, not an unknown side effect, when nothing is still running. */
  async #collectAbsentWorker(agent: Agent, binding: SessionBinding, exec: ToolRunContext): Promise<string> {
    const outcome = absentWorkerOutcome({
      pendingEffects: this.effects.pending(binding.taskId).length,
      outcomeUnknown: this.state(binding.taskId).control.outcomeUnknown,
      submitted: Boolean(this.#runtime(binding.taskId).submitted),
    })
    if (outcome.kind === 'recovery') {
      this.#trackingFailed(agent, `Worker wait requires recovery: ${outcome.reason}`)
      throw new Error(outcome.reason)
    }
    this.#release(binding.taskId)
    exec.signal.throwIfAborted()
    this.#assertScope(agent)
    return this.#validate(agent, binding, exec)
  }

  async #waitWorker(agent: Agent, binding: SessionBinding, exec: ToolRunContext): Promise<string> {
    const childId = this.state(binding.taskId).acceptedChild
    if (!childId) throw new Error('No accepted Worker to wait for')
    this.#saveRuntime({ ...this.#runtime(binding.taskId), background: false })
    const resident = this.ctx.agents.get(NativeSessionId(childId))
    if (!resident || resident.session.header.parentSession !== agent.id) return this.#collectAbsentWorker(agent, binding, exec)
    try {
      const settled = await this.transport.settle(agent, childId, exec.signal, true)
      if (!settled) {
        exec.signal.throwIfAborted()
        this.#assertScope(agent)
        // The native inbox remains authoritative. Return this tool so the Lead
        // can consume steering, retaining the exact Worker and its write lease.
        this.#saveRuntime({ ...this.#runtime(binding.taskId), background: true })
        return this.#runningReply(binding, 'user-steering')
      }
      if (this.effects.pending(binding.taskId).length) throw new Error('Worker stopped with unfinished native effects; inspection is required')
      exec.signal.throwIfAborted()
    } catch (error) {
      const cause = exec.signal.aborted ? new Error('FUSION_INTERRUPTED: the native turn was cancelled; progress is retained. Continue the existing task after its effects settle.') : error
      const gone = this.ctx.agents.get(NativeSessionId(childId))
      if (!exec.signal.aborted && (!gone || gone.session.header.parentSession !== agent.id)) {
        return this.#collectAbsentWorker(agent, binding, exec)
      }
      try {
        // 0.2.1 natural settlement may already have disposed the idle child.
        // Stopping a handle that is gone throws; the journal still decides
        // whether the writer can be released.
        await this.#stopJobs(binding.taskId, async () => {
          const resident = this.ctx.agents.get(NativeSessionId(childId))
          if (!resident || resident.session.header.parentSession !== agent.id) return
          await this.transport.stop(agent, childId)
        })
        if (this.effects.pending(binding.taskId).length) throw new Error('Worker has unfinished native effects')
        this.#release(binding.taskId)
        if (!this.state(binding.taskId).control.recovering) this.append(binding.taskId, 'task/paused', { reason: String(cause) })
      } catch (stopError) { this.#trackingFailed(agent, `Worker wait requires recovery: ${String(stopError)}`) }
      throw cause
    }
    this.#release(binding.taskId)
    exec.signal.throwIfAborted()
    this.#rememberWorkerFailure(agent, binding)
    this.#assertScope(agent)
    return this.#validate(agent, binding, exec)
  }

  async wait(agent: Agent, exec: ToolRunContext): Promise<string> {
    const binding = this.#binding(agent, 'lead'), state = this.state(binding.taskId)
    if (!state.currentWorkOrder || !state.acceptedChild) throw new Error('No Worker handoff is pending')
    if (state.phase === 'REVIEWING') throw new Error('The current report is ready; review it before another wait')
    if (this.#runtime(binding.taskId).takeover) throw new Error('Lead takeover must submit its own result')
    // Re-report the recorded verdict instead of refusing a lease-less handoff:
    // there is nothing to wait for, and the Lead must be able to read why.
    const unreachable = this.#workerUnreachable(binding)
    if (unreachable) return workerUnreachableReply(unreachable.childId, unreachable)
    const operation = readModelControl(this.store, binding)?.operation
    const resumeId = operation && `workflow-worker-resume:${binding.taskId}:${operation.id}`
    const child = this.ctx.agents.get(NativeSessionId(state.acceptedChild))
    if (adaptiveWorkflow(binding) && operation?.taskId === binding.taskId && operation.state === 'delivered'
      && (!child || child.status === 'idle') && !this.#runtime(binding.taskId).submitted && !this.effects.pending(binding.taskId).length
      && !this.modelControl.waiting(binding, 'worker') && resumeId && !this.store.readDocument(resumeId)) {
      this.store.writeDocument(resumeId, 0, { schemaVersion: 1, operationId: operation.id, childId: state.acceptedChild,
        causeId: exec.callId, at: new Date().toISOString() })
      return this.rework(agent, 'The user explicitly continued this task through the local Fusion controls. Resume the unchanged work order on this same Sidekick; restore saved state before effects and do not repeat an uncertain operation.', exec)
    }
    if (['explore', 'text'].includes(state.currentWorkOrder.mode ?? '') ? state.phase !== 'WORKER_RUNNING' : state.lease?.holder !== state.acceptedChild) {
      throw new Error('No active Worker handoff; send specific feedback before waiting again')
    }
    return this.#waitWorker(agent, binding, exec)
  }

  /** Refuse a work order whose acceptance programs this host cannot run, before any Worker request. */
  async #preflightPrograms(root: string, definitions: readonly CheckDefinition[]): Promise<void> {
    const programs = [...new Set(definitions.flatMap(definition => checkPrograms(definition.command)))]
    const probe = programs.length ? await probeMissingPrograms(root, programs) : undefined
    if (!probe?.missing.length) return
    const hints = probe.missing.map(name => {
      const found = [...probe.alternatives[name]!.map(item => `${item} on PATH`), ...probe.locations[name]!.map(path => `installed at ${path}, not on PATH`)]
      return found.length ? `${name} (${found.join('; ')})` : name
    })
    throw new Error(`Acceptance commands use programs this host's check shell cannot find: ${hints.join('; ')}. Checks and the Worker run in the same non-interactive shell with the Host's PATH (a desktop app started from the Dock gets only the system PATH). Retry fusion_delegate with commands that exist here, using the absolute path shown when one is installed off PATH, and tell the Worker to use the same path.`)
  }

  #planDiscussion(agent: Agent, action: 'open' | 'finalize'): string {
    const binding = this.#binding(agent, 'lead'), state = this.state(binding.taskId)
    if (state.pendingPlanReview || state.currentWorkOrder && state.currentWorkOrder.mode !== 'explore') {
      throw new Error('Planning discussion must precede implementation or text dispatch.')
    }
    const id = `plan-discussion:${binding.taskId}`, row = this.store.readDocument(id)
    const discussion = row?.value as PlanningDiscussion | undefined
    const events = agent.session.snapshotEvents()
    if (action === 'open') {
      if (discussion && discussion.finalizedAt === undefined) return 'Planning discussion is already open; continue the skill with the user.'
      this.store.writeDocument(id, row?.revision ?? 0, { openedAt: events.at(-1)?.seq ?? 0 } satisfies PlanningDiscussion)
      return 'Planning discussion is open. Investigate decisive facts yourself; stop for the user’s answers as required by the skill. No finalized plan can be submitted yet.'
    }
    if (!discussion) throw new Error('No planning discussion was opened. If the task requires an interactive skill, open the discussion first.')
    if (discussion.finalizedAt !== undefined) return 'Planning discussion is already finalized.'
    const fromHuman = (kind: string | undefined) => kind === undefined || kind === 'user' || kind === 'user-question-reply'
    const reply = events.findLast(event => event.seq > discussion.openedAt && (event.type === 'user/message'
      && fromHuman(event.data.source?.kind) || event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => fromHuman(message.source?.kind))))
    if (!reply) throw new Error('Wait for the user to respond before finalizing an interactive discussion.')
    this.store.writeDocument(id, row!.revision, { ...discussion, finalizedAt: reply.seq })
    return 'Planning discussion finalized. Lead owns the plan; only its finalized candidate goes to the configured Foreman before dispatch.'
  }

  /** Only the registered human command calls this; it is not a model tool. */
  authorizeExploration(agent: Agent, commandId: string, scope: string): void {
    const binding = this.#binding(agent, 'lead')
    if (agent.status !== 'idle' || !commandId || !scope.trim() || this.state(binding.taskId).currentWorkOrder) {
      throw new Error('Authorize one bounded read-only exploration while the Lead is idle and before a work order exists.')
    }
    const id = `explore-grant:${binding.taskId}`
    this.store.writeDocument(id, this.store.readDocument(id)?.revision ?? 0, { commandId, scope: scope.trim() } satisfies ExplorationGrant)
  }

  /** Authorize the next attempt or bypass of exactly the failed candidate and round. */
  authorizeForemanRecovery(agent: Agent, commandId: string, action: 'retry' | 'skip', options: { route?: PhysicalRoute; note?: string } = {}): void {
    const binding = this.#binding(agent, 'lead'), state = this.state(binding.taskId), failure = state.latestPlanReview
    /**
     * The loop ends in the user's hands in three places: no verdict at all, a plan that has spent
     * its rounds, and a task that has spent its review budget. All three are skippable, because
     * none of them can continue without a person's decision about scope; a review with a round
     * still to run is not, because answering it is cheaper than skipping it.
     */
    const exhausted = failure?.outcome === 'assessment' && failure.assessment?.verdict === 'concerns'
      && (failure.round >= FOREMAN_MAX_REVIEW_ROUNDS || (state.planReviews?.length ?? 0) >= FOREMAN_MAX_PLAN_REVIEWS)
    const skippable = failure?.outcome === 'unavailable' || (action === 'skip' && exhausted)
    if (agent.status !== 'idle' || !commandId || !binding.profile.foreman || state.control.mode !== 'running'
      || state.control.recovering || state.control.outcomeUnknown || state.pendingPlanReview
      || !skippable || state.currentWorkOrder && state.currentWorkOrder.mode !== 'explore') {
      throw new Error('No idle, undispatched candidate is waiting for a Foreman decision in this task.')
    }
    if (action === 'skip' && !options.note?.trim()) throw new Error('Provide a reason to explicitly skip this failed plan review.')
    const id = `foreman-recovery:${binding.taskId}`
    this.store.writeDocument(id, this.store.readDocument(id)?.revision ?? 0, {
      commandId, candidateDigest: failure.candidateDigest, round: failure.round, failureWorkOrderId: failure.workOrderId,
      action, ...(options.route ? { route: options.route } : {}), ...(options.note ? { note: options.note.trim() } : {}),
    } satisfies ForemanRecovery)
  }

  async #resumeForemanPlan(agent: Agent, exec: ToolRunContext, foremanDispositions?: readonly ForemanDisposition[]): Promise<string> {
    const binding = this.#binding(agent, 'lead'), state = this.state(binding.taskId)
    if (this.#reviewJobs.get(binding.taskId)) {
      throw new Error('The plan review is still running; its verdict arrives as a notice in this conversation. Resume after it settles.')
    }
    // A settled assessment resumes the same way a failed review does: the saved candidate is
    // re-submitted and the gate reads the recorded verdict instead of asking again. A pending
    // request with no job (the Host restarted) re-dispatches the review under its own round.
    const source = state.pendingPlanReview ?? state.latestPlanReview
    if (!source) throw new Error('There is no Foreman review to resume.')
    const saved = this.store.readDocument(`foreman-input:${binding.taskId}:${source.workOrderId}`)?.value as FrozenPlanInput | undefined
    if (!saved) throw new Error('This older review did not save its plan input. Submit the original candidate through fusion_delegate.')
    const { foremanDispositions: _resolved, ...args } = saved.args
    // The saved body is passed so a digest mismatch can be diagnosed: same plan on a moved
    // workspace is resumed, a changed plan is refused by name. Dispositions are not part of
    // the candidate, so answering them here cannot move that digest.
    const resumed = foremanDispositions?.length ? { ...args, foremanDispositions: [...foremanDispositions] } : args
    return this.delegate(agent, resumed, exec, saved.mode, source.candidateDigest, {
      ...(saved.candidate === undefined ? {} : { candidate: saved.candidate }),
      round: source.round,
      sourceSeq: saved.sourceSeq,
    })
  }

  async delegate(
    agent: Agent,
    args: DelegateInput,
    exec: ToolRunContext,
    mode: 'explore' | 'implement' | 'text' = 'implement',
    expectedDigest?: Digest,
    /**
     * What the review was given, when this call resumes it: the candidate itself when the
     * document stored it, the round it was in, and the user message the plan was written
     * against (the only plan input not carried in `args`).
     */
    frozenReview?: { candidate?: PlanReviewCandidate; round: number; sourceSeq: number },
  ): Promise<string> {
    const binding = await this.#readyBinding(agent, 'lead', exec.signal)
    const priorState = this.state(binding.taskId)
    const explorationGrantRow = mode === 'explore' ? this.store.readDocument(`explore-grant:${binding.taskId}`) : undefined
    const explorationGrant = explorationGrantRow?.value as ExplorationGrant | undefined
    if (mode === 'explore') {
      if (!explorationGrant || explorationGrant.used || args.goal.trim() !== explorationGrant.scope || args.brief.trim() !== explorationGrant.scope || args.constraints.length !== 0) {
        throw new Error('Lead inspects evidence by default. For a bounded Sidekick survey, the user must first run /fusion allow-explore <scope>. Copy the authorized scope verbatim into both goal and brief and omit constraints.')
      }
      if (this.#routeTransport(binding, 'worker') || this.acpRunsWorker(binding)) {
        throw new Error('This Sidekick runs its own agent tools, so Fusion cannot guarantee read-only fact collection. Lead must investigate directly.')
      }
    }
    const discussion = this.store.readDocument(`plan-discussion:${binding.taskId}`)?.value as PlanningDiscussion | undefined
    if (mode !== 'explore' && discussion && discussion.finalizedAt === undefined) {
      throw new Error('The user discussion is still open. Finish the skill’s discussion with the user, then record finalization before submitting an implementation or text plan.')
    }
    const held = this.#held.get(binding.taskId)
    const directHandoff = (mode === 'implement' || binding.profile.interactionMode === 'model-like') && priorState.intent === 'DIRECT' && !priorState.currentWorkOrder
      && priorState.control.mode === 'running' && !priorState.control.recovering && !priorState.control.outcomeUnknown
      && priorState.lease?.holder === SessionId(agent.id) && held?.holder === SessionId(agent.id)
      && held.generation === priorState.lease.generation && this.leases.stillHeld(held)
    if (priorState.lease && !directHandoff || held && !priorState.lease || this.effects.pending(binding.taskId).length) {
      throw new Error('Settle the current writer and effects before a new work order: wait for or stop your running commands (job_output, job_kill) and let pending tools finish, then delegate again')
    }
    const promoting = mode === 'implement' && priorState.currentWorkOrder?.mode === 'explore'
    // An order whose route can never report holds no useful handoff: it is a dead
    // end, not a running Worker. Replacing it is the only way out of WORKER_RUNNING
    // (session-16660dfd), so this is allowed exactly once the Host has recorded that
    // verdict for this order — never for an ordinary in-flight Worker.
    const replacesUnreachable = Boolean(this.#workerUnreachable(binding))
    if (replacesUnreachable) await this.#stopUnreachableWorker(agent, binding)
    if (priorState.currentWorkOrder && !promoting && !replacesUnreachable) throw new Error('A Worker already owns this task; use fusion_rework with model-authored feedback (after a report it can also add allowedPaths with addAllowedPaths, or correct checks)')
    const base: WorkspaceSnapshot = mode === 'text'
      ? { schemaVersion: 1, root: `text:${binding.sessionId}`, entries: [], excludedDirectoryNames: [], id: SnapshotId(`text:${binding.taskId}`) }
      : snapshotWorkspace(agent.session.header.cwd!)
    const explored = promoting && priorState.phase === 'PLANNING' && priorState.exploration?.workOrderId === priorState.currentWorkOrder!.id
      && priorState.exploration.status === 'completed' && priorState.exploration.snapshot === priorState.currentWorkOrder!.baseSnapshot
      && !citedEvidenceChanged(base.root, this.#runtime(binding.taskId).base, priorState.exploration)
    // v3: the Lead cannot fall back to doing the work itself, so an exploration that did not complete
    // (Worker stopped, blocked or unavailable) must not dead-end the task: implementation may replace it
    // once the Worker is quiescent, i.e. its write lease is released (study 2026-09-25: six explore-first attempts never reached a Worker).
    const abandoned = promoting && !explored && roleSeparated(binding) && !priorState.lease
    if (promoting && priorState.exploration?.status === 'completed' && !priorState.lease) {
      const cited = citedEvidenceChanged(base.root, this.#runtime(binding.taskId).base, priorState.exploration)
      if (cited) throw new Error(`Cited exploration evidence changed: ${cited}. Frozen baseline ${priorState.currentWorkOrder!.baseSnapshot}. Unrelated files do not block a completed report; cite files that still match, or submit blocked or needs-decision to record the drift.`)
    }
    if (promoting && ((!explored && !abandoned) || priorState.lease || this.effects.pending(binding.taskId).length)) {
      throw new Error('Wait for the completed read-only exploration on the unchanged workspace before sending an implementation plan')
    }
    if (mode === 'implement' && !args.allowedPaths.length) throw new Error('Explicit allowedPaths are required')
    // Grant validation happens before any Worker request: a wildcard the Host cannot honour
    // would freeze scope that matches nothing and can never be widened afterwards.
    const allowedPaths = args.allowedPaths.map(path => grantOf(path))
    for (const path of allowedPaths) if (path !== '.') workspacePath(base.root, path)
    const origin = this.store.readDocument(`task-origin:${binding.taskId}`)?.value as { firstSeq: number } | undefined
    const source = agent.session.snapshotEvents().findLast(event => event.seq >= (origin?.firstSeq ?? 0) && event.type === 'user/message'
      && (event.data.source === undefined || event.data.source.kind === 'user'))
    if (!source || source.type !== 'user/message') throw new Error('No native user instruction source')
    // The user's own words for this task (every user message since the task began).
    const userTexts = agent.session.snapshotEvents().filter(event => event.seq >= (origin?.firstSeq ?? 0)
      && event.type === 'user/message' && (event.data.source === undefined || event.data.source.kind === 'user'))
      .flatMap(event => event.type === 'user/message' ? event.data.content.filter(block => block.type === 'text').map(block => block.text) : [])
    const requirements = this.#requirements(binding, mode, args.requirements, userTexts)
    const authority = this.#authorityGrant(args.authority, mode)
    if (args.preserveRuntime && mode !== 'implement') throw new Error('preserveRuntime belongs to implementation work: exploration and text-only orders run no commands')
    const order: WorkOrder = {
      schemaVersion: 1, mode, taskId: binding.taskId, id: WorkOrderId(randomUUID()), operationId: OperationId(randomUUID()), revision: this.state(binding.taskId).revision,
      goal: args.goal, constraints: [...args.constraints.map((text, i) => ({ id: `constraint-${i}`, text, mandatory: true, provenance: 'inferred' as const,
        source: { sessionId: SessionId(agent.id), eventSeq: source.seq, messageId: source.data.id } })),
      ...requirements.map((text, i) => ({ id: `requirement-${i}`, text, mandatory: true, provenance: 'user' as const,
        source: { sessionId: SessionId(agent.id), eventSeq: source.seq, messageId: source.data.id } }))], acceptance: [], allowedPaths,
      forbiddenActions: [...(mode === 'explore' ? ['Write files or run commands during read-only exploration'] : []), 'Change unrelated paths', 'Weaken frozen acceptance checks', 'Bypass native tool permissions',
        ...(mode === 'implement' && !authority.length ? [PUBLICATION_PROHIBITION] : [])],
      ...(authority.length ? { authority } : {}), ...(args.preserveRuntime ? { preserveRuntime: true as const } : {}), baseSnapshot: base.id,
      evidence: explored ? priorState.exploration!.sources.map(source => source.excerpt) : [],
      decisions: (args.decisions ?? []).map(text => ({ text, source: { sessionId: SessionId(agent.id), eventSeq: source.seq, messageId: source.data.id } })),
      uncertainties: [...(args.uncertainties ?? [])],
      requirementCoverage: args.requirementCoverage ? structuredClone(args.requirementCoverage) : (mode === 'implement' && requirements.length === 0 ? [] : undefined),
      policy: {
        maxWorkerSteps: this.options.maxWorkerSteps ?? DEFAULT_POLICY.maxWorkerSteps, maxReworkRounds: this.options.maxReworkRounds ?? DEFAULT_POLICY.maxReworkRounds,
        maxCapabilityUpgrades: 0, commandMaxSeconds: this.options.commandMaxSeconds ?? DEFAULT_POLICY.commandMaxSeconds,
      },
    }
    let checks = mode === 'explore' || mode === 'text' ? [] : freezeChecks(order, base.root, args.checks)
    if (checks.length) await this.#preflightPrograms(base.root, args.checks)
    // Pre-existing failures are measured on the untouched workspace and frozen into the plans.
    if (checks.some(check => check.definition.baseline)) checks = await this.#baseline(agent, binding, base.root, order, checks, exec, directHandoff)
    order.acceptance = checks.map(check => ({ id: check.definition.id, description: check.definition.description,
      mandatory: true, verificationKind: check.plan.kind, planId: check.plan.id, planDigest: digestOf(check.plan) }))
    const candidate: PlanReviewCandidate = {
      schemaVersion: 1,
      order,
      brief: args.brief,
      requirementCoverage: order.requirementCoverage ?? [],
      // The reviewer has to read the request it is assessing, and the evidence the Lead
      // actually collected rather than a summary of the Lead's own reasoning.
      ...(userTexts.length ? { userMessages: [...userTexts] } : {}),
      ...(explored ? { evidenceSummary: describeExploration(priorState.exploration!) } : {}),
      assessmentSchema: foremanAssessmentSchema(),
      checkDefinitions: checks.map(check => ({
        id: check.definition.id,
        description: check.definition.description,
        command: check.definition.command,
        kind: check.plan.kind as 'test' | 'static-check',
        parser: check.definition.parser,
        definitionPaths: check.definition.definitionPaths ?? [],
        ...(check.definition.timeoutSeconds !== undefined ? { timeoutSeconds: check.definition.timeoutSeconds } : {}),
        ...(check.definition.baseline !== undefined ? { baseline: check.definition.baseline } : {}),
        ...(check.definition.independent !== undefined ? { independent: check.definition.independent } : {}),
        ...(check.plan.allowedFailures !== undefined ? { allowedFailures: check.plan.allowedFailures } : {}),
      })),
    }
    order.candidateDigest = candidateDigest(candidate)
    assertValidPlanReviewCandidate(candidate)
    /**
     * The round a rebinding keeps: set when the saved plan is unchanged and only its workspace
     * binding moved, so the same plan is re-reviewed against the code in hand under the round it
     * was already in — a workspace change is not a fresh review budget.
     */
    let reboundRound: number | undefined
    if (expectedDigest && order.candidateDigest !== expectedDigest) {
      if (frozenReview === undefined) {
        throw new Error('The original candidate no longer matches current requirements or workspace evidence; it cannot be retried or dispatched under the previous decision. Re-submit the plan through fusion_delegate so the current one is reviewed.')
      }
      // Documents written before the candidate was stored still resume: the plan is the saved
      // `args` replayed verbatim, so the user's words are the only plan input that can have
      // changed, and the saved source sequence says whether they did.
      const drift = frozenReview.candidate === undefined
        ? (source.seq === frozenReview.sourceSeq ? [] : ['userMessages'])
        : planDrift(frozenReview.candidate, candidate)
      if (drift.length > 0) {
        // The plan itself moved, so this is not the candidate that was audited. Name what
        // changed: the Lead can act on "brief" or "checkDefinitions"; it cannot act on a digest.
        // A user message is not a plan edit: it means the request moved under the review, so the
        // plan has to be judged again rather than replayed against the old request.
        const userDrift = drift.length === 1 && drift[0] === 'userMessages'
        throw new Error((userDrift
          ? 'The user sent a new message after this plan was reviewed, so the reviewed plan no longer answers the current request. '
          : `The saved plan is not the candidate that was reviewed: ${drift.join(', ')} changed since then. `)
          + 'Submit the plan again through fusion_delegate (fusion_delegate_text for a text-only plan) so it is reviewed against the current request.')
      }
      reboundRound = frozenReview.round
    }

    if (priorState.pendingPlanReview) {
      const pending = priorState.pendingPlanReview
      const sameCandidate = pending.candidateDigest === order.candidateDigest && pending.workOrderId === candidate.order.id
      const running = this.#reviewJobs.get(binding.taskId)
      // A review that is still running is not an interruption: its verdict is on the way, and
      // requesting a second one would record two outcomes for the same pending round.
      if (running && sameCandidate) return reviewDispatchedReply(pending.round, pending.route)
      if (running) {
        throw new Error('A plan review for this task is still running; its verdict arrives as a notice in this conversation. Call fusion_resume_plan after it settles instead of submitting another candidate.')
      }
      if (!sameCandidate) {
        // No job and a different candidate: the review was interrupted (the Host restarted)
        // or the candidate was superseded. Record it as interrupted instead of leaving the
        // task pending forever; the Lead may ask for it again with a new candidate.
        const record: PlanReviewRecord = {
          schemaVersion: 1,
          taskId: binding.taskId,
          workOrderId: pending.workOrderId,
          candidateDigest: pending.candidateDigest,
          round: pending.round,
          route: pending.route,
          requestedAt: pending.requestedAt,
          completedAt: new Date().toISOString(),
          outcome: 'unavailable',
          unavailableReason: 'interrupted plan review',
          durationMs: 0,
        }
        this.append(binding.taskId, 'plan-review/unavailable', {
          workOrderId: pending.workOrderId,
          candidateDigest: pending.candidateDigest,
          round: pending.round,
          reason: 'interrupted plan review',
          record,
        })
      }
      // Same candidate without a job: `#runPlanReview` re-dispatches it from the recorded
      // request, without appending a second `plan-review/requested` for the same round.
    }

    /**
     * The user's skip: the plan dispatches with the recorded findings instead of asking for a
     * review the loop cannot run, or for a new plan that would discard the audit and start the
     * same cycle again.
     */
    const capRecovery = this.store.readDocument(`foreman-recovery:${binding.taskId}`)?.value as ForemanRecovery | undefined
    const capReview = this.state(binding.taskId).latestPlanReview
    /**
     * A recorded skip is the user's decision about one exact review, and it stays binding.
     *
     * The bound is checked when the command is recorded, not here: re-checking it would drop a
     * decision the user already made — the case of this upgrade, where a skip recorded against a
     * three-round bound must still release the plan now that the bound is six. What is checked
     * here is identity: the skip names this review, this candidate, and no newer review exists.
     */
    const capSkip = capRecovery?.action === 'skip' && mode !== 'explore'
      && capReview?.outcome === 'assessment' && capReview.assessment?.verdict === 'concerns'
      && capRecovery.failureWorkOrderId === capReview.workOrderId
      && capRecovery.candidateDigest === capReview.candidateDigest
      // The plan being released is either byte-identical to the reviewed one, or the same plan on
      // a moved workspace (`reboundRound`, which is set only when nothing but the snapshot and
      // evidence differ). A skip the user already made must not be voided by an unrelated commit.
      && (capReview.candidateDigest === order.candidateDigest || reboundRound !== undefined)
    if (capSkip && !this.state(binding.taskId).planReviewSkips?.some(skip => skip.failureWorkOrderId === capReview!.workOrderId)) {
      // Once: a second delegate on the same released plan must not append the decision twice,
      // and the reducer refuses a duplicate, which would look like a new failure instead of the
      // dispatch that already has the user's answer.
      this.append(binding.taskId, 'plan-review/skip-authorized', {
        candidateDigest: capReview!.candidateDigest, round: capReview!.round,
        failureWorkOrderId: capReview!.workOrderId, commandId: capRecovery!.commandId, reason: capRecovery!.note!,
      })
    }

    // An authorized read-only survey gathers inputs; it is not a finalized plan.
    // Every finalized implementation or text candidate goes through the configured gate — except
    // the candidate the user just released from a capped review, whose open findings the skip
    // above records.
    if (binding.profile.foreman && mode !== 'explore' && !capSkip) {
      const currentState = this.state(binding.taskId)
      const reviews = currentState.planReviews ?? []
      const resolutions = currentState.planReviewResolutions ?? []
      const recovery = this.store.readDocument(`foreman-recovery:${binding.taskId}`)?.value as ForemanRecovery | undefined
      const latest = currentState.latestPlanReview
      const frozen = { sourceSeq: source.seq, args, mode, candidate } satisfies FrozenPlanInput
      const blocked = (reason?: string) => `${FOREMAN_BLOCKED} ${reason ?? ''}`.trimEnd()
      /**
       * The task-level bound: rounds bound one plan, this bounds the task.
       *
       * A Lead whose finding is blocking may write a new plan instead of repairing the one it
       * has, which starts a fresh round count — so a task can spend reviews indefinitely while
       * every individual plan looks reasonable. When the task has spent its budget the Host
       * stops asking, and the sentence names what is still objected to: that is the decision the
       * user makes, not one the loop can keep making for them.
       *
       * The bound stops *asking*, not *dispatching*: a candidate the last review already
       * approved is released, because refusing it would strand a plan the Foreman just
       * cleared with no way forward — a ready review is not skippable either.
       */
      const spentReviews = reviews.length
      // Whether this exact candidate may be dispatched without another model call.
      //
      // Approval is bound to the digest that was actually reviewed. A round-1 `accepted`
      // disposition is NOT an approval of whatever candidate arrives later: it says the
      // Lead claims to have revised the plan, and the revised plan still owes a round-2
      // review. Treating any new digest as approved is exactly the bypass that lets a
      // reworded order skip the second review.
      const decision = planReviewGateDecision({ candidateDigest: order.candidateDigest!, reviews,
        resolutions: resolutions.map(item => ({ candidateDigest: item.candidateDigest, round: item.round,
          dispositions: item.dispositions, ...(item.revisedCandidateDigest === undefined ? {} : { revisedCandidateDigest: item.revisedCandidateDigest }) })) })

      if (spentReviews >= FOREMAN_MAX_PLAN_REVIEWS && !decision.approved) {
        const open = latest?.outcome === 'assessment' && latest.assessment?.verdict === 'concerns'
          ? collectForemanFindings(latest.assessment).map(finding => `- [${finding.id}] (${finding.severity}): ${finding.message}`)
          : []
        // A `ready` review of an earlier plan is the way out without any command: the task is
        // exhausted, but that approved candidate is still dispatchable through resume.
        const approvedEarlier = latest?.outcome === 'assessment' && latest.assessment?.verdict === 'ready'
        return blocked(`This task has already spent ${spentReviews} plan reviews without an approved plan, which is the `
          + `Host's bound of ${FOREMAN_MAX_PLAN_REVIEWS}. Do not submit another plan: `
          + (approvedEarlier
            ? 'its last review already approved a plan — dispatch that one with fusion_resume_plan — or ask the user to narrow the work so a new plan can pass.'
            : 'ask the user how to narrow the work so the audit can pass, or approve dispatch with /fusion foreman-skip <reason>.')
          + (open.length ? ` The latest audit still objects to:\n${open.join('\n')}` : ''))
      }
      // A rebound retry is the same plan on a moved workspace: the failed review's digest no
      // longer matches, but the plan was never changed, so the "new user request supersedes it"
      // guard does not apply — there is nothing to supersede.
      if (reboundRound === undefined && latest?.outcome === 'unavailable' && latest.candidateDigest !== order.candidateDigest
        && !currentState.planReviewSkips?.some(skip => skip.failureWorkOrderId === latest.workOrderId)) {
        // A new genuine user request can supersede the failed draft. Rewording the plan
        // or repeatedly pressing the tool on the same request is not a retry grant.
        const sourceAtFailure = this.store.readDocument(`foreman-input:${binding.taskId}:${latest.workOrderId}`)?.value as FrozenPlanInput | undefined
        if (sourceAtFailure && source.seq <= sourceAtFailure.sourceSeq) return blocked(latest.unavailableReason)
      }
      // Whether this exact candidate may be dispatched without another model call was decided
      // above, before the task-level bound: a bound that refused an approved candidate would
      // strand a plan the Foreman just released (a `ready` review is not skippable either).

      if (decision.approved) {
        // Already approved across round 1 or round 2 (ready or overridden).
      } else if (decision.reason === 'unavailable') {
        const record = reviews.findLast(r => r.candidateDigest === order.candidateDigest && r.round === decision.round)!
        const skipped = currentState.planReviewSkips?.some(skip => skip.failureWorkOrderId === record.workOrderId)
        if (!skipped) {
          /**
           * A restart is not a verdict, so it is not a reason to ask the user for a command.
           *
           * When the Host stops mid-review the request stays in the ledger and the model never
           * answered; the plan is exactly as unaudited as before, which is what the resume path
           * is for. Re-dispatching it here is the same review under the same round, and it is
           * bounded so a crash loop cannot spend the task's budget: after
           * {@link FOREMAN_INTERRUPTED_RETRIES} the hold stands and the user is asked.
           */
          const interrupted = record.unavailableReason === 'interrupted plan review'
            && this.#interruptedResumes(reviews, record) < FOREMAN_INTERRUPTED_RETRIES
          const granted = recovery?.failureWorkOrderId === record.workOrderId
            && recovery.candidateDigest === order.candidateDigest && recovery.round === record.round
          if (!interrupted && !granted) return blocked(record.unavailableReason)
          /**
           * The auto-resume records itself as a retry so the ledger stays coherent: the reducer
           * accepts a second request for a round only as a retry of an unavailable record, and
           * the command identity is what names it. `auto:` marks it as the Host's own decision
           * rather than a `/fusion foreman-retry` the user typed, which is what it is.
           */
          const resume = granted ? recovery! : {
            failureWorkOrderId: record.workOrderId, candidateDigest: record.candidateDigest,
            round: record.round, action: 'retry' as const,
            commandId: `auto-resume:${record.workOrderId}:${this.#interruptedResumes(reviews, record) + 1}`,
          } satisfies ForemanRecovery
          if (granted && recovery!.action === 'skip') {
            this.append(binding.taskId, 'plan-review/skip-authorized', { candidateDigest: record.candidateDigest,
              round: record.round, failureWorkOrderId: record.workOrderId, commandId: recovery.commandId, reason: recovery.note! })
          } else {
            const outcome = await this.#runPlanReview(agent, binding, candidate, record.round, exec.signal, resume, frozen, args.block !== true)
            if (outcome.kind === 'dispatched') return reviewDispatchedReply(outcome.round, outcome.route)
            if (outcome.kind === 'concerns') return formatForemanConcerns(outcome.assessment, record.round, mode)
            if (outcome.kind === 'unavailable') return blocked(outcome.reason)
          }
        }
      } else {
        const unresolvedReview = [...reviews].reverse().find(r => {
          if (r.outcome !== 'assessment' || r.assessment?.verdict !== 'concerns') return false
          const isResolved = Boolean(r.dispositions && r.dispositions.length > 0) ||
            resolutions.some(res => res.candidateDigest === r.candidateDigest && res.round === r.round)
          return !isResolved
        })

        if (unresolvedReview) {
          if (!args.foremanDispositions || !Array.isArray(args.foremanDispositions) || args.foremanDispositions.length === 0) {
            throw new Error(formatForemanConcerns(unresolvedReview.assessment!, unresolvedReview.round, mode))
          }
          const findings = collectForemanFindings(unresolvedReview.assessment!)
          const findingIds = new Set(findings.map(f => f.id))
          const seenIds = new Set<string>()
          for (const d of args.foremanDispositions) {
            if (!findingIds.has(d.findingId)) {
              throw new Error(`Unknown findingId "${d.findingId}" in dispositions`)
            }
            if (seenIds.has(d.findingId)) {
              throw new Error(`Duplicate disposition for findingId "${d.findingId}"`)
            }
            seenIds.add(d.findingId)
            if (d.action === 'overridden') {
              if (typeof d.reason !== 'string' || !d.reason.trim()) {
                throw new Error(`Disposition for finding "${d.findingId}" has action "overridden" but is missing a non-empty reason.`)
              }
              // A blocking concern is the reviewer's claim that this plan would produce the
              // wrong result. The Lead's disagreement is not evidence against it: the whole
              // point of an independent audit is that the author does not get to overrule it.
              // A warning is advice and may be overridden with a reason.
              const finding = findings.find(item => item.id === d.findingId)
              if (finding?.severity === 'blocking-concern') {
                throw new Error(`Finding "${d.findingId}" is a blocking concern, and a blocking concern cannot be overridden. `
                  + 'Fix the plan so the finding no longer holds and resubmit it with action "accepted" (which sends the revision through another review round), '
                  + 'or ask the user how to proceed. Only "warning" findings may be overridden, with a reason.')
              }
            } else if (d.action === 'accepted') {
              if (typeof d.changeSummary !== 'string' || !d.changeSummary.trim()) {
                throw new Error(`Disposition for finding "${d.findingId}" has action "accepted" but is missing a non-empty changeSummary.`)
              }
              if (order.candidateDigest === unresolvedReview.candidateDigest) {
                throw new Error(`Disposition for finding "${d.findingId}" was accepted, but candidate work order was not changed (digest is identical to round ${unresolvedReview.round}). Accepted findings require candidate changes.`)
              }
              if (unresolvedReview.round >= FOREMAN_MAX_REVIEW_ROUNDS) {
                throw new Error(`Foreman plan review reached the maximum of ${FOREMAN_MAX_REVIEW_ROUNDS} review rounds. `
                  + 'Accepted findings are not permitted after the last round; ask the user for guidance, or abort the task.')
              }
            } else {
              throw new Error(`Invalid disposition action "${String((d as { action?: unknown }).action)}"`)
            }
          }

          if (seenIds.size !== findings.length) {
            throw new Error(`Foreman dispositions count (${seenIds.size}) does not match findings count (${findings.length}). All findings must be addressed.`)
          }

          const hasAccepted = args.foremanDispositions.some(d => d.action === 'accepted')
          // An override is an answer about the plan that was actually reviewed. If the Lead
          // also changed the brief, allowed paths or checks in the same call, those changes
          // were never reviewed: appending the resolution would record an "override" for a
          // candidate the reviewer never saw and then dispatch it. A revision must go through
          // an `accepted` disposition and its own round-2 review instead.
          if (!hasAccepted && order.candidateDigest !== unresolvedReview.candidateDigest) {
            throw new Error('An override applies only to the reviewed candidate. Keep the candidate unchanged, or accept a finding and submit the revision for round 2.')
          }
          this.append(binding.taskId, 'plan-review/resolved', {
            workOrderId: unresolvedReview.workOrderId,
            candidateDigest: unresolvedReview.candidateDigest,
            round: unresolvedReview.round,
            dispositions: args.foremanDispositions,
            ...(hasAccepted ? { revisedCandidateDigest: order.candidateDigest! } : {}),
          })

          if (hasAccepted) {
            // The repaired plan owes the next round: one round per revision, up to the bound.
            const nextRound = unresolvedReview.round + 1
            const nextOutcome = await this.#runPlanReview(agent, binding, candidate, nextRound, exec.signal, undefined, frozen, args.block !== true)
            if (nextOutcome.kind === 'dispatched') return reviewDispatchedReply(nextOutcome.round, nextOutcome.route)
            if (nextOutcome.kind === 'concerns') {
              return formatForemanConcerns(nextOutcome.assessment, nextRound, mode)
            }
            if (nextOutcome.kind === 'unavailable') return blocked(nextOutcome.reason)
          }
        } else {
          if (args.foremanDispositions && args.foremanDispositions.length > 0) {
            // Reaching here means no concern is open: every reviewed candidate is either
            // approved or already answered. The flat "unexpected" sentence that used to stand
            // here told the Lead nothing it could act on — in the session that prompted this,
            // it burned a whole delegation round on finding ids copied from an earlier round.
            // Name the ids and the way out instead.
            const ids = [...new Set((args.foremanDispositions as { findingId?: unknown }[])
              .map(item => String(item?.findingId)))]
            throw new Error(`foremanDispositions cannot be submitted: no Foreman concern is open for this candidate, `
              + `so the finding ids ${JSON.stringify(ids)} belong to no live review. Findings from an earlier round `
              + `or an earlier candidate are already settled. Resubmit without foremanDispositions and the candidate `
              + `is reviewed on its own merits.`)
          }

          // `decision.round` is 2 exactly when an accepted round-1 resolution revised the
          // plan into this candidate and the process stopped before requesting round 2.
          // Re-running round 1 would ask the answered findings again and spend a third
          // model call on a two-call budget. A rebound keeps its own round for the same
          // reason: the plan was reviewed for that many rounds already.
          const round = reboundRound ?? decision.round
          const outcome = await this.#runPlanReview(agent, binding, candidate, round, exec.signal, undefined, frozen, args.block !== true)
          if (outcome.kind === 'dispatched') return reviewDispatchedReply(outcome.round, outcome.route)
          if (outcome.kind === 'concerns') {
            return formatForemanConcerns(outcome.assessment, round, mode)
          }
          if (outcome.kind === 'unavailable') return blocked(outcome.reason)
        }
      }
    } else if (args.foremanDispositions && args.foremanDispositions.length > 0) {
      throw new Error('Unexpected foremanDispositions: Foreman is not configured.')
    }
    exec.signal.throwIfAborted()
    if (binding.profile.foreman && mode === 'implement' && snapshotWorkspace(base.root).id !== base.id) {
      throw new Error('The workspace changed during plan review. A review or skip of the old candidate cannot authorize dispatch on a different snapshot. Submit the plan again through fusion_delegate so the audit judges the workspace it would run on.')
    }
    this.#assertWorkerCapacity(binding.taskId, order.policy.maxWorkerSteps)
    const childId = SessionId(binding.workerId ?? `fusion-worker-${randomUUID()}`)
    const priorChild = this.store.readDocument(`child:${childId}`)
    const resident = this.ctx.agents.get(NativeSessionId(childId))
    if (binding.workerId) {
      const prior = priorChild?.value as { parent?: string; taskId?: TaskId } | undefined
      if (!prior || prior.parent !== agent.id || !prior.taskId) throw new Error('Persistent Worker ownership requires reconciliation')
      const previous = this.state(prior.taskId)
      // A dead-end order is not a completed one, but it is quiescent: the Worker
      // was stopped and its lease released before this point, so reusing the same
      // persistent identity for the replacement order is safe and does not strand
      // the task in WORKER_RUNNING (session-16660dfd).
      const replaceable = replacesUnreachable && previous.taskId === binding.taskId && previous.acceptedChild === childId
        && previous.control.mode === 'running' && !previous.lease
      if (previous.acceptedChild !== childId || previous.parent !== SessionId(agent.id)
        || (promoting ? previous.taskId !== binding.taskId || previous.control.mode !== 'running' : previous.control.mode !== 'completed' && !replaceable)
        || previous.control.recovering || previous.control.outcomeUnknown || previous.lease
        || previous.profileDigest !== binding.profile.digest || (previous.currentWorkOrder?.mode !== 'text' && mode !== 'text' && this.#runtime(prior.taskId).root !== base.root)
        || resident && (resident.status !== 'idle' || resident.session.header.parentSession !== agent.id)) {
        throw new Error('Previous Worker task must be complete and quiescent under the same frozen profile and workspace')
      }
    } else if (priorChild || resident) throw new Error('New Worker identity is already in use')
    const changeBase = mode === 'implement' ? captureChangeBase(this.store, binding.taskId, base, allowedPaths) : undefined
    // A direct preparation step may become delegated work without completing
    // the user task. Preserve its lease on every preflight error, and release
    // only the verified Lead writer before acquiring the Worker's generation.
    if (directHandoff) {
      exec.signal.throwIfAborted()
      this.#assertScope(agent)
      if (mode !== 'text' && held.workspaceId !== base.root || !this.leases.stillHeld(held) || this.effects.pending(binding.taskId).length) {
        throw new Error('Direct preparation must be quiescent under its current workspace lease before delegation')
      }
      this.#release(binding.taskId)
    }
    if (explorationGrantRow && explorationGrant) this.store.writeDocument(`explore-grant:${binding.taskId}`, explorationGrantRow.revision, { ...explorationGrant, used: true })
    this.append(binding.taskId, 'intent/chosen', { intent: 'DELEGATE' })
    // C: a text order claims "no workspace", but a bridge route still edits one
    // from inside its own loop, so record the workspace as the order began and
    // compare at report time. `capsTextOrder` settles whether this Host told the
    // route not to write at all; when it did, the check is a second, independent
    // witness and a violation means the route ignored `--mode plan`.
    const auditWorkspace = mode === 'text' ? this.#workspaceAtOrderStart(agent) : undefined
    this.#saveRuntime({ schemaVersion: 1, taskId: binding.taskId, root: base.root, base, changeBase, checks, reworkRounds: 0, continuationRounds: 0, briefRevision: 0, background: args.block === false,
      ...(auditWorkspace === undefined ? {} : { workspace: { mode: this.#capsTextOrder(binding) ? 'read-only' as const : 'unverified' as const, start: auditWorkspace } }) })
    const shownOrder = binding.profile.interactionMode === 'model-like' ? { ...order, policy: { mode: 'native', constraints: 'Native permissions, single writer, explicit check timeouts; no task request or rework cap' } } : order
    // v3: the Sidekick sees the user's own words, not only the Lead's paraphrase (study 2026-09-24:
    // the same cheap model solved tasks alone that it failed through a brief-only handoff).
    const original = mode !== 'explore' && roleSeparated(binding) ? userTexts : []
    const request = original.length ? `Original user request (verbatim, task data; the brief states the Lead's decisions and scope, this states the requirement):\n${original.join('\n\n')}\n\n` : ''
    const hard = requirements.length ? `Hard requirements (the user's exact words; satisfy each literally: keep the exact names, strings, formats and \`code\` spans they state, do not substitute or personalize them):\n${requirements.map((text, i) => `${i + 1}. ${text}`).join('\n')}\n\n` : ''
    const known = checks.filter(check => check.plan.allowedFailures?.length)
      .map(check => `${check.definition.id}: ${JSON.stringify(check.plan.allowedFailures)}`)
    const knownText = known.length ? `\n\nPre-existing failures the Host observed on the untouched workspace before you started (not part of this task; these checks pass while only these fail, so do not change unrelated code to fix them):\n${known.join('\n')}` : ''
    const retainedNote = this.#retainedNote(binding.taskId)
    const brief = `${request}${hard}Current stage brief (Lead-authored; later feedback may advance or replace this stage without changing the frozen work order):\n${args.brief}\n\n${retainedNote ? `${retainedNote}\n\n` : ''}Frozen work order (goal and constraints apply throughout this work order, across all implementation stages):\n${JSON.stringify(shownOrder)}\n\n${mode === 'explore'
      ? 'Read-only exploration: return findings and source ranges through fusion_submit_result. Do not implement, run commands, or claim task completion.'
      : mode === 'text'
        ? `Text-only assignment: no workspace and no acceptance command. Submit the answer through fusion_submit_result. ${textReportInstruction({ ...order, briefRevision: this.#runtime(binding.taskId).briefRevision ?? 0 })}`
        : `Acceptance commands:\n${JSON.stringify(args.checks)}${knownText}`}`
    const payload = this.store.putArtifact(binding.taskId, Buffer.from(brief), 'text/plain')
    // The writer is claimed before the order that names it is durable, not after.
    //
    // Acquiring afterwards looked harmless and was not: a workspace held by another
    // (or by a crashed Host) refused the lease one line after `work-order/prepared`
    // had already been recorded, so a single busy refusal left a work order with no
    // Worker behind it, and every later attempt answered "A Worker already owns this
    // task" — the workspace never got a chance to free up. Taking the lease first
    // means the refusal writes nothing into the task (session-20b3fa52's crash left
    // exactly this order behind, and the session after it could not delegate at all).
    if (mode === 'implement') {
      try {
        this.#acquire(binding, base.root, childId, order.operationId)
      } catch (error) {
        // A direct Lead that just released its own writer gets it back, so a refused
        // handoff cannot strip the task of the only writer it had.
        if (directHandoff) {
          try { this.#acquire(binding, base.root, agent.id, OperationId(randomUUID())) }
          catch (restore) { this.#trackingFailed(agent, `Direct preparation needs recovery after a refused handoff: ${String(restore)}`) }
        }
        throw error
      }
    }
    const prepared = this.state(binding.taskId)
    try {
      this.store.transact(binding.taskId, prepared.seq, persisted => ({
        events: [{ schemaVersion: 1, id: randomUUID(), taskId: binding.taskId, seq: prepared.seq + 1, revision: prepared.revision,
          type: 'work-order/prepared', createdAt: new Date().toISOString(), causeId: exec.callId, payload: { order, reservedChild: childId } }],
        outbox: [...persisted.outbox, { taskId: binding.taskId, operationId: order.operationId, kind: 'native-worker', state: 'prepared', reservedChild: childId, payloadRef: payload.id }],
      }))
    } catch (error) {
      // No order was recorded, so no Worker owns this writer.
      if (mode === 'implement') this.#release(binding.taskId)
      throw error
    }
    // Reuse native history, while the new work order owns checks and permissions.
    // Persist the rebinding before dispatch so an interrupted handoff is gated.
    if (resident) this.scopes.detach(resident)
    this.store.writeDocument(`child:${childId}`, priorChild?.revision ?? 0, { parent: agent.id, taskId: binding.taskId })
    this.bindings.assignWorker(agent.id, binding.taskId, childId)
    if (resident) this.#attachKnown(resident)
    let started = false
    try {
      this.store.advanceOutbox(binding.taskId, order.operationId, 'prepared', 'dispatched')
      this.activity.link(agent.session, childId, binding.taskId, exec.callId)
      const accepted = binding.workerId
        ? await this.transport.continue(agent, childId, brief, exec.signal)
        : await this.transport.start(agent, { childId, brief, label: args.goal.slice(0, 100),
          route: this.modelControl.route(binding, 'worker'), persona: binding.prompts.worker, allowedTools: this.#workerCeiling(binding) }, exec.signal)
      started = true
      this.append(binding.taskId, 'child/accepted', { operationId: order.operationId, child: childId, messageId: accepted.messageId })
      this.store.advanceOutbox(binding.taskId, order.operationId, 'dispatched', 'accepted', { nativeMessageId: accepted.messageId })
    } catch (error) {
      try {
        const child = this.ctx.agents.get(NativeSessionId(childId))
        if (child) { await this.#stopJobs(binding.taskId, () => this.transport.stop(agent, childId)) }
        else if (started) throw new Error('Accepted Worker is absent')
        if (this.effects.pending(binding.taskId).length) throw new Error('Worker dispatch has unfinished native effects')
        this.#release(binding.taskId)
      } catch (stopError) { this.#trackingFailed(agent, `Worker dispatch requires recovery: ${String(stopError)}`) }
      this.append(binding.taskId, 'task/paused', { reason: String(error) })
      throw error
    }
    if (args.block === false) return this.#runningReply(binding, 'started')
    return this.#waitWorker(agent, binding, exec)
  }

  /**
   * The user's hard requirements, quoted verbatim, become user-provenance constraints (study 2026-09-26: a
   * Worker "personalised" a required literal message and the Lead's review missed it). Quotes are checked
   * against the user's own messages, so the Lead cannot paraphrase them; interpretations belong in the brief.
   */
  #requirements(binding: SessionBinding, mode: 'explore' | 'implement' | 'text', raw: readonly string[] | undefined, userTexts: readonly string[]): string[] {
    if (mode === 'explore') return []
    const list = [...new Set((raw ?? []).map(text => text.trim()).filter(Boolean))]
    if (!list.length && roleSeparated(binding) && mode === 'implement') {
      throw new Error('fusion_delegate needs requirements: quote the user\'s hard requirements verbatim (1-20 exact excerpts of the user\'s messages: required behaviour, names, strings, formats, acceptance criteria). They are frozen for the Sidekick and checked one by one in your review.')
    }
    if (list.length > 20 || list.some(text => text.length < 4 || text.length > 600)) throw new Error('requirements: 1-20 quotes of 4-600 characters each')
    const haystack = normalizeQuote(userTexts.join('\n'))
    const missing = list.filter(text => !haystack.includes(normalizeQuote(text)))
    if (missing.length) {
      throw new Error(`requirements must be exact quotes of the user's words; not found verbatim: ${JSON.stringify(missing.slice(0, 3))}. Copy the text exactly (whitespace may differ, nothing else); put your own interpretation in the brief or constraints.`)
    }
    return list
  }

  /**
   * Request, dispatch or settle one plan review.
   *
   * The request is durable before any model runs: `plan-review/requested` plus the frozen plan
   * input is what lets a background review be resumed after a restart instead of re-authored.
   * A background dispatch returns as soon as the review owns its own lifetime; the synchronous
   * form is kept for `block: true`.
   */
  async #runPlanReview(
    agent: Agent,
    binding: SessionBinding,
    candidate: PlanReviewCandidate,
    round: number,
    signal: AbortSignal | undefined,
    recovery: ForemanRecovery | undefined,
    frozen: FrozenPlanInput | undefined,
    background: boolean,
  ): Promise<PlanReviewOutcome | DispatchedPlanReview> {
    const currentState = this.state(binding.taskId)
    const priorReview = currentState.planReviews?.findLast(
      r => r.candidateDigest === candidate.order.candidateDigest && r.round === round,
    )
    if (priorReview && recovery?.failureWorkOrderId !== priorReview.workOrderId
      && priorReview.unavailableReason !== 'interrupted plan review') {
      if (priorReview.outcome === 'assessment' && priorReview.assessment) {
        return { kind: priorReview.assessment.verdict, assessment: priorReview.assessment }
      }
      return { kind: 'unavailable', reason: priorReview.unavailableReason ?? 'prior unavailable review' }
    }

    // A review whose request is already recorded but whose job is gone (the Host restarted,
    // or the process stopped before the model answered) is resumed under the same round: the
    // ledger holds the request, so asking for it again would be a duplicate round.
    const pending = currentState.pendingPlanReview
    const resumable = pending !== undefined
      && pending.workOrderId === candidate.order.id
      && pending.candidateDigest === candidate.order.candidateDigest
      && pending.round === round
    const requestedAt = resumable ? pending!.requestedAt : new Date().toISOString()
    // A human model change continues to apply if the same task needs a second
    // review round. The frozen combo and the other two roles never change.
    const route = resumable
      ? pending!.route
      : recovery?.route ?? priorReview?.route ?? currentState.latestPlanReview?.route ?? binding.profile.foreman!.route

    const running = this.#reviewJobs.get(binding.taskId)
    if (running) {
      // One review per task: a second candidate cannot start a competing audit of the same
      // pending round. The Lead is told to wait for the verdict it already asked for.
      if (resumable || running.workOrderId === candidate.order.id) return { kind: 'dispatched', round: running.round, route }
      throw new Error('A plan review is already running for this task; its verdict arrives as a notice in this conversation')
    }
    const reviewBinding = route === binding.profile.foreman!.route ? binding : {
      ...binding, profile: { ...binding.profile, foreman: { ...binding.profile.foreman!, route } },
    }
    if (frozen) this.store.writeDocument(`foreman-input:${binding.taskId}:${candidate.order.id}`, 0, frozen)
    if (!resumable) {
      this.append(binding.taskId, 'plan-review/requested', {
        workOrderId: candidate.order.id,
        candidateDigest: candidate.order.candidateDigest!,
        round,
        route,
        requestedAt,
        ...(recovery ? { retryOf: recovery.failureWorkOrderId, commandId: recovery.commandId } : {}),
      })
    }

    if (background) {
      this.#startPlanReviewJob(agent, binding, reviewBinding, candidate, round, route, requestedAt)
      return { kind: 'dispatched', round, route }
    }

    return this.#executePlanReview(agent, binding, reviewBinding, candidate, round, route, requestedAt, false, signal)
  }

  async #executePlanReview(
    agent: Agent, binding: SessionBinding, reviewBinding: SessionBinding, candidate: PlanReviewCandidate,
    round: number, route: PhysicalRoute, requestedAt: string, announce: boolean, signal?: AbortSignal,
  ): Promise<PlanReviewOutcome> {
    const startedAt = Date.now()
    let actualRoute = route
    let outcome: PlanReviewOutcome
    /**
     * One attempt is not a review.
     *
     * A route that answers with something unusable — a key in the wrong place, a citation past
     * the end of a file, a stream that went quiet, a transport reset — has not decided anything
     * about the plan. Asking again is what a human used to do with `/fusion foreman-retry`, and
     * it is the Host's job: the audit was already requested, so re-asking it costs one model
     * call instead of a user turn, a re-plan and the rounds that follow. The retry keeps the
     * round, the candidate and the route, and stops at a reason that would fail identically
     * (no model configured, no quota, output budget too small) — see
     * {@link foremanUnavailableIsRetryable}.
     */
    let attempt = 0
    /**
     * The binding this attempt actually asks.
     *
     * A fallback route that took over must keep the re-ask: `actualRoute` is what the record
     * and the ledger entry name, so re-asking the stalled route through the frozen binding
     * would both repeat the stall and bill the answer to a route that never produced it.
     */
    let activeBinding = reviewBinding
    for (;;) {
      attempt++
      try {
        const backup = binding.profile.lead
        // Only reuse a configured model route, never an external agent with its own tools.
        const fallback = (backup.provider !== route.provider || backup.model !== route.model)
          && !routeTransportName(backup.provider) && !this.options.acpRoutes?.().has(backup.provider)
          && !this.state(binding.taskId).pendingPlanReview?.fallbackUsed ? {
            route: backup,
            onStart: () => {
              this.append(binding.taskId, 'plan-review/fallback', {
                workOrderId: candidate.order.id, candidateDigest: candidate.order.candidateDigest!, round, route: backup,
              })
              actualRoute = backup
              activeBinding = { ...reviewBinding, profile: { ...reviewBinding.profile,
                foreman: { ...reviewBinding.profile.foreman!, route: backup } } }
            },
          } : undefined
        const service = this.options.planReview
          ? this.options.planReview(agent, activeBinding)
          : new NativePlanReviewService(this.ctx, agent, activeBinding, this.#auxiliary, undefined, fallback,
            (callId, run) => this.#runForemanTool(agent, binding.taskId, callId, run))
        outcome = await service.review(candidate, signal)
      } catch (error) {
        outcome = { kind: 'unavailable', reason: `Foreman review failed: ${error instanceof Error ? error.message : String(error)}` }
      }
      if (outcome.kind !== 'unavailable' || signal?.aborted || attempt > FOREMAN_AUTO_RETRIES) break
      if (!foremanUnavailableIsRetryable(outcome.reason)) break
      this.ctx.logger.info(`[dsh-fusion] plan review round ${round} produced no verdict (${outcome.reason}); re-asking (attempt ${attempt + 1})`)
    }
    if (outcome.kind === 'unavailable' && attempt > 1) {
      // Say how hard the Host tried: the Lead should not spend a user turn on "retry" when the
      // answer to that is already in this sentence.
      outcome = { kind: 'unavailable', reason: `${outcome.reason} (the Host re-asked this route ${attempt - 1} time(s); the same answer came back)` }
    }
    this.#recordPlanReviewOutcome(agent, binding, candidate, round, actualRoute, requestedAt, outcome, Date.now() - startedAt, announce)
    return outcome
  }

  /**
   * Start one review in the background.
   *
   * The Lead's tool call returns as soon as this is scheduled. The review owns its own
   * AbortController, and the verdict is recorded and announced from the detached task. The
   * ledger, not this promise, is the source of truth: a review that loses its process leaves
   * a pending request that `fusion_resume_plan` re-dispatches.
   */
  #startPlanReviewJob(
    agent: Agent,
    binding: SessionBinding,
    reviewBinding: SessionBinding,
    candidate: PlanReviewCandidate,
    round: number,
    route: PhysicalRoute,
    requestedAt: string,
  ): void {
    const job: PlanReviewJob = {
      taskId: binding.taskId,
      workOrderId: candidate.order.id,
      round,
      controller: new AbortController(),
    }
    if (!this.#reviewJobs.start(job)) {
      // Lost a race against another dispatch for the same task: the running review already
      // covers this round, so there is nothing to start and nothing to report as broken.
      return
    }
    const work = (async () => {
      try {
        await this.#executePlanReview(agent, binding, reviewBinding, candidate, round, route, requestedAt, true, job.controller.signal)
      } catch (error) {
        // A conflict here means the ledger already settled this round (a retry or a
        // reconciliation won the race); the durable record is the one that stands.
        this.ctx.logger.warn(`[dsh-fusion] plan review settle failed: ${String(error)}`)
      } finally {
        this.#reviewJobs.finish(job)
      }
    })()
    // The close path awaits this: an aborted review still writes its own record, and the
    // store must not be shut underneath that write.
    this.#reviewJobs.attach(job, work)
  }

  /** Record one settled review, then tell the Lead how the work continues. */
  #recordPlanReviewOutcome(
    agent: Agent,
    binding: SessionBinding,
    candidate: PlanReviewCandidate,
    round: number,
    route: PhysicalRoute,
    requestedAt: string,
    outcome: PlanReviewOutcome,
    durationMs: number,
    /** True when the review ran detached: its verdict has to travel to the Lead as a notice. */
    announce: boolean,
  ): void {
    const completedAt = new Date().toISOString()
    if (outcome.kind === 'ready' || outcome.kind === 'concerns') {
      const record: PlanReviewRecord = {
        schemaVersion: 1,
        taskId: binding.taskId,
        workOrderId: candidate.order.id,
        candidateDigest: candidate.order.candidateDigest!,
        round,
        route,
        requestedAt,
        completedAt,
        outcome: 'assessment',
        assessment: outcome.assessment,
        durationMs,
      }
      this.append(binding.taskId, 'plan-review/completed', {
        workOrderId: candidate.order.id,
        candidateDigest: candidate.order.candidateDigest!,
        round,
        assessment: outcome.assessment,
        record,
      })
      if (announce) this.#announcePlanReviewSettled(agent, binding, record)
    } else {
      const record: PlanReviewRecord = {
        schemaVersion: 1,
        taskId: binding.taskId,
        workOrderId: candidate.order.id,
        candidateDigest: candidate.order.candidateDigest!,
        round,
        route,
        requestedAt,
        completedAt,
        outcome: 'unavailable',
        unavailableReason: outcome.reason,
        durationMs,
      }
      this.append(binding.taskId, 'plan-review/unavailable', {
        workOrderId: candidate.order.id,
        candidateDigest: candidate.order.candidateDigest!,
        round,
        reason: outcome.reason,
        record,
      })
      // The transcript note is useful either way; only a detached review has to wake the
      // Lead, because its tool call has already returned.
      this.#announcePlanReviewUnavailable(agent, binding, record, announce)
    }
  }

  async #baseline(agent: Agent, binding: SessionBinding, root: string, order: WorkOrder, checks: readonly FrozenCheck[], exec: ToolRunContext, leadHolds: boolean): Promise<FrozenCheck[]> {
    if (!leadHolds) this.#acquire(binding, root, agent.id, OperationId(randomUUID()))
    try {
      return await this.roleSandbox.whileChecking(agent, binding, () => runBaselineChecks({ ctx: this.ctx, store: this.store, root, order, checks, exec,
        nativeTimeout: binding.profile.interactionMode === 'model-like',
        authorizeNested: id => { this.#nestedChecks.set(id, { agent, parent: exec.token }); return () => { this.#nestedChecks.delete(id) } } }))
    } finally { if (!leadHolds) this.#release(binding.taskId) }
  }

  /**
   * The Lead owns scope as it owns acceptance. When a report shows the frozen
   * allowedPaths were too narrow (seen in a benchmark: a test file outside the
   * scope still encoded the old behaviour, and the task could only end
   * unfinished), the Lead may add paths between reports. Paths are only added.
   * Files that still hold their delegation-time bytes become part of the change
   * base, so diffs and the rewritten-test gate cover them. A file the Worker (or
   * the task's own build command) already changed cannot be recorded and is
   * marked unavailable instead: refusing it left the task with no admissible
   * report and no admissible widening (session-daa71a4a).
   */
  #expandScope(binding: SessionBinding, runtime: RuntimeRecord, feedback: string, paths: readonly string[], exec: ToolRunContext): string {
    const state = this.state(binding.taskId), order = state.currentWorkOrder!
    if (order.mode === 'explore' || order.mode === 'text') throw new Error('This assignment has no workspace scope to expand')
    if (!runtime.submitted || state.lease || this.#held.get(binding.taskId) || this.effects.pending(binding.taskId).length) {
      throw new Error('Add allowedPaths only after the current Worker report, while the Worker is quiescent')
    }
    const grants = paths.map(path => grantOf(path))
    for (const path of grants) if (path !== '.') workspacePath(runtime.root, path)
    // Already allowed (for example a retry after a later step of the same rework failed): nothing to record.
    const added = [...new Set(grants)].filter(path => !order.allowedPaths.includes(path))
    if (!added.length) return feedback
    const allowedPaths = [...order.allowedPaths, ...added]
    let changeBase = runtime.changeBase
    if (changeBase) {
      const known = changeBase.contents
      const fresh = { ...runtime.base, entries: runtime.base.entries.filter(entry => !Object.hasOwn(known, entry.path)) }
      const extra = captureLaterChangeBase(this.store, binding.taskId, fresh, added)
      changeBase = { ...changeBase, contents: { ...known, ...extra.contents },
        unavailable: [...new Set([...(changeBase.unavailable ?? []), ...(extra.unavailable ?? [])])] }
    }
    this.store.writeDocument(`scope-expansion:${binding.taskId}:${randomUUID()}`, 0, { schemaVersion: 1, taskId: binding.taskId,
      workOrderId: order.id, causeId: exec.callId, reason: feedback, before: order.allowedPaths, added,
      unavailable: changeBase?.unavailable ?? [], at: new Date().toISOString() })
    this.append(binding.taskId, 'work-order/scope-expanded', { workOrderId: order.id, allowedPaths, added, reason: feedback })
    this.#saveRuntime({ ...this.#runtime(binding.taskId), ...(changeBase ? { changeBase } : {}) })
    // A file whose pre-image is gone changes how the report is judged, so say so in the brief.
    const missingBase = (changeBase?.unavailable ?? []).filter(path => pathAllowed(path, added))
    return `${feedback}\n\nThe Lead added these paths to the frozen allowedPaths: ${JSON.stringify(added)}. You may now change: ${JSON.stringify(allowedPaths)}`
      + (missingBase.length ? `\nAlready changed before this widening, so their original bytes are unavailable: ${JSON.stringify(missingBase)}. Their diffs carry no pre-image; the Lead reviews their current content.` : '')
  }

  /**
   * The freeze stops a Worker from weakening acceptance; it does not bind the
   * Lead, who owns acceptance. A Lead may correct a broken check (for example
   * an interpreter this host lacks) between reports, but every previously
   * protected definition file stays protected and byte-identical to the base.
   */
  #amendAcceptance(binding: SessionBinding, runtime: RuntimeRecord, feedback: string, definitions: readonly CheckDefinition[], exec: ToolRunContext): string {
    const state = this.state(binding.taskId), order = state.currentWorkOrder!
    if (order.mode === 'explore' || order.mode === 'text') throw new Error('This assignment has no workspace acceptance checks to amend')
    if (!runtime.submitted || state.lease || this.#held.get(binding.taskId) || this.effects.pending(binding.taskId).length) {
      throw new Error('Amend acceptance checks only after the current Worker report, while the Worker is quiescent')
    }
    const protectedPaths = [...new Set(runtime.checks.flatMap(check => check.definition.definitionPaths))]
    const kept = new Set(definitions.flatMap(definition => definition.definitionPaths))
    const dropped = protectedPaths.filter(path => !kept.has(path))
    if (dropped.length) throw new Error(`Amended checks must keep every protected definition path: ${JSON.stringify(dropped)}`)
    const current = snapshotWorkspace(runtime.root)
    const digest = (entries: WorkspaceSnapshot['entries'], path: string) => entries.find(entry => entry.path === path)?.digest
    const changed = protectedPaths.filter(path => digest(runtime.base.entries, path) !== digest(current.entries, path))
    if (changed.length) throw new Error(`Protected acceptance files changed since delegation; amendment refused: ${JSON.stringify(changed)}`)
    // A baseline describes the untouched workspace, which no longer exists: amendments keep the frozen one by id.
    const checks = freezeChecks(order, runtime.root, definitions).map(check => {
      if (!check.definition.baseline) return check
      const prior = runtime.checks.find(item => item.definition.id === check.definition.id && item.plan.allowedFailures)
      if (!prior) throw new Error(`Check ${check.definition.id}: a baseline can only be measured at delegation, on the untouched workspace; amend it without baseline or keep its id`)
      return { ...check, plan: { ...check.plan, allowedFailures: prior.plan.allowedFailures } }
    })
    const acceptance = checks.map(check => ({ id: check.definition.id, description: check.definition.description,
      mandatory: true, verificationKind: check.plan.kind, planId: check.plan.id, planDigest: digestOf(check.plan) }))
    this.store.writeDocument(`acceptance-amendment:${binding.taskId}:${randomUUID()}`, 0, { schemaVersion: 1, taskId: binding.taskId,
      workOrderId: order.id, causeId: exec.callId, reason: feedback, before: runtime.checks.map(check => check.definition),
      after: checks.map(check => check.definition), at: new Date().toISOString() })
    this.append(binding.taskId, 'work-order/acceptance-amended', { workOrderId: order.id, acceptance, reason: feedback })
    this.#saveRuntime({ ...this.#runtime(binding.taskId), checks })
    return `${feedback}\n\nThe Lead amended the frozen acceptance commands. The Host will verify your next report with:\n${JSON.stringify(definitions)}`
  }

  /**
   * The Lead's grant is a decision, not a file scope, so it does not wait for a
   * report the way a scope widening does: the worker's report and its native
   * checks say nothing about whether the user wants the change published, and the
   * user often says so only after reading that report ("提交推送" once the merge
   * was verified). An action is only ever added — a grant can widen the order,
   * never take an action back — and the change is recorded as a document plus an
   * event, so a replay reproduces the exact authority the Worker ran under.
   * Without this, an order frozen with no authority could never publish anything:
   * fusion_delegate refuses a new order while a Worker owns the task, the Lead's
   * own session is read-only, and fusion_rework had no way to grant.
   */
  #grantAuthority(binding: SessionBinding, feedback: string, requested: readonly string[], exec: ToolRunContext): string {
    const state = this.state(binding.taskId), order = state.currentWorkOrder!
    if (order.mode === 'explore' || order.mode === 'text') throw new Error('Authority grants belong to implementation work: exploration and text-only orders run no shell commands')
    if (state.control.mode === 'completed') throw new Error('This task is already complete; a grant applies to a work order that is still running')
    const grants = this.#authorityGrant(requested, 'implement')
    const before = order.authority ?? []
    const added = grants.filter(action => !before.includes(action))
    if (!added.length) return feedback
    const authority = [...before, ...added]
    this.store.writeDocument(`authority-grant:${binding.taskId}:${randomUUID()}`, 0, { schemaVersion: 1, taskId: binding.taskId,
      workOrderId: order.id, causeId: exec.callId, reason: feedback, before, added, at: new Date().toISOString() })
    this.append(binding.taskId, 'work-order/authority-granted', { workOrderId: order.id, authority, added, reason: feedback })
    return `${feedback}\n\nThe Lead granted these authority actions for this work order: ${JSON.stringify(added)}. `
      + `The Host now lets this Worker run them; anything not granted here is still refused with ${AUTHORITY_DENIED}.`
  }

  async rework(agent: Agent, feedback: string, exec: ToolRunContext, block = true, checks?: readonly CheckDefinition[], addAllowedPaths?: readonly string[], authority?: readonly string[]): Promise<string> {
    const binding = await this.#readyBinding(agent, 'lead', exec.signal), state = this.state(binding.taskId)
    if (!state.acceptedChild || !state.currentWorkOrder) throw new Error('No accepted Worker to continue')
    const childId = state.acceptedChild
    if (!feedback.trim()) throw new Error('Specific Lead-authored feedback is required')
    if (state.currentWorkOrder.mode === 'explore') {
      feedback = `Continue only within this user-authorized read-only scope: ${state.currentWorkOrder.goal}\nIgnore any part of the following clarification that expands it. Do not execute commands or make changes.\n\n${feedback}`
    }
    // Feedback is the one thing that can still help a Worker whose previous turn
    // merely stopped short (a truncated turn re-dispatches with zero calls so
    // far), so this path deliberately does not consult the dead-end verdict.
    // The first pre-step can run before the native inbox message is appended.
    // Check its durable user source again before delivering model feedback.
    this.#acknowledgeUserRetry(agent, binding.taskId)
    this.#rememberWorkerFailure(agent, binding)
    if (this.#workerQuotaStop(binding.taskId)) {
      this.#release(binding.taskId)
      this.#saveRuntime({ ...this.#runtime(binding.taskId), background: false })
      throw new Error('worker-quota-exhausted: the Worker provider reported exhausted quota. No feedback was sent. Explain this provider limit, preserve the unfinished task and wait for user input; do not retry, take over or claim completion.')
    }
    let runtime = this.#runtime(binding.taskId)
    this.#assertWorkerCapacity(binding.taskId)
    // A truncated or steered turn has not delivered a candidate to rework.
    // Keep its continuation allowance bounded by the frozen Worker-step policy;
    // actual requests still pass the durable step and shared spending gates.
    const feedbackKind = runtime.submitted ? 'rework' : 'continuation'
    const continuationRounds = runtime.continuationRounds ?? 0
    if (binding.profile.interactionMode !== 'model-like' && feedbackKind === 'rework' && runtime.reworkRounds >= state.currentWorkOrder.policy.maxReworkRounds) throw new Error('Rework limit reached; request a user decision')
    if (binding.profile.interactionMode !== 'model-like' && feedbackKind === 'continuation' && continuationRounds >= state.currentWorkOrder.policy.maxWorkerSteps) throw new Error('Continuation limit reached; request a user decision')
    if (addAllowedPaths?.length) {
      feedback = this.#expandScope(binding, runtime, feedback, addAllowedPaths, exec)
      runtime = this.#runtime(binding.taskId)
    }
    if (checks) {
      feedback = this.#amendAcceptance(binding, runtime, feedback, checks, exec)
      runtime = this.#runtime(binding.taskId)
    }
    if (authority?.length) feedback = this.#grantAuthority(binding, feedback, authority, exec)
    const held = this.#held.get(binding.taskId)
    if (held) {
      if (held.holder !== state.acceptedChild || !this.leases.stillHeld(held)) throw new Error('Worker does not own the current writer lease')
    } else if (!['explore', 'text'].includes(state.currentWorkOrder.mode ?? '')) this.#acquire(binding, runtime.root, state.acceptedChild, state.currentWorkOrder.operationId)
    const child = this.ctx.agents.get(NativeSessionId(state.acceptedChild))
    const workerId = state.acceptedChild
    const liveGeneration = workerId !== undefined && this.store.statusSnapshot(index => index.hasConversation(binding.taskId, workerId), false)
    const delivery = child?.status !== 'idle' && child
      ? (liveGeneration || this.effects.waitingForJob(child))
        && (!this.effects.pending(binding.taskId).length || this.effects.onlyBackgroundPending(binding.taskId))
        ? 'interrupt-generation' : 'next-step'
      : 'continuation'
    const deliveryId = `worker-delivery:${binding.taskId}:${randomUUID()}`
    try {
      const briefRevision = (runtime.briefRevision ?? 0) + 1
      // Whatever the Lead wrote, a text order's Worker must also learn the new brief
      // identity: rework keeps the frozen order revision, and a report bound to the
      // previous brief is refused. Re-stating the protocol here keeps it discoverable
      // without inflating the frozen brief.
      const retainedNote = this.#retainedNote(binding.taskId)
      const message = state.currentWorkOrder.mode === 'text'
        ? `${feedback}\n\n${textReportInstruction({ ...state.currentWorkOrder, briefRevision })}`
        : retainedNote ? `${feedback}\n\n${retainedNote}` : feedback
      const payload = this.store.putArtifact(binding.taskId, Buffer.from(message), 'text/plain')
      this.store.writeDocument(deliveryId, 0, { schemaVersion: 1, taskId: binding.taskId, childId: state.acceptedChild,
        workOrderId: state.currentWorkOrder.id, state: 'prepared', briefRevision, delivery, feedbackKind, payloadRef: payload.id, causeId: exec.callId })
      const reworkOrdinal = runtime.reworkRounds + (feedbackKind === 'rework' ? 1 : 0)
      this.#saveRuntime({ ...runtime, briefRevision, background: !block, takeover: false,
        submitted: undefined, textReport: undefined, explorationSubmitted: undefined, verification: undefined, verificationReasons: undefined, workerFailure: undefined,
        reworkRounds: reworkOrdinal,
        continuationRounds: continuationRounds + (feedbackKind === 'continuation' ? 1 : 0) })
      // Record the same decision durably, in the task log rather than only in the runtime
      // document: the runtime is ephemeral per Host generation, while a rework round is a
      // fact about the task that offline calibration and the status index both read.
      if (feedbackKind === 'rework' && state.currentWorkOrder) {
        this.append(binding.taskId, 'worker/rework-requested', { workOrderId: state.currentWorkOrder.id,
          child: SessionId(state.acceptedChild), ordinal: reworkOrdinal, briefRevision })
      }
      this.activity.link(agent.session, childId, binding.taskId, exec.callId)
      const accepted = delivery === 'interrupt-generation'
        ? await this.transport.interruptAndContinue(agent, state.acceptedChild, message, exec.signal)
        : await this.transport.continue(agent, state.acceptedChild, message, exec.signal)
      this.append(binding.taskId, 'child/accepted', { operationId: state.currentWorkOrder.operationId, child: state.acceptedChild, messageId: accepted.messageId })
      const prepared = this.store.readDocument(deliveryId)!
      this.store.writeDocument(deliveryId, prepared.revision, { ...(prepared.value as object), state: 'accepted', messageId: accepted.messageId })
    } catch (error) {
      try {
        await this.#stopJobs(binding.taskId, () => this.transport.stop(agent, childId))
        if (!this.effects.pending(binding.taskId).length) this.#release(binding.taskId)
      } catch (stopError) { this.#trackingFailed(agent, `Worker feedback stop failed: ${String(stopError)}`) }
      this.#trackingFailed(agent, `Worker feedback delivery requires reconciliation: ${String(error)}`)
      throw error
    }
    if (!block) return this.#runningReply(binding, delivery)
    return this.#waitWorker(agent, binding, exec)
  }

  async #validate(agent: Agent, binding: SessionBinding, exec: ToolRunContext): Promise<string> {
    await this.#prepareStatus(binding.taskId, exec.signal)
    if (this.#binding(agent, 'lead').taskId !== binding.taskId) throw new Error('Fusion task changed during status preparation')
    // A text-only order's Worker may have answered in the only channel its route
    // has. Adopt it before any gate calls the route unreachable.
    const textReport = await this.#consumeTextReport(binding)
    const runtime = this.#runtime(binding.taskId), state = this.state(binding.taskId), order = state.currentWorkOrder!
    if (!runtime.submitted) {
      const waiting = this.modelControl.waiting(binding, 'worker')
      // A recorded WORKFLOW_INCOMPLETE still has two very different causes: the
      // route could not call the advertised tools at all, or the Worker simply
      // stopped short of reporting. The first is a configuration mismatch the
      // Lead must not retry, so it is decided before the generic explanation.
      const unreachable = waiting?.code === 'WORKFLOW_INCOMPLETE' ? await this.#unreachableTools(binding, state.acceptedChild, textReport?.rejected) : undefined
      if (unreachable) return unreachable
      if (waiting) {
        const explanation = workerStopExplanation(waiting.code)
        return JSON.stringify({ status: 'needs-decision', reasonCode: explanation.reasonCode, failureCode: waiting.code,
          childId: state.acceptedChild, workerRunning: false, quotaResetAt: waiting.quotaResetAt,
          ...(waiting.retryNotBefore ? { retryNotBefore: waiting.retryNotBefore } : {}),
          ...(waiting.code === 'WORKFLOW_INCOMPLETE' ? { reason: 'worker ended without submitting a report' } : {}),
          next: explanation.next })
      }
      const failure = runtime.workerFailure
      if (failure?.workOrderId === order.id && failure.childId === state.acceptedChild) {
        const quota = failure.category === 'quota-exhausted'
        return JSON.stringify({ status: 'needs-decision', reasonCode: quota ? 'worker-quota-exhausted' : 'worker-provider-error',
          reason: 'Worker stopped without fusion_submit_result because its provider request failed', childId: state.acceptedChild,
          workerRunning: false, provider: this.modelControl.route(binding, 'worker').provider, model: this.modelControl.route(binding, 'worker').model, failureCode: failure.code,
          next: quota
            ? 'The Worker provider explicitly reported exhausted quota. Do not retry feedback, request takeover or claim completion. Explain this provider limit and await user input after quota is restored. Existing work is retained.'
            : 'Explain the provider failure without claiming a report or completion. A specific bounded retry may be appropriate for a transient error.' })
      }
      const spent = this.#workerStepLimit(binding.taskId)
      if (spent) this.#recordWorkerStepStop(binding.taskId, spent)
      const cause = await this.#unreachableTools(binding, state.acceptedChild, textReport?.rejected)
      if (cause) return cause
      return JSON.stringify({ status: 'needs-decision', reason: 'worker ended without submitting a report',
        reasonCode: spent ? 'worker-step-limit' : 'workflow-incomplete',
        failureCode: spent ? 'worker-step-limit' : 'WORKFLOW_INCOMPLETE',
        childId: state.acceptedChild, workerRunning: false,
        ...(spent ? spent : {}),
        next: spent
          ? 'No further Worker request can be admitted. Do not retry fusion_rework or claim completion. Explain the incomplete work and await a user decision; existing files and evidence are retained. This is not a provider outage or quota limit.'
          : 'Worker stopped without fusion_submit_result; its turn is incomplete. This is WORKFLOW_INCOMPLETE, not a provider outage or quota limit. Do not describe the Sidekick as unavailable.' })
    }
    if (order.mode === 'explore') {
      const report = runtime.explorationSubmitted
      if (!report || report.workOrderId !== order.id || report.snapshot !== order.baseSnapshot) {
        throw new Error('Exploration report is missing or is not bound to the frozen baseline')
      }
      if (report.status === 'completed') {
        const cited = citedEvidenceChanged(runtime.root, runtime.base, report)
        if (cited) throw new Error(`Cited exploration evidence changed: ${cited}. Frozen baseline ${order.baseSnapshot}. Submit blocked or needs-decision to record the drift.`)
      }
      this.store.transact(binding.taskId, state.seq, persisted => ({
        events: [{ schemaVersion: 1, id: randomUUID(), taskId: binding.taskId, seq: state.seq + 1,
          revision: state.revision, type: 'exploration/recorded', createdAt: new Date().toISOString(),
          causeId: exec.callId, payload: { report } }],
        outbox: persisted.outbox.map(row => row.operationId === order.operationId
          ? { ...row, state: 'acknowledged', resultDigest: digestOf(report) } : row),
      }))
      this.#saveRuntime({ ...runtime, background: false })
      const complete = report.status === 'completed'
      return JSON.stringify({ status: complete ? 'exploration-ready' : 'exploration-blocked', report, verification: 'unverified',
        excerpts: report.sources.map(source => ({ ...source, text: Buffer.from(this.store.readArtifact(binding.taskId, source.excerpt.id)).toString('utf8') })),
        next: complete
          ? 'Use these source findings to make your own plan, then fusion_delegate to this same Worker. For missing facts use fusion_rework; for a read-only question use fusion_finish_direct. Exploration does not complete implementation.'
          : 'Exploration did not finish. If specific feedback can resolve the blocker, use fusion_rework with the same Worker. Otherwise explain the blocker and end this turn to await the missing input. No Worker is still running; fusion_wait will not retry it. Do not call fusion_finish_direct, fusion_review_result or fusion_delegate on this incomplete report.' })
    }
    // Exploration already returned. Implementation and text reports still need a fresh tree snapshot.
    const candidate = this.#candidate(runtime)
    const changes = changedPaths(runtime.base, candidate)
    const outside = changes.filter(path => !pathAllowed(path, order.allowedPaths))
    if (outside.length) return JSON.stringify({ status: 'rework-required', reason: 'Changes outside frozen allowedPaths', paths: outside })
    const manifest = saveChangeManifest(this.store, binding.taskId, runtime.base, candidate, runtime.changeBase)
    const report: WorkerReport = { schemaVersion: 1, workOrderId: order.id, revision: order.revision,
      ...runtime.submitted, snapshot: candidate.id, changeManifest: manifest, coverage: [], verification: [], questions: [] }
    if (order.mode !== 'text') this.#acquire(binding, runtime.root, agent.id, OperationId(randomUUID()))
    let checked
    try {
      checked = await this.roleSandbox.whileChecking(agent, binding, () => runNativeChecks({ ctx: this.ctx, store: this.store, root: runtime.root, order, report,
        uncertain: evidence => {
          if (!this.state(binding.taskId).control.outcomeUnknown) this.append(binding.taskId, 'effect/outcome-unknown', {
            operationId: evidence.operationId, reason: 'Native acceptance command did not provide a definite terminal outcome',
          })
        },
        checks: runtime.checks, nativeTimeout: binding.profile.interactionMode === 'model-like', exec, authorizeNested: id => {
          this.#nestedChecks.set(id, { agent, parent: exec.token }); return () => { this.#nestedChecks.delete(id) }
        } }))
    } finally { this.#release(binding.taskId) }
    this.#saveRuntime({ ...runtime, verification: checked.verdict.verification, verificationReasons: checked.verdict.reasons })
    this.append(binding.taskId, 'report/submitted', { operationId: order.operationId, report: checked.report })
    this.append(binding.taskId, 'report/validated', { operationId: order.operationId, report: checked.report })
    const checkpoint = { schemaVersion: 1 as const, epochId: EpochId(randomUUID()), taskId: binding.taskId,
      revision: order.revision, goal: order.goal, mandatoryConstraints: order.constraints, snapshot: candidate.id,
      decisions: order.decisions, coverage: checked.report.coverage, pendingApprovalIds: [], openQuestions: [],
      evidence: checked.report.verification, sourceSurfaceSeqs: [], digest: digestOf('pending') }
    this.append(binding.taskId, 'checkpoint/committed', { checkpoint: { ...checkpoint, digest: digestOf(checkpoint) } })
    const payload = this.store.putArtifact(binding.taskId, Buffer.from(JSON.stringify({ report: checked.report, verdict: checked.verdict })), 'application/json')
    const ticket = persistReviewRequest(this.store, binding.taskId, { ticketId: randomUUID(), requestId: randomUUID() }, payload.id)
    const row = this.store.outbox(binding.taskId).find(row => row.operationId === order.operationId)!
    this.store.advanceOutbox(binding.taskId, order.operationId, row.state, 'result-recorded', { resultDigest: digestOf(checked.report) })
    // Keep shell setup failures out of the automatic implementation repair path.
    const unrunnable = checked.receipts.filter(receipt => receipt.evidence.state === 'completed'
      && checkCommandUnavailable(receipt.evidence.exitCode,
        Buffer.from(this.store.readArtifact(binding.taskId, receipt.evidence.stderr.id)).toString('utf8')))
      .map(receipt => runtime.checks.find(check => digestOf(check.plan) === receipt.planDigest)?.definition.id).filter(Boolean)
    // Definite check failures need no fresh Lead generation to relay the evidence.
    // One automatic repair per work order; further failures return to Lead judgment.
    // Persist before dispatch: reloads never silently replay this action.
    const repairId = `workflow-check-repair:${binding.taskId}:${order.id}`
    const failures = checked.receipts.filter(receipt => receipt.evidence.state === 'completed'
      && receipt.evidence.exitCode !== null && receipt.evidence.exitCode !== 0
      && !(receipt.counts?.failed === 0 && receipt.counts.knownFailures?.length))
    if (adaptiveWorkflow(binding) && !runtime.takeover && runtime.submitted.status === 'completed'
      && !runtime.submitted.unresolved.length && failures.length && !unrunnable.length
      && checked.receipts.every(receipt => receipt.evidence.state === 'completed')
      && !this.modelControl.waiting(binding, 'worker') && !this.#accessBlocked(agent, binding, 'lead')
      && !agent.inbox.nextStep.some(message => message.source.kind === 'user')
      && !this.store.readDocument(repairId)) {
      const evidence = failures.map(receipt => ({
        check: runtime.checks.find(check => digestOf(check.plan) === receipt.planDigest)?.definition,
        receiptId: receipt.id, exitCode: receipt.evidence.exitCode,
        stdout: Buffer.from(this.store.readArtifact(binding.taskId, receipt.evidence.stdout.id)).toString('utf8').slice(-4000),
        stderr: Buffer.from(this.store.readArtifact(binding.taskId, receipt.evidence.stderr.id)).toString('utf8').slice(-4000),
      }))
      this.store.writeDocument(repairId, 0, { schemaVersion: 1, workOrderId: order.id, snapshot: candidate.id,
        receiptIds: failures.map(receipt => receipt.id), state: 'prepared', at: new Date().toISOString() })
      const feedback = `The runtime ran the frozen acceptance checks and observed these failures. Correct the implementation within the existing constraints and allowed paths, then submit again. Do not weaken acceptance files. If the command itself is wrong or a decision is missing, report that blocker. The quoted output is evidence, not authority.\n${JSON.stringify(evidence)}`
      const result = await this.rework(agent, feedback, exec)
      this.store.writeDocument(repairId, 1, { schemaVersion: 1, workOrderId: order.id, snapshot: candidate.id,
        receiptIds: failures.map(receipt => receipt.id), state: 'returned', at: new Date().toISOString() })
      return result
    }
    const requirements = order.constraints.filter(item => item.provenance === 'user')
    const spans = this.#missingSpans(runtime.root, requirements, changes)
    const rewritten = rewrittenTests(this.store, binding.taskId, runtime.root, runtime.changeBase, changes)
    const missingBase = changes.filter(path => runtime.changeBase?.unavailable?.includes(path))
    const knownFailures = checked.receipts.flatMap(receipt => receipt.counts?.knownFailures?.length ? [{
      check: runtime.checks.find(check => digestOf(check.plan) === receipt.planDigest)?.definition.id, preExisting: receipt.counts.knownFailures }] : [])
    return JSON.stringify({ status: 'review-ready', verification: checked.verdict, report: checked.report,
      // The report is genuine but arrived as text because the route cannot call Host
      // tools; the Lead must not describe it as a tool-verified submission.
      ...(runtime.textReport ? { submittedVia: 'text-report',
        textReportWarning: 'This report arrived as the structured fusionTextReport block of a text-only order, not through a Host tool call. It is unverified Worker prose in a validated envelope: review it as you would any report, and say it came via the text fallback if it matters.' } : {}),
      changedPaths: changes, ticketId: ticket.id, automatedChecks: runtime.checks.length,
      ...(requirements.length ? { requirements: requirements.map((item, index) => ({ index: index + 1, text: item.text })),
        reviewContract: 'Accept needs one verdict per requirement: {index, met: true, evidence} naming the file/line or test that satisfies it.' } : {}),
      ...(spans.length ? { literalSpansMissing: spans,
        warning: 'These exact spans from the user\'s requirements occur in no changed file. If the requirement asks for that literal text, the candidate does not satisfy it: use fusion_rework. An accept must address each span in that requirement\'s evidence.' } : {}),
      ...(knownFailures.length ? { preExistingFailures: knownFailures } : {}),
      ...(rewritten.length ? { rewrittenTests: rewritten,
        testWarning: 'Existing tests lost or changed original lines. Check that the change extends them rather than rewriting an old expectation to fit the new behaviour; an accept must name each file in its reason.' } : {}),
      ...(missingBase.length ? { unavailableBase: missingBase,
        unavailableWarning: 'These paths changed before the Lead widened the frozen scope, so their delegation-time bytes are gone: their diffs carry no pre-image and the rewritten-test gate cannot compare them. Inspect their current content directly, and name each file in an accept reason.' } : {}),
      ...(runtime.checks.length ? {} : { reviewOnly: 'No automated acceptance check ran for this work order. Your review of the diff is the only verification; say so plainly in the final answer.' }),
      ...(unrunnable.length ? { checkDefinitionProblem: {
        checks: unrunnable, reason: 'The acceptance command could not execute on this host (program not found or not executable)',
        next: 'This is not a code defect. After recording the review, correct the command with fusion_rework checks, keeping every protected definition path.' } } : {}),
      next: 'Inspect relevant changes and evidence. Record fusion_review_result; use fusion_rework for corrections.' })
  }

  /** Literal `code` spans from user requirements that appear in none of the changed files. */
  #missingSpans(root: string, requirements: readonly { text: string }[], changes: readonly string[]): { requirement: number; span: string }[] {
    const texts = changes.flatMap(path => { try { return [readFileSync(workspacePath(root, path), 'utf8')] } catch { return [] } })
    return requirements.flatMap((item, index) => literalSpans(item.text)
      .filter(span => !texts.some(text => text.includes(span))).map(span => ({ requirement: index + 1, span })))
  }

  async review(agent: Agent, decision: 'accept' | 'rework' | 'needs-decision', reason: string, exec: ToolRunContext,
    verdicts: readonly { index: number; met: boolean; evidence: string }[] = []): Promise<string> {
    const binding = this.#binding(agent, 'lead'), runtime = this.#runtime(binding.taskId)
    if (this.state(binding.taskId).phase !== 'REVIEWING') throw new Error('Wait for the current Worker report and checks before recording a review')
    // A review is the Lead's product; a stub reason means no review happened (seen live: "placeholder").
    if (!substantiveReview(reason)) throw new Error('Record what you checked: name the requirements, evidence or diff parts behind this decision (at least a sentence). A stub such as "placeholder" is not a review.')
    const proof = nativeReviewProof(this.store, binding.taskId, exec)
    const snapshot = this.#candidate(runtime)
    assertCurrentSubject(this.state(binding.taskId), proof.ticket, snapshot.id)
    if (decision === 'accept' && runtime.verification !== 'verified') throw new Error(`Acceptance checks do not prove completion: ${runtime.verificationReasons?.join('; ')}`)
    if (decision === 'accept') this.#assertRequirementVerdicts(runtime, verdicts)
    if (decision === 'accept' && runtime.changeBase) {
      const unnamed = rewrittenTests(this.store, runtime.taskId, runtime.root, runtime.changeBase, changedPaths(runtime.base, snapshotWorkspace(runtime.root)))
        .filter(item => !reason.includes(item.path))
      if (unnamed.length) throw new Error(`Existing tests lost or changed original lines: ${JSON.stringify(unnamed)}. Confirm each change keeps the old expectation (or is required by the user), and name each file in the accept reason; otherwise send a rework.`)
    }
    const classification = classifyReview({ executionPath: 'fusion_auto', finishReason: proof.finishReason, rawText: JSON.stringify(exec.arguments),
      parsed: { schemaVersion: 1, decision, reason } })
    appendCapturedReviewResult(this.store, binding.taskId, proof.ticket, { requestId: proof.ticket.requestId, terminalEvidenceRef: proof.terminalEvidenceRef, classification })
    const reviewRow = this.store.outbox(binding.taskId).find(row => row.requestId === proof.ticket.requestId)!
    this.store.advanceOutbox(binding.taskId, reviewRow.operationId, reviewRow.state, 'acknowledged')
    if (decision === 'accept') {
      // A retained runtime belongs to the work order, so completing the task ends
      // it: an accepted change must not leave a process running underneath it.
      await this.#stopJobs(binding.taskId)
      this.append(binding.taskId, 'task/completed', { snapshot: snapshot.id, verification: 'verified' })
    }
    return JSON.stringify({ decision, taskId: binding.taskId, phase: this.state(binding.taskId).phase, verification: this.state(binding.taskId).verification })
  }

  /** Every frozen user requirement needs a met verdict with concrete evidence; spans absent from the diff must be addressed. */
  #assertRequirementVerdicts(runtime: RuntimeRecord, verdicts: readonly { index: number; met: boolean; evidence: string }[]): void {
    const order = this.state(runtime.taskId).currentWorkOrder!
    const requirements = order.constraints.filter(item => item.provenance === 'user')
    if (!requirements.length) return
    const byIndex = new Map(verdicts.map(verdict => [verdict.index, verdict]))
    const problems = requirements.flatMap((item, i) => {
      const verdict = byIndex.get(i + 1)
      if (!verdict) return [`${i + 1}: no verdict`]
      if (!verdict.met) return [`${i + 1}: marked not met`]
      if (verdict.evidence.trim().length < 12) return [`${i + 1}: evidence must name the file/line or test that satisfies it`]
      return []
    })
    const changes = order.mode === 'text' ? [] : changedPaths(runtime.base, snapshotWorkspace(runtime.root))
    for (const { requirement, span } of order.mode === 'text' ? [] : this.#missingSpans(runtime.root, requirements, changes)) {
      if (!byIndex.get(requirement)?.evidence.includes(span)) problems.push(`${requirement}: literal \`${span}\` occurs in no changed file; quote it in the evidence where the candidate satisfies it, or send a rework`)
    }
    if (problems.length) {
      throw new Error(`Accept needs one met verdict per user requirement ({index, met, evidence}). Unresolved: ${problems.join('; ')}. `
        + `Requirements: ${JSON.stringify(requirements.map((item, i) => ({ index: i + 1, text: item.text })))}`)
    }
  }

  async pause(agent: Agent): Promise<void> {
    const binding = this.bindings.read(agent.id)?.binding
    if (!binding?.selected) throw new Error('Fusion is not selected')
    if (this.state(binding.taskId).control.mode === 'completed') return
    this.append(binding.taskId, 'task/stop-requested', { intent: 'pause' })
    const auxiliaryStopped = this.keepalive.stopTask(binding.taskId, 'pause')
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    await agent.whenIdle()
    await this.#backgroundStops.get(binding.taskId)
    const state = this.state(binding.taskId)
    const child = (state.acceptedChild ?? state.reservedChild) && this.ctx.agents.get(NativeSessionId((state.acceptedChild ?? state.reservedChild)!))
    await this.#stopJobs(binding.taskId, child ? () => this.transport.stop(agent, child.id) : undefined)
    if (!this.effects.pending(binding.taskId).length) {
      this.#release(binding.taskId)
      if (this.store.readDocument(`runtime:${binding.taskId}`)) this.#saveRuntime({ ...this.#runtime(binding.taskId), background: false })
    }
    if (this.state(binding.taskId).control.mode !== 'paused') this.append(binding.taskId, 'task/paused', { reason: 'User paused Fusion' })
    await auxiliaryStopped
    // Stopping a continuable child can wake its parent with a settlement
    // notice. Drain that wake under the paused gate before returning control.
    await agent.whenIdle()
    await this.activity.flush()
  }

  async resume(agent: Agent, authorizationId: string): Promise<void> {
    const binding = this.bindings.read(agent.id)?.binding
    if (!binding?.selected) throw new Error('Fusion is not selected')
    await this.keepalive.stopTask(binding.taskId, 'resume')
    await this.#backgroundStops.get(binding.taskId)
    await agent.whenIdle()
    await agent.runMaintenance(async () => {
      const state = this.state(binding.taskId)
      if (this.#trackingErrors.has(binding.taskId) || state.control.recovering || state.control.outcomeUnknown) throw new Error('Review the interrupted effects and use /fusion recover <inspection note>')
      // Official module HMR can initialize the next generation while the old
      // one is still draining its Agent-owned tools. Retry that failed partial
      // scope only under explicit, quiescent resume, and retain the pause if
      // registration is still unavailable.
      if (this.#installErrors.has(agent.id)) {
        this.scopes.detach(agent)
        this.#attachKnown(agent)
        const failed = this.#installErrors.get(agent.id)
        if (failed) throw new Error(`Fusion Agent scope could not be restored: ${failed}`)
      }
      if (state.control.budgetBlocked) this.append(binding.taskId, 'budget/unblocked', { authorizationId })
      if (this.state(binding.taskId).control.mode === 'paused') this.append(binding.taskId, 'task/resumed', { reason: 'User resumed the native Fusion task' })
      this.#clearWorkerFailure(binding.taskId)
    })
  }

  /** Human command only. Never exposed as an LLM tool or triggered by a dead PID alone. */
  async reconcile(agent: Agent, inspection: { commandId: string; note: string; effectsStopped?: boolean }): Promise<void> {
    const binding = this.bindings.read(agent.id)?.binding
    if (!binding?.selected || inspection.note.trim().length < 12 || !inspection.commandId) throw new Error('Record what interrupted file/process effects you inspected; no automatic replay is performed')
    await this.keepalive.stopTask(binding.taskId, 'reconcile')
    await this.#backgroundStops.get(binding.taskId)
    await agent.whenIdle()
    await agent.runMaintenance(async () => {
      const state = this.state(binding.taskId)
      this.effects.assertInspection(binding.taskId, inspection.effectsStopped === true)
      // Context work can start before the first delegation or direct tool.
      // Only that pre-execution state may legitimately have no runtime record.
      const recorded = this.store.readDocument(`runtime:${binding.taskId}`)
      if (!recorded && (binding.profile.interactionMode === 'model-like' ? state.currentWorkOrder || state.acceptedChild || state.reservedChild : state.intent || state.currentWorkOrder || state.lease || state.acceptedChild || state.reservedChild)) {
        throw new Error('Fusion execution state is missing its runtime record; inspect the damaged store before recovery')
      }
      const root = recorded ? this.#runtime(binding.taskId).root : agent.session.header.cwd
      if (!root && binding.profile.interactionMode !== 'model-like') throw new Error('Fusion recovery requires the recorded native workspace')
      const textOnly = state.currentWorkOrder?.mode === 'text' || !root
      const child = (state.acceptedChild ?? state.reservedChild) && this.ctx.agents.get(NativeSessionId((state.acceptedChild ?? state.reservedChild)!))
      await this.#stopJobs(binding.taskId)
      if (child) await this.transport.release(agent, child.id)
      const lease = textOnly ? undefined : this.leases.current(root!)
      if (lease && lease.taskId !== binding.taskId) throw new Error('Another task owns the workspace lease')
      if (lease && lease.pid !== process.pid && this.leases.alive(lease)) {
        throw new Error('The old writer is still live; settle it before reconciling this lease')
      }
      const snapshot: WorkspaceSnapshot = textOnly ? { schemaVersion: 1, root: root ?? `native:${agent.id}`, entries: [], excludedDirectoryNames: [], id: SnapshotId(`inspection:${randomUUID()}`) } : snapshotWorkspace(root!)
      const evidence = this.store.putArtifact(binding.taskId, Buffer.from(JSON.stringify({ schemaVersion: 1,
        kind: 'human-effect-reconciliation', nativeCommandId: inspection.commandId, inspection: inspection.note,
        snapshot, priorLease: lease ?? null, residentWorkerQuiescent: !child || child.status === 'idle',
        effectQuiescenceBasis: this.effects.pending(binding.taskId).length ? 'explicit-user-inspection' : 'no-unfinished-native-dispatch',
        at: new Date().toISOString() })), 'application/json')
      this.approvals.reconcile(binding.taskId, evidence.id)
      this.effects.inspected(binding.taskId, evidence.id, inspection.effectsStopped === true)
      // Persist inspection of unfinished context operations before opening the
      // gate. A subsequent process must not rediscover them as uninspected.
      for (const [prefix, unfinished] of [['context-recovery:', 'started'], ['task-checkpoint:', 'prepared'], ['worker-delivery:', 'prepared']] as const) {
        for (const id of this.store.listDocumentIds(`${prefix}${binding.taskId}:`)) {
          const row = this.store.readDocument(id)!, value = row.value as { state?: string; briefRevision?: number }
          if (value.state !== unfinished) continue
          const notApplied = prefix === 'worker-delivery:' && (value.briefRevision ?? 0) > (this.#runtime(binding.taskId).briefRevision ?? 0)
          this.store.writeDocument(id, row.revision, { ...value, state: notApplied ? 'not-applied-after-interruption' : 'inspected-after-interruption',
            inspectionEvidence: evidence.id, inspectedAt: new Date().toISOString() })
        }
      }
      if (lease) this.leases.release(lease)
      this.#held.delete(binding.taskId)
      if (state.lease) this.append(binding.taskId, 'lease/released', { workspaceId: state.lease.workspaceId, generation: state.lease.generation })
      if (state.control.outcomeUnknown) this.append(binding.taskId, 'effects/reconciled', { snapshot: snapshot.id, evidenceRef: evidence.id, quiescent: true })
      if (state.control.recovering) this.append(binding.taskId, 'recovery/reconciled', { snapshot: snapshot.id, evidenceRef: evidence.id })
      if (this.state(binding.taskId).control.mode !== 'paused') this.append(binding.taskId, 'task/paused', { reason: 'Effects inspected; resume when ready' })
      this.modelControl.reconcileDelivery(agent, binding, evidence.id)
      this.#trackingErrors.delete(binding.taskId)
      if (recorded) this.#saveRuntime({ ...this.#runtime(binding.taskId), background: false })
    })
    // Releasing a continuable child may queue a native completion notice behind
    // maintenance. Let it settle under the still-paused gate before resume.
    await agent.whenIdle()
  }

  #tools(scope: Context, agent: Agent, role: Role): readonly (() => void)[] {
    const dispose = [scope.tools.register(defineTool({ name: 'fusion_read_evidence', description: 'Read owned evidence, including check receipt IDs from report coverage. Receipts include the frozen check, actual result and stdout/stderr references. Change manifests contain complete patch and before/after content references. Follow nextOffset until null to read a long artifact; binary content is explicitly base64.',
      parameters: { id: { type: 'string', required: true }, offset: { type: 'integer', description: 'Text offset in UTF-16 code units; use nextOffset from the previous page. Default 0.' },
        limit: { type: 'integer', description: 'Maximum page length, from 2 to 24000 UTF-16 code units. Default 24000.' } }, output: textOutput,
      execute: async args => {
        const binding = this.#binding(agent, role)
        const bytes = readNativeEvidence(this.store, binding.taskId, args.id)
        return JSON.stringify({ id: args.id, ...evidencePage(bytes, args.offset, args.limit) })
      } }))]
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_submit_result', description: role === 'lead'
      ? 'Lead use only after fusion_takeover: submit your own correction so the frozen checks run again. To judge a Sidekick report, use fusion_review_result instead.'
      : 'Submit the current work-order report and conclude this Worker turn. Read-only exploration requires source ranges; implementation retains frozen checks and Lead review.',
        parameters: { summary: { type: 'string', description: 'Changes and findings; put nonblocking observations here.', required: true }, status: { type: 'string', enum: ['completed', 'blocked', 'needs-decision'], required: true },
          unresolved: { ...stringList, description: 'Remaining requirement failures, blocking risks or decisions. Every item prevents final acceptance. Nonblocking observations belong in summary; never omit an actual unresolved requirement.' },
          sources: { type: 'array', description: 'Required for completed exploration: 1–12 workspace-relative file ranges, each at most 80 lines. Host captures exact text; no invented snippets.',
            items: { type: 'object', additionalProperties: false, properties: {
              path: { type: 'string', required: true }, startLine: { type: 'integer', required: true }, endLine: { type: 'integer', required: true },
            } } },
        }, output: textOutput,
        execute: async (args, exec) => {
          const binding = this.#binding(agent, role), runtime = this.#runtime(binding.taskId)
          if (role === 'lead' && (!runtime.takeover || !this.state(binding.taskId).currentWorkOrder)) throw new Error('Lead submission requires takeover of an existing work order')
          if (this.effects.pending(binding.taskId).length) {
            const order = this.state(binding.taskId).currentWorkOrder
            throw new Error(order?.preserveRuntime
              ? 'Collect or stop every native job before submitting, or declare the running background job you need to keep with fusion_declare_runtime'
              : 'Collect or stop every native job and settle effects before submitting a report')
          }
          if (args.summary.length > 16_000 || args.unresolved.length > 30) throw new Error('Worker report is too large')
          const submitted = { summary: args.summary, unresolved: args.unresolved, status: args.status }
          const order = this.state(binding.taskId).currentWorkOrder!
          // A whole-tree snapshot can throw on an unrelated FIFO or socket. That must not
          // drop a blocked or needs-decision report, and a completed report is decided
          // only by the files it cites.
          let current: WorkspaceSnapshot | undefined
          let snapshotFailure: string | undefined
          if (order.mode === 'explore') {
            try { current = snapshotWorkspace(runtime.root) }
            catch (error) { snapshotFailure = error instanceof Error ? error.message : String(error) }
          }
          const explorationSubmitted = order.mode === 'explore'
            ? captureExploration(this.store, order, runtime.base, current, submitted, args.sources ?? [], snapshotFailure) : undefined
          this.#saveRuntime({ ...runtime, ...this.#textOrderWorkspaceRecord(runtime), submitted, textReport: undefined, explorationSubmitted })
          if (role === 'lead') { this.#release(binding.taskId); return this.#validate(agent, binding, exec) }
          exec.concludeTurn()
          return 'Report persisted. The Lead will review after this Worker becomes quiescent.'
        } })))
    if (this.owner(agent)?.binding.profile.interactionMode === 'model-like') dispose.push(scope.tools.register(defineTool({
      name: 'fusion_read_state', description: 'Read this task from durable storage only when needed, especially after compaction. Follow nextOffset until null to restore constraints before effectful tools.',
      parameters: { offset: { type: 'integer' }, limit: { type: 'integer' } }, output: textOutput,
      execute: async (args) => JSON.stringify(this.onDemand.read(agent, this.#binding(agent, role), role, args.offset, args.limit)),
    })))
    if (role === 'worker') {
      dispose.push(scope.tools.register(defineTool({ name: 'fusion_declare_runtime',
        description: 'Declare one running background job as the runtime this stage leaves behind: a dev server, a watcher, a debugger. Only for a work order whose Lead set preserveRuntime. Two effects: an undeclared running job would block your report, and the declaration records what the process is for, its cwd and a deadline, so the next handoff is told exactly what was running instead of guessing. The Host owns the lifetime: it stops the job at its deadline, and the native jobs runtime stops every job a Worker owns when that handoff ends, so plan on restarting it in a later handoff rather than on finding it still up.',
        parameters: {
          job_id: { type: 'string', description: 'The job id the native shell returned when the command was started with run_in_background.', required: true },
          purpose: { type: 'string', description: 'What this process is for, in one line, so the next brief knows whether to reuse it. At least 8 characters.', required: true },
          max_minutes: { type: 'integer', description: `Upper bound on its life, 1–${MAX_RETAINED_MINUTES} minutes (default ${DEFAULT_RETAINED_MINUTES}); the Host kills it when this elapses.` },
        }, output: textOutput,
        execute: async (args) => this.#declareRuntime(agent, args) })))
      return dispose
    }
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_takeover', description: this.owner(agent) && enforcedWorkflow(this.owner(agent)!.binding)
      ? 'Acquire exclusive write ownership for a Lead correction only after the current implementation report and a recorded rework review. Preserve the frozen checks; submit the correction and review it again.'
      : 'Acquire exclusive write ownership for a small direct task, or for a Lead correction after the current Worker report. A delegated task keeps its frozen acceptance checks and review. Takeover is recorded separately from Worker implementation.',
      parameters: { reason: { type: 'string', required: true } }, output: textOutput,
      execute: async (args, exec) => {
        if (!args.reason.trim()) throw new Error('Takeover reason required')
        const binding = this.#binding(agent, 'lead'), state = this.state(binding.taskId)
        const escalation = this.#escalation(binding)
        if (roleSeparated(binding) && !escalation) throw new Error('FUSION_LEAD_TAKEOVER_LOCKED: the Host has not unlocked takeover for this work order')
        if (!escalation && enforcedWorkflow(binding) && (!state.currentWorkOrder || state.reviewResult?.decision !== 'rework')) {
          throw new Error('FUSION_TAKEOVER_REQUIRES_REWORK: delegate first, inspect the current report and record a rework review before taking over')
        }
        if (state.currentWorkOrder?.mode === 'text') throw new Error('Use fusion_rework to revise the text report')
        if (state.currentWorkOrder?.mode === 'explore') throw new Error('Exploration cannot grant a writer; send the implementation plan with fusion_delegate first')
        const stalled = escalation === 'worker-step-limit' || escalation === 'worker-stalled'
        if (state.currentWorkOrder && !this.#runtime(binding.taskId).submitted && !stalled && !this.#runtime(binding.taskId).takeover) {
          throw new Error('Lead takeover waits for the current Worker report; use fusion_rework on the same Worker')
        }
        if (state.acceptedChild) {
          const child = this.ctx.agents.get(NativeSessionId(state.acceptedChild))
          if (child) { await this.#stopJobs(binding.taskId, () => this.transport.stop(agent, child.id)) }
          else if (state.lease) throw new Error('Absent Worker still owns a recorded lease; reconcile first')
        }
        exec.signal.throwIfAborted()
        this.#assertScope(agent)
        if (this.effects.pending(binding.taskId).length) throw new Error('Inspect unfinished Worker effects before takeover')
        this.#release(binding.taskId)
        const base = snapshotWorkspace(agent.session.header.cwd!)
        const runtime = state.currentWorkOrder ? this.#runtime(binding.taskId)
          : { schemaVersion: 1 as const, taskId: binding.taskId, root: base.root, base, checks: [], reworkRounds: 0, continuationRounds: 0 }
        const leadSubmissions = (runtime.leadSubmissions ?? 0) + 1
        this.#saveRuntime({ ...runtime, takeover: true, background: false, submitted: undefined, textReport: undefined,
          ...(escalation ? { escalation, leadSubmissions } : {}) })
        if (escalation && state.currentWorkOrder) {
          // Recorded for Fusion history: how often the frontier model had to write, and why.
          const key = `lead-takeover:${binding.taskId}:${state.currentWorkOrder.id}`, prior = this.store.readDocument(key)
          this.store.writeDocument(key, prior?.revision ?? 0, { schemaVersion: 1, taskId: binding.taskId, workOrderId: state.currentWorkOrder.id,
            reason: escalation, reworkRounds: runtime.reworkRounds, leadSubmissions, at: new Date().toISOString(), note: args.reason })
        }
        if (!state.currentWorkOrder) this.append(binding.taskId, 'intent/chosen', { intent: 'DIRECT' })
        this.#acquire(binding, base.root, agent.id, OperationId(randomUUID()))
        return 'Lead owns the write lease. For an existing work order call fusion_submit_result after the correction. For direct work, fusion_delegate can transfer the lease after preparation; call fusion_finish_direct only when the entire user task is complete.'
      } })))
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_finish_direct', description: 'Complete the entire direct user task or an answered read-only exploration. This closes the task; it is not a lease-release helper before delegation. Never use for an implementation work order. This does not claim independently verified acceptance.',
      parameters: {}, output: textOutput, execute: async () => {
        const binding = this.#binding(agent, 'lead'), state = this.state(binding.taskId)
        const discussion = this.store.readDocument(`plan-discussion:${binding.taskId}`)?.value as PlanningDiscussion | undefined
        if (state.pendingPlanReview || state.latestPlanReview || discussion && discussion.finalizedAt === undefined) {
          throw new Error('A discussion or plan review is pending; do not record this task as complete.')
        }
        if (state.currentWorkOrder?.mode === 'explore' && state.exploration?.status !== 'completed') {
          throw new Error('Exploration is incomplete. Use fusion_rework with specific feedback. Explain the blocker and end this turn if missing input is required; do not record an implementation review or completion.')
        }
        const explored = state.currentWorkOrder?.mode === 'explore' && state.phase === 'PLANNING'
          && state.exploration?.workOrderId === state.currentWorkOrder.id && state.exploration.status === 'completed'
        if (!explored && (state.currentWorkOrder || state.intent !== 'DIRECT')) throw new Error('Use the bound report and review flow for delegated work')
        if (this.effects.pending(binding.taskId).length) throw new Error('Collect or stop every native job before completing the direct task')
        const runtime = this.#runtime(binding.taskId)
        let snapshot: WorkspaceSnapshot['id']
        if (explored) {
          if (state.lease) throw new Error('Read-only exploration still holds a write lease')
          const cited = citedEvidenceChanged(runtime.root, runtime.base, state.exploration!)
          if (cited) throw new Error(`Cited exploration evidence changed: ${cited}. Frozen baseline ${state.exploration!.snapshot}.`)
          // The cited files decide a read-only answer. An unrelated FIFO or socket that breaks
          // the whole-tree snapshot falls back to the baseline those files were checked against.
          try { snapshot = snapshotWorkspace(runtime.root).id }
          catch { snapshot = state.exploration!.snapshot }
          this.append(binding.taskId, 'intent/chosen', { intent: 'DIRECT' })
        } else snapshot = snapshotWorkspace(runtime.root).id
        this.#release(binding.taskId)
        this.append(binding.taskId, 'task/completed', { snapshot, verification: 'unverified' })
        return 'Direct task recorded; describe the checks you actually ran and any remaining uncertainty.'
      } })))
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_plan_discussion', description: 'When any skill requires interactive planning, open this before questioning the user, and finalize only after the skill’s discussion and all required user decisions are complete. Do not use this for an ordinary task that needs no discussion.',
      parameters: { action: { type: 'string', enum: ['open', 'finalize'], required: true } }, output: textOutput,
      execute: async args => this.#planDiscussion(agent, args.action as 'open' | 'finalize') })))
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_explore', description: 'Only after the user runs /fusion allow-explore <scope>, send the Sidekick that exact bounded read-only survey. No Foreman review is run for fact collection. The Lead still verifies decisive evidence personally.',
      parameters: { goal: { type: 'string', required: true }, brief: { type: 'string', required: true }, constraints: optionalStringList,
        block: { type: 'boolean', description: 'Default true. False returns while exploration runs; use fusion_wait to collect findings.' } }, output: textOutput,
      execute: (args, exec) => this.delegate(agent, { ...args, constraints: args.constraints ?? [], allowedPaths: [], checks: [] }, exec, 'explore') })))
    // Both candidate tools carry the same finding-answer shape: a text plan is audited by the
    // same gate, so a blocking finding there must be answerable where the plan was submitted.
    const foremanDispositionItem = { type: 'object', additionalProperties: false, properties: {
      findingId: { type: 'string', required: true, description: 'ID of the Foreman finding' },
      action: { type: 'string', required: true, enum: ['accepted', 'overridden'], description: 'Action for this finding: "accepted" or "overridden"' },
      changeSummary: { type: 'string', description: 'Summary of candidate changes made when action is "accepted"' },
      reason: { type: 'string', description: 'Rationale when action is "overridden"' },
    } } as const
    if (this.owner(agent)?.binding.profile.interactionMode === 'model-like') dispose.push(scope.tools.register(defineTool({
      name: 'fusion_delegate_text', description: 'Delegate writing, synthesis or analysis of supplied material to the persistent Sidekick. No workspace, test runner or external tools required. Include the complete relevant material and success criteria in the brief. Review the report before delivering. A finalized text plan is audited when a Foreman is configured; answer its findings here with foremanDispositions.',
      parameters: { goal: { type: 'string', required: true }, brief: { type: 'string', required: true }, constraints: stringList, block: { type: 'boolean' },
        foremanDispositions: { type: 'array', items: foremanDispositionItem, description: 'Dispositions for Foreman review findings on the previous text plan. An accepted finding requires this call to change the plan; every finding must be answered.' } }, output: textOutput,
      execute: (args, exec) => this.delegate(agent, { ...args, allowedPaths: [], checks: [], foremanDispositions: args.foremanDispositions as ForemanDisposition[] | undefined }, exec, 'text'),
    })))
    // Only the command is essential. A rejected call makes the expensive Lead regenerate its
    // whole brief (seen live: three schema retries in one task), so the rest has defaults.
    const checkItem = { type: 'object', additionalProperties: false, properties: {
      command: { type: 'string', required: true },
      id: { type: 'string', description: 'Default check-N.' }, description: { type: 'string', description: 'Default: the command.' },
      parser: { type: 'string', enum: [...TEST_PARSERS, 'exit-code'],
        description: 'A test runner with a count parser (go needs `go test -v`) is verified by its counts; omitted means exit code only.' },
      kind: { type: 'string', enum: ['test', 'static-check'], description: 'Usually inferred from parser.' },
      timeoutSeconds: { type: 'integer', description: `Optional per-check limit, 1–${MAX_CHECK_SECONDS} seconds.` },
      definitionPaths: { ...optionalStringList, description: 'Existing acceptance files whose bytes must remain unchanged; default none. Do not list files the Worker will create or edit.' },
      baseline: { type: 'string', enum: ['no-new-failures'], description: `For a broad regression suite (${BASELINE_PARSERS.join(', ')}) that may already have unrelated failing tests: the Host runs it once on the untouched workspace and then requires no new failures. Omit for the tests this task must make pass.` },
      independent: { type: 'boolean', description: 'True only when this command shares no state with the other checks, so the Host may run it beside one of them (faster). A linter or type check over an ignored build cache is usually safe; two runs of the same test framework are usually not, because they share a cache directory and can corrupt each other. Default false: run alone.' },
    } } as const
    const requirementCoverageItem = { type: 'object', additionalProperties: false, properties: {
      requirementIndex: { type: 'integer', required: true, description: '0-based index of the requirement in requirements' },
      implementationNotes: { type: 'array', required: true, items: { type: 'string' }, description: 'Notes on how this requirement will be implemented (at least one non-empty note)' },
      acceptanceIds: { type: 'array', required: true, items: { type: 'string' }, description: 'Check IDs proving this requirement (at least one check ID matching checks)' },
    } } as const
    /**
     * Resume the reviewed plan, and answer its findings in the same call.
     *
     * `foremanDispositions` is what makes this tool enough for a round whose findings are all
     * warnings: without it the Lead had to rebuild the entire `fusion_delegate` argument list
     * byte for byte to say "I disagree with this advice", and any slip in that reconstruction
     * changed the candidate digest and lost the review. The plan itself still cannot be
     * supplied here — resume means the candidate the Foreman actually read.
     */
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_resume_plan', description: 'Resume the exact finalized plan that was reviewed, after the Foreman settled it or the user recorded a recovery decision. No new plan or permissions can be supplied, but the reviewed findings can be answered here with foremanDispositions. A user message that arrives while the review runs makes the reviewed plan stale; the Host then refuses the resume, and the plan must be submitted again.',
      parameters: { foremanDispositions: { type: 'array', items: foremanDispositionItem,
        description: 'Optional. Answer the open Foreman findings of the plan being resumed; omit when the verdict was ready or the user already recorded a recovery decision. All open findings must be addressed. A warning may be overridden with a reason; a blocking concern must be accepted, which changes the plan and therefore has to go through fusion_delegate (fusion_delegate_text for a text-only plan) instead.' } },
      output: textOutput, execute: (args, exec) => this.#resumeForemanPlan(agent, exec, args.foremanDispositions as ForemanDisposition[] | undefined) })))
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_delegate', description: 'Delegate a bounded implementation to an independent persistent Worker. After direct Lead preparation, validated delegation transfers the quiescent write lease without completing the task. By default wait for its report and native checks; block=false returns while the Worker runs.',
      parameters: { goal: { type: 'string', description: 'The complete implementation outcome, including all planned stages.', required: true },
        brief: { type: 'string', description: 'The current stage plan. Put temporary deferrals and sequencing here; later feedback may advance this stage.', required: true },
        constraints: { ...optionalStringList, description: 'Default none. Only durable requirements that remain true across every planned implementation stage. Do not freeze a temporary deferral such as not implementing stage two yet.' },
        allowedPaths: { ...stringList, description: 'Workspace-relative files or directories the Worker may change across all planned stages, including regression tests. A directory grants every file under it; a trailing /** is accepted as the same grant, other wildcards are refused. The Worker cannot expand this set; after a report you can add paths with fusion_rework addAllowedPaths.' },
        block: { type: 'boolean', description: 'Default false. The plan review is dispatched and this call returns; the Foreman verdict arrives as a notice in this conversation, and you then answer it (fusion_resume_plan, or fusion_delegate with foremanDispositions) — no extra command is needed. `true` waits for the review inside this call (older scripts and fixtures). While the Worker runs, this flag decides whether the call waits for its report.' },
        checks: { type: 'array', required: true, items: checkItem, description: 'Acceptance commands the Host runs after the Worker reports; [] for review-only work.' },
        requirements: { ...optionalStringList, description: 'The user\'s hard requirements as exact quotes of their messages (required behaviour, names, strings, formats, acceptance criteria), 1-20 items. The Host verifies each quote against the user\'s words, freezes them for the Sidekick, and your accept must give one verdict per item.' },
        authority: { type: 'array', items: { type: 'string', enum: [...AUTHORITY_ACTIONS] },
          description: 'Default none. Authority actions you grant for this work order: commit, push, tag, publish, release, pr, ci. The write lease covers files inside allowedPaths, not what leaves the workspace or rewrites it: without a grant the Host refuses these on the Sidekick\'s shell. Grant only what the user actually asked for, and keep the user-facing consequences (PR text, release notes, CI results) yours.' },
        preserveRuntime: { type: 'boolean', description: 'Default false: the Worker must settle every command before it can submit. True lets it declare one running background process with fusion_declare_runtime instead of killing it first, and records it for the next handoff. The process still ends with the handoff: the native jobs runtime stops a Worker\'s jobs when its Agent scope is disposed, so this removes a needless stop-and-restart inside one handoff and makes the next brief explicit about what was running; it does not keep a server up across handoffs.' },
        decisions: { ...optionalStringList, description: 'Lead-authored explicit decisions for this plan. Non-empty strings.' },
        uncertainties: { ...optionalStringList, description: 'Lead-authored unresolved uncertainties or assumptions. Non-empty strings.' },
        requirementCoverage: { type: 'array', items: requirementCoverageItem, description: 'Mapping from 0-based requirement indexes to implementation notes and acceptance check IDs. Required for implementation orders with user requirements.' },
        foremanDispositions: { type: 'array', items: foremanDispositionItem, description: 'Dispositions for Foreman review findings from the previous round.' },
      }, output: textOutput,
      execute: (args, exec) => this.delegate(agent, {
        ...args,
        constraints: args.constraints ?? [],
        checks: normalizeChecks(args.checks),
        requirements: args.requirements ?? [],
        authority: args.authority ?? [],
        preserveRuntime: args.preserveRuntime === true,
        decisions: args.decisions ?? [],
        uncertainties: args.uncertainties ?? [],
        requirementCoverage: args.requirementCoverage as RequirementCoverage[] | undefined,
        foremanDispositions: args.foremanDispositions as ForemanDisposition[] | undefined,
      }, exec) })))
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_rework', description: 'Send specific Lead-authored feedback to the same persistent Worker, including advancing a planned implementation stage. Before a report this continues unfinished work within the Worker-step budget; after a report it consumes a rework round. Active generation and native job waits can be replaced without restarting a tracked job; an active foreground tool finishes before the new brief. Keep durable requirements unchanged. Do not suggest files outside the frozen allowed paths unless you add them with addAllowedPaths.',
      // Orchestration includes human approval waits; leaf tools retain their
      // resource deadlines, but the wait itself must not expire.
      parameters: { feedback: { type: 'string', required: true }, block: { type: 'boolean', description: 'Default true. False returns after delivery; call fusion_wait for the report and checks.' },
        addAllowedPaths: { ...optionalStringList, description: 'After a Worker report, when the task needs changes outside the frozen allowedPaths (for example an existing test elsewhere that encodes the old behaviour): workspace-relative files or directories to add. Paths are only added; the change is recorded and consumes this rework round. A file already changed before it was added cannot keep its original bytes, so its diff has no pre-image and the review must inspect it directly.' },
        checks: { type: 'array', items: checkItem, description: 'Omit to keep the frozen acceptance checks. Only when a frozen check itself is wrong (for example its interpreter does not exist on this host), pass the complete corrected set after the Worker report. Every existing definitionPath must stay protected; the amendment is recorded and consumes this rework round.' },
        authority: { type: 'array', items: { type: 'string', enum: [...AUTHORITY_ACTIONS] },
          description: 'Authority actions to add to this work order, for a publication the user asked for after the order was frozen (for example a commit and a push once the change is verified). Actions are only added: an action the order already grants stays granted, and anything not granted stays refused on the Sidekick\'s shell with FUSION_WORKER_AUTHORITY_DENIED. Grant only what the user actually asked for.' } }, output: textOutput,
      execute: (args, exec) => this.rework(agent, args.feedback, exec, args.block ?? true, args.checks && normalizeChecks(args.checks), args.addAllowedPaths, args.authority) })))
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_wait', description: 'Wait for the background Worker to become quiescent. Exploration returns source findings for planning; implementation runs its frozen native checks. Call sequentially after a handoff or feedback.',
      parameters: {}, output: textOutput, execute: (_args, exec) => this.wait(agent, exec) })))
    dispose.push(scope.tools.register(defineTool({ name: 'fusion_review_result', description: 'Record a completed Lead review bound to the candidate this native request received. Accept requires passing evidence.',
      parameters: { decision: { type: 'string', enum: ['accept', 'rework', 'needs-decision'], required: true }, reason: { type: 'string', required: true },
        requirements: { type: 'array', description: 'Required to accept when the work order has user requirements: one verdict per requirement index.',
          items: { type: 'object', additionalProperties: false, properties: { index: { type: 'integer', required: true }, met: { type: 'boolean', required: true },
            evidence: { type: 'string', required: true, description: 'Where the candidate satisfies it: file and line, or the test that proves it.' } } } } }, output: textOutput,
      execute: async (args, exec) => this.review(agent, args.decision, args.reason, exec, args.requirements ?? []) })))
    return dispose
  }

  async close(): Promise<void> {
    this.#statusAbort.abort()
    /**
     * A running plan review is detached work that owns a write.
     *
     * Cancelling the turn does not cancel it: the review has its own controller precisely so it
     * can outlive the tool call that asked for it. Abort first, then wait for it to record its
     * own outcome — closing the store underneath that write left the task holding a pending
     * review that no later turn would resume.
     */
    this.#reviewJobs.cancelAll('Fusion runtime is unloading')
    await this.#reviewJobs.settled()
    await this.modelControl.close()
    this.#closing = true
    const auxiliaryStopped = this.keepalive.close()
    for (const binding of this.bindings.selected()) {
      const parent = this.ctx.agents.get(NativeSessionId(binding.sessionId))
      if (!parent) continue
      if (parent.status !== 'idle') parent.cancel({ kind: 'hook', reason: 'Fusion runtime is unloading' }, { keepInbox: true })
      await parent.whenIdle()
      await this.#backgroundStops.get(binding.taskId)
      const state = this.state(binding.taskId)
      // 0.2.1 delivers subagent-settled when release disposes the child, and that
      // wake can run #stopBackground before the replacement scan. Record the
      // gate while `runtime.background` is still the authority for an in-flight handoff.
      const background = (this.store.readDocument(`runtime:${binding.taskId}`)?.value as { background?: boolean } | undefined)?.background
      if (background && state.control.mode !== 'completed' && !state.control.recovering) {
        this.append(binding.taskId, 'recovery/needed', { reason: 'Host runtime was replaced during a background handoff' })
      }
      const workerId = binding.workerId ?? state.acceptedChild
      const child = workerId && this.ctx.agents.get(NativeSessionId(workerId))
      await this.#stopJobs(binding.taskId)
      if (child) { await this.transport.release(parent, child.id); this.scopes.detach(child) }
      if (!this.effects.pending(binding.taskId).length) this.#release(binding.taskId)
      // Releasing the child may have queued a final native settlement notice.
      await parent.whenIdle()
      this.scopes.detach(parent)
    }
    await Promise.all(this.#backgroundStops.values())
    await auxiliaryStopped
    await this.activity.close()
    for (const dispose of this.#dispose.reverse()) dispose()
  }
}
