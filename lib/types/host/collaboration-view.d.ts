import type { TaskId } from '../contracts.js';
import type { CollaborationView } from '../status.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
export declare function collaborationView(store: SqliteFusionStore, taskId: TaskId, before?: number): CollaborationView | undefined;
