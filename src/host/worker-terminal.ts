import { routeTransportName } from './route-transport.js'

/** What fusion_wait should do once the resident Worker handle is already gone. */
export function absentWorkerOutcome(input: { pendingEffects: number; outcomeUnknown: boolean; submitted: boolean }):
  { kind: 'recovery'; reason: string } | { kind: 'collect-report' } | { kind: 'incomplete' } {
  if (input.pendingEffects > 0 || input.outcomeUnknown) {
    return { kind: 'recovery', reason: 'Worker is absent with unfinished native effects; reconcile its persisted session' }
  }
  return input.submitted ? { kind: 'collect-report' } : { kind: 'incomplete' }
}

/** Settlement notice text. It must match whether a report was persisted, and must not send the Lead back to a disposed Worker. */
export function workerSettlementGuidance(submitted: boolean, failureCode?: string): string {
  if (!submitted && failureCode) {
    return `Worker ended without a structured report. Check fusion_wait once if not collected. ${workerStopExplanation(failureCode).next}`
  }
  if (submitted) {
    return 'The Worker has ended and a structured report is already persisted; this notice is not task acceptance. Read the persisted state and review the report with fusion_review_result or fusion_read_state. If the current phase is WORKER_RUNNING, call fusion_wait once to collect the persisted report and run checks. Otherwise do not call fusion_wait again. Explain what is unfinished and await a user decision when the report is incomplete or blocked.'
  }
  return 'The Worker has ended without a structured report. This notice is not task acceptance. If not yet collected, call fusion_wait once for the recorded cause; only classify as "worker ended without submitting a report" (WORKFLOW_INCOMPLETE) when no more specific failure exists. Do not keep waiting.'
}

/**
 * Provider-declared transient failure classes (the dsh-llm retryable set): the
 * Worker's own request retries were already exhausted before this wait latched,
 * so a bounded Lead re-dispatch is the same recovery a user Continue performs.
 * Quota/credential and configuration stops are deliberately absent.
 */
export const TRANSIENT_WORKER_WAIT_CODES = ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'] as const

/** Whether a recorded Worker wait is a transient upstream failure the Lead may retry. */
export function transientWorkerWait(code: string): boolean {
  return (TRANSIENT_WORKER_WAIT_CODES as readonly string[]).includes(code)
}

/**
 * How to describe a Worker model-control wait to the Lead.
 * WORKFLOW_INCOMPLETE and NO_PROGRESS are missing work, not an unavailable provider.
 */
export function workerStopExplanation(code: string): { reasonCode: string; next: string } {
  if (code === 'UNKNOWN') return {
    reasonCode: 'worker-turn-error',
    next: 'The turn ended for an unknown reason. Inspect the recorded failure and reconcile workspace changes before retrying. Do not infer a provider outage or quota limit.',
  }
  if (code === 'WORKFLOW_INCOMPLETE') return {
    reasonCode: 'workflow-incomplete',
    next: 'The required report or workflow transition is missing. This is not a provider outage or quota limit. Do not tell the user the Sidekick or its model is unavailable. Explain the unfinished report and await a user decision.',
  }
  if (code === 'NO_PROGRESS') return {
    reasonCode: 'workflow-incomplete',
    next: 'Repeated unchanged results made no progress. This is not a provider outage or quota limit. Change the approach; do not describe the Sidekick as unavailable.',
  }
  if (transientWorkerWait(code)) return {
    reasonCode: 'worker-transient-error',
    next: 'A transient Worker request failed. Respect retry timing. Reconcile files, jobs and remote effects first. If safe, resume only remaining work once via fusion_rework on the same Worker. Never replay uncertain effects. If it fails again, explain progress and ask the user to continue in chat.',
  }
  return {
    reasonCode: 'worker-unavailable',
    next: 'Explain which role is unavailable. Use local Fusion controls to continue or replace its model; do not retry delegation or take over automatically.',
  }
}

/**
 * Why a quiescent Worker produced no report.
 *
 * A Worker that was offered a tool table but never dispatched one tool call of it
 * did not "run out of steps" or lose work: its route could not call those tools at
 * all. Adapters that drive their own execution loop (for example an external CLI
 * agent) only surface tool calls when the request also carries their own transport
 * tool, so `fusion_submit_result` stays unreachable even though this plugin did
 * advertise it. That is a configuration mismatch the Lead must report accurately
 * instead of retrying or blaming the model.
 *
 * Both counts are read from the Worker's own session log, so a text assignment —
 * offered the Worker Fusion tools and nothing else — is judged the same way. An
 * unreadable log yields no evidence and therefore keeps the generic verdict.
 */
export function workerNoReportCause(input: { requestedTools: number; dispatchedToolCalls: number }): 'unreachable-tools' | 'no-report' {
  return input.requestedTools > 0 && input.dispatchedToolCalls === 0 ? 'unreachable-tools' : 'no-report'
}

/**
 * Whether the recorded unreachable route still speaks for the current order.
 *
 * The verdict is per work order: a new order must be judged on its own dispatch,
 * so a replacement route is never refused on a predecessor's evidence. The task
 * is only wedged while the same order that failed still owns the handoff.
 */
export function workerUnreachableFor(order: { id?: string } | undefined,
  record: { workOrderId?: string } | undefined): boolean {
  return Boolean(order?.id && record && record.workOrderId === order.id)
}

/**
 * The one wording for a route that cannot reach Host tools, shared by every entry
 * point that can rediscover the verdict, so a later `fusion_wait` says the same
 * thing as the delegation that first failed.
 *
 * The remedy depends on the route: only a bridge route Fusion actually wires (the
 * antigravity/agy one) has transport and `mcpBridge`/`permissionMode` settings to
 * check. Any other route (session-6113b527 ran `devin` through `dsh-tauri-acp`,
 * whose `session/new` carries no MCP servers) cannot be configured into reaching
 * Host tools from inside Fusion, so naming agy's settings there is a false lead.
 *
 * `workerText` is the Worker's own bounded message from the captured request. It is
 * unverified prose, not a report, but withholding it made the Lead tell the user the
 * Sidekick never replied when it had answered the question correctly.
 */
export const WORKER_QUOTE_MAX = 2_000
export const TEXT_REPORT_REFUSED_MAX = 300

export function workerUnreachableReply(childId: string | undefined,
  route: { provider: string; model: string; mode?: string; workerText?: string; workerTextTruncated?: boolean
    textReportRejected?: string }): string {
  const bridge = routeTransportName(route.provider) !== undefined
  const quoted = boundedWorkerText(route.workerText, route.workerTextTruncated)
  const textOnly = route.mode === 'text'
    ? ' This was a text-only work order: a strictly bound `fusionTextReport` JSON block was the accepted fallback, and the Worker did not deliver a valid one. A workspace or exploration order cannot be completed this way; it needs real Host tool calls.'
    : ''
  // Only the bridge route Fusion actually wires has these knobs. Every other route
  // must be told the truth: forwarding Host tools is the adapter's job, and no Fusion
  // setting can add a bridge that the adapter does not implement.
  const remedy = bridge
    ? ' Fusion adds that transport (agy_tool for the antigravity/agy route) to the Worker ceiling automatically, so first check the route itself: mcpBridge on, permissionMode skip, and the bridge tool allowlist permitting fusion_submit_result.'
    : ' No Fusion setting can fix that here: the adapter must itself forward this Host\'s tools to the agent (an ACP adapter may open its session without any MCP server, which is one example of the missing bridge, but that depends on the adapter and not on Fusion). For workspace or exploration work, replace the Worker route with a direct-call model route in the Fusion panel in the left sidebar.'
  const seeQuote = quoted === undefined
    ? ''
    : ' The Worker did answer in prose (quoted above, unverified): report what it said as the Sidekick\'s own unverified statement, and do not say it never replied.'
  const refused = route.textReportRejected === undefined
    ? ''
    : ' A structured text block was refused: ' + route.textReportRejected.slice(0, TEXT_REPORT_REFUSED_MAX) + '.'
  return JSON.stringify({
    status: 'needs-decision',
    reason: 'worker dispatched no tool call, so it could not reach fusion_submit_result',
    reasonCode: 'worker-tools-unreachable', failureCode: 'WORKER_TOOLS_UNREACHABLE',
    childId, workerRunning: false, provider: route.provider, model: route.model,
    ...(quoted === undefined ? {} : { workerSaid: quoted }),
    ...(route.textReportRejected === undefined ? {}
      : { textReportRefused: route.textReportRejected.slice(0, TEXT_REPORT_REFUSED_MAX),
        textReportHint: 'The block named a different work order, revision or brief, or failed the schema: copy the ids from the current frozen order and the current brief, and send exactly one complete block.' }),
    next: 'This is a route/adapter mismatch, not a provider outage, quota limit or a model capability.'
      + ' The Worker route ran its own agent loop and never called a Host tool, so the Fusion tools this Host advertised were unreachable.'
      + remedy + textOnly + refused + seeQuote
      + ' Do not retry fusion_rework, do not take over and do not claim completion. Tell the user which Worker route failed and why.',
  })
}

/**
 * At most `WORKER_QUOTE_MAX` characters of the Worker's own words, with an honest
 * truncation marker. `truncated` is supplied when the caller already cut the text for
 * storage, so the ledger and the reply agree instead of re-deriving a shorter value.
 */
export function boundedWorkerText(text: string | undefined, truncated?: boolean):
  { text: string; truncated: boolean; note: string } | undefined {
  if (text === undefined) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  return { text: trimmed.slice(0, WORKER_QUOTE_MAX), truncated: truncated ?? trimmed.length > WORKER_QUOTE_MAX,
    note: 'Quoted verbatim from the Worker\'s captured message: unverified prose, not a submitted report.' }
}

/** Continue/switch is refused before the route is written. Say so when a switch was requested. */
export function unsettledContinuationError(switching: boolean): { zh: string; en: string } {
  return switching
    ? { zh: '中断的操作尚未确认结束，本次尚未切换模型。请先使用 /fusion recover <检查记录> 核对，再更换并继续。',
      en: 'Interrupted operations are not confirmed finished, so this switch was not applied. Use /fusion recover <inspection note> first, then switch and continue.' }
    : { zh: '中断的操作尚未确认结束，请先使用 /fusion recover 核对',
      en: 'Interrupted operations are not confirmed finished; use /fusion recover first' }
}
