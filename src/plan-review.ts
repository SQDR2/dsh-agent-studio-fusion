import type {
  ArtifactId,
  AuthorityAction,
  Constraint,
  Digest,
  ForemanAssessment,
  ForemanCitation,
  ForemanDisposition,
  ForemanFinding,
  PlanReviewCandidate,
  PlanReviewCheckDefinition,
  PlanReviewRecord,
  RequirementCoverage,
  ResourcePolicy,
  SnapshotId,
  WorkOrder,
} from './contracts.js'
import { digestOf } from './digest.js'

export interface PlanReviewLintIssue {
  readonly field: string
  readonly message: string
}

export interface SemanticCandidateProjection {
  schemaVersion: 1
  brief: string
  mode: WorkOrder['mode']
  goal: string
  constraints: readonly { text: string; provenance: Constraint['provenance']; mandatory: boolean }[]
  allowedPaths: readonly string[]
  forbiddenActions: readonly string[]
  authority?: readonly AuthorityAction[]
  preserveRuntime?: true
  decisions: readonly { text: string }[]
  uncertainties: readonly string[]
  policy: ResourcePolicy
  requirementCoverage: readonly RequirementCoverage[]
  baseSnapshot: SnapshotId
  evidence: readonly { id: ArtifactId; digest: Digest }[]
  checkDefinitions: readonly PlanReviewCheckDefinition[]
  /** The user's own words, when the candidate carries them; part of the semantic digest. */
  userMessages?: readonly string[]
  /** Collected exploration evidence, when the candidate carries it; part of the digest. */
  evidenceSummary?: string
}

/**
 * Computes semantic candidate projection, stripping ephemeral random IDs
 * (order.id, order.operationId, order.taskId, acceptance[].planId/planDigest,
 * constraint ids, SourceRefs) while preserving the full semantic specification.
 */
export function semanticCandidateProjection(candidate: PlanReviewCandidate): SemanticCandidateProjection {
  const { order, brief, requirementCoverage, checkDefinitions } = candidate
  return {
    schemaVersion: 1,
    brief,
    mode: order.mode,
    goal: order.goal,
    constraints: (order.constraints ?? []).map(c => ({
      text: c.text,
      provenance: c.provenance,
      mandatory: c.mandatory,
    })),
    allowedPaths: order.allowedPaths ?? [],
    forbiddenActions: order.forbiddenActions ?? [],
    ...(order.authority && order.authority.length > 0 ? { authority: order.authority } : {}),
    ...(order.preserveRuntime ? { preserveRuntime: true as const } : {}),
    decisions: (order.decisions ?? []).map(d => ({ text: d.text })),
    uncertainties: order.uncertainties ?? [],
    policy: order.policy,
    requirementCoverage: requirementCoverage ?? [],
    baseSnapshot: order.baseSnapshot,
    evidence: (order.evidence ?? []).map(e => ({ id: e.id, digest: e.digest })),
    ...(candidate.userMessages !== undefined ? { userMessages: [...candidate.userMessages] } : {}),
    ...(candidate.evidenceSummary !== undefined ? { evidenceSummary: candidate.evidenceSummary } : {}),
    checkDefinitions: (checkDefinitions ?? []).map(def => ({
      id: def.id,
      description: def.description,
      command: def.command,
      kind: def.kind,
      parser: def.parser,
      definitionPaths: def.definitionPaths ?? [],
      ...(def.timeoutSeconds !== undefined ? { timeoutSeconds: def.timeoutSeconds } : {}),
      ...(def.baseline !== undefined ? { baseline: def.baseline } : {}),
      ...(def.independent !== undefined ? { independent: def.independent } : {}),
      ...(def.allowedFailures !== undefined ? { allowedFailures: def.allowedFailures } : {}),
    })),
  }
}

/**
 * Compute stable candidate digest by hashing its semantic projection.
 */
export function candidateDigest(candidate: PlanReviewCandidate): Digest {
  return digestOf(semanticCandidateProjection(candidate))
}

/**
 * Fields of the semantic projection that only bind a candidate to a workspace snapshot.
 *
 * They are in the digest because a plan is audited against the code it will be implemented on,
 * and the digest is what an approval is tied to. They are *not* part of the plan: when the only
 * difference between a frozen candidate and a rebuilt one is one of these, the Lead's words,
 * brief, constraints, paths and checks are the same plan, and the code merely moved on.
 */
const WORKSPACE_BOUND_PROJECTION_KEYS: ReadonlySet<string> = new Set(['baseSnapshot', 'evidence'])

/**
 * Which parts of the *plan* differ between a frozen candidate and the one rebuilt for it.
 *
 * `fusion_resume_plan` used to compare both digests and refuse on any difference, which is right
 * for dispatch — an approval must be bound to the snapshot it was given for — but wrong for a
 * retry: the candidate is rebuilt from the workspace, so any unrelated commit, build output or
 * plugin upgrade in the same checkout made a failed review unrecoverable, and the Lead had to
 * re-plan from scratch. Comparing the projection without its workspace-bound fields separates
 * the two cases: an empty result means "same plan, different code", which is re-reviewed against
 * the code in hand instead of dead-ending.
 */
export function planDrift(frozen: PlanReviewCandidate, rebuilt: PlanReviewCandidate): readonly string[] {
  const before = semanticCandidateProjection(frozen) as unknown as Record<string, unknown>
  const after = semanticCandidateProjection(rebuilt) as unknown as Record<string, unknown>
  const names = new Set([...Object.keys(before), ...Object.keys(after)])
  const drift: string[] = []
  for (const name of [...names].sort()) {
    if (WORKSPACE_BOUND_PROJECTION_KEYS.has(name)) continue
    if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) drift.push(name)
  }
  return drift
}

/**
 * Collect all findings across all 7 sections of ForemanAssessment.
 */
export function collectForemanFindings(assessment: ForemanAssessment): readonly ForemanFinding[] {
  return [
    ...(assessment.acceptanceAudit?.uncoveredRequirements ?? []),
    ...(assessment.acceptanceAudit?.weakOracles ?? []),
    ...(assessment.acceptanceAudit?.falseGreenScenarios ?? []),
    ...(assessment.decisionChallenges?.unsupportedDecisions ?? []),
    ...(assessment.decisionChallenges?.counterexamples ?? []),
    ...(assessment.decisionChallenges?.unresolvedCriticalAssumptions ?? []),
    ...(assessment.materialAmbiguities ?? []),
  ]
}

/**
 * One finding as the Lead has to read it in order to answer it.
 *
 * `foremanDispositions` is keyed by `id`, so a verdict notice that repeats only a count
 * leaves the Lead with nothing it can name — it would have to guess an identifier the
 * Host then rejects, or answer a finding it never saw.
 */
export interface ForemanFindingSummary {
  readonly id: string
  readonly category: ForemanFinding['category']
  readonly severity: ForemanFinding['severity']
  readonly message: string
  readonly suggestedCorrection: string
  readonly evidence: readonly { path: string; startLine: number; endLine: number }[]
}

/** The parts of a finding a Lead needs, without the citation digests it cannot act on. */
export function summarizeForemanFinding(finding: ForemanFinding): ForemanFindingSummary {
  return {
    id: finding.id,
    category: finding.category,
    severity: finding.severity,
    message: finding.message,
    suggestedCorrection: finding.suggestedCorrection ?? '',
    evidence: (finding.evidence ?? []).map(citation => ({ path: citation.path,
      startLine: citation.startLine, endLine: citation.endLine })),
  }
}

/**
 * A `concerns` verdict's findings as plain lines, most material first as the Foreman
 * ordered them.
 *
 * The Foreman is told to report at most eight findings, so this is also the ceiling the
 * Lead should expect; the limit only guards a hand-written candidate or an older record.
 */
export function formatForemanFindings(findings: readonly ForemanFinding[], limit = 8): string[] {
  return findings.slice(0, limit).map(finding => {
    const summary = summarizeForemanFinding(finding)
    const where = summary.evidence.length
      ? ` @ ${summary.evidence.map(item => `${item.path}:${item.startLine}-${item.endLine}`).join(', ')}`
      : ''
    return `- [${summary.id}] ${summary.severity} · ${summary.category}${where}: ${summary.message}`
      + (summary.suggestedCorrection ? `\n  fix: ${summary.suggestedCorrection}` : '')
  })
}

/**
 * Host lint performs deterministic structural validation on a candidate
 * before any model review or Worker dispatch.
 */
export const VALID_CHECK_PARSERS = [
  'unittest',
  'pytest',
  'vitest',
  'jest',
  'mocha',
  'tap',
  'go',
  'cargo',
  'exit-code',
] as const

export const VALID_TEST_PARSERS = [
  'unittest',
  'pytest',
  'vitest',
  'jest',
  'mocha',
  'tap',
  'go',
  'cargo',
] as const

export function lintPlanReviewCandidate(candidate: PlanReviewCandidate): readonly PlanReviewLintIssue[] {
  const issues: PlanReviewLintIssue[] = []

  if (!candidate || typeof candidate !== 'object') {
    return [{ field: 'candidate', message: 'Candidate must be an object' }]
  }

  const validCandidateKeys = new Set(['schemaVersion', 'order', 'brief', 'requirementCoverage', 'checkDefinitions',
    'userMessages', 'evidenceSummary', 'assessmentSchema'])
  for (const key of Object.keys(candidate)) {
    if (!validCandidateKeys.has(key)) {
      issues.push({ field: key, message: `Unknown property "${key}" in plan review candidate` })
    }
  }

  if (candidate.schemaVersion !== 1) {
    issues.push({ field: 'schemaVersion', message: 'schemaVersion must be 1' })
  }

  if (typeof candidate.brief !== 'string') {
    issues.push({ field: 'brief', message: 'Brief must be a string' })
  }

  if (candidate.userMessages !== undefined) {
    if (!Array.isArray(candidate.userMessages)) {
      issues.push({ field: 'userMessages', message: 'userMessages must be an array of strings' })
    } else {
      for (let i = 0; i < candidate.userMessages.length; i++) {
        const text = candidate.userMessages[i]
        if (typeof text !== 'string' || !text.trim()) {
          issues.push({ field: `userMessages[${i}]`, message: 'Each user message must be a non-empty string' })
        }
      }
    }
  }

  if (candidate.evidenceSummary !== undefined && typeof candidate.evidenceSummary !== 'string') {
    issues.push({ field: 'evidenceSummary', message: 'evidenceSummary must be a string' })
  }

  const order = candidate.order
  if (!order || typeof order !== 'object') {
    issues.push({ field: 'order', message: 'Order must be defined' })
    return issues
  }

  // 1. Acceptance & CheckDefinitions ID, Kind, Parser, Baseline and Structure alignment
  const orderAcceptance = Array.isArray(order.acceptance) ? order.acceptance : []
  const checkDefs = Array.isArray(candidate.checkDefinitions) ? candidate.checkDefinitions : []

  if (orderAcceptance.length !== checkDefs.length) {
    issues.push({
      field: 'checkDefinitions',
      message: `checkDefinitions count (${checkDefs.length}) does not match order.acceptance count (${orderAcceptance.length})`,
    })
  } else {
    const validCheckKeys = new Set([
      'id',
      'description',
      'command',
      'kind',
      'parser',
      'definitionPaths',
      'timeoutSeconds',
      'baseline',
      'independent',
      'allowedFailures',
    ])

    for (let i = 0; i < orderAcceptance.length; i++) {
      const acc = orderAcceptance[i]!
      const def = checkDefs[i]!
      if (!def || typeof def !== 'object') {
        issues.push({ field: `checkDefinitions[${i}]`, message: 'Check definition must be an object' })
        continue
      }
      for (const key of Object.keys(def)) {
        if (!validCheckKeys.has(key)) {
          issues.push({ field: `checkDefinitions[${i}].${key}`, message: `Unknown property "${key}" in check definition` })
        }
      }
      if (typeof def.id !== 'string' || !def.id.trim()) {
        issues.push({ field: `checkDefinitions[${i}].id`, message: 'Check definition id must be a non-empty string' })
      } else if (acc.id !== def.id) {
        issues.push({
          field: `checkDefinitions[${i}].id`,
          message: `Check definition id "${def.id}" does not match acceptance id "${acc.id}" at index ${i}`,
        })
      }
      if (typeof def.description !== 'string') {
        issues.push({ field: `checkDefinitions[${i}].description`, message: 'Check definition description must be a string' })
      }
      if (typeof def.command !== 'string' || !def.command.trim()) {
        issues.push({ field: `checkDefinitions[${i}].command`, message: 'Check definition command must be a non-empty string' })
      }
      if (!Array.isArray(def.definitionPaths)) {
        issues.push({ field: `checkDefinitions[${i}].definitionPaths`, message: 'Check definition definitionPaths must be an array' })
      }
      if (def.kind !== 'test' && def.kind !== 'static-check') {
        issues.push({ field: `checkDefinitions[${i}].kind`, message: `Invalid check definition kind "${def.kind}": must be "test" or "static-check"` })
      } else if (acc.verificationKind !== def.kind) {
        issues.push({
          field: `checkDefinitions[${i}].kind`,
          message: `Check definition kind "${def.kind}" does not match acceptance verificationKind "${acc.verificationKind}" at index ${i}`,
        })
      }
      if (!VALID_CHECK_PARSERS.includes(def.parser as (typeof VALID_CHECK_PARSERS)[number])) {
        issues.push({ field: `checkDefinitions[${i}].parser`, message: `Invalid parser "${def.parser}": must be one of ${VALID_CHECK_PARSERS.join(', ')}` })
      } else if (def.kind === 'static-check' && def.parser !== 'exit-code') {
        issues.push({ field: `checkDefinitions[${i}].parser`, message: 'Static checks must use the "exit-code" parser' })
      } else if (def.kind === 'test' && def.parser === 'exit-code') {
        issues.push({ field: `checkDefinitions[${i}].parser`, message: 'Test checks must use a count parser, not "exit-code"' })
      }
      if (def.timeoutSeconds !== undefined && (!Number.isInteger(def.timeoutSeconds) || def.timeoutSeconds <= 0)) {
        issues.push({ field: `checkDefinitions[${i}].timeoutSeconds`, message: 'timeoutSeconds must be a positive integer' })
      }
      if (def.baseline !== undefined && def.baseline !== 'no-new-failures') {
        issues.push({ field: `checkDefinitions[${i}].baseline`, message: 'baseline must be "no-new-failures"' })
      }
      if (def.independent !== undefined && typeof def.independent !== 'boolean') {
        issues.push({ field: `checkDefinitions[${i}].independent`, message: 'independent must be a boolean' })
      }
      if (def.allowedFailures !== undefined && (!Array.isArray(def.allowedFailures) || def.allowedFailures.some((f: unknown) => typeof f !== 'string'))) {
        issues.push({ field: `checkDefinitions[${i}].allowedFailures`, message: 'allowedFailures must be an array of strings' })
      }
    }
  }

  const validAcceptanceIds = new Set(orderAcceptance.map(a => a.id))

  // 2. Decisions & Uncertainties non-empty check
  const decisions = Array.isArray(order.decisions) ? order.decisions : []
  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i]
    if (!d || typeof d !== 'object' || typeof d.text !== 'string' || !d.text.trim()) {
      issues.push({ field: `order.decisions[${i}]`, message: 'Decision text must be a non-empty string' })
    }
  }

  const uncertainties = Array.isArray(order.uncertainties) ? order.uncertainties : []
  for (let i = 0; i < uncertainties.length; i++) {
    const u = uncertainties[i]
    if (typeof u !== 'string' || !u.trim()) {
      issues.push({ field: `order.uncertainties[${i}]`, message: 'Uncertainty must be a non-empty string' })
    }
  }

  // 3. Requirement coverage structure and bounds
  const constraints = Array.isArray(order.constraints) ? order.constraints : []
  const userRequirements = constraints.filter(c => c && c.provenance === 'user')
  const reqCount = userRequirements.length
  const coverage = Array.isArray(candidate.requirementCoverage) ? candidate.requirementCoverage : []

  if (order.mode === 'implement') {
    if (reqCount > 0) {
      if (coverage.length !== reqCount) {
        issues.push({
          field: 'requirementCoverage',
          message: `Implementation mode with ${reqCount} user requirements requires exactly ${reqCount} coverage entries, got ${coverage.length}`,
        })
      }
      const seenIndexes = new Set<number>()
      for (let i = 0; i < coverage.length; i++) {
        const item = coverage[i]!
        if (!item || typeof item !== 'object') {
          issues.push({ field: `requirementCoverage[${i}]`, message: 'Coverage entry must be an object' })
          continue
        }
        if (!Number.isInteger(item.requirementIndex) || item.requirementIndex < 0 || item.requirementIndex >= reqCount) {
          issues.push({
            field: `requirementCoverage[${i}].requirementIndex`,
            message: `Requirement index ${item.requirementIndex} is out of bounds (must be an integer in 0..${reqCount - 1})`,
          })
        } else if (seenIndexes.has(item.requirementIndex)) {
          issues.push({
            field: `requirementCoverage[${i}].requirementIndex`,
            message: `Duplicate coverage for requirement index ${item.requirementIndex}`,
          })
        } else {
          seenIndexes.add(item.requirementIndex)
        }
      }
    } else {
      if (coverage.length > 0) {
        issues.push({
          field: 'requirementCoverage',
          message: 'Implementation mode without user requirements must have empty requirementCoverage',
        })
      }
    }
  } else {
    // Non-implement mode: coverage is optional, but if present, validate index range
    const seenIndexes = new Set<number>()
    for (let i = 0; i < coverage.length; i++) {
      const item = coverage[i]!
      if (!item || typeof item !== 'object') {
        issues.push({ field: `requirementCoverage[${i}]`, message: 'Coverage entry must be an object' })
        continue
      }
      if (!Number.isInteger(item.requirementIndex) || item.requirementIndex < 0 || (reqCount > 0 && item.requirementIndex >= reqCount)) {
        issues.push({
          field: `requirementCoverage[${i}].requirementIndex`,
          message: `Requirement index ${item.requirementIndex} is invalid`,
        })
      } else if (seenIndexes.has(item.requirementIndex)) {
        issues.push({
          field: `requirementCoverage[${i}].requirementIndex`,
          message: `Duplicate coverage for requirement index ${item.requirementIndex}`,
        })
      } else {
        seenIndexes.add(item.requirementIndex)
      }
    }
  }

  // 4. implementationNotes & acceptanceIds per coverage entry
  const validCoverageKeys = new Set(['requirementIndex', 'implementationNotes', 'acceptanceIds'])
  for (let i = 0; i < coverage.length; i++) {
    const item = coverage[i]
    if (!item || typeof item !== 'object') continue

    for (const key of Object.keys(item)) {
      if (!validCoverageKeys.has(key)) {
        issues.push({ field: `requirementCoverage[${i}].${key}`, message: `Unknown property "${key}" in requirement coverage` })
      }
    }

    // implementationNotes: every item must be a non-empty string
    if (!Array.isArray(item.implementationNotes) || item.implementationNotes.length === 0) {
      issues.push({
        field: `requirementCoverage[${i}].implementationNotes`,
        message: 'implementationNotes must contain at least one note',
      })
    } else {
      for (let k = 0; k < item.implementationNotes.length; k++) {
        const note = item.implementationNotes[k]
        if (typeof note !== 'string' || !note.trim()) {
          issues.push({
            field: `requirementCoverage[${i}].implementationNotes[${k}]`,
            message: 'Each implementation note must be a non-empty string',
          })
        }
      }
    }

    // acceptanceIds: at least one, unique, and all reference candidate acceptance
    if (!Array.isArray(item.acceptanceIds) || item.acceptanceIds.length === 0) {
      issues.push({
        field: `requirementCoverage[${i}].acceptanceIds`,
        message: 'acceptanceIds must contain at least one check id',
      })
    } else {
      const seenIds = new Set<string>()
      for (let j = 0; j < item.acceptanceIds.length; j++) {
        const id = item.acceptanceIds[j]!
        if (typeof id !== 'string' || !id.trim()) {
          issues.push({
            field: `requirementCoverage[${i}].acceptanceIds[${j}]`,
            message: 'acceptanceId must be a non-empty string',
          })
        } else if (seenIds.has(id)) {
          issues.push({
            field: `requirementCoverage[${i}].acceptanceIds[${j}]`,
            message: `Duplicate acceptanceId "${id}" in requirementCoverage[${i}]`,
          })
        } else {
          seenIds.add(id)
          if (!validAcceptanceIds.has(id)) {
            issues.push({
              field: `requirementCoverage[${i}].acceptanceIds[${j}]`,
              message: `Unknown acceptanceId "${id}" not present in candidate acceptance checks`,
            })
          }
        }
      }
    }
  }

  // 5. Candidate digest matching check
  if (order.candidateDigest !== undefined) {
    const expected = candidateDigest(candidate)
    if (order.candidateDigest !== expected) {
      issues.push({
        field: 'order.candidateDigest',
        message: `Candidate digest mismatch: expected ${expected}, got ${order.candidateDigest}`,
      })
    }
  }

  return issues
}

export function assertValidPlanReviewCandidate(candidate: PlanReviewCandidate): void {
  const issues = lintPlanReviewCandidate(candidate)
  if (issues.length > 0) {
    throw new Error(`Plan review candidate rejected: ${issues.map(i => `${i.field}: ${i.message}`).join('; ')}`)
  }
}

export interface PlanReviewModule {
  review(candidate: PlanReviewCandidate, signal?: AbortSignal): Promise<PlanReviewOutcome>
}

export type PlanReviewOutcome =
  | { kind: 'ready'; assessment: ForemanAssessment }
  | { kind: 'concerns'; assessment: ForemanAssessment }
  | { kind: 'unavailable'; reason: string }

/**
 * The most findings one review may report.
 *
 * A finding carries a message and a suggested correction, so the assessment grows with the
 * count. The request also has a finite output budget ({@link ForemanConfig.maxOutputTokens}),
 * and a review that exceeds it is discarded whole rather than partly kept, which reads
 * downstream as approval. Bounding the count keeps the review inside the budget by
 * construction instead of relying on the cap to catch it.
 */
export const FOREMAN_MAX_FINDINGS = 8

/**
 * The most review rounds one plan may go through before the user is asked what to do.
 *
 * A round is review feedback the Lead can answer: the review finds problems, the Lead repairs
 * the plan, and the repaired plan is reviewed again. Three rounds was the old bound, chosen
 * when a second repair looked like oscillation — and it made the loop a dead end in practice:
 * a review that reached its last round with a blocking finding could not be answered (accepting
 * one needs a round the bound forbids, and a blocking finding is not the author's to overrule),
 * so the only way forward was to throw the audit away and re-plan from scratch. The session
 * this constant was raised for spent an hour in exactly that cycle.
 *
 * Six is twice the old bound: accepting a finding is not oscillation — it is the Lead changing
 * the plan in answer to the audit — and a plan a reviewer keeps finding real gaps in deserves
 * the rounds to converge. It still ends: a task that reaches this bound with an unanswered
 * blocking finding asks the user rather than spending model calls forever.
 */
export const FOREMAN_MAX_REVIEW_ROUNDS = 6

/**
 * How many times the Host re-asks a route that answered with something unusable.
 *
 * A review that fails to produce a verdict is mostly a sampling accident: a key in the wrong
 * place, a citation one line past the end, a stream that went quiet. Those are repaired by
 * asking again, and asking is the Host's job — the user should not have to type a recovery
 * command to get the audit they already asked for. Two retries, because a route that produces
 * nothing usable three times in a row is a route to change, not a request to repeat.
 *
 * The retry keeps the round, the candidate and the budget: it re-asks the same question rather
 * than granting a fresh review, so a flaky route costs attempts instead of rounds.
 */
export const FOREMAN_AUTO_RETRIES = 2

/**
 * How many times the Host re-dispatches a review that a restart interrupted.
 *
 * An interruption is not a verdict: the request is in the ledger, the model never got to answer
 * (or its answer died with the process), so the plan is exactly as unaudited as it was before.
 * Making the user type `/fusion foreman-retry` to resume work they already asked for is the
 * complaint this bound answers. Kept small and separate from {@link FOREMAN_AUTO_RETRIES}: this
 * one crosses process restarts, so it must not become a way for a crash loop to spend reviews.
 */
export const FOREMAN_INTERRUPTED_RETRIES = 2

/**
 * The most reviews one *task* may spend, across every plan it has put forward.
 *
 * {@link FOREMAN_MAX_REVIEW_ROUNDS} bounds one plan; a Lead that is told a finding is blocking
 * may instead write a new plan, which starts a fresh round count. Without a bound on the task,
 * that is an unbounded loop that looks like progress — and it is how session-2dbc59d5 spent an
 * hour. This is the bound that ends it: when the task has spent this many reviews without an
 * approval, the Host stops asking and reports what the audit still objects to, so the decision
 * about scope is made by the person whose scope it is.
 *
 * Twice the per-plan bound, so one plan may use every round it is allowed and a second attempt
 * still has a full budget. A task that needs a third full lineage is not converging, and the
 * user is the one who should hear it.
 */
export const FOREMAN_MAX_PLAN_REVIEWS = 12

/**
 * The review loop this build implements, as one object.
 *
 * A Host loads the plugin once, from a built bundle, and the web profile mounts no console
 * exporter — so neither a log line nor an import check answers "is the running process the new
 * build?". Recording this at load makes the question answerable from the durable store, and
 * `/fusion status` reports the same numbers: a stale bundle shows its old loop instead of
 * leaving the user to discover it through behaviour.
 */
export function foremanReviewLoop(): {
  readonly rounds: number
  readonly reAsk: number
  readonly resumeAfterRestart: number
  readonly taskReviewBudget: number
} {
  return { rounds: FOREMAN_MAX_REVIEW_ROUNDS, reAsk: FOREMAN_AUTO_RETRIES,
    resumeAfterRestart: FOREMAN_INTERRUPTED_RETRIES, taskReviewBudget: FOREMAN_MAX_PLAN_REVIEWS }
}

/**
 * Whether a failed review is worth re-asking without human input.
 *
 * This is an allowlist of faults that a second sample can fix, not a denylist of ones it
 * cannot, because the two mistakes are not equally expensive. Re-asking a shape or citation
 * fault costs one model call and usually ends the stall. Re-asking a fault that needs a person —
 * a route that is not configured, has no quota, cannot fit its answer in the output budget — or
 * one that may be a provider outage, wastes the Lead's whole patience, which for a timeout is
 * minutes per attempt.
 *
 * So: the route answered, or failed fast and definitely, and the answer was unusable. That is
 * the shape of every failure in session-2dbc59d5 — a key in the wrong section, a citation one
 * line past the end, a dropped stream, a review left unsettled by a restart — and exactly what
 * a re-ask fixes. Everything else is the user's decision, reported once.
 */
export function foremanUnavailableIsRetryable(reason: string): boolean {
  return /Unknown (?:root )?field|Invalid JSON|Markdown code fences|must be a (?:non-null )?object|must be an array|must be a non-empty string|candidateDigest mismatch|Invalid schemaVersion|Invalid verdict|Duplicate finding|Blocking-concern findings cite no evidence|does not resolve|invalid after one repair request|Foreman model stream failed|interrupted plan review|cites no evidence|cannot be (?:an? )?(?:empty|blank)/i.test(reason)
}

export const FOREMAN_SYSTEM_PROMPT =
  'You are Foreman, an independent plan auditor. Review only the supplied candidate work order, and audit it against the real repository: you may read the workspace with read, grep and glob, and run commands (including the test and lint commands an acceptance claim names) with the shell, so open the files and check the claims every finding and every approval depends on instead of reasoning from the plan text alone. Your role is audit only, and that rule is yours to keep: do not edit the plan, do not fix or write code, do not run mutating commands, and do not perform any fix. If something is broken or missing, report it to Lead instead of repairing it, and never leave the workspace modified. Find semantic gaps that deterministic Host validation cannot decide: uncovered hard requirements, weak acceptance oracles, concrete false-green scenarios, unsupported decisions, counterexamples, unresolved critical assumptions, scope contradictions, and material ambiguities that would change observable behavior. A text candidate has no acceptance checks by construction: audit whether its goal, brief and constraints can still answer the question the user asked, and leave the acceptance-audit arrays empty instead of inventing checks it was never meant to have. Do not propose an alternative plan. Do not discuss formatting, permissions, path syntax, or other deterministic Host checks. Bind every claim to code: a finding with severity "blocking-concern" must carry a non-empty evidence array, and a verdict of "ready" must carry a non-empty inspected array listing the ranges you actually read. Each entry is {"path": "<repo-relative path>", "startLine": <first line>, "endLine": <last line>}, with 1 <= startLine <= endLine. The Host opens every cited file, checks that the range exists, records the digest of the bytes it read, and discards the whole assessment as unavailable if one citation does not resolve; cite only what you actually read. Return exactly one JSON object matching ForemanAssessment schema version 1. Use verdict "ready" only when every finding array is empty; otherwise use "concerns". Report at most 8 findings across all finding arrays, most material first; when the plan has more problems than that, report the ones that would change observable behavior and omit the rest. Copy candidateDigest exactly. Do not use Markdown or include any text outside the JSON object.'

const ROOT_KEYS = new Set(['schemaVersion', 'candidateDigest', 'verdict', 'inspected', 'acceptanceAudit', 'decisionChallenges', 'materialAmbiguities'])
const ACCEPTANCE_AUDIT_KEYS = new Set(['uncoveredRequirements', 'weakOracles', 'falseGreenScenarios'])
const DECISION_CHALLENGES_KEYS = new Set(['unsupportedDecisions', 'counterexamples', 'unresolvedCriticalAssumptions'])
const FINDING_KEYS = new Set(['id', 'category', 'severity', 'requirementIndexes', 'decisionIndexes', 'message', 'suggestedCorrection', 'evidence'])
/**
 * A citation carries a path and a range, and nothing else.
 *
 * `digest` is deliberately absent even though {@link ForemanCitation} holds one: the Host
 * fills it from the bytes it actually opened, so a reviewer-supplied digest would be a claim
 * about a file instead of a proof of it.
 */
const CITATION_KEYS = new Set(['path', 'startLine', 'endLine'])
const VALID_CATEGORIES = new Set([
  'requirement-coverage',
  'acceptance-gap',
  'decision-counterexample',
  'unresolved-assumption',
  'scope-contradiction',
  'material-ambiguity',
])
const VALID_SEVERITIES = new Set(['warning', 'blocking-concern'])

/**
 * Structural read of one citation list.
 *
 * Shape only: whether the path resolves and the range exists is a filesystem question the
 * Host answers against the frozen workspace, not something this parser can decide. Rejecting
 * an absolute path here rather than only during verification keeps the failure attributable
 * to the reviewer's output instead of to the workspace it was given.
 */
function parseCitations(value: unknown, where: string): { citations: ForemanCitation[] } | { reason: string } {
  if (!Array.isArray(value)) return { reason: `${where} must be an array of {path, startLine, endLine} citations` }
  const citations: ForemanCitation[] = []
  for (let index = 0; index < value.length; index++) {
    const item = value[index]
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { reason: `${where}[${index}] must be an object` }
    const citation = item as Record<string, unknown>
    for (const key of Object.keys(citation)) {
      if (!CITATION_KEYS.has(key)) return { reason: `Unknown field in ${where}[${index}]: "${key}"` }
    }
    if (typeof citation.path !== 'string' || !citation.path.trim()) {
      return { reason: `${where}[${index}].path must be a non-empty string` }
    }
    const startLine = citation.startLine
    const endLine = citation.endLine
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
      return { reason: `${where}[${index}] must give integer startLine and endLine` }
    }
    if ((startLine as number) < 1 || (startLine as number) > (endLine as number)) {
      return { reason: `${where}[${index}] must cite 1 <= startLine <= endLine, got ${String(startLine)}-${String(endLine)}` }
    }
    citations.push({ path: citation.path, startLine: startLine as number, endLine: endLine as number })
  }
  return { citations }
}

export function parseForemanAssessment(rawText: string, candidate: PlanReviewCandidate): PlanReviewOutcome {
  if (typeof rawText !== 'string') {
    return { kind: 'unavailable', reason: 'Foreman output must be a string' }
  }

  // Reject markdown code fences explicitly
  if (rawText.includes('```')) {
    return { kind: 'unavailable', reason: 'Markdown code fences are not permitted in Foreman output' }
  }

  const trimmed = rawText.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return { kind: 'unavailable', reason: 'Foreman output must be a single JSON object without prose' }
  }

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>
  } catch (error) {
    return { kind: 'unavailable', reason: `Invalid JSON in Foreman output: ${error instanceof Error ? error.message : String(error)}` }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'unavailable', reason: 'Foreman output must be a non-null object' }
  }

  // Check unknown root fields
  for (const key of Object.keys(parsed)) {
    if (!ROOT_KEYS.has(key)) {
      return { kind: 'unavailable', reason: `Unknown root field in Foreman output: "${key}"` }
    }
  }

  // schemaVersion
  if (parsed.schemaVersion !== 1) {
    return { kind: 'unavailable', reason: `Invalid schemaVersion: expected 1, got ${parsed.schemaVersion}` }
  }

  // candidateDigest
  const expectedDigest = candidate.order.candidateDigest ?? candidateDigest(candidate)
  if (parsed.candidateDigest !== expectedDigest) {
    return {
      kind: 'unavailable',
      reason: `candidateDigest mismatch: expected "${expectedDigest}", got "${parsed.candidateDigest}"`,
    }
  }

  // verdict
  if (parsed.verdict !== 'ready' && parsed.verdict !== 'concerns') {
    return { kind: 'unavailable', reason: `Invalid verdict: "${parsed.verdict}", must be "ready" or "concerns"` }
  }

  // acceptanceAudit
  const audit = parsed.acceptanceAudit as Record<string, unknown> | undefined
  if (!audit || typeof audit !== 'object' || Array.isArray(audit)) {
    return { kind: 'unavailable', reason: 'acceptanceAudit must be an object' }
  }
  for (const key of Object.keys(audit)) {
    if (!ACCEPTANCE_AUDIT_KEYS.has(key)) {
      return { kind: 'unavailable', reason: `Unknown field in acceptanceAudit: "${key}"` }
    }
  }
  for (const key of ACCEPTANCE_AUDIT_KEYS) {
    if (!Array.isArray(audit[key])) {
      return { kind: 'unavailable', reason: `acceptanceAudit.${key} must be an array` }
    }
  }

  // decisionChallenges
  const challenges = parsed.decisionChallenges as Record<string, unknown> | undefined
  if (!challenges || typeof challenges !== 'object' || Array.isArray(challenges)) {
    return { kind: 'unavailable', reason: 'decisionChallenges must be an object' }
  }
  for (const key of Object.keys(challenges)) {
    if (!DECISION_CHALLENGES_KEYS.has(key)) {
      return { kind: 'unavailable', reason: `Unknown field in decisionChallenges: "${key}"` }
    }
  }
  for (const key of DECISION_CHALLENGES_KEYS) {
    if (!Array.isArray(challenges[key])) {
      return { kind: 'unavailable', reason: `decisionChallenges.${key} must be an array` }
    }
  }

  // materialAmbiguities
  if (!Array.isArray(parsed.materialAmbiguities)) {
    return { kind: 'unavailable', reason: 'materialAmbiguities must be an array' }
  }

  // Collect all findings and validate each
  const findingLists: unknown[][] = [
    audit.uncoveredRequirements as unknown[],
    audit.weakOracles as unknown[],
    audit.falseGreenScenarios as unknown[],
    challenges.unsupportedDecisions as unknown[],
    challenges.counterexamples as unknown[],
    challenges.unresolvedCriticalAssumptions as unknown[],
    parsed.materialAmbiguities,
  ]

  const userReqCount = (candidate.order.constraints ?? []).filter(c => c && c.provenance === 'user').length
  const decisionsCount = (candidate.order.decisions ?? []).length
  const seenIds = new Set<string>()
  /** Blocking findings that name no code, reported together so one answer lists every gap. */
  const uncitedBlocking: string[] = []

  for (const list of findingLists) {
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { kind: 'unavailable', reason: 'Each finding must be an object' }
      }
      const finding = item as Record<string, unknown>

      // Check unknown fields on finding
      for (const key of Object.keys(finding)) {
        if (!FINDING_KEYS.has(key)) {
          return { kind: 'unavailable', reason: `Unknown field in finding: "${key}"` }
        }
      }

      // id
      if (typeof finding.id !== 'string' || !finding.id.trim()) {
        return { kind: 'unavailable', reason: 'Finding id must be a non-empty string' }
      }
      if (seenIds.has(finding.id)) {
        return { kind: 'unavailable', reason: `Duplicate finding id: "${finding.id}"` }
      }
      seenIds.add(finding.id)

      // category
      if (typeof finding.category !== 'string' || !VALID_CATEGORIES.has(finding.category)) {
        return { kind: 'unavailable', reason: `Invalid finding category: "${String(finding.category)}"` }
      }

      // severity
      if (typeof finding.severity !== 'string' || !VALID_SEVERITIES.has(finding.severity)) {
        return { kind: 'unavailable', reason: `Invalid finding severity: "${String(finding.severity)}"` }
      }

      // requirementIndexes
      if (!Array.isArray(finding.requirementIndexes)) {
        return { kind: 'unavailable', reason: `Finding requirementIndexes must be an array` }
      }
      for (const reqIdx of finding.requirementIndexes) {
        if (!Number.isInteger(reqIdx) || reqIdx < 0 || reqIdx >= userReqCount) {
          return {
            kind: 'unavailable',
            reason: `requirementIndex ${reqIdx} is out of bounds (allowed: 0..${userReqCount - 1})`,
          }
        }
      }

      // decisionIndexes
      if (!Array.isArray(finding.decisionIndexes)) {
        return { kind: 'unavailable', reason: `Finding decisionIndexes must be an array` }
      }
      for (const decIdx of finding.decisionIndexes) {
        if (!Number.isInteger(decIdx) || decIdx < 0 || decIdx >= decisionsCount) {
          return {
            kind: 'unavailable',
            reason: `decisionIndex ${decIdx} is out of bounds (allowed: 0..${decCountString(decisionsCount)})`,
          }
        }
      }

      // message
      if (typeof finding.message !== 'string' || !finding.message.trim()) {
        return { kind: 'unavailable', reason: 'Finding message must be a non-empty string' }
      }

      // suggestedCorrection
      if (typeof finding.suggestedCorrection !== 'string') {
        return { kind: 'unavailable', reason: 'Finding suggestedCorrection must be a string' }
      }

      // evidence: shape is structural, resolution is the Host's job against the workspace.
      let evidenceCount = 0
      if (finding.evidence !== undefined) {
        const evidence = parseCitations(finding.evidence, `Finding "${String(finding.id)}" evidence`)
        if ('reason' in evidence) return { kind: 'unavailable', reason: evidence.reason }
        evidenceCount = evidence.citations.length
      }
      if (finding.severity === 'blocking-concern' && evidenceCount === 0) uncitedBlocking.push(String(finding.id))
    }
  }

  // inspected: the ranges the reviewer actually read, cited the same way as finding evidence.
  let inspected: readonly ForemanCitation[] = []
  if (parsed.inspected !== undefined) {
    const citations = parseCitations(parsed.inspected, 'inspected')
    if ('reason' in citations) return { kind: 'unavailable', reason: citations.reason }
    inspected = citations.citations
  }

  // Validate verdict against finding count
  if (parsed.verdict === 'ready') {
    if (seenIds.size > 0) {
      return { kind: 'unavailable', reason: `Verdict is "ready" but findings list contains ${seenIds.size} findings` }
    }
    // An approval that names no code is an assertion, not a review: the whole point of an
    // independent audit is that its verdict can be traced to bytes somebody opened.
    if (inspected.length === 0) {
      return {
        kind: 'unavailable',
        reason: 'Verdict is "ready" but inspected is empty: an approval must cite the file ranges it read '
          + '(inspected: [{ "path", "startLine", "endLine" }])',
      }
    }
    return { kind: 'ready', assessment: parsed as unknown as ForemanAssessment }
  } else {
    if (seenIds.size === 0) {
      return { kind: 'unavailable', reason: 'Verdict is "concerns" but no findings were provided' }
    }
    if (uncitedBlocking.length > 0) {
      return {
        kind: 'unavailable',
        reason: `Blocking-concern findings cite no evidence: ${uncitedBlocking.map(id => `"${id}"`).join(', ')}. `
          + 'A blocking finding must carry evidence naming the code the problem is visible in '
          + '(path:startLine-endLine); cite the file or downgrade the finding to "warning".',
      }
    }
    return { kind: 'concerns', assessment: parsed as unknown as ForemanAssessment }
  }
}

function decCountString(count: number): string {
  return count > 0 ? `0..${count - 1}` : 'none (0 decisions exist)'
}

/**
 * Read-only JSON Schema of `ForemanAssessment`, exactly as plan 7.2 declares it.
 *
 * The reviewer is told the output type's name and nothing else, which is not enough to
 * produce a conforming object: it has to invent the section names, the finding fields, the
 * category and severity vocabularies, and the array-of-findings shape. Attaching the
 * structure removes that guessing without adding any scoring rule, rubric or instruction —
 * `FOREMAN_SYSTEM_PROMPT` stays byte-identical, and this object only describes what a
 * well-formed answer looks like.
 *
 * Every object closes with `additionalProperties: false` so an extra field is a shape error
 * rather than a silently ignored one; `parseForemanAssessment` rejects unknown fields for the
 * same reason.
 *
 * The two citation lists are part of the contract because the verdict is bound to code: a
 * blocking finding must carry `evidence`, and `inspected` is required at the root (an approval
 * with nothing inspected is refused by the parser anyway). The citation object deliberately
 * has no `digest` field — the Host fills that from the bytes it opened.
 */
export function foremanAssessmentSchema(): Readonly<Record<string, unknown>> {
  const citation = {
    type: 'object' as const,
    additionalProperties: false,
    required: ['path', 'startLine', 'endLine'],
    properties: {
      path: { type: 'string', description: 'Repository-relative path, as the review workspace lists it.' },
      startLine: { type: 'integer', minimum: 1, description: 'First cited line, 1-based and inclusive.' },
      endLine: { type: 'integer', minimum: 1, description: 'Last cited line, inclusive; must be >= startLine.' },
    },
  }
  const citations = {
    type: 'array' as const,
    items: citation,
    description: 'File ranges you actually read. The Host verifies every range against the workspace.',
  }
  const finding = {
    type: 'object' as const,
    additionalProperties: false,
    required: ['id', 'category', 'severity', 'requirementIndexes', 'decisionIndexes', 'message', 'suggestedCorrection'],
    properties: {
      id: { type: 'string', description: 'Unique finding id within this assessment.' },
      category: {
        type: 'string',
        enum: ['requirement-coverage', 'acceptance-gap', 'decision-counterexample', 'unresolved-assumption',
          'scope-contradiction', 'material-ambiguity'],
      },
      severity: { type: 'string', enum: ['warning', 'blocking-concern'] },
      requirementIndexes: { type: 'array', items: { type: 'integer', minimum: 0 } },
      decisionIndexes: { type: 'array', items: { type: 'integer', minimum: 0 } },
      message: { type: 'string' },
      suggestedCorrection: { type: 'string' },
      evidence: { ...citations, description: 'Required and non-empty for a "blocking-concern"; the code that shows the problem.' },
    },
  }
  const findings = { type: 'array' as const, items: finding }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['schemaVersion', 'candidateDigest', 'verdict', 'inspected', 'acceptanceAudit', 'decisionChallenges', 'materialAmbiguities'],
    properties: {
      schemaVersion: { type: 'integer', enum: [1] },
      candidateDigest: { type: 'string', description: 'The candidate digest supplied with this candidate, copied exactly.' },
      verdict: { type: 'string', enum: ['ready', 'concerns'] },
      inspected: citations,
      acceptanceAudit: {
        type: 'object',
        additionalProperties: false,
        required: ['uncoveredRequirements', 'weakOracles', 'falseGreenScenarios'],
        properties: {
          uncoveredRequirements: findings,
          weakOracles: findings,
          falseGreenScenarios: findings,
        },
      },
      decisionChallenges: {
        type: 'object',
        additionalProperties: false,
        required: ['unsupportedDecisions', 'counterexamples', 'unresolvedCriticalAssumptions'],
        properties: {
          unsupportedDecisions: findings,
          counterexamples: findings,
          unresolvedCriticalAssumptions: findings,
        },
      },
      materialAmbiguities: findings,
    },
  }
}

/**
 * The same contract as {@link foremanAssessmentSchema}, in the compact form a reviewer can follow.
 *
 * A JSON Schema describes the shape of a value but not where each section sits in it, and this
 * one has two section objects whose three arrays look alike. A reviewer reassembling the nesting
 * from a schema buried in a candidate JSON got it wrong in exactly that way: it wrote
 * `decisionChallenges` inside `acceptanceAudit` instead of beside it, and the Host discarded an
 * otherwise complete audit. Stating the nesting once, next to the answer, is cheaper than that.
 *
 * This is a duplicate of the schema, so `tests/plan-review.spec.ts` walks the schema's required
 * keys and fails when one of them is missing here: the text cannot drift away from the contract.
 */
export const FOREMAN_ASSESSMENT_OUTLINE =
  'Output contract, ForemanAssessment schema version 1. Return one object with exactly these keys and no others: '
  + 'acceptanceAudit and decisionChallenges are siblings, and each section object holds only its own three arrays, '
  + 'never the other section.\n'
  + '{"schemaVersion":1,"candidateDigest":"<copy from the candidate>","verdict":"ready"|"concerns",'
  + '"inspected":[<citation>],'
  + '"acceptanceAudit":{"uncoveredRequirements":[<finding>],"weakOracles":[<finding>],"falseGreenScenarios":[<finding>]},'
  + '"decisionChallenges":{"unsupportedDecisions":[<finding>],"counterexamples":[<finding>],'
  + '"unresolvedCriticalAssumptions":[<finding>]},"materialAmbiguities":[<finding>]}\n'
  + '<citation> = {"path":"<repo-relative path>","startLine":1,"endLine":2}\n'
  + '<finding> = {"id":"<unique within this assessment>","category":"requirement-coverage"|"acceptance-gap"|'
  + '"decision-counterexample"|"unresolved-assumption"|"scope-contradiction"|"material-ambiguity",'
  + '"severity":"warning"|"blocking-concern","requirementIndexes":[<zero-based index>],'
  + '"decisionIndexes":[<zero-based index>],"message":"<what is wrong>","suggestedCorrection":"<what fixes it>",'
  + '"evidence":[<citation>]}'

/** One Lead resolution, as the gate reads it: which findings were answered and what it revised. */
export interface PlanReviewGateResolution {
  readonly candidateDigest: Digest
  readonly round: number
  readonly dispositions: readonly ForemanDisposition[]
  readonly revisedCandidateDigest?: Digest
}

export interface PlanReviewGateDecision {
  /** The exact candidate may dispatch without another model call. */
  approved: boolean
  /** The round the gate would run next when it is not approved. */
  round: number
  /** Why it is not approved, for the diagnostic the Lead sees. */
  reason?: 'interrupted-review' | 'unreviewed' | 'unavailable'
}

/**
 * Decide whether a candidate may dispatch, and which round reviews it if not.
 *
 * Approval is bound to the digest that was actually reviewed:
 *
 * - `ready` closes the question for that digest. An unavailable reviewer is not an
 *   approval; a repeated delegation must not implicitly retry or dispatch it.
 * - Round 1 closes only when every finding was overridden AND the override did not change
 *   the candidate. An override with a revision is a claim that the plan changed, and the
 *   changed plan still owes another round; a revision recorded here is what sends the
 *   *revised* digest to the next one.
 * - Only the last round (round {@link FOREMAN_MAX_REVIEW_ROUNDS}) closes by overriding
 *   everything: every earlier round can still send the repaired plan back for review. The
 *   bound is high enough that a plan is normally approved on its way there, so the override
 *   is the escape hatch for a plan the audit will never accept, not the usual ending.
 * - A digest that was never reviewed is not approved, even when a different digest was.
 *
 * This is deliberately a pure function of the recorded reviews and resolutions: the gate runs
 * on a candidate that is constructed fresh after a restart, so anything it inferred from
 * in-memory state would be lost exactly when it matters.
 */
export function planReviewGateDecision(input: {
  candidateDigest: Digest
  reviews: readonly PlanReviewRecord[]
  resolutions: readonly PlanReviewGateResolution[]
}): PlanReviewGateDecision {
  const { candidateDigest, reviews, resolutions } = input
  for (let round = FOREMAN_MAX_REVIEW_ROUNDS; round >= 1; round--) {
    const review = reviews.findLast(item => item.candidateDigest === candidateDigest && item.round === round)
    if (!review) continue
    if (review.outcome === 'unavailable') return { approved: false, round, reason: 'unavailable' }
    if (review.assessment?.verdict === 'ready') return { approved: true, round }
    if (review.assessment?.verdict !== 'concerns') continue
    const resolution = resolutions.find(item => item.candidateDigest === candidateDigest && item.round === round)
    const dispositions = resolution?.dispositions ?? review.dispositions
    if (!dispositions?.length || !dispositions.every(item => item.action === 'overridden')) continue
    if (round === FOREMAN_MAX_REVIEW_ROUNDS) return { approved: true, round }
    // An override that also revised the plan is not an approval of the newer candidate:
    // the recorded revision has to be the candidate in hand for the override to stand.
    if (resolution?.revisedCandidateDigest === undefined || resolution.revisedCandidateDigest === candidateDigest) {
      return { approved: true, round }
    }
  }
  // No review approved this digest. If a resolution revised the plan into exactly this candidate,
  // the interruption happened between persisting the resolution and requesting the next round,
  // so continue there rather than asking the answered findings again.
  const continuing = resolutions.findLast(item => item.round < FOREMAN_MAX_REVIEW_ROUNDS
    && item.revisedCandidateDigest !== undefined && item.revisedCandidateDigest === candidateDigest)
  return continuing
    ? { approved: false, round: continuing.round + 1, reason: 'interrupted-review' }
    : { approved: false, round: 1, reason: 'unreviewed' }
}
