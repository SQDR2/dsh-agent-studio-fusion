import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { PhysicalRoute, Role, TaskId } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
export interface HelperRequest extends Partial<PhysicalRoute> {
    prompt: string;
    resume?: string;
    writes?: readonly string[];
}
export interface TeamWorkspace {
    root: string;
    authorized: readonly string[];
    tools: readonly string[];
}
interface HelperRecord {
    taskId: TaskId;
    childId: string;
    parent: string;
    role: Role;
    route: PhysicalRoute;
    status: string;
    activations?: number;
    summary?: string;
}
/** Independent helper activations. Their native settlement notice belongs to
 * the immediate caller, never to the Fusion Worker report protocol. */
export declare class NativeTeam {
    #private;
    private readonly ctx;
    private readonly store;
    constructor(ctx: Context, store: SqliteFusionStore, limit?: number);
    /** An interrupted helper is never silently adopted or replayed. */
    unfinished(taskId: TaskId): {
        id: string;
        expectedRevision: number;
        record: HelperRecord & {
            writes: readonly string[];
        };
    }[];
    inspect(taskId: TaskId, effectsStopped: boolean, evidenceId: string): void;
    usageOwner(child: Agent): {
        taskId: TaskId;
        role: "lead" | "worker";
        helperParent: SessionId;
    } | undefined;
    activeHelper(taskId: TaskId, id: string): Agent | undefined;
    needsInspection(taskId: TaskId): boolean;
    busy(root: string): boolean;
    attach(child: Agent): boolean;
    stopTask(taskId: TaskId): Promise<void>;
    routes(parent: Agent, taskId: TaskId, route: PhysicalRoute, signal: AbortSignal, acp?: ReadonlySet<string>, request?: Partial<PhysicalRoute>): Promise<PhysicalRoute[]>;
    run(parent: Agent, role: Role, taskId: TaskId, route: PhysicalRoute, request: HelperRequest, signal: AbortSignal, valid: () => boolean, acp?: ReadonlySet<string>, workspace?: TeamWorkspace): Promise<{
        childId: string;
        route: PhysicalRoute;
        findings: string;
        truncated: boolean;
    }>;
}
export {};
