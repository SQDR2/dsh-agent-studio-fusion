import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type { Role } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import type { SessionBinding } from './bindings.js';
export declare const enforcedWorkflow: (binding: SessionBinding) => boolean;
/** v3 keeps every v2 mechanism and adds role separation (see native-role-sandbox). */
export declare const adaptiveWorkflow: (binding: SessionBinding) => boolean;
export interface ProgressWindow {
    schemaVersion: 1;
    milestone: string;
    recent: string[];
    tinyRead?: {
        path: string;
        count: number;
    };
}
export interface ProgressObservation {
    milestone: string;
    fingerprint?: string;
    tinyPath?: string;
    role: Role;
}
export type BridgeDelegateFailure = 'unknown-wrapper' | 'ambiguous' | 'timed-out' | 'worker-inactive';
/**
 * Classifies a failed `agy_tool` replay that must pause the Lead instead of being retried:
 * only the exact unknown-wrapper rejection is repairable, a bridged control timeout or a
 * refused `fusion_wait` without an active handoff pauses without a Host repair.
 */
export declare function bridgeDelegateFailure(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): BridgeDelegateFailure | undefined;
export declare function observationFingerprint(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): string | undefined;
/** Results, not model explanations, drive this bounded and persistable detector. */
export declare function advanceProgress(previous: ProgressWindow | undefined, observation: ProgressObservation): {
    window: ProgressWindow;
    stalled: boolean;
};
/** Only public execution results and durable task facts enter the workflow controller. */
export declare class NativeWorkflow {
    #private;
    readonly store: SqliteFusionStore;
    constructor(store: SqliteFusionStore);
    milestone(binding: SessionBinding): string;
    observe(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, binding: SessionBinding, role: Role, read: boolean): boolean;
    /** One local replanning opportunity, not an immediate request for user intervention. */
    repairProgress(agent: Agent, binding: SessionBinding, role: Role): boolean;
    denyEffect(binding: SessionBinding): string;
    /**
     * Records a bridge failure. Sticky kinds (timed-out, worker-inactive) pause until a later
     * human message or a replaced work order; an unknown wrapper upgrades once to ambiguous.
     */
    blockBridge(binding: SessionBinding, kind: BridgeDelegateFailure, workOrderId?: string, userSeq?: number): void;
    /** The unresolved bridge failure, whether its one Host repair was spent, and its resolution keys. */
    bridgeState(binding: SessionBinding): {
        failure: BridgeDelegateFailure;
        repaired: boolean;
        workOrderId?: string;
        userSeq?: number;
    } | undefined;
    bridgeBlocked(binding: SessionBinding): boolean;
    /** Clears a bridge marker once a work order actually exists and no sticky pause is active. */
    clearBridgeForWorkOrder(binding: SessionBinding, workOrderId: string): void;
    /** Marks the single Host repair as spent so no later user message or recovery epoch repeats it. */
    markBridgeRepaired(binding: SessionBinding): void;
    /** A work order clears the block. */
    clearBridgeBlock(binding: SessionBinding, workOrderId?: string): void;
    deniedEffect(binding: SessionBinding): boolean;
    /** At most one repair generation per role and durable milestone, surviving reloads. */
    repairStop(agent: Agent, binding: SessionBinding, role: Role, instruction: string): boolean;
}
