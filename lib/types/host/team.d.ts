/** Identities and grants come from the Host, not the assistant's prompt. */
export interface TeamAssignment {
    taskId: string;
    parent: 'lead' | 'worker';
    root: string;
    authorized: readonly string[];
    writes: readonly string[];
}
export interface TeamPermit {
    readonly assignment: Readonly<TeamAssignment>;
    assertWrite(path: string): void;
    /** Release only after the native activation and its effects have settled. */
    release(): void;
}
/** One pool per Fusion coordinator. Queued work owns no path or slot. No
 * automatic release on cancellation: an interrupted tool may still be writing. */
export declare class TeamPool {
    #private;
    readonly limit: number;
    constructor(limit?: number);
    get active(): number;
    get queued(): number;
    acquire(input: TeamAssignment, signal: AbortSignal): Promise<TeamPermit>;
    /** Unknown-scope commands, including formatters, conflict with every writer. */
    busy(root: string, path?: string): boolean;
}
