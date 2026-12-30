import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type { ArtifactId, OperationId, TaskId, WorkOrderId } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
export interface PlanMode {
    get(agent: Agent): {
        active: boolean;
        pending?: boolean;
    };
    set(agent: Agent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop';
}
/** Snapshot of human-originated activity that must stay unchanged for a plan approval to remain valid. */
export interface HumanActivity {
    readonly seq: number;
    readonly steering: string;
}
export interface PlanSubmissionRecord {
    readonly revision: number;
    readonly digest: string;
    readonly callId: string;
    readonly outcome: 'approved' | 'feedback' | 'dismissed' | 'stale';
    readonly at: string;
}
/** A plan submission bound before the native review starts, so a late result cannot authorize a newer plan. */
export interface PendingPlanSubmission {
    readonly revision: number;
    readonly digest: string;
    readonly callId: string;
    readonly planArtifactId: ArtifactId;
    readonly userSeq: number;
    readonly steering: string;
    readonly at: string;
}
export interface ApprovedPlanReceipt {
    readonly revision: number;
    readonly digest: string;
    readonly callId: string;
    readonly planArtifactId: ArtifactId;
    readonly userSeq: number;
    readonly steering: string;
    readonly approvedAt: string;
    readonly consumedByOperationId?: OperationId;
    readonly consumedByOrderId?: WorkOrderId;
}
export interface PlanStateRecord {
    readonly schemaVersion: 1;
    readonly taskId: TaskId;
    readonly entered: boolean;
    /** Last observed native plan-mode selection; false means the mode was left (manually or by approval). */
    readonly active?: boolean;
    readonly revision: number;
    readonly lastSubmitted?: PlanSubmissionRecord;
    readonly pending?: PendingPlanSubmission;
    readonly approved?: ApprovedPlanReceipt;
}
export interface BoundApprovedPlan {
    readonly revision: number;
    readonly digest: string;
    readonly approvalCallId: string;
    readonly planArtifactId: ArtifactId;
}
export declare const EXIT_PLAN_MODE = "exit_plan_mode";
export declare const FUSION_PLAN_TOOL = "fusion_plan";
export declare function nativePlan(ctx: Context): PlanMode | undefined;
export declare function planning(ctx: Context, agent: Agent, presenting?: boolean): boolean;
export declare function progressOnly(message: {
    readonly content?: readonly {
        readonly type?: string;
        readonly text?: string;
    }[];
} | undefined): boolean;
/** Explicit resume phrases do not amend an already approved plan. */
export declare function isRecoveryMessage(message: {
    readonly content?: readonly {
        readonly type?: string;
        readonly text?: string;
    }[];
    readonly source?: {
        readonly kind?: string;
    };
} | undefined): boolean;
/** Whether a message came from the human user rather than an automatic wake or plugin notice. */
export declare function isHumanMessage(message: {
    readonly source?: {
        readonly kind?: string;
    };
} | undefined): boolean;
/** A human message that may change the plan's scope (progress-only status questions do not). */
export declare function humanPlanMessage(message: Parameters<typeof isHumanMessage>[0] & Parameters<typeof progressOnly>[0]): boolean;
/**
 * The latest human activity seq plus a digest of pending human steering. A plan
 * submission or approval binds this snapshot and refuses to advance when it moves.
 */
export declare function humanActivity(agent: Agent): HumanActivity;
/** Only a standalone instruction from the user, never a notice or a generic retry. */
export declare function confirmsExecution(message: Parameters<typeof isRecoveryMessage>[0]): boolean;
export declare function confirmsExistingPlan(message: Parameters<typeof isRecoveryMessage>[0]): boolean;
export declare function approvedActivity(agent: Agent, approved?: ApprovedPlanReceipt): HumanActivity;
export declare function readPlanState(store: SqliteFusionStore, taskId: TaskId): PlanStateRecord | undefined;
/** Whether this task entered Plan and has not yet dispatched an approved plan. */
export declare function planHoldsOpen(store: SqliteFusionStore, taskId: TaskId): boolean;
/**
 * Record that planning became active on this task (via `fusion_plan` or `/plan`).
 * Re-entering planning invalidates any earlier approval and pending submission.
 */
export declare function markPlanEntered(store: SqliteFusionStore, taskId: TaskId, clearApproval?: boolean): PlanStateRecord;
/**
 * Record that native plan mode is no longer active. A pending submission is
 * invalidated; an unconsumed approval survives because approval exits the mode
 * before delegation.
 */
export declare function markPlanInactive(store: SqliteFusionStore, taskId: TaskId): PlanStateRecord | undefined;
/**
 * Bind the exact reviewed Markdown, call id, next revision and human-activity
 * snapshot before `exit_plan_mode` asks the user. The artifact is stored first
 * so the later result can be verified against bytes that existed before review.
 */
export declare function beginPlanSubmission(store: SqliteFusionStore, taskId: TaskId, exec: Readonly<ToolExecution>, agent: Agent): PlanStateRecord | undefined;
/**
 * Settle a completed native `exit_plan_mode` call. Only the bound call id can
 * settle; stale, mismatched or duplicate results leave the durable state
 * unchanged. An approval is accepted only when the result succeeded, approved
 * the exact reviewed Markdown, no human change arrived during review, and the
 * native plan controller shows the exit queued (`pending === false`, still `active`).
 */
export declare function settlePlanSubmission(store: SqliteFusionStore, taskId: TaskId, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, agent: Agent, native?: {
    active: boolean;
    pending?: boolean;
}): PlanStateRecord | undefined;
/**
 * A new human message or pending steering invalidates any unconsumed approval or
 * in-flight submission; the late native result can then no longer authorize it.
 */
export declare function invalidatePlanForHumanChange(store: SqliteFusionStore, taskId: TaskId): PlanStateRecord | undefined;
/**
 * Validate whether an implementation delegation may proceed with respect to
 * native planning state. Returns the approved receipt + verbatim plan text when
 * this task went through Plan approval; returns undefined for ordinary tasks
 * that never entered Plan mode; throws when planning ended without approval,
 * when a newer user change invalidated the approval, or when the approval was
 * already consumed by another work order.
 */
export declare function resolveApprovedPlanForDelegation(store: SqliteFusionStore, taskId: TaskId, activity: HumanActivity): {
    receipt: ApprovedPlanReceipt;
    planText: string;
} | undefined;
/** Bind an approved plan receipt to the exact dispatched work order so replays cannot duplicate dispatch. */
export declare function consumeApprovedPlan(store: SqliteFusionStore, taskId: TaskId, approvalCallId: string, operationId: OperationId, orderId: WorkOrderId, activity: HumanActivity, revision: number, digest: string): BoundApprovedPlan;
