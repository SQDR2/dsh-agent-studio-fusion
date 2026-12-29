import { type TaskId } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import { type ChangeBase } from './change-evidence.js';
import { type WorkspaceSnapshot } from './workspace.js';
export declare const intervals: {
    readonly intensive: 8;
    readonly close: 15;
    readonly normal: 30;
    readonly light: 60;
};
export type SupervisionLevel = keyof typeof intervals;
export interface SupervisionClock {
    orderId: string;
    level: SupervisionLevel;
    steps: number;
    lastRequest?: string;
    manual?: boolean;
    stalled?: boolean;
    clean: number;
    requiresCorrection?: boolean;
    correction?: {
        path?: string;
        checkpoint: number;
        reason: string;
        snapshotId: string;
        evidenceId: string;
        briefRevision: number;
    };
    promoted?: boolean;
}
export declare function supervisionClock(store: SqliteFusionStore, task: TaskId, orderId: string): {
    id: string;
    expectedRevision: number;
    value: SupervisionClock;
};
export declare function recordStep(store: SqliteFusionStore, task: TaskId, orderId: string, request: string): void;
export declare function afterReview(clock: SupervisionClock, verdict: 'continue' | 'advise' | 'redirect' | 'pause' | 'escalate', requested?: SupervisionLevel): SupervisionClock;
export interface ProgressSample {
    level: SupervisionLevel;
    steps: number;
    changed: number;
    firstRequired: boolean;
    stalled?: boolean;
    manual?: boolean;
    milestone?: boolean;
}
/** Only active model steps count. A read-only investigation can need a progress
 * decision, but cannot satisfy the first *code* review requirement. */
export declare function checkpointReason(sample: ProgressSample): "manual" | "first-slice" | "stall" | "milestone" | "step-limit" | undefined;
export declare function importCleanup(packet: ReviewPacket): boolean;
export interface ReviewBase {
    base: WorkspaceSnapshot;
    changeBase: ChangeBase;
}
export interface ReviewPacket {
    snapshotId: string;
    baseId: string;
    manifestId: string;
    changed: number;
    changedFiles?: readonly string[];
    attribution: 'workspace-delta-only';
    evidence?: {
        id: string;
        path: string;
        patch: string;
        truncated: boolean;
    };
}
export declare class ReviewScopeConflict extends Error {
}
/** Reuse the same durable, digest-checked before/after bytes as final review.
 * A change since the baseline is not proof that the Worker authored it. */
export declare function captureReview(store: SqliteFusionStore, task: TaskId, previous: ReviewBase, current: WorkspaceSnapshot, allowed: readonly string[], correctionPath?: string): ReviewPacket | undefined;
export declare class StaleCheckpoint extends Error {
    constructor();
}
interface ReviewProof {
    snapshotId: string;
    evidenceId: string;
    reason: string;
    dependencies?: readonly string[];
    independentPaths?: readonly string[];
}
/** A local review never certifies the whole workspace. A missing dependency
 * declaration is unknown, not an empty set. Only exact independent paths may
 * drift; the reviewed file, dependencies, links and scope changes always win. */
export declare function reviewedBase(store: SqliteFusionStore, task: TaskId, previous: ReviewBase, packet: ReviewPacket, current: WorkspaceSnapshot, proof: ReviewProof, allowed?: readonly string[]): ReviewBase;
export {};
