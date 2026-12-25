import type { ReviewPacket } from './supervision.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
/** Host-owned scope. Never constructed from model-supplied identity fields. */
export interface CollaborationScope {
    taskId: string;
    orderId: string;
    orderRevision: number;
    briefRevision: number;
    lead: string;
    worker: string;
}
type Content = {
    kind: 'question' | 'proposal' | 'blocked';
    text: string;
} | {
    kind: 'user.note';
    target: string;
    text: string;
} | {
    kind: 'progress.due';
    text: string;
} | {
    kind: 'checkpoint.due';
    text: string;
    packet: ReviewPacket;
} | {
    kind: 'answer';
    text: string;
    replyTo: number;
} | {
    kind: 'checkpoint.stale';
    text: string;
    replyTo: number;
    snapshotId: string;
} | {
    kind: 'reviewed';
    text: string;
    replyTo: number;
    verdict: 'continue' | 'advise' | 'redirect' | 'pause' | 'escalate';
    evidenceId: string;
    snapshotId: string;
};
export type CollaborationEvent = CollaborationScope & Content & {
    seq: number;
    id: string;
    from: string;
    to: string;
    createdAt: string;
};
/** Durable state is authoritative. Notifications are hints, not consumption. */
export declare class Collaboration {
    #private;
    private readonly store;
    constructor(store: Pick<SqliteFusionStore, 'readDocument' | 'writeDocuments'>);
    pending(scope: CollaborationScope): CollaborationEvent[];
    history(taskId: string, after?: number): CollaborationEvent[];
    append(scope: CollaborationScope, callId: string, content: Content, atomicUpdates?: Parameters<SqliteFusionStore['writeDocuments']>[0]): CollaborationEvent;
    /** Race a native wait against durable consultations without consuming either inbox. */
    watch(scope: CollaborationScope, wake: () => void): () => void;
    /** A stopped Lead must not strand a Worker tool indefinitely. A timeout is
     * not an answer: keep the durable question available for reconciliation. */
    awaitAnswer(scope: CollaborationScope, replyTo: number, signal: AbortSignal, timeoutMs?: number): Promise<CollaborationEvent | undefined>;
    /** Watch one side of a conversation without retaining a listener after abort. */
    wait(scope: CollaborationScope, signal: AbortSignal, replyTo?: number): Promise<CollaborationEvent>;
}
export {};
