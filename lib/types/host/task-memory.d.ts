import type { Role, TaskId } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import { type CollaborationScope } from './collaboration.js';
export type NoteTopic = 'completed' | 'next' | 'risk' | 'failed-approach' | 'sources';
export type NoteVisibility = 'shared' | 'role';
interface Note {
    taskId: TaskId;
    role: Role;
    topic: NoteTopic;
    visibility: NoteVisibility;
    text: string;
    orderId?: string;
    briefRevision: number;
    updatedAt: string;
}
/** Keep operational facts separate from frozen authorization and from model reasoning.
 * Each author owns one bounded slot per topic and visibility. */
export declare function remember(store: SqliteFusionStore, taskId: TaskId, role: Role, topic: NoteTopic, visibility: NoteVisibility, text: string): number;
export declare function notes(store: SqliteFusionStore, taskId: TaskId, role?: Role): Note[];
/** A bounded decision index. Never inline patches or helper transcripts in the recovery snapshot. */
export declare function workMemory(store: SqliteFusionStore, taskId: TaskId, scope?: CollaborationScope, before?: number): {
    source: string;
    shared: Note[];
    events: {
        verdict?: "pause" | "continue" | "advise" | "redirect" | "escalate" | undefined;
        snapshotId?: string | undefined;
        evidenceId?: string | undefined;
        replyTo?: number | undefined;
        seq: number;
        kind: "blocked" | "question" | "proposal" | "user.note" | "progress.due" | "checkpoint.due" | "answer" | "checkpoint.stale" | "reviewed";
        orderId: string;
        briefRevision: number;
        text: string;
        truncated: boolean;
    }[];
    nextBefore: number | null;
    pending: number[];
    open: {
        seq: number;
        kind: "blocked" | "question" | "proposal" | "user.note" | "progress.due" | "checkpoint.due" | "answer" | "checkpoint.stale" | "reviewed";
        text: string;
        truncated: boolean;
    }[];
    correction: {
        path?: string;
        checkpoint: number;
        reason: string;
        snapshotId: string;
        evidenceId: string;
        briefRevision: number;
    } | undefined;
    correctionRequired: boolean;
    helpers: {
        childId: string;
        role: Role;
        status: string;
        summary: string | undefined;
        startedAt: string;
    }[];
    helperCount: number;
};
export {};
