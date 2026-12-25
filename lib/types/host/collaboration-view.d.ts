import type { TaskId } from '../contracts.js';
import type { CollaborationView } from '../status.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
export declare function collaborationRecords(store: SqliteFusionStore, session: string): {
    id: string;
    at: string;
    stage: string;
    summary: string;
}[];
export declare function collaborationView(store: SqliteFusionStore, taskId: TaskId, before?: number): CollaborationView | undefined;
