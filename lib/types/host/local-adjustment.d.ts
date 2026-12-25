import type { SqliteFusionStore } from '../task/sqlite-store.js';
import { type WorkspaceSnapshot } from './workspace.js';
/** Explicit opt-in is necessary but insufficient. Only a literal, unique numeric
 * substitution in an existing UI dimension is eligible. Never accept free-form
 * shell, arbitrary replacement text, a model's risk label or inherited grants. */
export interface LocalAdjustment {
    path: string;
    property: string;
    from: string;
    to: string;
}
export interface AdjustmentProof extends LocalAdjustment {
    policyRevision?: number;
    before: string;
    after: string;
    original: string;
    replacement: string;
}
export interface PriorAdjustment {
    sessionId: string;
    root: string;
    profileDigest: string;
    snapshotId: string;
    files: readonly string[];
    checksDigest: string;
    revoked: boolean;
}
export declare function proveAdjustment(input: {
    enabled: boolean;
    sessionId: string;
    profileDigest: string;
    userText: string;
    snapshot: WorkspaceSnapshot;
    paths: readonly string[];
    checks: readonly unknown[];
    authority: readonly string[];
    preserveRuntime?: boolean;
    adjustment: LocalAdjustment;
    prior?: PriorAdjustment;
}): AdjustmentProof | undefined;
/** File proof only; callers must separately establish authorization.
 * `strict` narrows the match to unambiguous named UI arguments: a Dart constant
 * declaration (`static const double rowHeight = ...`) is shared logic, not a UI
 * argument, and CSS only matches concrete declarations, never comments. */
export declare function literalDimension(snapshot: WorkspaceSnapshot, a: LocalAdjustment, opts?: {
    strict?: boolean;
}): AdjustmentProof | undefined;
export declare function adjustmentPolicy(store: SqliteFusionStore, configured?: boolean): {
    revision: number;
    enabled: boolean;
};
/** A stale tab must not overwrite a newer revocation. */
export declare function saveAdjustmentPolicy(store: SqliteFusionStore, revision: number, enabled: boolean): {
    revision: number;
    enabled: boolean;
} | undefined;
