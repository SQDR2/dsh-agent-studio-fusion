import type { Agent } from '@deepseek-ai/dsh-agent';
import type { WorkOrder } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
/** A visible plan is task data. It never grants permission or consumes a Plan-mode approval. */
export declare function publishImplementationPlan(store: SqliteFusionStore, agent: Agent, order: WorkOrder, brief: string, goals: boolean): void;
export declare function readImplementationPlan(store: SqliteFusionStore, order: WorkOrder): string | undefined;
