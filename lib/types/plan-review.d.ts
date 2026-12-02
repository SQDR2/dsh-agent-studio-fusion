import type { ArtifactId, AuthorityAction, Constraint, Digest, ForemanAssessment, ForemanDisposition, ForemanFinding, PlanReviewCandidate, PlanReviewCheckDefinition, PlanReviewRecord, RequirementCoverage, ResourcePolicy, SnapshotId, WorkOrder } from './contracts.js';
export interface PlanReviewLintIssue {
    readonly field: string;
    readonly message: string;
}
export interface SemanticCandidateProjection {
    schemaVersion: 1;
    brief: string;
    mode: WorkOrder['mode'];
    goal: string;
    constraints: readonly {
        text: string;
        provenance: Constraint['provenance'];
        mandatory: boolean;
    }[];
    allowedPaths: readonly string[];
    forbiddenActions: readonly string[];
    authority?: readonly AuthorityAction[];
    preserveRuntime?: true;
    decisions: readonly {
        text: string;
    }[];
    uncertainties: readonly string[];
    policy: ResourcePolicy;
    requirementCoverage: readonly RequirementCoverage[];
    baseSnapshot: SnapshotId;
    evidence: readonly {
        id: ArtifactId;
        digest: Digest;
    }[];
    checkDefinitions: readonly PlanReviewCheckDefinition[];
    /** The user's own words, when the candidate carries them; part of the semantic digest. */
    userMessages?: readonly string[];
    /** Collected exploration evidence, when the candidate carries it; part of the digest. */
    evidenceSummary?: string;
}
/**
 * Computes semantic candidate projection, stripping ephemeral random IDs
 * (order.id, order.operationId, order.taskId, acceptance[].planId/planDigest,
 * constraint ids, SourceRefs) while preserving the full semantic specification.
 */
export declare function semanticCandidateProjection(candidate: PlanReviewCandidate): SemanticCandidateProjection;
/**
 * Compute stable candidate digest by hashing its semantic projection.
 */
export declare function candidateDigest(candidate: PlanReviewCandidate): Digest;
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
export declare function planDrift(frozen: PlanReviewCandidate, rebuilt: PlanReviewCandidate): readonly string[];
/**
 * Collect all findings across all 7 sections of ForemanAssessment.
 */
export declare function collectForemanFindings(assessment: ForemanAssessment): readonly ForemanFinding[];
/**
 * One finding as the Lead has to read it in order to answer it.
 *
 * `foremanDispositions` is keyed by `id`, so a verdict notice that repeats only a count
 * leaves the Lead with nothing it can name — it would have to guess an identifier the
 * Host then rejects, or answer a finding it never saw.
 */
export interface ForemanFindingSummary {
    readonly id: string;
    readonly category: ForemanFinding['category'];
    readonly severity: ForemanFinding['severity'];
    readonly message: string;
    readonly suggestedCorrection: string;
    readonly evidence: readonly {
        path: string;
        startLine: number;
        endLine: number;
    }[];
}
/** The parts of a finding a Lead needs, without the citation digests it cannot act on. */
export declare function summarizeForemanFinding(finding: ForemanFinding): ForemanFindingSummary;
/**
 * A `concerns` verdict's findings as plain lines, most material first as the Foreman
 * ordered them.
 *
 * The Foreman is told to report at most eight findings, so this is also the ceiling the
 * Lead should expect; the limit only guards a hand-written candidate or an older record.
 */
export declare function formatForemanFindings(findings: readonly ForemanFinding[], limit?: number): string[];
/**
 * Host lint performs deterministic structural validation on a candidate
 * before any model review or Worker dispatch.
 */
export declare const VALID_CHECK_PARSERS: readonly ["unittest", "pytest", "vitest", "jest", "mocha", "tap", "go", "cargo", "exit-code"];
export declare const VALID_TEST_PARSERS: readonly ["unittest", "pytest", "vitest", "jest", "mocha", "tap", "go", "cargo"];
export declare function lintPlanReviewCandidate(candidate: PlanReviewCandidate): readonly PlanReviewLintIssue[];
export declare function assertValidPlanReviewCandidate(candidate: PlanReviewCandidate): void;
export interface PlanReviewModule {
    review(candidate: PlanReviewCandidate, signal?: AbortSignal): Promise<PlanReviewOutcome>;
}
export type PlanReviewOutcome = {
    kind: 'ready';
    assessment: ForemanAssessment;
} | {
    kind: 'concerns';
    assessment: ForemanAssessment;
} | {
    kind: 'unavailable';
    reason: string;
};
/**
 * The most findings one review may report.
 *
 * A finding carries a message and a suggested correction, so the assessment grows with the
 * count. The request also has a finite output budget ({@link ForemanConfig.maxOutputTokens}),
 * and a review that exceeds it is discarded whole rather than partly kept, which reads
 * downstream as approval. Bounding the count keeps the review inside the budget by
 * construction instead of relying on the cap to catch it.
 */
export declare const FOREMAN_MAX_FINDINGS = 8;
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
export declare const FOREMAN_MAX_REVIEW_ROUNDS = 6;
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
export declare const FOREMAN_AUTO_RETRIES = 2;
/**
 * How many times the Host re-dispatches a review that a restart interrupted.
 *
 * An interruption is not a verdict: the request is in the ledger, the model never got to answer
 * (or its answer died with the process), so the plan is exactly as unaudited as it was before.
 * Making the user type `/fusion foreman-retry` to resume work they already asked for is the
 * complaint this bound answers. Kept small and separate from {@link FOREMAN_AUTO_RETRIES}: this
 * one crosses process restarts, so it must not become a way for a crash loop to spend reviews.
 */
export declare const FOREMAN_INTERRUPTED_RETRIES = 2;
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
export declare const FOREMAN_MAX_PLAN_REVIEWS = 12;
/**
 * The review loop this build implements, as one object.
 *
 * A Host loads the plugin once, from a built bundle, and the web profile mounts no console
 * exporter — so neither a log line nor an import check answers "is the running process the new
 * build?". Recording this at load makes the question answerable from the durable store, and
 * `/fusion status` reports the same numbers: a stale bundle shows its old loop instead of
 * leaving the user to discover it through behaviour.
 */
export declare function foremanReviewLoop(): {
    readonly rounds: number;
    readonly reAsk: number;
    readonly resumeAfterRestart: number;
    readonly taskReviewBudget: number;
};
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
export declare function foremanUnavailableIsRetryable(reason: string): boolean;
export declare const FOREMAN_SYSTEM_PROMPT = "You are Foreman, an independent plan auditor. Review only the supplied candidate work order, and audit it against the real repository: you may read the workspace with read, grep and glob, and run commands (including the test and lint commands an acceptance claim names) with the shell, so open the files and check the claims every finding and every approval depends on instead of reasoning from the plan text alone. Your role is audit only, and that rule is yours to keep: do not edit the plan, do not fix or write code, do not run mutating commands, and do not perform any fix. If something is broken or missing, report it to Lead instead of repairing it, and never leave the workspace modified. Find semantic gaps that deterministic Host validation cannot decide: uncovered hard requirements, weak acceptance oracles, concrete false-green scenarios, unsupported decisions, counterexamples, unresolved critical assumptions, scope contradictions, and material ambiguities that would change observable behavior. A text candidate has no acceptance checks by construction: audit whether its goal, brief and constraints can still answer the question the user asked, and leave the acceptance-audit arrays empty instead of inventing checks it was never meant to have. Do not propose an alternative plan. Do not discuss formatting, permissions, path syntax, or other deterministic Host checks. Bind every claim to code: a finding with severity \"blocking-concern\" must carry a non-empty evidence array, and a verdict of \"ready\" must carry a non-empty inspected array listing the ranges you actually read. Each entry is {\"path\": \"<repo-relative path>\", \"startLine\": <first line>, \"endLine\": <last line>}, with 1 <= startLine <= endLine. The Host opens every cited file, checks that the range exists, records the digest of the bytes it read, and discards the whole assessment as unavailable if one citation does not resolve; cite only what you actually read. Return exactly one JSON object matching ForemanAssessment schema version 1. Use verdict \"ready\" only when every finding array is empty; otherwise use \"concerns\". Report at most 8 findings across all finding arrays, most material first; when the plan has more problems than that, report the ones that would change observable behavior and omit the rest. Copy candidateDigest exactly. Do not use Markdown or include any text outside the JSON object.";
export declare function parseForemanAssessment(rawText: string, candidate: PlanReviewCandidate): PlanReviewOutcome;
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
export declare function foremanAssessmentSchema(): Readonly<Record<string, unknown>>;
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
export declare const FOREMAN_ASSESSMENT_OUTLINE: string;
/** One Lead resolution, as the gate reads it: which findings were answered and what it revised. */
export interface PlanReviewGateResolution {
    readonly candidateDigest: Digest;
    readonly round: number;
    readonly dispositions: readonly ForemanDisposition[];
    readonly revisedCandidateDigest?: Digest;
}
export interface PlanReviewGateDecision {
    /** The exact candidate may dispatch without another model call. */
    approved: boolean;
    /** The round the gate would run next when it is not approved. */
    round: number;
    /** Why it is not approved, for the diagnostic the Lead sees. */
    reason?: 'interrupted-review' | 'unreviewed' | 'unavailable';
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
export declare function planReviewGateDecision(input: {
    candidateDigest: Digest;
    reviews: readonly PlanReviewRecord[];
    resolutions: readonly PlanReviewGateResolution[];
}): PlanReviewGateDecision;
