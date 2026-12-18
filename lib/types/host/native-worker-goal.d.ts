import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { WorkOrder } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import type { TaskState } from '../task/state.js';
import type { SessionBinding } from './bindings.js';
interface GoalRef {
    id: string;
    revision: number;
}
interface GoalView extends GoalRef {
    objective: string;
    phase: string;
    activation: string;
}
interface WorkerGoals {
    get(agent: Agent): GoalView | undefined;
    create(agent: Agent, request: {
        objective: string;
    }): GoalView;
    disarm(agent: Agent): GoalView | undefined;
    resume(agent: Agent, ref: GoalRef): GoalView;
    complete(agent: Agent, ref: GoalRef): GoalView;
}
/** Keep Goal optional for hosts that do not provide the complete lifecycle. */
export declare function nativeWorkerGoals(ctx: Context): WorkerGoals | undefined;
/** Only ordinary implementation orders own a Goal. A Plan approval is never delegation authority. */
export declare class NativeWorkerGoal {
    private readonly ctx;
    private readonly store;
    constructor(ctx: Context, store: SqliteFusionStore);
    beforeStep(agent: Agent, binding: SessionBinding, state: TaskState, briefRevision: number): void;
    submit(agent: Agent, binding: SessionBinding, order: WorkOrder): void;
    accept(binding: SessionBinding, state: TaskState, signal: AbortSignal): Promise<void>;
}
export {};
