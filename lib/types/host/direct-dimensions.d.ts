import type { WorkOrder } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import type { FrozenCheck } from './native-checks.js';
import { type LocalAdjustment, type AdjustmentProof } from './local-adjustment.js';
import { type WorkspaceSnapshot } from './workspace.js';
export type Dimensions = Omit<LocalAdjustment, 'path'>;
/** One human message as recorded by the Host: only its content blocks matter here. */
export interface HumanContent {
    readonly content?: readonly {
        readonly type?: string;
        readonly text?: string;
    }[];
}
/**
 * Whether the user's own messages are exactly one text-only request for this
 * literal dimension change: same property, same from/to pixels, nothing else.
 * Extra instructions, issues, attachments, negation or other human asks reject.
 */
export declare function dimensionRequest(humans: readonly HumanContent[], spec: Dimensions): boolean;
/**
 * The Lead's goal and brief may restate the dimension change but must not add
 * other work, another target value, another property, an issue or an external action.
 */
export declare function dimensionBriefConflict(goal: string, brief: string, spec: Dimensions): boolean;
/** Narrow high-risk path test: exact path segments only, never substrings like `canvasapi` or test files. */
export declare function highRiskPath(path: string): boolean;
/** Whether a path is protected, shared, logic-bearing, a wildcard or the whole workspace. */
export declare function protectedPath(path: string): boolean;
/** Whether a path is a plain UI style file outside protected, shared or logic areas. */
export declare function dimensionPathEligible(path: string): boolean;
/** Latest durable direct-dimension record for a task, surviving a restart. */
export declare function latestDirectDimensions(store: SqliteFusionStore, taskId: string): DirectDimensionsRecord | undefined;
/** Durable evidence of a direct dimension application: started → progress → failed | applied. */
export interface DirectDimensionsRecord {
    order?: WorkOrder;
    checks?: readonly FrozenCheck[];
    edits?: readonly AdjustmentProof[];
    /** Proofs actually applied so far; the partial evidence of an interrupted run. */
    applied?: readonly AdjustmentProof[];
    state: 'started' | 'progress' | 'failed' | 'applied';
    /** Human activity seq the request belongs to; a newer message permits a new handoff. */
    userSeq?: number;
    manifest?: unknown;
    receipts?: readonly unknown[];
    snapshot?: string;
    error?: string;
    at?: string;
}
/** Only a proven literal substitution from the exact single user request can enter this lane.
 * The caller still needs a normal reviewed plan; this proof is not a user grant. Never run arbitrary shell. */
export declare function dimensionBatch(base: WorkspaceSnapshot, order: WorkOrder, checks: readonly FrozenCheck[], spec: Dimensions, request: {
    humans: readonly HumanContent[];
    goal: string;
    brief: string;
}): AdjustmentProof[] | undefined;
export declare function assertDimensionSnapshot(base: WorkspaceSnapshot, current: WorkspaceSnapshot, applied: readonly AdjustmentProof[]): void;
/** Per-target stat/digest check instead of rescanning the whole tree after every edit. */
export declare function assertDimensionTargets(root: string, applied: readonly AdjustmentProof[], pending?: AdjustmentProof): void;
