import type { Agent } from '@deepseek-ai/dsh-agent';
import type { WorkOrder } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
export declare function implementationText(order: WorkOrder, brief: string): string;
export declare function readImplementationPlan(store: SqliteFusionStore, order: WorkOrder): string | undefined;
type Decision = {
    status: 'approved' | 'feedback' | 'cancelled' | 'expired';
    feedback?: string;
};
type ReviewStatus = {
    status: 'pending' | Decision['status'];
};
interface Identity {
    id: string;
    sessionId: string;
    taskId: string;
    revision: number;
    digest: string;
}
interface ReviewCard extends Identity {
    text: string;
    goals: boolean;
    amendment: boolean;
}
export declare const appendPlan: ((session: Agent["session"], type: string, data: unknown) => void) | undefined;
export declare function humanSeq(agent: Agent): number | undefined;
/** Only a live review owns a continuation. Historical receipts are display-only. */
export declare class ImplementationReviews {
    #private;
    private readonly store;
    private readonly decideDeferred?;
    constructor(store: SqliteFusionStore, decideDeferred?: ((body: Record<string, unknown>) => ReviewStatus | undefined) | undefined);
    review(agent: Agent, order: WorkOrder, brief: string, goals: boolean, signal: AbortSignal, amendment?: boolean, timeoutMs?: number): Promise<Decision>;
    /** A stored card is display data, not authority to resurrect a waiter. */
    card(sessionId: string, taskId: string, id: string): ReviewCard | undefined;
    status(sessionId: string, taskId: string, id: string): ReviewStatus;
    decide(body: Record<string, unknown>): ReviewStatus;
    close(): void;
}
export {};
