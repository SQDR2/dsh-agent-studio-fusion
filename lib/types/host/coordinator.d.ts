import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { Digest, ForemanDisposition, FusionEvent, PairProfile, PhysicalRoute, PlanReviewCandidate, RequirementCoverage, Role, TaskId } from '../contracts.js';
import { type PlanReviewModule } from '../plan-review.js';
import { WorkspaceWriteLease } from '../execution/write-lease.js';
import type { ResolvedProfile } from '../profile/resolve.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import type { TaskState } from '../task/state.js';
import type { DeletionBlocker } from '../task/deletion.js';
import { BindingRepository } from './bindings.js';
import type { SessionBinding } from './bindings.js';
import type { CheckDefinition } from './native-checks.js';
import { NativeFusionScopes } from './native-scopes.js';
import { NativeModelControl } from './native-model-control.js';
import { NativeWorkflow } from './native-workflow.js';
import { NativeRoleSandbox } from './native-role-sandbox.js';
import { NativeOnDemandContext } from './native-on-demand-context.js';
import { NativeTaskContext } from './native-task-context.js';
import { NativeApprovals } from './native-approvals.js';
import { NativeEffects } from './native-effects.js';
import { NativeAuxiliaryRequests } from './native-auxiliary.js';
import { NativeCacheKeepalive } from './native-keepalive.js';
import type { KeepaliveClock } from './native-keepalive.js';
import { NativeWorkerTransport } from './native-worker.js';
import { NativeFusionActivity } from './native-activity.js';
import { CachePolicy } from './cache-policy.js';
import type { ChangeBase } from './change-evidence.js';
import type { AcpWorkerFacts } from './acp/bridge.js';
export interface CoordinatorOptions {
    profile: ResolvedProfile;
    workerTools: readonly string[];
    /** Must validate existing authorization and durably reserve this actual request. */
    authorizeRequest(agent: Agent, binding: SessionBinding, role: Role, turn: number, step: number): void;
    /** Actual native stream admission, including auxiliary compaction calls. */
    resumeAuthorization?(binding: SessionBinding): string;
    reserveRequest?(request: GenerateOptions, binding: SessionBinding, role: Role): void;
    leaseRoot?: string;
    maxWorkerSteps?: number;
    maxReworkRounds?: number;
    commandMaxSeconds?: number;
    /** Test clock only; production retains the recovered fixed schedule. */
    keepaliveClock?: KeepaliveClock;
    /** Optional plan review service factory for testing/custom auditor injection. */
    planReview?: (agent: Agent, binding: SessionBinding) => PlanReviewModule;
    /**
     * The ACP route names this deployment configured. A Worker dispatched on one
     * runs as an agent process whose only Host tools arrive through the ACP bridge;
     * everything else is a model route. Read per dispatch, never cached by callers.
     */
    acpRoutes?(): ReadonlySet<string>;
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
    currentReviewer?(binding: SessionBinding): {
        foreman: PairProfile['foreman'];
    } | undefined;
    /**
     * Whether an ACP route refuses every Host tool to a text order. `AcpToolBridge`
     * answers `undefined` from its grant decision for `mode: 'text'`, so with the
     * bridge installed a text order there cannot even reach `fusion_submit_result`,
     * let alone a file tool. The plugin wires this to its own install state.
     */
    grantsNoToolsInText?: boolean;
}
/** At least a sentence that is not a stock stub. */
export declare function substantiveReview(reason: string): boolean;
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
export declare function blockedNoticeText(role: Role, reason: string, reconcile?: boolean): string;
type LooseCheck = {
    command: string;
    id?: string;
    description?: string;
    parser?: CheckDefinition['parser'];
    kind?: CheckDefinition['kind'];
    timeoutSeconds?: number;
    definitionPaths?: readonly string[];
    baseline?: CheckDefinition['baseline'];
    independent?: boolean;
};
/** Fill the defaults a Lead may omit; an explicit test kind without a parser still fails in freezeChecks. */
export declare function normalizeChecks(raw: readonly LooseCheck[]): CheckDefinition[];
/** Consecutive read-only calls allowed before a model must act; the Lead delegates broad reading. */
export declare const READ_STREAK: Record<Role, number>;
/** A few lines stay natural for the Lead; anything larger goes to the Sidekick. */
export declare const LEAD_DIRECT_WRITE: {
    readonly perCall: 30;
    readonly perTask: 80;
};
/** Lines a Lead tool call would write; 0 for reads and ordinary commands. */
export declare function directWriteLines(exec: Readonly<ToolExecution>): number;
/**
 * The Worker is the cheap model: a real task needs room to explore, run and fix.
 * Stopping it early pushes work back to the expensive Lead or the user.
 */
export declare const DEFAULT_POLICY: {
    readonly maxWorkerSteps: 150;
    readonly maxReworkRounds: 3;
    readonly commandMaxSeconds: 600;
};
/**
 * A declared runtime outlives the Worker's report, so the Host bounds its life: a
 * forgotten dev server must not survive the task. Long builds stay under the
 * ordinary command deadline instead of this one.
 */
export declare const DEFAULT_RETAINED_MINUTES = 30;
export declare const MAX_RETAINED_MINUTES = 240;
interface DelegateInput {
    goal: string;
    brief: string;
    constraints: string[];
    allowedPaths: string[];
    checks: CheckDefinition[];
    block?: boolean;
    /** Verbatim quotes of the user's hard requirements; frozen as user-provenance constraints. */
    requirements?: string[];
    /** Authority actions the Lead grants for this work order; anything else stays refused on the Worker's shell. */
    authority?: readonly string[];
    /** Let the Worker declare a background process that outlives its report (dev server, watcher). */
    preserveRuntime?: boolean;
    /** Lead-authored explicit decisions for this plan. Non-empty strings. */
    decisions?: string[];
    /** Lead-authored unresolved uncertainties or assumptions. Non-empty strings. */
    uncertainties?: string[];
    /** Mapping from 0-based requirement indexes to implementation notes and acceptance check IDs. */
    requirementCoverage?: RequirementCoverage[];
    /** Dispositions addressing Foreman plan review findings from a previous round. */
    foremanDispositions?: ForemanDisposition[];
}
/** Whitespace-insensitive, otherwise exact: a requirement must be the user's own words. */
export declare const normalizeQuote: (text: string) => string;
/** Literal code spans (`like this`) a requirement asks for; a candidate that omits them gets flagged. */
export declare const literalSpans: (text: string) => string[];
export interface RewrittenTest {
    path: string;
    /** Original lines no longer present in the file. */
    removedLines?: number;
    deleted?: boolean;
    /** Widened into scope after the change: no original bytes exist to compare against. */
    unavailableBase?: boolean;
}
/**
 * Existing test files whose original lines were removed or changed (pure additions are not listed). A Worker
 * that rewrites an old test to fit its change hides a regression the maintainers' test would catch
 * (round 4, canvasapi): the Lead must look at these before accepting.
 */
export declare function rewrittenTests(store: SqliteFusionStore, taskId: TaskId, root: string, changeBase: ChangeBase | undefined, changes: readonly string[]): RewrittenTest[];
/** Rework rounds after which a still-failing work order unlocks Lead takeover (enforced-v3). */
export declare const ESCALATE_AFTER_REWORKS = 2;
/** Lead takeover submissions allowed per escalated work order. */
export declare const MAX_LEAD_SUBMISSIONS = 3;
/** Native AgentLoop owns work; optional auxiliary calls use the public LLM service. */
export declare class FusionCoordinator {
    #private;
    readonly ctx: Context;
    readonly store: SqliteFusionStore;
    readonly options: CoordinatorOptions;
    readonly bindings: BindingRepository;
    readonly scopes: NativeFusionScopes;
    readonly transport: NativeWorkerTransport;
    readonly activity: NativeFusionActivity;
    readonly leases: WorkspaceWriteLease;
    readonly taskContext: NativeTaskContext;
    readonly onDemand: NativeOnDemandContext;
    readonly approvals: NativeApprovals;
    readonly effects: NativeEffects;
    readonly keepalive: NativeCacheKeepalive;
    /** Per-model cache keepalive settings, evidence and defaults (shared with the settings API). */
    readonly cachePolicy: CachePolicy;
    readonly modelControl: NativeModelControl;
    readonly workflow: NativeWorkflow;
    readonly roleSandbox: NativeRoleSandbox;
    constructor(ctx: Context, store: SqliteFusionStore, options: CoordinatorOptions);
    get auxiliary(): NativeAuxiliaryRequests;
    state(id: TaskId): TaskState;
    /**
     * Why a task still owns live work in this Host process, or `undefined` when it
     * owns none. This answers the deletion question that persisted state cannot:
     * `control.mode` and `phase` only ever record what a running process last
     * appended, so a task whose process was replaced keeps `mode: 'running'`
     * forever. The registries below are the truth about what runs *now*.
     *
     * Read-only and side-effect free: it may be called from the delete route.
     */
    liveWork(id: TaskId): DeletionBlocker | undefined;
    append<T extends FusionEvent['type']>(id: TaskId, type: T, payload: Extract<FusionEvent, {
        type: T;
    }>['payload']): TaskState;
    owner(agent: Agent): {
        binding: SessionBinding;
        role: Role;
    } | undefined;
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
    acpWorkerFacts(agent: Agent): AcpWorkerFacts | undefined;
    select(agent: Agent, resolved?: ResolvedProfile): Promise<void>;
    /**
     * Re-pin this Agent's frozen physical route after a caller recorded the virtual selection.
     *
     * 0.2.2 fixes the route at step preparation, so the physical selection has to be the newest
     * one recorded before that read. A no-op while no Fusion scope is installed.
     */
    pinRoute(agent: Agent): void;
    /** Only at idle selection or native running reservation, before prompt assembly. */
    selectBeforeAssembly(agent: Agent, resolved: ResolvedProfile): void;
    clear(agent: Agent): Promise<void>;
    /** Whether this task's Worker is dispatched over an ACP route (an agent process, not a model route). */
    acpRunsWorker(binding: SessionBinding): boolean;
    wait(agent: Agent, exec: ToolRunContext): Promise<string>;
    /** Only the registered human command calls this; it is not a model tool. */
    authorizeExploration(agent: Agent, commandId: string, scope: string): void;
    /** Authorize the next attempt or bypass of exactly the failed candidate and round. */
    authorizeForemanRecovery(agent: Agent, commandId: string, action: 'retry' | 'skip', options?: {
        route?: PhysicalRoute;
        note?: string;
    }): void;
    delegate(agent: Agent, args: DelegateInput, exec: ToolRunContext, mode?: 'explore' | 'implement' | 'text', expectedDigest?: Digest, 
    /**
     * What the review was given, when this call resumes it: the candidate itself when the
     * document stored it, the round it was in, and the user message the plan was written
     * against (the only plan input not carried in `args`).
     */
    frozenReview?: {
        candidate?: PlanReviewCandidate;
        round: number;
        sourceSeq: number;
    }): Promise<string>;
    rework(agent: Agent, feedback: string, exec: ToolRunContext, block?: boolean, checks?: readonly CheckDefinition[], addAllowedPaths?: readonly string[], authority?: readonly string[]): Promise<string>;
    review(agent: Agent, decision: 'accept' | 'rework' | 'needs-decision', reason: string, exec: ToolRunContext, verdicts?: readonly {
        index: number;
        met: boolean;
        evidence: string;
    }[]): Promise<string>;
    pause(agent: Agent): Promise<void>;
    resume(agent: Agent, authorizationId: string): Promise<void>;
    /** Human command only. Never exposed as an LLM tool or triggered by a dead PID alone. */
    reconcile(agent: Agent, inspection: {
        commandId: string;
        note: string;
        effectsStopped?: boolean;
    }): Promise<void>;
    close(): Promise<void>;
}
export {};
