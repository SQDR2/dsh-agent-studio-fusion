import { describe, expect, it, vi } from 'vitest'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ForemanAssessment, ForemanFinding, PlanReviewCandidate, PlanReviewCheckDefinition, PlanReviewRecord, RequirementCoverage, WorkOrder } from '../src/contracts.js'
import { OperationId, SessionId, SnapshotId, TaskId, WorkOrderId } from '../src/contracts.js'
import { FOREMAN_AUTO_RETRIES, FOREMAN_INTERRUPTED_RETRIES, FOREMAN_MAX_PLAN_REVIEWS, foremanReviewLoop, foremanUnavailableIsRetryable, assertValidPlanReviewCandidate, candidateDigest, collectForemanFindings, formatForemanFindings, summarizeForemanFinding, FOREMAN_ASSESSMENT_OUTLINE, FOREMAN_MAX_FINDINGS, FOREMAN_MAX_REVIEW_ROUNDS, FOREMAN_SYSTEM_PROMPT, foremanAssessmentSchema, lintPlanReviewCandidate, parseForemanAssessment, planDrift, planReviewGateDecision, semanticCandidateProjection } from '../src/plan-review.js'
import { FOREMAN_BASE_BUDGET_MS, FOREMAN_MAX_TOOL_CALLS, FOREMAN_TOOL_CALL_BUDGET_MS, ForemanReviewClock, NativePlanReviewService } from '../src/host/plan-review.js'
import { executeForemanTool, verifyForemanCitations } from '../src/host/plan-review-tools.js'
import { FOREMAN_TIMEOUT_MS } from '../src/profile/foreman.js'
import { nativeShellTool } from '../src/host/shell.js'
import { NativeAuxiliaryRequests } from '../src/host/native-auxiliary.js'
import type { SessionBinding } from '../src/host/bindings.js'
import { streamAgyForeman } from '../src/host/agy/foreman.js'

function makeCandidate(patch?: {
  order?: Partial<WorkOrder>
  brief?: string
  requirementCoverage?: RequirementCoverage[]
  checkDefinitions?: PlanReviewCandidate['checkDefinitions']
  userMessages?: readonly string[]
  evidenceSummary?: string
  assessmentSchema?: Readonly<Record<string, unknown>>
}): PlanReviewCandidate {
  const source = { sessionId: SessionId('lead-session'), eventSeq: 1, messageId: 'msg-1' }
  const order: WorkOrder = {
    schemaVersion: 1,
    mode: 'implement',
    taskId: TaskId('task-1'),
    id: WorkOrderId('order-1'),
    operationId: OperationId('op-1'),
    revision: 1,
    goal: 'Implement feature X',
    constraints: [
      { id: 'constraint-0', text: 'Do not break existing API', mandatory: true, provenance: 'inferred', source },
      { id: 'requirement-0', text: 'User wants feature X', mandatory: true, provenance: 'user', source },
      { id: 'requirement-1', text: 'User wants feature Y', mandatory: true, provenance: 'user', source },
    ],
    acceptance: [
      { id: 'check-x', description: 'Test feature X', mandatory: true, verificationKind: 'test' },
      { id: 'check-y', description: 'Test feature Y', mandatory: true, verificationKind: 'static-check' },
    ],
    allowedPaths: ['src/feature.ts', 'tests/feature.spec.ts'],
    forbiddenActions: ['Change unrelated paths'],
    baseSnapshot: SnapshotId('snap-1'),
    evidence: [],
    decisions: [{ text: 'Use module pattern', source }],
    uncertainties: ['Edge case with large input'],
    policy: {
      maxWorkerSteps: 20,
      maxReworkRounds: 3,
      maxCapabilityUpgrades: 0,
      commandMaxSeconds: 300,
    },
    ...patch?.order,
  }

  const checkDefinitions: readonly PlanReviewCheckDefinition[] = patch?.checkDefinitions ?? [
    { id: 'check-x', description: 'Test feature X', command: 'pnpm test tests/x.spec.ts', kind: 'test', parser: 'vitest', definitionPaths: ['tests/x.spec.ts'] },
    { id: 'check-y', description: 'Test feature Y', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
  ]

  const requirementCoverage: RequirementCoverage[] = patch?.requirementCoverage ?? [
    { requirementIndex: 0, implementationNotes: ['Implement feature X in src/feature.ts'], acceptanceIds: ['check-x'] },
    { requirementIndex: 1, implementationNotes: ['Implement feature Y in src/feature.ts'], acceptanceIds: ['check-y'] },
  ]

  order.requirementCoverage = requirementCoverage

  return {
    schemaVersion: 1,
    order,
    brief: patch?.brief ?? 'Stage 1: implement X and Y',
    requirementCoverage,
    checkDefinitions,
    ...(patch?.userMessages === undefined ? {} : { userMessages: patch.userMessages }),
    ...(patch?.evidenceSummary === undefined ? {} : { evidenceSummary: patch.evidenceSummary }),
    ...(patch?.assessmentSchema === undefined ? {} : { assessmentSchema: patch.assessmentSchema }),
  }
}

/**
 * The workspace a review resolves its tools and citations against.
 *
 * A review is only a review when its verdict is bound to bytes that exist, so the Host opens
 * every cited range and discards the assessment when one does not resolve. These tests run
 * against this repository, resolved from the spec's own URL rather than the process working
 * directory, so the fixture ranges below are real files with real lines.
 */
const WORKSPACE_ROOT = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)))

/** Ranges that exist in this checkout: cited as "inspected" by a simulated approval. */
const INSPECTED = () => [{ path: 'src/plan-review.ts', startLine: 1, endLine: 2 }]

/** Ranges that exist in this checkout: cited as the code a finding is visible in. */
const EVIDENCE = () => [{ path: 'src/host/plan-review.ts', startLine: 1, endLine: 2 }]

/** A workspace-backed agent: the review needs one to check citations against. */
const workspaceAgent = () => ({ id: 'agent-1', session: { header: { cwd: WORKSPACE_ROOT } } }) as unknown as Agent

describe('candidateDigest calculation', () => {
  it('computes a stable deterministic digest for the same candidate', () => {
    const candidate1 = makeCandidate()
    const candidate2 = makeCandidate()
    const digest1 = candidateDigest(candidate1)
    const digest2 = candidateDigest(candidate2)
    expect(digest1).toBe(digest2)
    expect(digest1).toMatch(/^[0-9a-f]{64}$/)
  })

  it('normalizes away order.candidateDigest so setting it does not alter the digest', () => {
    const candidate = makeCandidate()
    const rawDigest = candidateDigest(candidate)
    candidate.order.candidateDigest = rawDigest
    const digestAfterSetting = candidateDigest(candidate)
    expect(digestAfterSetting).toBe(rawDigest)
  })

  it('is invariant to random/ephemeral IDs (taskId, order.id, operationId, constraint IDs, source references, acceptance planId/planDigest)', () => {
    const candidate1 = makeCandidate()
    const digest1 = candidateDigest(candidate1)

    // Reconstruct candidate with completely different ephemeral IDs and source refs
    const candidate2 = makeCandidate({
      order: {
        id: WorkOrderId('order-random-999'),
        operationId: OperationId('op-random-888'),
        taskId: TaskId('task-random-777'),
        constraints: [
          { id: 'constraint-diff-1', text: 'Do not break existing API', mandatory: true, provenance: 'inferred', source: { sessionId: SessionId('other-s'), eventSeq: 42, messageId: 'other-m' } },
          { id: 'req-diff-2', text: 'User wants feature X', mandatory: true, provenance: 'user', source: { sessionId: SessionId('s-diff'), eventSeq: 100 } },
          { id: 'req-diff-3', text: 'User wants feature Y', mandatory: true, provenance: 'user', source: { sessionId: SessionId('s-diff-2'), eventSeq: 200 } },
        ],
        acceptance: [
          { id: 'check-x', description: 'Test feature X', mandatory: true, verificationKind: 'test', planId: 'p-1', planDigest: 'd-1' as any },
          { id: 'check-y', description: 'Test feature Y', mandatory: true, verificationKind: 'static-check', planId: 'p-2', planDigest: 'd-2' as any },
        ],
        decisions: [
          { text: 'Use module pattern', source: { sessionId: SessionId('diff-decision-s'), eventSeq: 999 } },
        ],
      },
    })
    const digest2 = candidateDigest(candidate2)
    expect(digest2).toBe(digest1)
  })

  it('changes candidateDigest when any check definition field changes', () => {
    const base = makeCandidate()
    const baseDigest = candidateDigest(base)

    // Command change
    expect(candidateDigest({
      ...base,
      checkDefinitions: [
        { ...base.checkDefinitions[0]!, command: 'pnpm test --bail' },
        base.checkDefinitions[1]!,
      ],
    })).not.toBe(baseDigest)

    // Parser change
    expect(candidateDigest({
      ...base,
      checkDefinitions: [
        { ...base.checkDefinitions[0]!, parser: 'jest' },
        base.checkDefinitions[1]!,
      ],
    })).not.toBe(baseDigest)

    // Kind change (and acceptance matching)
    expect(candidateDigest({
      ...base,
      order: {
        ...base.order,
        acceptance: [
          { id: 'check-x', description: 'Test feature X', mandatory: true, verificationKind: 'static-check' },
          base.order.acceptance[1]!,
        ],
      },
      checkDefinitions: [
        { ...base.checkDefinitions[0]!, kind: 'static-check' },
        base.checkDefinitions[1]!,
      ],
    })).not.toBe(baseDigest)

    // timeoutSeconds change
    expect(candidateDigest({
      ...base,
      checkDefinitions: [
        { ...base.checkDefinitions[0]!, timeoutSeconds: 60 },
        base.checkDefinitions[1]!,
      ],
    })).not.toBe(baseDigest)

    // baseline change
    expect(candidateDigest({
      ...base,
      checkDefinitions: [
        { ...base.checkDefinitions[0]!, baseline: 'no-new-failures' },
        base.checkDefinitions[1]!,
      ],
    })).not.toBe(baseDigest)

    // independent change
    expect(candidateDigest({
      ...base,
      checkDefinitions: [
        { ...base.checkDefinitions[0]!, independent: true },
        base.checkDefinitions[1]!,
      ],
    })).not.toBe(baseDigest)

    // allowedFailures change
    expect(candidateDigest({
      ...base,
      checkDefinitions: [
        { ...base.checkDefinitions[0]!, allowedFailures: ['fail-1'] },
        base.checkDefinitions[1]!,
      ],
    })).not.toBe(baseDigest)
  })

  it('produces a different digest when any candidate field changes', () => {
    const base = makeCandidate()
    const baseDigest = candidateDigest(base)

    // Brief change
    expect(candidateDigest({ ...base, brief: 'Different brief' })).not.toBe(baseDigest)

    // Goal change
    expect(candidateDigest({ ...base, order: { ...base.order, goal: 'Different goal' } })).not.toBe(baseDigest)

    // Allowed paths change
    expect(candidateDigest({ ...base, order: { ...base.order, allowedPaths: ['src/other.ts'] } })).not.toBe(baseDigest)

    // Acceptance change
    expect(candidateDigest({
      ...base,
      order: {
        ...base.order,
        acceptance: [{ id: 'check-z', description: 'Test Z', mandatory: true, verificationKind: 'test' }],
      },
      checkDefinitions: [{ id: 'check-z', description: 'Test Z', command: 'pnpm test tests/z.spec.ts', kind: 'test', parser: 'vitest', definitionPaths: [] }],
    })).not.toBe(baseDigest)

    // Coverage change
    expect(candidateDigest({
      ...base,
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Alternative note'], acceptanceIds: ['check-x'] },
        base.requirementCoverage[1]!,
      ],
    })).not.toBe(baseDigest)

    // Decisions change
    expect(candidateDigest({
      ...base,
      order: {
        ...base.order,
        decisions: [{ text: 'Different decision', source: base.order.decisions[0]!.source }],
      },
    })).not.toBe(baseDigest)

    // Uncertainties change
    expect(candidateDigest({
      ...base,
      order: {
        ...base.order,
        uncertainties: ['Different uncertainty'],
      },
    })).not.toBe(baseDigest)
  })
})

describe('lintPlanReviewCandidate', () => {
  it('accepts a fully valid candidate with matching digest', () => {
    const candidate = makeCandidate()
    candidate.order.candidateDigest = candidateDigest(candidate)
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues).toEqual([])
    expect(() => assertValidPlanReviewCandidate(candidate)).not.toThrow()
  })

  it('rejects candidate when requirement coverage is incomplete for implementation mode', () => {
    // 2 requirements, only 1 coverage item
    const candidate = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Note 0'], acceptanceIds: ['check-x'] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field === 'requirementCoverage' && i.message.includes('requires exactly 2'))).toBe(true)
  })

  it('rejects duplicate requirementIndex in coverage', () => {
    const candidate = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Note 0'], acceptanceIds: ['check-x'] },
        { requirementIndex: 0, implementationNotes: ['Note 0 again'], acceptanceIds: ['check-y'] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('requirementIndex') && i.message.includes('Duplicate coverage'))).toBe(true)
  })

  it('rejects out of bounds requirementIndex in coverage', () => {
    const candidate = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Note 0'], acceptanceIds: ['check-x'] },
        { requirementIndex: 99, implementationNotes: ['Note 99'], acceptanceIds: ['check-y'] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('requirementIndex') && i.message.includes('out of bounds'))).toBe(true)
  })

  it('rejects empty or whitespace-only implementationNotes', () => {
    const candidateEmpty = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: [], acceptanceIds: ['check-x'] },
        { requirementIndex: 1, implementationNotes: ['Note 1'], acceptanceIds: ['check-y'] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateEmpty).some(i => i.field.includes('implementationNotes'))).toBe(true)

    const candidateWhitespace = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['   ', '\t'], acceptanceIds: ['check-x'] },
        { requirementIndex: 1, implementationNotes: ['Note 1'], acceptanceIds: ['check-y'] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateWhitespace).some(i => i.field.includes('implementationNotes'))).toBe(true)
  })

  it('rejects empty acceptanceIds', () => {
    const candidate = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Note 0'], acceptanceIds: [] },
        { requirementIndex: 1, implementationNotes: ['Note 1'], acceptanceIds: ['check-y'] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('acceptanceIds'))).toBe(true)
  })

  it('rejects duplicate acceptanceIds in one coverage item', () => {
    const candidate = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Note 0'], acceptanceIds: ['check-x', 'check-x'] },
        { requirementIndex: 1, implementationNotes: ['Note 1'], acceptanceIds: ['check-y'] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('acceptanceIds') && i.message.includes('Duplicate acceptanceId'))).toBe(true)
  })

  it('rejects acceptanceIds referencing unknown check IDs', () => {
    const candidate = makeCandidate({
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Note 0'], acceptanceIds: ['check-nonexistent'] },
        { requirementIndex: 1, implementationNotes: ['Note 1'], acceptanceIds: ['check-y'] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('acceptanceIds') && i.message.includes('Unknown acceptanceId'))).toBe(true)
  })

  it('rejects mismatched checkDefinitions and order.acceptance', () => {
    const candidate = makeCandidate({
      checkDefinitions: [
        { id: 'check-x', description: 'Test feature X', command: 'pnpm test', kind: 'test', parser: 'vitest', definitionPaths: [] },
        { id: 'check-different-id', description: 'Different ID', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('checkDefinitions') && i.message.includes('does not match'))).toBe(true)
  })

  it('rejects empty decision text', () => {
    const source = { sessionId: SessionId('lead-session'), eventSeq: 1 }
    const candidate = makeCandidate({
      order: {
        decisions: [{ text: '   ', source }],
      },
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('order.decisions') && i.message.includes('non-empty'))).toBe(true)
  })

  it('rejects empty uncertainty text', () => {
    const candidate = makeCandidate({
      order: {
        uncertainties: [''],
      },
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field.includes('order.uncertainties') && i.message.includes('non-empty'))).toBe(true)
  })

  it('rejects mismatched order.candidateDigest', () => {
    const candidate = makeCandidate()
    candidate.order.candidateDigest = '0'.repeat(64) as any
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field === 'order.candidateDigest' && i.message.includes('mismatch'))).toBe(true)
  })

  it('permits empty requirementCoverage in implement mode when there are no user requirements', () => {
    const candidate = makeCandidate({
      order: {
        constraints: [
          { id: 'constraint-0', text: 'Inferred constraint', mandatory: true, provenance: 'inferred', source: { sessionId: SessionId('s'), eventSeq: 1 } },
        ],
      },
      requirementCoverage: [],
    })
    candidate.order.candidateDigest = candidateDigest(candidate)
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues).toEqual([])
  })

  it('rejects non-empty requirementCoverage in implement mode when there are no user requirements', () => {
    const candidate = makeCandidate({
      order: {
        constraints: [],
      },
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['Note'], acceptanceIds: ['check-x'] },
      ],
    })
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues.some(i => i.field === 'requirementCoverage' && i.message.includes('must have empty'))).toBe(true)
  })

  it('does not require coverage for non-implement mode (e.g. explore or text)', () => {
    const candidateExplore = makeCandidate({
      order: {
        mode: 'explore',
      },
      requirementCoverage: [],
    })
    candidateExplore.order.candidateDigest = candidateDigest(candidateExplore)
    expect(lintPlanReviewCandidate(candidateExplore)).toEqual([])

    const candidateText = makeCandidate({
      order: {
        mode: 'text',
      },
      requirementCoverage: [],
    })
    candidateText.order.candidateDigest = candidateDigest(candidateText)
    expect(lintPlanReviewCandidate(candidateText)).toEqual([])
  })

  it('validates PlanReviewCheckDefinition structure fields strictly', () => {
    // Empty command
    const candidateEmptyCommand = makeCandidate({
      checkDefinitions: [
        { id: 'check-x', description: 'Desc', command: '   ', kind: 'test', parser: 'vitest', definitionPaths: [] },
        { id: 'check-y', description: 'Desc', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateEmptyCommand).some(i => i.field.includes('command'))).toBe(true)

    // Empty parser
    const candidateEmptyParser = makeCandidate({
      checkDefinitions: [
        { id: 'check-x', description: 'Desc', command: 'pnpm test', kind: 'test', parser: '' as any, definitionPaths: [] },
        { id: 'check-y', description: 'Desc', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateEmptyParser).some(i => i.field.includes('parser'))).toBe(true)

    // Invalid timeoutSeconds (zero, negative, float)
    for (const invalidTimeout of [0, -10, 1.5]) {
      const candidateBadTimeout = makeCandidate({
        checkDefinitions: [
          { id: 'check-x', description: 'Desc', command: 'pnpm test', kind: 'test', parser: 'vitest', definitionPaths: [], timeoutSeconds: invalidTimeout },
          { id: 'check-y', description: 'Desc', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
        ],
      })
      expect(lintPlanReviewCandidate(candidateBadTimeout).some(i => i.field.includes('timeoutSeconds'))).toBe(true)
    }

    // Invalid baseline
    const candidateBadBaseline = makeCandidate({
      checkDefinitions: [
        { id: 'check-x', description: 'Desc', command: 'pnpm test', kind: 'test', parser: 'vitest', definitionPaths: [], baseline: 123 as any },
        { id: 'check-y', description: 'Desc', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateBadBaseline).some(i => i.field.includes('baseline'))).toBe(true)

    // Invalid independent
    const candidateBadIndep = makeCandidate({
      checkDefinitions: [
        { id: 'check-x', description: 'Desc', command: 'pnpm test', kind: 'test', parser: 'vitest', definitionPaths: [], independent: 'yes' as any },
        { id: 'check-y', description: 'Desc', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateBadIndep).some(i => i.field.includes('independent'))).toBe(true)

    // Invalid allowedFailures
    const candidateBadFailures = makeCandidate({
      checkDefinitions: [
        { id: 'check-x', description: 'Desc', command: 'pnpm test', kind: 'test', parser: 'vitest', definitionPaths: [], allowedFailures: [123] as any },
        { id: 'check-y', description: 'Desc', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateBadFailures).some(i => i.field.includes('allowedFailures'))).toBe(true)

    // Kind mismatch with acceptance
    const candidateKindMismatch = makeCandidate({
      checkDefinitions: [
        { id: 'check-x', description: 'Desc', command: 'pnpm test', kind: 'static-check', parser: 'vitest', definitionPaths: [] },
        { id: 'check-y', description: 'Desc', command: 'pnpm typecheck', kind: 'static-check', parser: 'exit-code', definitionPaths: [] },
      ],
    })
    expect(lintPlanReviewCandidate(candidateKindMismatch).some(i => i.field.includes('kind'))).toBe(true)
  })

  it('remains purely structural and never emits semantic concern or verdict (separation of concerns)', () => {
    // A candidate with semantically questionable or minimal text still passes Host structural lint
    const candidate = makeCandidate({
      brief: 'x',
      order: {
        goal: 'g',
        decisions: [{ text: 'd', source: { sessionId: SessionId('s'), eventSeq: 1 } }],
        uncertainties: ['u'],
      },
      requirementCoverage: [
        { requirementIndex: 0, implementationNotes: ['n1'], acceptanceIds: ['check-x'] },
        { requirementIndex: 1, implementationNotes: ['n2'], acceptanceIds: ['check-y'] },
      ],
    })
    candidate.order.candidateDigest = candidateDigest(candidate)
    const issues = lintPlanReviewCandidate(candidate)
    expect(issues).toEqual([])
    // Structural lint produces no concerns object or verdict
    expect(issues).not.toHaveProperty('verdict')
    expect(issues).not.toHaveProperty('concerns')
  })
})

describe('parseForemanAssessment strict structural schema validation', () => {
  const candidate = makeCandidate()
  const digest = candidateDigest(candidate)
  candidate.order.candidateDigest = digest

  const inspection = () => [{ path: 'src/feature.ts', startLine: 1, endLine: 2 }]
  const evidence = () => [{ path: 'src/feature.ts', startLine: 1, endLine: 1 }]

  const validReadyObj = () => ({
    schemaVersion: 1,
    candidateDigest: digest,
    verdict: 'ready',
    inspected: inspection(),
    acceptanceAudit: {
      uncoveredRequirements: [],
      weakOracles: [],
      falseGreenScenarios: [],
    },
    decisionChallenges: {
      unsupportedDecisions: [],
      counterexamples: [],
      unresolvedCriticalAssumptions: [],
    },
    materialAmbiguities: [],
  })

  const validFinding = (id = 'f-1') => ({
    id,
    category: 'requirement-coverage',
    severity: 'blocking-concern',
    requirementIndexes: [0],
    decisionIndexes: [0],
    message: 'Requirement 0 is missing validation check',
    suggestedCorrection: 'Add a check covering requirement 0',
    evidence: evidence(),
  })

  it('lets the Foreman read the workspace and run commands, and still tells it not to change anything', () => {
    expect(FOREMAN_SYSTEM_PROMPT).toContain('read, grep and glob')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('run commands')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('do not edit the plan')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('do not fix or write code')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('do not run mutating commands')
    // The old claim of having no command runner is gone: the tool exists and runs.
    expect(FOREMAN_SYSTEM_PROMPT).not.toContain('no command runner')
  })

  it('requires every claim to be bound to a cited file range', () => {
    expect(FOREMAN_SYSTEM_PROMPT).toContain('path')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('startLine')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('endLine')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('must carry a non-empty evidence array')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('must carry a non-empty inspected array')
  })

  it('requires an assessment bound to the submitted candidate', () => {
    expect(FOREMAN_SYSTEM_PROMPT).toContain('Return exactly one JSON object matching ForemanAssessment schema version 1')
    expect(FOREMAN_SYSTEM_PROMPT).toContain('Copy candidateDigest exactly')
  })

  // The cap keeps the assessment inside the request's output budget by construction: a
  // review that overruns that budget is discarded whole, and every policy then reads the
  // discard as approval. The prompt must therefore name the same number the constant does.
  it('bounds the findings the prompt asks for', () => {
    expect(FOREMAN_MAX_FINDINGS).toBe(8)
    expect(FOREMAN_SYSTEM_PROMPT).toContain(`Report at most ${FOREMAN_MAX_FINDINGS} findings`)
  })

  it('parses valid ready assessment when all finding lists are empty', () => {
    const outcome = parseForemanAssessment(JSON.stringify(validReadyObj()), candidate)
    expect(outcome.kind).toBe('ready')
    if (outcome.kind === 'ready') {
      expect(outcome.assessment.verdict).toBe('ready')
      expect(outcome.assessment.candidateDigest).toBe(digest)
    }
  })

  it('parses valid concerns assessment with at least one finding', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    obj.acceptanceAudit.uncoveredRequirements.push(validFinding('f-1') as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('concerns')
    if (outcome.kind === 'concerns') {
      expect(outcome.assessment.verdict).toBe('concerns')
      expect(outcome.assessment.acceptanceAudit.uncoveredRequirements).toHaveLength(1)
    }
  })

  it('rejects markdown code fences', () => {
    const wrapped = '```json\n' + JSON.stringify(validReadyObj()) + '\n```'
    const outcome = parseForemanAssessment(wrapped, candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Markdown code fences')
    }
  })

  it('rejects free prose surrounding JSON', () => {
    const withProse = 'Here is the plan review:\n' + JSON.stringify(validReadyObj())
    const outcome = parseForemanAssessment(withProse, candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('single JSON object without prose')
    }
  })

  it('rejects invalid non-JSON text', () => {
    const outcome = parseForemanAssessment('not valid json {', candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('without prose')
    }
  })

  it('rejects unknown root fields', () => {
    const obj = { ...validReadyObj(), extraField: 'unexpected' }
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Unknown root field in Foreman output: "extraField"')
    }
  })

  it('rejects unknown fields inside finding', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    obj.acceptanceAudit.uncoveredRequirements.push({ ...validFinding('f-1'), rogueField: 123 } as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Unknown field in finding: "rogueField"')
    }
  })

  it('rejects schemaVersion other than 1', () => {
    const obj = { ...validReadyObj(), schemaVersion: 2 }
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Invalid schemaVersion')
    }
  })

  it('rejects candidateDigest mismatch', () => {
    const obj = { ...validReadyObj(), candidateDigest: '0000000000000000000000000000000000000000000000000000000000000000' }
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('candidateDigest mismatch')
    }
  })

  it('rejects invalid verdict string', () => {
    const obj = { ...validReadyObj(), verdict: 'pass' }
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Invalid verdict: "pass"')
    }
  })

  it('rejects ready verdict when findings are present', () => {
    const obj = validReadyObj()
    obj.acceptanceAudit.uncoveredRequirements.push(validFinding('f-1') as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Verdict is "ready" but findings list contains 1 findings')
    }
  })

  it('rejects concerns verdict when findings are empty', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Verdict is "concerns" but no findings were provided')
    }
  })

  it('rejects invalid category enum', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    obj.acceptanceAudit.uncoveredRequirements.push({ ...validFinding('f-1'), category: 'made-up-category' } as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Invalid finding category: "made-up-category"')
    }
  })

  it('rejects invalid severity enum', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    obj.acceptanceAudit.uncoveredRequirements.push({ ...validFinding('f-1'), severity: 'critical' } as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Invalid finding severity: "critical"')
    }
  })

  it('rejects out-of-bounds requirementIndex', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    // Candidate has 2 user requirements (indexes 0 and 1)
    obj.acceptanceAudit.uncoveredRequirements.push({ ...validFinding('f-1'), requirementIndexes: [99] } as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('requirementIndex 99 is out of bounds')
    }
  })

  it('rejects out-of-bounds decisionIndex', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    // Candidate has 1 decision (index 0)
    obj.acceptanceAudit.uncoveredRequirements.push({ ...validFinding('f-1'), decisionIndexes: [5] } as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('decisionIndex 5 is out of bounds')
    }
  })

  it('refuses a ready verdict that cites nothing it inspected', () => {
    const obj: Record<string, unknown> = validReadyObj()
    delete obj.inspected
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('inspected is empty')
    }
    const empty = { ...validReadyObj(), inspected: [] }
    expect(parseForemanAssessment(JSON.stringify(empty), candidate).kind).toBe('unavailable')
  })

  it('refuses a blocking finding that cites no evidence', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    const { evidence: _evidence, ...uncited } = validFinding('f-1')
    obj.acceptanceAudit.uncoveredRequirements.push(uncited as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Blocking-concern findings cite no evidence')
      expect(outcome.reason).toContain('"f-1"')
    }
  })

  it('accepts a warning without evidence, because advice needs no proof', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    const { evidence: _evidence, ...uncited } = validFinding('f-1')
    obj.acceptanceAudit.uncoveredRequirements.push({ ...uncited, severity: 'warning' } as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('concerns')
    if (outcome.kind === 'concerns') {
      expect(outcome.assessment.acceptanceAudit.uncoveredRequirements[0]!.severity).toBe('warning')
    }
  })

  it('rejects a malformed citation instead of ignoring it', () => {
    const backwards = validReadyObj()
    backwards.verdict = 'concerns'
    backwards.acceptanceAudit.uncoveredRequirements.push({
      ...validFinding('f-1'), evidence: [{ path: 'src/feature.ts', startLine: 4, endLine: 2 }],
    } as never)
    const outcome = parseForemanAssessment(JSON.stringify(backwards), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') expect(outcome.reason).toContain('1 <= startLine <= endLine')

    const extra = { ...validReadyObj(), inspected: [{ path: 'src/feature.ts', startLine: 1, endLine: 2, digest: 'x' }] }
    const second = parseForemanAssessment(JSON.stringify(extra), candidate)
    expect(second.kind).toBe('unavailable')
    if (second.kind === 'unavailable') expect(second.reason).toContain('Unknown field in inspected[0]: "digest"')
  })

  it('rejects duplicate finding ids across different categories', () => {
    const obj = validReadyObj()
    obj.verdict = 'concerns'
    obj.acceptanceAudit.uncoveredRequirements.push(validFinding('shared-id') as never)
    obj.decisionChallenges.counterexamples.push(validFinding('shared-id') as never)
    const outcome = parseForemanAssessment(JSON.stringify(obj), candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Duplicate finding id: "shared-id"')
    }
  })
})

describe('NativePlanReviewService execution and fail-open behavior', () => {
  const candidate = makeCandidate()
  const digest = candidateDigest(candidate)
  candidate.order.candidateDigest = digest

  const validReadyObj = () => ({
    schemaVersion: 1,
    candidateDigest: digest,
    verdict: 'ready',
    inspected: INSPECTED(),
    acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
  })

  const validConcernsObj = () => ({
    schemaVersion: 1,
    candidateDigest: digest,
    verdict: 'concerns',
    inspected: INSPECTED(),
    acceptanceAudit: {
      uncoveredRequirements: [{
        id: 'gap-1',
        category: 'requirement-coverage',
        severity: 'blocking-concern',
        requirementIndexes: [0],
        decisionIndexes: [0],
        message: 'Requirement 0 uncovered',
        suggestedCorrection: 'Add check',
        evidence: EVIDENCE(),
      }],
      weakOracles: [],
      falseGreenScenarios: [],
    },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
  })

  function makeService(
    streamFn: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
    foremanConfig?: { route: { provider: string; model: string; reasoningEffort?: string }; maxOutputTokens: number; timeoutMs: number },
    tools?: unknown,
  ) {
    const ctx = {
      llm: {
        stream: (opts: GenerateOptions) => streamFn(opts),
      },
      tools,
    } as unknown as Context
    const agent = workspaceAgent()
    const binding = {
      sessionId: 'agent-1',
      taskId: TaskId('task-1'),
      profile: {
        digest: 'profile-digest',
        foreman: foremanConfig ?? {
          route: { provider: 'test-p', model: 'foreman-m' },
          maxOutputTokens: 2048,
          timeoutMs: 10000,
        },
      },
    } as unknown as SessionBinding
    const auxiliary = new NativeAuxiliaryRequests()
    const service = new NativePlanReviewService(ctx, agent, binding, auxiliary)
    return { service, auxiliary, binding }
  }

  async function* mockTextStream(text: string, finishReason: string = 'stop'): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', text } as StreamChunk
    yield { type: 'finish', reason: { kind: finishReason } } as StreamChunk
  }

  async function* mockTextStreamStreaming(text: string, finishReason: string = 'stop'): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text } as StreamChunk
    yield { type: 'block-end', index: 0, block: { type: 'text', text } } as StreamChunk
    yield { type: 'finish', reason: { kind: finishReason } } as StreamChunk
  }

  const validReadyAssessment = () => ({
    schemaVersion: 1 as const,
    verdict: 'ready' as const,
    inspected: INSPECTED(),
    acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
  })

  it('runs a Hydrogen audit through the normal evidence loop and verifies its final citations', async () => {
    const route = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'high' }
    let calls = 0
    const { service } = makeService(options => streamAgyForeman(options,
      { accessToken: 'fixture', project: 'fixture', model: 'gemini-4-hydrogen-high', version: null },
      async (_url, init) => {
        const request = JSON.parse(String(init?.body))
        // The blocked defect: the backend answers only for the effort-suffixed entity, and a
        // bare base id (or an argon one the warmup mapper rewrote) is not a model.
        expect(request.model).toBe('gemini-4-hydrogen-high')
        expect(request.request).not.toHaveProperty('tools')
        expect(request.request.generationConfig).not.toHaveProperty('thinkingConfig')
        const transcript = JSON.parse(request.request.contents[0].parts[0].text)
        const payload = calls++ === 0 ? { foremanTool: { name: 'read', arguments: {
          file_path: 'src/plan-review.ts', offset: 1, limit: 2,
        } } } : validReadyObj()
        if (calls === 2) expect(transcript.at(-1)).toMatchObject({ role: 'tool', content: [{ type: 'text', text: expect.stringContaining('1') }] })
        return new Response(`data: ${JSON.stringify({ response: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(payload) }] } }] } })}\n\n`)
      },
    ), { route, maxOutputTokens: 16384, timeoutMs: 10000 })
    const outcome = await service.review(candidate)
    expect(calls).toBe(2)
    expect(outcome).toMatchObject({ kind: 'ready', assessment: { inspected: [{ path: 'src/plan-review.ts', digest: expect.stringMatching(/^[a-f0-9]{64}$/) }] } })
  })

  it('fails open with unavailable when foreman profile is not configured', async () => {
    const { service, binding } = makeService(async function* () {}, undefined)
    delete (binding.profile as { foreman?: unknown }).foreman
    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('not configured')
    }
  })

  it('successfully returns ready outcome on valid ready JSON and tags auxiliary request', async () => {
    let capturedOptions: GenerateOptions | undefined
    const { service, auxiliary } = makeService(async function* (options) {
      capturedOptions = options
      yield* mockTextStream(JSON.stringify(validReadyObj()))
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
    // The reviewer inspects the repository: three file tools and the Host's own shell, which
    // is the platform's native one — `bash` here, `pwsh` on Windows.
    expect(capturedOptions?.tools?.map(tool => tool.name)).toEqual(['read', 'grep', 'glob', nativeShellTool])
    expect(capturedOptions?.maxTokens).toBe(2048)
    expect(capturedOptions?.system).toBe(FOREMAN_SYSTEM_PROMPT)
    if (outcome.kind === 'ready') {
      // The approval is bound to code: the Host opened each cited range and recorded the
      // digest of the bytes it read, so the record proves what the reviewer actually saw.
      expect(outcome.assessment.inspected?.[0]).toMatchObject({ path: 'src/plan-review.ts', startLine: 1, endLine: 2 })
      expect(outcome.assessment.inspected?.[0]?.digest).toMatch(/^[0-9a-f]{64}$/)
    }

    const tag = auxiliary.get(capturedOptions!)
    expect(tag).toBeDefined()
    expect(tag?.purpose).toBe('foreman')
    expect(tag?.taskId).toBe('task-1')
    expect(tag?.role).toBe('lead')
  })

  it('successfully returns concerns outcome on valid concerns JSON', async () => {
    const { service } = makeService(async function* () {
      yield* mockTextStream(JSON.stringify(validConcernsObj()))
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('concerns')
    if (outcome.kind === 'concerns') {
      expect(outcome.assessment.verdict).toBe('concerns')
      expect(outcome.assessment.acceptanceAudit.uncoveredRequirements).toHaveLength(1)
      const finding = outcome.assessment.acceptanceAudit.uncoveredRequirements[0]!
      expect(finding.severity).toBe('blocking-concern')
      // A blocking finding must cite code, and the citation is resolved against the real
      // workspace: a range that does not exist would have discarded the whole assessment.
      expect(finding.evidence?.[0]).toMatchObject({ path: 'src/host/plan-review.ts', startLine: 1, endLine: 2 })
      expect(finding.evidence?.[0]?.digest).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('fails open when model finishes with max-tokens', async () => {
    const { service } = makeService(async function* () {
      yield* mockTextStream('{"partial":', 'max-tokens')
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('exceeded maxOutputTokens reservation')
    }
  })

  it('fails open when model stream throws an error', async () => {
    const { service } = makeService(async function* () {
      throw new Error('Connection reset by peer')
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Connection reset by peer')
    }
  })

  it('fails open when model output contains markdown fences or prose', async () => {
    const { service } = makeService(async function* () {
      yield* mockTextStream('```json\n' + JSON.stringify(validReadyObj()) + '\n```')
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('Markdown code fences')
    }
  })

  it('fails open when external signal is aborted', async () => {
    const controller = new AbortController()
    controller.abort('User cancelled')
    const { service } = makeService(async function* () {
      yield* mockTextStream(JSON.stringify(validReadyObj()))
    })

    const outcome = await service.review(candidate, controller.signal)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('User cancelled')
    }
  })

  /**
   * The answer that ended a real review as unavailable: `decisionChallenges` written inside
   * `acceptanceAudit`, which is legal JSON and a wrong shape. Session-2dbc59d5 lost a complete
   * eight-finding audit to it on round 2, after round 1 on the same route had parsed.
   */
  const misnestedConcernsObj = () => {
    const { decisionChallenges, ...rest } = validConcernsObj()
    return { ...rest, acceptanceAudit: { ...rest.acceptanceAudit, decisionChallenges } }
  }

  it('re-asks once for the corrected shape when a section object is nested inside the other', async () => {
    const requests: GenerateOptions[] = []
    const { service, auxiliary } = makeService(async function* (options) {
      requests.push(options)
      yield* mockTextStream(JSON.stringify(requests.length === 1 ? misnestedConcernsObj() : validConcernsObj()))
    })

    const outcome = await service.review(candidate)
    // The audit survives with its findings: nothing was re-judged, only re-shaped.
    expect(outcome.kind).toBe('concerns')
    if (outcome.kind === 'concerns') {
      expect(outcome.assessment.acceptanceAudit.uncoveredRequirements[0]!.id).toBe('gap-1')
      expect(outcome.assessment.decisionChallenges.unsupportedDecisions).toEqual([])
    }

    expect(requests).toHaveLength(2)
    const repair = requests[1]!
    // A repair is a turn of the same review: no tools, the rejected answer still in the
    // transcript, and the Host's own error as the instruction.
    expect(repair.tools).toEqual([])
    expect(repair.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    const instruction = (repair.messages.at(-1) as unknown as { content: { text: string }[] }).content[0]!.text
    expect(instruction).toContain('Unknown field in acceptanceAudit: "decisionChallenges"')
    expect(instruction).toContain('repair of the shape')
    expect(auxiliary.get(repair)?.purpose).toBe('foreman')
  })

  it('reports the defect, not another question, when the repaired answer is still invalid', async () => {
    let calls = 0
    const { service } = makeService(async function* () {
      calls++
      yield* mockTextStream(JSON.stringify(misnestedConcernsObj()))
    })

    const outcome = await service.review(candidate)
    // One repair, never a third attempt: a route that cannot emit the shape is a route to change.
    expect(calls).toBe(2)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('still invalid after one repair request')
      expect(outcome.reason).toContain('Unknown field in acceptanceAudit: "decisionChallenges"')
    }
  })

  it('refuses a repair answer that asks for tools instead of the corrected assessment', async () => {
    const requests: GenerateOptions[] = []
    const arguments_ = JSON.stringify({ file_path: 'src/plan-review.ts', offset: 1, limit: 2 })
    const { service } = makeService(async function* (options) {
      requests.push(options)
      if (requests.length === 1) {
        yield* mockTextStream(JSON.stringify(misnestedConcernsObj()))
        return
      }
      yield { type: 'tool-call-delta', index: 0, id: ToolCallId('read-1'), name: 'read', argumentsDelta: arguments_ } as StreamChunk
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('read-1'), name: 'read', arguments: arguments_ } } as StreamChunk
      yield { type: 'finish', reason: { kind: 'tool-calls' } } as StreamChunk
    })

    const outcome = await service.review(candidate)
    expect(requests).toHaveLength(2)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('answered the repair request with 1 tool call(s)')
    }
  })

describe('native plan review request and stream assembly', () => {
  const candidateWithSchema = () => makeCandidate({ assessmentSchema: foremanAssessmentSchema(),
    userMessages: ['Fix addition in calc.py.'], evidenceSummary: 'Exploration summary: calc.py subtracts' })

  it('sends the schema inside the candidate JSON with the inspection tool table', async () => {
    let seen: GenerateOptions | undefined
    const { service } = makeService(async function* (options) {
      seen = options
      yield* mockTextStreamStreaming(JSON.stringify({ ...validReadyAssessment(), candidateDigest: candidateDigest(candidateWithSchema()) }))
    })
    const outcome = await service.review(candidateWithSchema())
    expect(outcome.kind).toBe('ready')
    expect(seen?.tools?.map(tool => tool.name)).toEqual(['read', 'grep', 'glob', nativeShellTool])
    expect(seen?.system).toBe(FOREMAN_SYSTEM_PROMPT)
    const text = String((seen!.messages[0] as unknown as { content: { type: string; text: string }[] }).content[0]!.text)
    const sent = JSON.parse(text)
    expect(sent.assessmentSchema).toEqual(foremanAssessmentSchema())
    expect(sent.userMessages).toEqual(['Fix addition in calc.py.'])
    expect(sent.evidenceSummary).toContain('calc.py subtracts')
    // The contract travels with the candidate as its own block: the schema is machine-readable,
    // the outline is the same contract a reviewer can actually follow while writing the answer.
    const outline = String((seen!.messages[0] as unknown as { content: { type: string; text: string }[] }).content[1]!.text)
    expect(outline).toBe(FOREMAN_ASSESSMENT_OUTLINE)
  })

  it('joins multiple text blocks in index order without duplicating a streamed block', async () => {
    const digest = candidateDigest(candidate)
    const body = JSON.stringify({ ...validReadyAssessment(), candidateDigest: digest })
    // Three text blocks: deltas for each, interleaved, plus the assembled block-end copy. A
    // naive `text += delta; text += block.text` doubles every block; taking only the first
    // block loses blocks 1 and 2.
    const { service } = makeService(async function* () {
      yield* [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: body.slice(0, 40) },
        { type: 'block-start', index: 1, blockType: 'text' },
        { type: 'text-delta', index: 0, text: body.slice(40, 80) },
        { type: 'text-delta', index: 1, text: body.slice(80, 120) },
        { type: 'block-end', index: 0, block: { type: 'text', text: body.slice(0, 80) } },
        { type: 'text-delta', index: 1, text: body.slice(120) },
        { type: 'block-end', index: 1, block: { type: 'text', text: body.slice(80) } },
        { type: 'finish', reason: { kind: 'stop' } },
      ] as StreamChunk[]
    })
    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
  })

  it('fills a block that streamed no deltas from its block-end copy', async () => {
    const body = JSON.stringify({ ...validReadyAssessment(), candidateDigest: candidateDigest(candidate) })
    const { service } = makeService(async function* () {
      yield* [
        { type: 'text-delta', index: 0, text: body.slice(0, 30) },
        { type: 'block-end', index: 0, block: { type: 'text', text: body.slice(0, 30) } },
        { type: 'block-end', index: 1, block: { type: 'text', text: body.slice(30) } },
        { type: 'finish', reason: { kind: 'stop' } },
      ] as StreamChunk[]
    })
    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
  })

  it('fails open when the route errors or the caller aborts mid-stream', async () => {
    const failing = makeService(async function* () {
      yield { type: 'text-delta', index: 0, text: '{"schemaVersion":1' } as StreamChunk
      throw new Error('route exploded')
    })
    expect((await failing.service.review(candidate)).kind).toBe('unavailable')

    const controller = new AbortController()
    const slow = makeService(async function* () {
      yield { type: 'text-delta', index: 0, text: '{"schemaVersion":1' } as StreamChunk
      controller.abort('cancelled by caller')
    })
    const outcome = await slow.service.review(candidate, controller.signal)
    expect(outcome.kind).toBe('unavailable')
  })
})

/**
 * The review is a loop, not one call: the reviewer asks for tools, the Host executes them
 * against the frozen workspace, and the answers go back into the next request. Without that
 * loop the Foreman could only judge the plan text, and every acceptance claim would be taken
 * on the Lead's word.
 */
describe('foreman inspection loop, citation check and runaway guard', () => {
  /** One assistant turn that asks for a single tool call, as the adapter streams it. */
  const toolCallTurn = (id: string, name: string, args: unknown): StreamChunk[] => {
    const arguments_ = JSON.stringify(args)
    return [
      { type: 'tool-call-delta', index: 0, id: ToolCallId(id), name, argumentsDelta: arguments_ },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(id), name, arguments: arguments_ } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
  }

  type RecordedResult = { toolCallId: string; isError?: boolean; content: { type: string; text?: string }[] }
  const toolResultsOf = (options: GenerateOptions): RecordedResult[] => options.messages
    .filter(message => message.role === 'tool') as unknown as RecordedResult[]

  it('runs one shell command and replays its output into the next request', async () => {
    const requests: GenerateOptions[] = []
    const dispatched: { name: string; arguments: unknown; callId: string }[] = []
    // The Host's tool runtime, reached through `executeSingleTool` — the review runs the
    // command itself, with no model in the loop.
    const tools = {
      execute: async (input: { name: string; arguments: unknown; callId: string }) => {
        dispatched.push(input)
        return { isError: false, content: [{ type: 'text', text: 'FAIL tests/x.spec.ts > adds two numbers' }] }
      },
    }
    const command = 'pnpm exec vitest run tests/x.spec.ts'
    const { service } = makeService(async function* (options) {
      requests.push(options)
      if (requests.length === 1) {
        yield* toolCallTurn('shell-1', nativeShellTool, { command, description: 'run the acceptance test' })
        return
      }
      yield* mockTextStream(JSON.stringify({
        ...validConcernsObj(),
        acceptanceAudit: {
          uncoveredRequirements: [{
            id: 'gap-shell', category: 'acceptance-gap', severity: 'blocking-concern',
            requirementIndexes: [0], decisionIndexes: [0],
            message: 'The acceptance command the plan names fails: FAIL tests/x.spec.ts > adds two numbers',
            suggestedCorrection: 'Fix the addition before claiming requirement 0 is covered',
            evidence: EVIDENCE(),
          }],
          weakOracles: [], falseGreenScenarios: [],
        },
      }))
    }, undefined, tools)

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('concerns')
    // One command, exactly the one the model asked for, dispatched by the Host.
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.name).toBe(nativeShellTool)
    expect(dispatched[0]!.arguments).toEqual({ command, description: 'run the acceptance test' })
    // The turn and its result are both replayed, so the next request sees what the command said.
    expect(requests).toHaveLength(2)
    const second = requests[1]!
    expect(second.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool'])
    const results = toolResultsOf(second)
    expect(results).toHaveLength(1)
    expect(results[0]!.toolCallId).toBe('shell-1')
    expect(results[0]!.isError).toBe(false)
    expect(results[0]!.content[0]!.text).toContain('FAIL tests/x.spec.ts')
    if (outcome.kind === 'concerns') {
      const finding = outcome.assessment.acceptanceAudit.uncoveredRequirements[0]!
      expect(finding.severity).toBe('blocking-concern')
      expect(finding.message).toContain('FAIL tests/x.spec.ts')
      expect(finding.evidence?.[0]?.digest).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('replays reasoning blocks and adapter replayState across Foreman tool turns', async () => {
    const requests: GenerateOptions[] = []
    const replayState = {
      response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'gz', model: 'deepseek-v4.1-flash', stopReason: 'toolUse' },
      blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'tool-call' }],
    }
    const { service } = makeService(async function* (options) {
      requests.push(options)
      if (requests.length === 1) {
        const args = JSON.stringify({ file_path: 'src/plan-review.ts', offset: 1, limit: 2 })
        yield* [
          { type: 'block-start', index: 0, blockType: 'reasoning' },
          { type: 'reasoning-delta', index: 0, text: 'Need to inspect src/plan-review.ts first.' },
          { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Need to inspect src/plan-review.ts first.' } },
          { type: 'block-start', index: 1, blockType: 'tool-call' },
          { type: 'tool-call-delta', index: 1, id: ToolCallId('read-1'), name: 'read', argumentsDelta: args },
          { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('read-1'), name: 'read', arguments: args } },
          { type: 'finish', reason: { kind: 'tool-calls' }, replayState },
        ] as StreamChunk[]
        return
      }
      yield* mockTextStream(JSON.stringify(validReadyObj()))
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
    expect(requests).toHaveLength(2)
    const assistant = requests[1]!.messages[1] as unknown as { role: string; content: readonly unknown[]; source: { replayState?: unknown } }
    expect(assistant.role).toBe('assistant')
    expect(assistant.content).toEqual([
      { type: 'reasoning', text: 'Need to inspect src/plan-review.ts first.' },
      { type: 'tool-call', id: ToolCallId('read-1'), name: 'read', arguments: JSON.stringify({ file_path: 'src/plan-review.ts', offset: 1, limit: 2 }) },
    ])
    expect(assistant.source.replayState).toEqual(replayState)
  })

  it('discards the whole assessment when it cites code that does not exist', async () => {
    const { service } = makeService(async function* () {
      yield* mockTextStream(JSON.stringify({
        ...validReadyObj(),
        inspected: [{ path: 'src/no-such-file.ts', startLine: 1, endLine: 2 }],
      }))
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind === 'unavailable') {
      expect(outcome.reason).toContain('cites src/no-such-file.ts:1-2')
      expect(outcome.reason).toContain('the file does not exist')
      // One unresolvable citation discards the review instead of being dropped on its own:
      // a reviewer that cited a file it never opened has not checked its other claims either.
      expect(outcome.reason).toContain('The whole assessment was discarded')
    }
  })

  it('stops a review that never converges at the inspection cap, then asks for the verdict', async () => {
    let requests = 0
    const seen: GenerateOptions[] = []
    // A reviewer that keeps reading without ever answering: every turn asks for another read.
    const { service } = makeService(async function* (options) {
      seen.push(options)
      requests += 1
      yield* toolCallTurn(`read-${requests}`, 'read', { file_path: 'src/plan-review.ts', offset: 1, limit: 1 })
    })

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind !== 'unavailable') return
    // The cap no longer discards the review silently: the reviewer is asked for its verdict
    // with no tools available, and only a reviewer that ignores that is reported as stuck.
    expect(outcome.reason).toContain('after it was asked to return its')
    expect(outcome.reason).toContain('not converging')
    const finalRequest = seen.at(-1)!
    expect(finalRequest.tools).toEqual([])
    expect(JSON.stringify(finalRequest.messages)).toContain('inspection budget')
    // Exactly one no-tools request is spent: the loop does not ask twice.
    expect(requests).toBe(FOREMAN_MAX_TOOL_CALLS + 2)
  })
})
})

describe('foreman citation verification', () => {
  const assessment = (patch: Partial<ForemanAssessment> = {}): ForemanAssessment => ({
    schemaVersion: 1,
    candidateDigest: 'a'.repeat(64),
    verdict: 'ready',
    inspected: INSPECTED(),
    acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
    ...patch,
  })

  const blockingFinding = (path: string) => ({
    id: 'f-1', category: 'acceptance-gap' as const, severity: 'blocking-concern' as const,
    requirementIndexes: [0], decisionIndexes: [], message: 'the check never runs', suggestedCorrection: 'wire it up',
    evidence: [{ path, startLine: 1, endLine: 2 }],
  })

  it('resolves every cited range and stamps the digest of the bytes it opened', () => {
    const checked = verifyForemanCitations(assessment(), WORKSPACE_ROOT)
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const digest = checked.assessment.inspected?.[0]?.digest
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    // The digest is of the file, not of the range, so two ranges of one file share it.
    const twice = verifyForemanCitations(assessment({
      inspected: [{ path: 'src/plan-review.ts', startLine: 1, endLine: 2 },
        { path: 'src/plan-review.ts', startLine: 3, endLine: 4 }],
    }), WORKSPACE_ROOT)
    expect(twice.ok).toBe(true)
    if (!twice.ok) return
    expect(twice.assessment.inspected?.map(citation => citation.digest)).toEqual([digest, digest])
  })

  it('resolves a finding citation too, and reports the one that does not', () => {
    const cited = verifyForemanCitations(assessment({
      verdict: 'concerns',
      acceptanceAudit: {
        uncoveredRequirements: [blockingFinding('src/plan-review.ts')],
        weakOracles: [], falseGreenScenarios: [],
      },
    }), WORKSPACE_ROOT)
    expect(cited.ok).toBe(true)
    if (cited.ok) {
      expect(cited.assessment.acceptanceAudit.uncoveredRequirements[0]!.evidence?.[0]?.digest).toMatch(/^[0-9a-f]{64}$/)
    }

    const missing = verifyForemanCitations(assessment({
      verdict: 'concerns',
      acceptanceAudit: {
        uncoveredRequirements: [blockingFinding('src/gone.ts')],
        weakOracles: [], falseGreenScenarios: [],
      },
    }), WORKSPACE_ROOT)
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.reason).toContain('finding "f-1" cites src/gone.ts:1-2')
      expect(missing.reason).toContain('the file does not exist')
    }
  })

  it('clamps a range that ends past the last line, and refuses one that starts there', () => {
    // The reviewer writes the range it asked its read for; a read that ran off the end returned
    // every line there is. Session-2dbc59d5 lost a whole third-round audit to exactly this:
    // `sed -n 1,120p` on a 107-line file, cited back as 1-120.
    const lineCount = readFileSync(fileURLToPath(new URL('../src/plan-review.ts', import.meta.url)), 'utf8').split('\n').length
    const overrun = verifyForemanCitations(assessment({
      inspected: [{ path: 'src/plan-review.ts', startLine: 1, endLine: 1_000_000 }],
    }), WORKSPACE_ROOT)
    expect(overrun.ok).toBe(true)
    if (overrun.ok) {
      const citation = overrun.assessment.inspected![0]!
      expect(citation.endLine).toBeLessThanOrEqual(lineCount)
      // The clamp is visible in the record: the digest covers the bytes that really exist.
      expect(citation.digest).toMatch(/^[0-9a-f]{64}$/)
    }

    // A range that starts beyond the last line names nothing, so the assessment is still lost.
    const pastTheEnd = verifyForemanCitations(assessment({
      inspected: [{ path: 'src/plan-review.ts', startLine: 1_000_000, endLine: 1_000_001 }],
    }), WORKSPACE_ROOT)
    expect(pastTheEnd.ok).toBe(false)
    if (!pastTheEnd.ok) expect(pastTheEnd.reason).toContain('the range starts past its end')

    const absolute = verifyForemanCitations(assessment({
      inspected: [{ path: `${WORKSPACE_ROOT}/src/plan-review.ts`, startLine: 1, endLine: 2 }],
    }), WORKSPACE_ROOT)
    expect(absolute.ok).toBe(false)
    if (!absolute.ok) expect(absolute.reason).toContain('the path is absolute')

    const noRoot = verifyForemanCitations(assessment(), undefined)
    expect(noRoot.ok).toBe(false)
    if (!noRoot.ok) expect(noRoot.reason).toContain('no workspace root')
  })
})

describe('plan review candidate composition and assessment schema', () => {
  it('separates a changed plan from a moved workspace when a review is resumed', () => {
    const frozen = makeCandidate()
    // The rebuilt candidate differs only in its workspace binding: same plan, new snapshot.
    // The digest still moves (an approval is bound to the code it was given for) …
    const moved = makeCandidate({ order: { baseSnapshot: SnapshotId('snapshot-moved') } })
    expect(candidateDigest(moved)).not.toBe(candidateDigest(frozen))
    // … but nothing the reviewer read about the plan changed, so a retry may re-review it.
    expect(planDrift(frozen, moved)).toEqual([])
    // A real plan change is named instead, which is what a retry must refuse to dispatch.
    expect(planDrift(frozen, makeCandidate({ brief: 'a different brief' }))).toEqual(['brief'])
    expect(planDrift(frozen, makeCandidate({ userMessages: ['new words from the user'] }))).toEqual(['userMessages'])
    expect(planDrift(frozen, makeCandidate({ order: { allowedPaths: ['calc.py', 'extra.py'] } }))).toEqual(['allowedPaths'])
  })

  it('includes user messages and exploration evidence in the semantic digest', () => {
    const base = makeCandidate()
    const withContext = makeCandidate({ userMessages: ['Fix addition in calc.py.'],
      evidenceSummary: 'Exploration summary: calc.py subtracts\n- calc.py:1-2' })
    expect(candidateDigest(withContext)).not.toBe(candidateDigest(base))
    // Each new input is independently significant: a plan that answers different words is a
    // different plan, and evidence the Lead collected changes what may be treated as known.
    expect(candidateDigest(makeCandidate({ userMessages: ['Fix addition in calc.py.'] }))).not.toBe(candidateDigest(base))
    expect(candidateDigest(makeCandidate({ evidenceSummary: 'anything' }))).not.toBe(candidateDigest(base))
    // Deterministic for equal input.
    expect(candidateDigest(withContext)).toBe(candidateDigest(makeCandidate({ userMessages: ['Fix addition in calc.py.'],
      evidenceSummary: 'Exploration summary: calc.py subtracts\n- calc.py:1-2' })))
  })

  it('keeps the assessment schema out of the semantic digest', () => {
    // The schema is a derived description of the output contract, not a Lead decision; if it
    // moved the digest, every plugin upgrade would look like the Lead changed the plan.
    const base = makeCandidate()
    expect(candidateDigest(makeCandidate({ assessmentSchema: foremanAssessmentSchema() }))).toBe(candidateDigest(base))
  })

  it('accepts a candidate without the optional context fields, for records written earlier', () => {
    const candidate = makeCandidate()
    expect(candidate.userMessages).toBeUndefined()
    expect(lintPlanReviewCandidate(candidate)).toEqual([])
  })

  it('lints malformed optional context fields instead of ignoring them', () => {
    const messages = lintPlanReviewCandidate(makeCandidate({ userMessages: ['ok', '  '] as string[] }))
    expect(messages.map(issue => issue.field)).toContain('userMessages[1]')
    const summary = lintPlanReviewCandidate(makeCandidate({ evidenceSummary: 42 as unknown as string }))
    expect(summary.map(issue => issue.field)).toContain('evidenceSummary')
  })

  it('reports the review loop a build runs, so a stale bundle is answerable, not an experiment', () => {
    // The plugin loads once per process from a built bundle, and the web profile mounts no
    // console exporter: a log line is unreadable and an import check proves only the file on
    // disk. This descriptor is what the plugin records at load and what `/fusion status`
    // reports, so "is the running Host the new build?" has an answer either way.
    expect(foremanReviewLoop()).toEqual({ rounds: 6, reAsk: 2, resumeAfterRestart: 2, taskReviewBudget: 12 })
    expect(foremanReviewLoop()).toEqual({ rounds: FOREMAN_MAX_REVIEW_ROUNDS, reAsk: FOREMAN_AUTO_RETRIES,
      resumeAfterRestart: FOREMAN_INTERRUPTED_RETRIES, taskReviewBudget: FOREMAN_MAX_PLAN_REVIEWS })
  })

  it('separates the failures a retry can fix from the ones it cannot', () => {
    // A shape, citation or transport accident is repaired by asking again: the route answered,
    // it just answered unusably. These are what the Host now retries on its own.
    for (const reason of [
      // The two failures that stalled session-2dbc59d5, verbatim from its review records.
      'Unknown field in acceptanceAudit: "decisionChallenges"',
      'inspected cites tests/fusion-settings-agy.spec.ts:1-120, which does not resolve: the file has 107 lines,'
        + ' so the range is not in it. The whole assessment was discarded because its verdict is not bound to code that exists.',
      'Foreman model stream failed: Connection reset by peer',
      'Invalid JSON in Foreman output: Unexpected token }',
      'interrupted plan review',
    ]) expect(foremanUnavailableIsRetryable(reason)).toBe(true)

    // A setting fails the same way however often it is asked, and a timeout may be a provider
    // outage: re-asking either spends the Lead's whole patience for nothing. Cancellation is not
    // in this list on purpose — the caller's abort arrives as a signal, not as matchable text.
    for (const reason of [
      'Foreman profile is not configured',
      'Invalid API key',
      'quota exhausted for this account',
      'Foreman output exceeded maxOutputTokens reservation (finish reason: max-tokens)',
      'model deepseek-v4.1-flash not found',
      'model timeout',
      // A hang is not a shape accident: the review already produced output and then went quiet,
      // so re-asking restarts the whole audit rather than repairing one answer.
      'Foreman review aborted: gz/deepseek-v4.1-flash stopped answering mid-review',
    ]) expect(foremanUnavailableIsRetryable(reason)).toBe(false)

    // The bound is finite: two re-asks, then the Lead hears about it.
    expect(FOREMAN_AUTO_RETRIES).toBe(2)
  })

  it('declares exactly the plan 7.2 shape with additionalProperties false at every level', () => {
    const schema = foremanAssessmentSchema() as {
      additionalProperties: boolean
      required: string[]
      properties: Record<string, any>
    }
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(['schemaVersion', 'candidateDigest', 'verdict', 'inspected', 'acceptanceAudit', 'decisionChallenges', 'materialAmbiguities'])
    expect(Object.keys(schema.properties).sort()).toEqual(
      ['acceptanceAudit', 'candidateDigest', 'decisionChallenges', 'inspected', 'materialAmbiguities', 'schemaVersion', 'verdict'])
    expect(schema.properties.verdict.enum).toEqual(['ready', 'concerns'])
    expect(schema.properties.schemaVersion.enum).toEqual([1])
    expect(schema.properties.inspected).toMatchObject({
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'startLine', 'endLine'],
      },
    })

    const audit = schema.properties.acceptanceAudit
    expect(audit.additionalProperties).toBe(false)
    expect(audit.required).toEqual(['uncoveredRequirements', 'weakOracles', 'falseGreenScenarios'])

    const challenges = schema.properties.decisionChallenges
    expect(challenges.additionalProperties).toBe(false)
    expect(challenges.required).toEqual(['unsupportedDecisions', 'counterexamples', 'unresolvedCriticalAssumptions'])

    const finding = audit.properties.uncoveredRequirements.items
    expect(finding.additionalProperties).toBe(false)
    expect(finding.required).toEqual(['id', 'category', 'severity', 'requirementIndexes', 'decisionIndexes', 'message', 'suggestedCorrection'])
    expect(finding.properties.category.enum).toEqual(['requirement-coverage', 'acceptance-gap', 'decision-counterexample',
      'unresolved-assumption', 'scope-contradiction', 'material-ambiguity'])
    expect(finding.properties.severity.enum).toEqual(['warning', 'blocking-concern'])
    expect(finding.properties.requirementIndexes).toMatchObject({ type: 'array', items: { type: 'integer' } })
    expect(finding.properties.decisionIndexes).toMatchObject({ type: 'array', items: { type: 'integer' } })
    expect(finding.properties.message.type).toBe('string')
    expect(finding.properties.suggestedCorrection.type).toBe('string')
  })

  it('states every key of that schema in the outline sent with the candidate', () => {
    // The outline duplicates the schema in prose for the reviewer, so a schema change that is
    // not mirrored there would quietly bring back the guessing it exists to remove.
    const schema = foremanAssessmentSchema() as {
      required: string[]
      properties: Record<string, any>
    }
    const names = [
      ...schema.required,
      ...schema.properties.acceptanceAudit.required,
      ...schema.properties.decisionChallenges.required,
      ...schema.properties.inspected.items.required,
      ...schema.properties.acceptanceAudit.properties.uncoveredRequirements.items.required,
    ]
    for (const name of names) expect(FOREMAN_ASSESSMENT_OUTLINE).toContain(`"${name}"`)
    expect(FOREMAN_ASSESSMENT_OUTLINE).toContain('"acceptanceAudit":{"uncoveredRequirements":[<finding>]')
    // The nesting that was got wrong in session-2dbc59d5: the second section closes the first
    // and starts its own, instead of being written inside it.
    expect(FOREMAN_ASSESSMENT_OUTLINE).toContain('"falseGreenScenarios":[<finding>]},"decisionChallenges":{"unsupportedDecisions":[<finding>]')
    expect(FOREMAN_ASSESSMENT_OUTLINE).toContain('are siblings')
  })

})

describe('plan review gate decision', () => {
  const digest = (char: string) => char.repeat(64) as never
  const review = (overrides: Partial<PlanReviewRecord> & { candidateDigest?: never } = {}, at = digest('a')): PlanReviewRecord => ({
    schemaVersion: 1, taskId: 't' as never, workOrderId: 'wo' as never, candidateDigest: at, round: 1,
    route: { provider: 'p', model: 'm' }, requestedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z',
    outcome: 'assessment', assessment: readyAssessment(at as unknown as string), durationMs: 1000, ...overrides,
  } as PlanReviewRecord)
  const readyAssessment = (at: string) => ({
    schemaVersion: 1 as const, candidateDigest: at, verdict: 'ready' as const,
    acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
  })
  const concernsAssessment = (at: string, findings = 2) => ({
    ...readyAssessment(at), verdict: 'concerns' as const,
    materialAmbiguities: Array.from({ length: findings }, (_, i) => ({ id: `f-${i}`, category: 'material-ambiguity' as const,
      severity: 'warning' as const, requirementIndexes: [], decisionIndexes: [], message: `gap ${i}`, suggestedCorrection: 'close it' })),
  })
  const dispositions = (action: 'accepted' | 'overridden', count = 2) => Array.from({ length: count }, (_, i) => action === 'accepted'
    ? { findingId: `f-${i}`, action } as const : { findingId: `f-${i}`, action } as const)
    .map(item => item.action === 'accepted'
      ? { findingId: item.findingId, action: 'accepted' as const, changeSummary: 'revised' }
      : { findingId: item.findingId, action: 'overridden' as const, reason: 'deliberate' })

  it('approves a ready assessment but not an unavailable reviewer', () => {
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews: [review()], resolutions: [] }))
      .toMatchObject({ approved: true })
    expect(planReviewGateDecision({ candidateDigest: digest('a'),
      reviews: [review({ outcome: 'unavailable', assessment: undefined, unavailableReason: 'timeout' })], resolutions: [] }))
      .toMatchObject({ approved: false, reason: 'unavailable' })
  })

  it('does not treat a different digest as approved by an earlier review', () => {
    const decision = planReviewGateDecision({ candidateDigest: digest('b'), reviews: [review()], resolutions: [] })
    expect(decision).toMatchObject({ approved: false, round: 1, reason: 'unreviewed' })
  })

  it('dispatches a round-1 all-override only when the override changed nothing', () => {
    const reviews = [review({ assessment: concernsAssessment(digest('a')) as never })]
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews,
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('overridden') }] }))
      .toMatchObject({ approved: true })
    // Same candidate, but the Lead recorded a revision: the revision still owes round 2, so
    // the reviewed digest is not approved.
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews,
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('overridden'), revisedCandidateDigest: digest('b') }] }))
      .toMatchObject({ approved: false })
    // A revision that resolves to the candidate in hand did change nothing after all: the
    // round-1 override stands for this digest and the plan dispatches without another round.
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews,
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('overridden'), revisedCandidateDigest: digest('a') }] }))
      .toMatchObject({ approved: true })
    // A mix that accepted anything is a claim of change, never an approval.
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews,
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('accepted') }] }))
      .toMatchObject({ approved: false })
  })

  // Severity is the coordinator's business, not the gate's: the gate sees dispositions only.
  // `fusion_delegate` refuses an `overridden` disposition for a blocking concern outright, so
  // a blocking finding never reaches the gate as an all-override. This records that split, so
  // a later refactor cannot quietly move the severity rule into the gate (or drop it there).
  it('leaves the blocking-concern refusal to the coordinator', () => {
    const reviews = [review({ assessment: concernsAssessment(digest('a'), 1) as never })]
    const blocking = concernsAssessment(digest('a'), 1)
    blocking.materialAmbiguities[0]!.severity = 'blocking-concern' as never
    const blockingReview = [review({ assessment: blocking as never })]
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews: blockingReview,
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('overridden', 1) }] }))
      .toMatchObject({ approved: true })
    // A warning-only review closes the same way: the gate's answer does not depend on severity.
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews,
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('overridden', 1) }] }))
      .toMatchObject({ approved: true })
  })

  it('continues round 2 after an interrupted request instead of repeating round 1', () => {
    const decision = planReviewGateDecision({ candidateDigest: digest('b'),
      reviews: [review({ assessment: concernsAssessment(digest('a')) as never })],
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('accepted'), revisedCandidateDigest: digest('b') }] })
    expect(decision).toEqual({ approved: false, round: 2, reason: 'interrupted-review' })
  })

  it('lets a round-2 review close by overriding everything, and not before', () => {
    const reviews = [review({ round: 2, assessment: concernsAssessment(digest('a')) as never })]
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews, resolutions: [] }))
      .toMatchObject({ approved: false })
    expect(planReviewGateDecision({ candidateDigest: digest('a'), reviews,
      resolutions: [{ candidateDigest: digest('a'), round: 2, dispositions: dispositions('overridden') }] }))
      .toMatchObject({ approved: true })
  })

  // The loop runs up to FOREMAN_MAX_REVIEW_ROUNDS: every round before the last sends a repaired
  // plan back for review, and only at the last does overriding everything close the question.
  // The bound is high enough that accepting a finding is normally how a plan is approved; the
  // override exists for an audit with nothing left to say, not as the usual ending.
  it('reaches the last round and stops there', () => {
    expect(FOREMAN_MAX_REVIEW_ROUNDS).toBe(6)

    // An interrupted review continues at the round that was due, one round at a time. A round
    // *before* the last one always continues the sequence rather than closing it.
    expect(planReviewGateDecision({ candidateDigest: digest('b'),
      reviews: [review({ assessment: concernsAssessment(digest('a')) as never })],
      resolutions: [{ candidateDigest: digest('a'), round: 1, dispositions: dispositions('accepted'), revisedCandidateDigest: digest('b') }] }))
      .toMatchObject({ approved: false, round: 2 })
    expect(planReviewGateDecision({ candidateDigest: digest('c'),
      reviews: [review({ round: 2, assessment: concernsAssessment(digest('b')) as never }, digest('b'))],
      resolutions: [{ candidateDigest: digest('b'), round: 2, dispositions: dispositions('accepted'), revisedCandidateDigest: digest('c') }] }))
      .toMatchObject({ approved: false, round: 3 })
    // The five-round case is the one that used to be impossible: a plan repaired five times still
    // owns a sixth review instead of dead-ending a round short of the bound.
    expect(planReviewGateDecision({ candidateDigest: digest('e'),
      reviews: [review({ round: 5, assessment: concernsAssessment(digest('d')) as never }, digest('d'))],
      resolutions: [{ candidateDigest: digest('d'), round: 5, dispositions: dispositions('accepted'), revisedCandidateDigest: digest('e') }] }))
      .toMatchObject({ approved: false, round: 6 })

    // The last round exists, is reached, and closes by overriding everything.
    const last = [review({ round: FOREMAN_MAX_REVIEW_ROUNDS, assessment: concernsAssessment(digest('c')) as never }, digest('c'))]
    expect(planReviewGateDecision({ candidateDigest: digest('c'), reviews: last, resolutions: [] }))
      .toMatchObject({ approved: false })
    expect(planReviewGateDecision({ candidateDigest: digest('c'), reviews: last,
      resolutions: [{ candidateDigest: digest('c'), round: FOREMAN_MAX_REVIEW_ROUNDS, dispositions: dispositions('overridden') }] }))
      .toMatchObject({ approved: true, round: FOREMAN_MAX_REVIEW_ROUNDS })

    // There is no round past the bound: a resolution recorded at the last round does not
    // continue anywhere, and a record claiming a later round is not consulted at all.
    expect(planReviewGateDecision({ candidateDigest: digest('d'),
      reviews: last,
      resolutions: [{ candidateDigest: digest('c'), round: FOREMAN_MAX_REVIEW_ROUNDS, dispositions: dispositions('accepted'), revisedCandidateDigest: digest('d') }] }))
      .toEqual({ approved: false, round: 1, reason: 'unreviewed' })
    expect(planReviewGateDecision({ candidateDigest: digest('d'),
      reviews: [review({ round: FOREMAN_MAX_REVIEW_ROUNDS + 1, assessment: readyAssessment(digest('d')) as never }, digest('d'))], resolutions: [] }))
      .toEqual({ approved: false, round: 1, reason: 'unreviewed' })
  })
})

describe('foreman review budgets: a stall is not the same answer as a slow reviewer', () => {
  const candidate = makeCandidate()
  candidate.order.candidateDigest = candidateDigest(candidate)
  const readyBody = JSON.stringify({
    schemaVersion: 1,
    candidateDigest: candidate.order.candidateDigest,
    verdict: 'ready',
    inspected: INSPECTED(),
    acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
  })

  function serviceFor(
    streamFn: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
    foreman: { route: { provider: string; model: string; reasoningEffort?: string }; maxOutputTokens: number; timeoutMs: number },
    fallback?: { route: { provider: string; model: string }; onStart: () => void },
  ) {
    const ctx = { llm: { stream: (opts: GenerateOptions) => streamFn(opts) } } as unknown as Context
    const binding = {
      sessionId: 'agent-1',
      taskId: TaskId('task-1'),
      profile: { digest: 'profile-digest', foreman },
    } as unknown as SessionBinding
    return new NativePlanReviewService(ctx, workspaceAgent(), binding, new NativeAuxiliaryRequests(), undefined, fallback)
  }

  it('sends the same candidate to the backup reviewer after a zero-output stall', async () => {
    const calls: GenerateOptions[] = []
    const onStart = vi.fn()
    const service = serviceFor(async function* (request) {
      calls.push(request)
      if (request.model === 'silent') {
        await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }))
        return
      }
      expect(onStart).toHaveBeenCalledOnce()
      yield { type: 'text-delta', index: 0, text: readyBody }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { route: { provider: 'gz', model: 'silent' }, maxOutputTokens: 8192, timeoutMs: 250 },
    { route: { provider: 'gz', model: 'backup' }, onStart })

    expect(await service.review(candidate)).toMatchObject({ kind: 'ready' })
    expect(calls.map(request => request.model)).toEqual(['silent', 'backup'])
    expect(calls[1]!.messages[0]?.content).toEqual(calls[0]!.messages[0]?.content)
    expect(calls[1]!.system).toBe(FOREMAN_SYSTEM_PROMPT)
  })

  // The observed failure: the route produced no chunk at all and the call was ended by one
  // flat `TimeoutError` after the whole budget, which reads as approval. A stall must be
  // reported as a stall — the remedy is a different route — and it must not be confused with
  // a reviewer that was still answering when its total budget ran out.
  it('reports a route that never answered as a stall, and names the route', async () => {
    const service = serviceFor(
      async function* () { await new Promise(() => { /* never answers */ }) },
      { route: { provider: 'gz', model: 'slow-flash', reasoningEffort: 'high' }, maxOutputTokens: 8192, timeoutMs: 4_000 },
    )
    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind !== 'unavailable') return
    expect(outcome.reason).toContain('gz/slow-flash')
    expect(outcome.reason).toContain('never started answering')
    // Both attempts are accounted for: silence is the one case worth retrying.
    expect(outcome.reason).toContain('two attempts')
  }, 20_000)

  it('does not retry once the route has started answering', async () => {
    let calls = 0
    const service = serviceFor(
      async function* () {
        calls += 1
        yield { type: 'text-delta', index: 0, text: readyBody.slice(0, 10) } as StreamChunk
        await new Promise(() => { /* stalls after the first chunk */ })
      },
      { route: { provider: 'gz', model: 'chatty', reasoningEffort: 'high' }, maxOutputTokens: 8192, timeoutMs: 4_000 },
    )
    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    // One call: a partial answer is not a stall, and repeating it would double the wait.
    expect(calls).toBe(1)
  }, 20_000)

  it('keeps a slow but responsive review inside the total budget', async () => {
    const service = serviceFor(
      async function* () {
        // Each chunk arrives well after the no-progress budget would have fired had it not
        // been cleared by the first one.
        for (const piece of [readyBody.slice(0, 20), readyBody.slice(20)]) {
          await new Promise(resolve => setTimeout(resolve, 30))
          yield { type: 'text-delta', index: 0, text: piece } as StreamChunk
        }
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      },
      { route: { provider: 'gz', model: 'steady' }, maxOutputTokens: 8192, timeoutMs: 30_000 },
    )
    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
  }, 20_000)

  it('says the total budget was spent while streaming, not that the route was silent', async () => {
    const service = serviceFor(
      async function* () {
        yield { type: 'text-delta', index: 0, text: '{"schemaVersion":1' } as StreamChunk
        await new Promise(resolve => setTimeout(resolve, 200))
      },
      { route: { provider: 'gz', model: 'crawler' }, maxOutputTokens: 8192, timeoutMs: 150 },
    )
    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind !== 'unavailable') return
    expect(outcome.reason).toContain('150ms')
    expect(outcome.reason).toContain('while still streaming')
  }, 20_000)

  it('keeps a caller cancellation out of the retry path', async () => {
    const controller = new AbortController()
    let calls = 0
    const service = serviceFor(
      async function* () {
        calls += 1
        controller.abort('User cancelled')
        await new Promise(() => { /* ends on the signal */ })
      },
      { route: { provider: 'gz', model: 'any' }, maxOutputTokens: 8192, timeoutMs: 4_000 },
    )
    const outcome = await service.review(candidate, controller.signal)
    expect(outcome.kind).toBe('unavailable')
    if (outcome.kind !== 'unavailable') return
    expect(outcome.reason).toContain('User cancelled')
    expect(calls).toBe(1)
  }, 20_000)
})

describe('foreman review clock: time follows the work', () => {
  const candidate = makeCandidate()
  candidate.order.candidateDigest = candidateDigest(candidate)
  const readyBody = JSON.stringify({
    schemaVersion: 1,
    candidateDigest: candidate.order.candidateDigest,
    verdict: 'ready',
    inspected: INSPECTED(),
    acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
  })

  /**
   * The same service, with a base window short enough to observe renewal.
   *
   * A review's window is renewed by completed tool calls, which are real round trips: at the
   * production two-minute base, "extended" and "not extended" differ only after two minutes of
   * waiting. The base is the one number a test may shorten.
   */
  function serviceWithBase(
    streamFn: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
    foreman: { route: { provider: string; model: string; reasoningEffort?: string }; maxOutputTokens: number; timeoutMs?: number },
    baseBudgetMs: number,
    tools?: unknown,
  ) {
    const ctx = { llm: { stream: (opts: GenerateOptions) => streamFn(opts) }, tools } as unknown as Context
    const binding = {
      sessionId: 'agent-1',
      taskId: TaskId('task-1'),
      profile: { digest: 'profile-digest', foreman },
    } as unknown as SessionBinding
    return new NativePlanReviewService(ctx, workspaceAgent(), binding, new NativeAuxiliaryRequests(), baseBudgetMs)
  }

  const toolCallTurn = (id: string, name: string, args: unknown): StreamChunk[] => {
    const arguments_ = JSON.stringify(args)
    return [
      { type: 'tool-call-delta', index: 0, id: ToolCallId(id), name, argumentsDelta: arguments_ },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(id), name, arguments: arguments_ } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
  }

  // The failure this replaces: a review that was reading the repository at ~115 tokens/s was
  // killed at a fixed five minutes with sixteen completed turns and twenty-one tool calls, so
  // the one thing it had proved — that it was working — bought it nothing.
  it('keeps a review alive past its base window once a tool call has been completed', async () => {
    let turn = 0
    const service = serviceWithBase(async function* () {
      turn += 1
      if (turn === 1) {
        yield* toolCallTurn('read-1', 'read', { file_path: 'src/plan-review.ts', offset: 1, limit: 1 })
        return
      }
      // A first chunk proves the route is answering, then the turn streams on well past the
      // base window. Only the completed tool call can have moved the deadline.
      yield { type: 'text-delta', index: 0, text: readyBody.slice(0, 10) } as StreamChunk
      await new Promise(resolve => setTimeout(resolve, 250))
      yield { type: 'text-delta', index: 0, text: readyBody.slice(10) } as StreamChunk
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
    }, { route: { provider: 'gz', model: 'worker' }, maxOutputTokens: 8192, timeoutMs: 5_000 }, 80)

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
  }, 20_000)

  // Renewal is not a licence to run forever: the configured ceiling is the longest the Lead is
  // ever made to wait, and a review that keeps calling tools still ends there. The work here is
  // a slow command rather than a slow model turn, because only command time is a real round
  // trip at test scale — a model turn stretched to the same duration would be measured against
  // a stall window derived from the window it is spending.
  it('keeps a quarter of a configured ceiling for the verdict', async () => {
    let calls = 0
    const seen: GenerateOptions[] = []
    const tools = {
      execute: async () => {
        await new Promise(resolve => setTimeout(resolve, 30))
        return { isError: false, content: [{ type: 'text', text: 'ok' }] }
      },
    }
    const service = serviceWithBase(async function* (options) {
      seen.push(options)
      calls += 1
      // The last inspection is answered with the assessment instead of another command: the
      // review ends with what it already read rather than at the ceiling with nothing.
      if (options.tools?.length === 0) {
        yield { type: 'text-delta', index: 0, text: readyBody } as StreamChunk
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
        return
      }
      yield* toolCallTurn(`shell-${calls}`, nativeShellTool, { command: 'pnpm test', description: 'run the suite' })
    }, { route: { provider: 'gz', model: 'crawler' }, maxOutputTokens: 8192, timeoutMs: 2_000 }, 400, tools)

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
    expect(seen.at(-1)!.tools).toEqual([])
    // The review was allowed to inspect first; the cap on inspections is what ended it.
    expect(calls).toBeGreaterThan(1)
  }, 20_000)

  // A combo may configure no ceiling at all. Then the review ends on its own verdict: the
  // only thing that stops it is silence, the inspection cap, or the user cancelling.
  it('keeps renewing with no configured ceiling', async () => {
    let turn = 0
    const service = serviceWithBase(async function* () {
      turn += 1
      if (turn === 1) {
        yield* toolCallTurn('read-1', 'read', { file_path: 'src/plan-review.ts', offset: 1, limit: 1 })
        return
      }
      yield { type: 'text-delta', index: 0, text: readyBody.slice(0, 10) } as StreamChunk
      // Well past the base window: only renewal can keep this review alive.
      await new Promise(resolve => setTimeout(resolve, 250))
      yield { type: 'text-delta', index: 0, text: readyBody.slice(10) } as StreamChunk
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
    }, { route: { provider: 'gz', model: 'worker' }, maxOutputTokens: 8192 }, 60)

    const outcome = await service.review(candidate)
    expect(outcome.kind).toBe('ready')
  }, 20_000)

  it('extends by work and never past its ceiling', () => {
    const clock = new ForemanReviewClock(1_000, 50)
    try {
      expect(clock.remainingMs).toBeLessThanOrEqual(50)
      clock.extend(600)
      expect(clock.remainingMs).toBeGreaterThan(500)
      clock.extend(10_000)
      expect(clock.remainingMs).toBeLessThanOrEqual(1_000)
      expect(clock.signal.aborted).toBe(false)
    } finally { clock.dispose() }
  })

  it('aborts its own signal when the window runs out', async () => {
    const clock = new ForemanReviewClock(40, 40)
    try {
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(clock.signal.aborted).toBe(true)
      // Renewal after the deadline cannot resurrect a review that already ended.
      clock.extend(10_000)
      expect(clock.signal.aborted).toBe(true)
    } finally { clock.dispose() }
  })

  it('starts the base window inside the ceiling a combo may configure', () => {
    expect(FOREMAN_BASE_BUDGET_MS).toBeGreaterThan(0)
    expect(FOREMAN_TOOL_CALL_BUDGET_MS).toBeGreaterThan(0)
    expect(FOREMAN_BASE_BUDGET_MS).toBeLessThan(FOREMAN_TIMEOUT_MS.max)
    expect(FOREMAN_MAX_TOOL_CALLS).toBe(120)
  })
})

describe('foreman command limit: one command cannot outlive the review', () => {
  it('stops a command at its own limit and says which limit it was', async () => {
    let seen: AbortSignal | undefined
    const tools = {
      execute: (input: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        seen = input.signal
        input.signal?.addEventListener('abort', () => reject(new Error('command aborted')), { once: true })
      }),
    }
    const result = await executeForemanTool(
      nativeShellTool,
      JSON.stringify({ command: 'find / -name nothing', description: 'search the whole filesystem' }),
      {
        root: WORKSPACE_ROOT, tools: tools as never, agent: workspaceAgent(), signal: undefined,
        callIdPrefix: 'foreman:task-1', nextCallId: () => '1', commandTimeoutMs: 30,
      },
    )
    expect(result.isError).toBe(true)
    expect(result.text).toContain('30ms limit')
    // The limit reaches the command as an abort, not as a promise nobody is waiting for.
    expect(seen?.aborted).toBe(true)
  }, 20_000)

  it('still lets the review itself cancel a running command', async () => {
    const review = new AbortController()
    const tools = {
      execute: (input: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('review cancelled')), { once: true })
      }),
    }
    const pending = executeForemanTool(
      nativeShellTool,
      JSON.stringify({ command: 'sleep 600', description: 'wait forever' }),
      {
        root: WORKSPACE_ROOT, tools: tools as never, agent: workspaceAgent(), signal: review.signal,
        callIdPrefix: 'foreman:task-1', nextCallId: () => '1', commandTimeoutMs: 60_000,
      },
    )
    review.abort('User cancelled')
    const result = await pending
    // The command limit is not what ended this one, so it must not claim to be.
    expect(result.isError).toBe(true)
    expect(result.text).not.toContain('limit one review command may run')
  }, 20_000)
})

/**
 * What the Lead is told about a `concerns` verdict.
 *
 * The verdict notice is the only thing that starts the Lead's next turn, and the dispositions
 * it must return are keyed by finding id. A notice that reported only a count left the Lead
 * with nothing it could legally answer — it guessed an id the Host rejected, or re-submitted
 * the unchanged plan — so the findings have to travel with the sentence that announces them.
 */
describe('foreman findings as the Lead has to read them', () => {
  const finding = (overrides: Partial<ForemanFinding> = {}): ForemanFinding => ({
    id: 'f-1', category: 'acceptance-gap', severity: 'blocking-concern',
    requirementIndexes: [0], decisionIndexes: [], message: 'the check cannot fail',
    suggestedCorrection: 'assert on the parsed count', ...overrides,
  })

  it('keeps the id, the severity, the correction and where it showed up', () => {
    const summary = summarizeForemanFinding(finding({
      evidence: [{ path: 'src/a.ts', startLine: 10, endLine: 20, digest: 'x' as never }],
    }))
    expect(summary).toEqual({
      id: 'f-1', category: 'acceptance-gap', severity: 'blocking-concern',
      message: 'the check cannot fail', suggestedCorrection: 'assert on the parsed count',
      evidence: [{ path: 'src/a.ts', startLine: 10, endLine: 20 }],
    })
    // The citation digest is proof for the ledger, not something the Lead can act on.
    expect('digest' in summary.evidence[0]!).toBe(false)
  })

  it('writes one line per finding, with the id the dispositions must name', () => {
    const lines = formatForemanFindings([
      finding({ id: 'f-1', evidence: [{ path: 'src/a.ts', startLine: 10, endLine: 20 }] }),
      finding({ id: 'f-2', severity: 'warning', category: 'material-ambiguity', message: 'two readings',
        suggestedCorrection: '', evidence: undefined }),
    ])
    expect(lines[0]).toContain('[f-1]')
    expect(lines[0]).toContain('blocking-concern')
    expect(lines[0]).toContain('src/a.ts:10-20')
    expect(lines[0]).toContain('the check cannot fail')
    expect(lines[0]).toContain('fix: assert on the parsed count')
    expect(lines[1]).toContain('[f-2]')
    expect(lines[1]).toContain('two readings')
    // No correction to offer is not a reason to print an empty one.
    expect(lines[1]).not.toContain('fix:')
  })

  it('stops at the ceiling the reviewer is held to', () => {
    const many = Array.from({ length: 12 }, (_, i) => finding({ id: `f-${i}` }))
    expect(formatForemanFindings(many)).toHaveLength(8)
    expect(formatForemanFindings(many, 3)).toHaveLength(3)
  })

  it('finds every section of the assessment, in the reviewer\'s order', () => {
    const assessment = {
      schemaVersion: 1 as const, candidateDigest: 'd', verdict: 'concerns' as const, inspected: [],
      acceptanceAudit: {
        uncoveredRequirements: [finding({ id: 'a' })], weakOracles: [finding({ id: 'b' })],
        falseGreenScenarios: [finding({ id: 'c' })],
      },
      decisionChallenges: {
        unsupportedDecisions: [finding({ id: 'd' })], counterexamples: [finding({ id: 'e' })],
        unresolvedCriticalAssumptions: [finding({ id: 'f' })],
      },
      materialAmbiguities: [finding({ id: 'g' })],
    }
    expect(collectForemanFindings(assessment).map(item => item.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
  })
})
