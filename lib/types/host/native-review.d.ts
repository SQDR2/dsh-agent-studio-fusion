import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { ReviewTicket, TaskId } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
export interface TrustedBridgeToolCall {
    readonly agent: Agent;
    readonly callId: string;
    readonly turn: number;
    readonly step: number;
    readonly name: string;
    readonly argumentsDigest: string;
    readonly ticketDigest: string;
    consumed: boolean;
}
/** Set only by the authenticated Host MCP bridge around one native dispatch. */
export declare function withTrustedBridgeToolCall<T>(proof: TrustedBridgeToolCall, run: () => Promise<T>): Promise<T>;
/** Capture before the Lead request starts; later tool callbacks cannot bind to a newer report. */
export declare function captureNativeReviewRequest(store: SqliteFusionStore, agent: Agent, turn: number, step: number, ticket: ReviewTicket): void;
export declare function nativeReviewProof(store: SqliteFusionStore, taskId: TaskId, exec: ToolExecution): {
    ticket: Readonly<ReviewTicket>;
    terminalEvidenceRef: string;
    finishReason: 'tool_calls' | 'stop';
};
