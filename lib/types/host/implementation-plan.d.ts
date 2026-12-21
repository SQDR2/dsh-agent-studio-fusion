import type { Agent } from '@deepseek-ai/dsh-agent';
import type { WorkOrder } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
export declare function readImplementationPlan(store: SqliteFusionStore, order: WorkOrder): string | undefined;
type Decision = {
    status: 'approved' | 'feedback' | 'cancelled' | 'expired';
    feedback?: string;
};
type ReviewStatus = {
    status: 'pending' | Decision['status'];
};
/** Only a live review owns a continuation. Historical receipts are display-only. */
export declare class ImplementationReviews {
    #private;
    private readonly store;
    constructor(store: SqliteFusionStore);
    review(agent: Agent, order: WorkOrder, brief: string, goals: boolean, signal: AbortSignal, amendment?: boolean, timeoutMs?: number): Promise<Decision>;
    status(sessionId: string, taskId: string, id: string): ReviewStatus;
    decide(body: Record<string, unknown>): ReviewStatus;
    close(): void;
}
export {};
