import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { LlmFailure, UserMessage } from '@deepseek-ai/dsh-llm';
import { type PhysicalRoute, type Role } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import { type SessionBinding } from './bindings.js';
/** Whether a model wait is a hard stop that only a route or account change clears. */
export declare function hardWait(code: string): boolean;
export interface FailureDetail {
    code: string;
    /** Sanitized provider code before normalization, kept for diagnosis. */
    originalCode?: string;
    /** HTTP status parsed from the failure or its wrapper text. */
    status?: number;
}
/**
 * Normalize transport/provider wrappers that hide an HTTP failure behind another
 * code (the incident's `408: Timed out reading request body` arrived as
 * INVALID_REQUEST). Only a real HTTP status or explicit timeout wording matches;
 * incidental digits such as `request parameter 408` never do.
 * @param failure - Provider failure with its optional status and wrapper message.
 * @returns The normalized code plus the sanitized original code and HTTP status.
 */
export declare function normalizeFailure(failure: {
    code?: string;
    message?: string;
    status?: number;
}): FailureDetail;
/** Normalized failure code only; see `normalizeFailure` for the retained original code/status. */
export declare function normalizeFailureCode(failure: {
    code?: string;
    message?: string;
    status?: number;
}): string;
/**
 * The waits left after the user explicitly continues this task.
 *
 * Only recoverable waits for this task are lifted; hard stops, provider retry
 * windows and waits belonging to another task remain untouched. A paused
 * Sidekick still stays behind the bounded `leadRecover` path.
 * @param waits - Durable per-role waits of the current control record.
 * @param taskId - The task the user is continuing.
 * @returns The next waits, or undefined when nothing is clearable.
 */
export declare function userContinuationWaits(waits: ModelControl['waits'], taskId: string, now?: number): ModelControl['waits'] | undefined;
/**
 * The waits left after an explicit recovery message on this task.
 *
 * Both roles' recoverable waits for the current task are lifted; hard stops,
 * provider retry windows, non-recoverable codes and other tasks' waits stay.
 * @param waits - Durable per-role waits of the current control record.
 * @param taskId - The task the user is recovering.
 * @param now - Clock for provider retry windows.
 * @returns The next waits, or undefined when nothing is clearable.
 */
export declare function recoveryContinuationWaits(waits: ModelControl['waits'], taskId: string, now?: number): ModelControl['waits'] | undefined;
/**
 * Whether an inbox message is an explicit human continuation rather than an
 * automatic wake. A real user source or a local continue control counts; a
 * message without a source counts only when it carries nonempty text (legacy
 * native messages), and an empty or synthetic source is never human.
 */
export declare function explicitContinuation(message: {
    source?: {
        kind?: string;
    };
    content?: readonly {
        type?: string;
        text?: string;
    }[];
}): boolean;
/** Where a continuation intent came from: a local button, plain chat text, or a native notice. */
export type ContinuationKind = 'button' | 'chat';
/**
 * Whether a human message is a pure recovery intent: an explicit button or an
 * empty message, or plain text that asks to continue without changing scope.
 * Scope changes ("继续，但改成 28px"), attachments and other human instructions
 * are ordinary input and never clear a Worker wait.
 */
export declare function recoveryIntent(message: {
    source?: {
        kind?: string;
    };
    content?: readonly {
        type?: string;
        text?: string;
    }[];
}): ContinuationKind | undefined;
/** Durable marker that one delivered intent already consumed a resume. */
export declare const resumeConsumed: (store: SqliteFusionStore, taskId: string, operationId: string) => boolean;
/** Consume the durable one-shot marker for a delivered intent; false when already consumed. */
export declare function consumeResume(store: SqliteFusionStore, taskId: string, operationId: string, causeId: string, childId?: string): boolean;
/** A continuation whose delivery outcome is not yet confirmed is a barrier for every entry point. */
export declare function pendingDelivery(view: {
    operation?: ModelControl['operation'];
} | undefined): boolean;
export interface ModelControl {
    schemaVersion: 1;
    sessionId: string;
    profileDigest: string;
    epoch: number;
    recoveryEpoch?: number;
    /** Lead-cleared recoverable Worker waits for the current task (bounded). */
    leadRecoveries?: {
        taskId: string;
        count: number;
    };
    routes: Record<Role, PhysicalRoute>;
    waits: Partial<Record<Role, {
        taskId: string;
        code: string;
        at: string;
        retryNotBefore?: string;
        quotaResetAt: null;
        /** Sanitized provider code before normalization, for diagnosis. */
        originalCode?: string;
        /** HTTP status parsed from the failure or its wrapper text. */
        status?: number;
    }>>;
    operation?: {
        id: string;
        taskId: string;
        state: 'prepared' | 'dispatching' | 'delivered' | 'failed';
        message?: UserMessage;
        error?: string;
        /** Child the delivered intent was bound to, so a stale intent cannot resume a different child. */
        childId?: string;
    };
    schedule?: {
        id: string;
        taskId: string;
        epoch: number;
        dueAt: string;
        userSeq: number;
        state: 'scheduled' | 'cancelled' | 'fired' | 'failed';
        reason?: string;
        /** Control mode and pause/stop epoch when the user created the schedule. */
        mode?: string;
        pauseSeq?: number;
    };
}
export interface ControlView extends ModelControl {
    revision: number;
}
export declare function readModelControl(store: SqliteFusionStore, binding: SessionBinding): ControlView | undefined;
interface Callbacks {
    owner(agent: Agent): {
        binding: SessionBinding;
        role: Role;
    } | undefined;
    resolve(sessionId: string): Promise<Agent>;
    pause(agent: Agent): Promise<void>;
    resume(agent: Agent): Promise<void>;
    settled(binding: SessionBinding): boolean;
}
/** Durable local controls. No provider polling, synthetic user identity, or silent routing fallback. */
export declare class NativeModelControl {
    #private;
    readonly ctx: Context;
    readonly store: SqliteFusionStore;
    readonly callbacks: Callbacks;
    constructor(ctx: Context, store: SqliteFusionStore, callbacks: Callbacks);
    reset(binding: SessionBinding): void;
    write(view: ControlView): number;
    route(binding: SessionBinding, role: Role): PhysicalRoute;
    waiting(binding: SessionBinding, role: Role): {
        taskId: string;
        code: string;
        at: string;
        retryNotBefore?: string;
        quotaResetAt: null;
        /** Sanitized provider code before normalization, for diagnosis. */
        originalCode?: string;
        /** HTTP status parsed from the failure or its wrapper text. */
        status?: number;
    } | undefined;
    /**
     * Clear a role wait the Lead can resolve itself by sending a new instruction: a missing report or
     * transition (WORKFLOW_INCOMPLETE), a repeated unchanged result (NO_PROGRESS), an unclassified
     * error (UNKNOWN) or a transient provider failure (SERVER/TIMEOUT/TRANSPORT/RATE_LIMIT/EMPTY_RESPONSE).
     * At most LEAD_RECOVERIES per task; quota and credential stops are never cleared here.
     */
    leadRecover(binding: SessionBinding, role: Role): boolean;
    /** The role stalled again after the Lead already redirected it LEAD_RECOVERIES times this task. */
    recoveriesExhausted(binding: SessionBinding, role: Role): boolean;
    /** Only a claimed human turn, never a timer or a model wake, can resume a pause. */
    admitChat(binding: SessionBinding, retry: boolean): boolean;
    blocked(binding: SessionBinding, role: Role): string | undefined;
    /** A fresh claimed message supersedes an interrupted local delivery; never send the old one. */
    settlePriorDelivery(agent: Agent, binding: SessionBinding): boolean;
    reconcileDelivery(agent: Agent, binding: SessionBinding, evidenceId: string): void;
    failure(binding: SessionBinding, role: Role, failure: LlmFailure, detail?: FailureDetail): void;
    private require;
    private userSeq;
    cancel(binding: SessionBinding, reason?: string): void;
    schedule(sessionId: string, taskId: string, revision: number, dueAt: string): Promise<void>;
    continue(sessionId: string, taskId: string, revision: number, change?: {
        role: Role;
        route: PhysicalRoute;
    }, scheduledId?: string): Promise<void>;
    /**
     * Shared admission for the button, switch-role, schedule and auto paths.
     * `explicit` intents (a local button, switch-role, chat) may clear a hard or
     * backing-off wait for this task and start from a paused task; `auto` intents
     * (scheduled fire) must find the task still running, no hard stop and no
     * active provider retry window. Returns the reason a new intent cannot be
     * admitted, or ok when the caller may prepare one.
     */
    admission(binding: SessionBinding, view: ControlView, taskId: string, opts: {
        explicit: boolean;
        change?: {
            role: Role;
        };
        now?: number;
    }): {
        ok: false;
        reason: string;
    } | {
        ok: true;
    };
    private runContinue;
    private resetProgress;
    private clearTimer;
    private arm;
    close(): Promise<void>;
}
export {};
