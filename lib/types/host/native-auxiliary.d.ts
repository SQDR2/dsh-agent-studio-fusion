import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { Digest, PhysicalRoute, Role, TaskId } from '../contracts.js';
export declare function markForemanReview(request: GenerateOptions): void;
export declare function isForemanReview(request: GenerateOptions): boolean;
export type AuxiliaryRequest = {
    purpose: 'cache-keepalive';
    taskId: TaskId;
    sessionId: string;
    profileDigest: Digest;
    role: Role;
    seriesId: string;
    iteration: number;
} | {
    purpose: 'foreman';
    taskId: TaskId;
    sessionId: string;
    profileDigest: Digest;
    role: Role;
    /**
     * The model this review actually asks.
     *
     * Not always the combo's own route: `/fusion foreman-model` overrides it for one task, a
     * resumed review reuses the route recorded with its request, and a stalled route hands
     * over to the Lead's route. The context guard compares the request against this, so
     * without it every one of those reviews was refused as "not the frozen foreman model".
     */
    route: PhysicalRoute;
};
/** Plugin-local identity: do not widen or misuse the Host's purpose enum. */
export declare class NativeAuxiliaryRequests {
    #private;
    tag(request: GenerateOptions, metadata: AuxiliaryRequest): void;
    get(request: GenerateOptions): Readonly<AuxiliaryRequest> | undefined;
}
