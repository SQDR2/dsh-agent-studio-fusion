import type { TaskId } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
/** All binding fields come from the Host. No client-supplied order is dispatched. */
export interface ReviewFence {
    taskId: TaskId;
    sessionId: string;
    profileDigest: string;
    bindingRevision: number;
    taskSeq: number;
    userSeq: number;
    baseline: string;
}
export interface PlanIdentity {
    id: string;
    taskId: string;
    sessionId: string;
    revision: number;
    digest: string;
}
export interface PlanDisplay {
    text: string;
    goals: boolean;
    amendment: boolean;
}
export type DeferredStatus = 'pending' | 'approved' | 'feedback' | 'cancelled' | 'expired' | 'claimed';
export interface DeferredRecord<T> {
    fence: ReviewFence;
    card: PlanIdentity & PlanDisplay;
    /** The approved operation, including the normalized checks and exact grants. */
    payload: T;
    status: DeferredStatus;
    createdAt: number;
    expiresAt: number;
    feedback?: string;
}
/** A receipt can outlive a tool, but cannot outlive its authorization fence.
 * A claimed receipt is never replayed, even if the process failed before dispatch. */
export declare class DeferredReviews<T> {
    private readonly store;
    private readonly now;
    constructor(store: SqliteFusionStore, now?: () => number);
    issue(fence: ReviewFence, display: PlanDisplay, payload: T): {
        id: `${string}-${string}-${string}-${string}-${string}`;
        revision: number;
        digest: import("../contracts.js").Digest;
        sessionId: string;
        taskId: TaskId;
        text: string;
        goals: boolean;
        amendment: boolean;
    };
    current(taskId: string, sessionId: string): {
        record: DeferredRecord<T>;
        revision: number;
    } | undefined;
    decide(identity: PlanIdentity, status: 'approved' | 'feedback' | 'cancelled' | 'expired', feedback?: string): DeferredStatus;
    /** Superseding human instructions invalidate even an approved, unclaimed card. */
    invalidate(taskId: string, sessionId: string): void;
    claim(identity: PlanIdentity, live: ReviewFence): T;
}
