import type { FusionStatus as Status, TaskCost } from '../status.js';
import { type Lang } from './i18n.js';
export declare function CheckpointButton({ sessionId, task, lang }: {
    sessionId: string;
    task: NonNullable<Status['task']>;
    lang: Lang;
}): import("react").JSX.Element | null;
/** Visible-session polling reads the plugin ledger; it never sends a chat message. */
export declare function FusionStatus({ sessionId, attentionOnly }: {
    sessionId: string;
    attentionOnly?: boolean;
}): import("react").JSX.Element | null;
/** Money for the current task, with its coverage and what it is not. */
export declare function CostBlock({ lang, cost }: {
    lang: Lang;
    cost: TaskCost;
}): import("react").JSX.Element;
