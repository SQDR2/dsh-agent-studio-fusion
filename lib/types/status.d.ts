import type { ControlView } from './host/native-model-control.js';
import type { PhysicalRoute, Role, SandboxMode, TokenMeasurement, VerificationLevel } from './contracts.js';
/** Bounded, read-only UI projection. No prompts, tool arguments or credentials. */
export interface FusionStatus {
    schemaVersion: 1;
    sessionId: string;
    selected: boolean;
    observedAt: string;
    records?: CollaborationRecord[];
    task?: {
        id: string;
        revision: number;
        stage: string;
        detail: string | null;
        /** English copies for an English DSH; optional so older records still read. */
        stageEn?: string;
        detailEn?: string | null;
        attention: boolean;
        pendingPlan?: {
            id: string;
            revision: number;
            chatConfirmation?: boolean;
        };
        verification: VerificationLevel;
        workerId: string | null;
        collaboration?: CollaborationView;
        supervision?: {
            orderId: string;
            briefRevision: number;
            queued: boolean;
        };
        modelControl?: ControlView;
        models: {
            lead: PhysicalRoute;
            worker: PhysicalRoute;
            compactor: PhysicalRoute | null;
        };
        /**
         * Role-separated sandbox modes, present while Fusion confines the Lead. The
         * composer's own permission control follows the conversation (Lead) session,
         * so the UI shows these instead of the derived preset name.
         */
        permissions?: {
            /**
             * What the Lead's own work is confined to. The session is widened only for the
             * checks Fusion runs itself and for the Lead during a Host-unlocked takeover.
             */
            lead: SandboxMode;
            /** What the Sidekick runs under: the mode the user chose for this conversation. */
            worker: SandboxMode;
            /** The role working right now; null while the task waits. */
            active: Role | null;
        };
        usage: {
            calls: number;
            finalCalls: number;
            provisionalCalls: number;
            unreportedCalls: number;
            compactionCalls: number;
            /** Known subtotals only; missing request fields never become zero totals. */
            input: UsageSubtotal;
            cacheRead: UsageSubtotal;
            output: UsageSubtotal;
            actualBilledUsd: null;
            upstreamHttpCalls: null;
            /** Where the tokens went: the point of Fusion is that most land on the cheaper Worker. */
            byRole: Record<Role, RoleUsage>;
            /** Separate from byRole; already included once in the overall total. */
            helpers?: Record<string, RoleUsage>;
        };
        /** Checks frozen on the current work order; 0 means the Lead review was the only verification. */
        automatedChecks: number | null;
        requests: {
            id: string;
            role: Role;
            helperId?: string;
            purpose: string;
            provider: string;
            model: string;
            outcome: string;
            authority: 'none' | 'provisional' | 'final';
            startedAt: string;
        }[];
        tools: {
            id: string;
            role: Role;
            name: string;
            state: string;
            failed: boolean;
            startedAt: string;
        }[];
        contexts: {
            role: Role;
            purpose: string;
            inputTokens: number;
            budget: number;
            quality: TokenMeasurement['quality'];
            admitted: boolean;
            checkedAt: string;
        }[];
        pendingApprovals: number;
        unsettledTools: number;
        /** True while a human inspection is required before continue, model switch, or leaving Fusion. */
        recovering?: boolean;
        outcomeUnknown?: boolean;
    };
}
export interface RoleUsage {
    calls: number;
    input: UsageSubtotal;
    cacheRead: UsageSubtotal;
    output: UsageSubtotal;
}
export interface UsageSubtotal {
    knownTokens: number;
    reportedRequests: number;
    totalRequests: number;
}
export interface CollaborationRecord {
    id: string;
    at: string;
    stage: string;
    summary: string;
}
export interface CollaborationView {
    attempts?: {
        role: Role;
        status: string;
        title: string;
        model: string;
    }[];
    reportCount?: number;
    milestones?: ({
        at: string;
    } & ({
        kind: 'start' | 'resume' | 'accept' | 'rework' | 'validated' | 'stale' | 'saved' | 'requested';
    } | {
        kind: 'submitted';
        number: number;
        status: 'completed' | 'blocked' | 'needs-decision';
        summary: string;
    }))[];
    nextBefore: number | null;
    helperCount: number;
    helpers: {
        childId: string;
        role: Role;
        route: PhysicalRoute;
        status: string;
        startedAt: string;
        endedAt?: string;
        activations?: number;
        summary?: string;
        title?: string;
    }[];
    /** Real task verification level, so "verified" is never inferred from text. */
    verification?: VerificationLevel;
    /** Task reached a terminal phase; the live overlay collapses to history. */
    terminal?: boolean;
    events: {
        seq: number;
        kind: string;
        at: string;
        text: string;
        replyTo?: number;
        target?: string;
        verdict?: string;
        snapshot?: string;
        evidence?: string;
        files?: number;
        path?: string;
        /** Sanitized counterpart on either side of a real replyTo link, including across pages. */
        paired?: {
            seq: number;
            kind: string;
            at: string;
            text: string;
            verdict?: string;
        };
        /** Count of consecutive "continue" reviews collapsed into this row. */
        passes?: number;
        /** A redirect followed by real change evidence (later changed checkpoint or review). */
        modified?: boolean;
    }[];
}
