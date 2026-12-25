import type { FusionStatus } from '../status.js';
import { type Lang } from './i18n.js';
export declare function FusionNote({ sessionId, task, lang }: {
    sessionId: string;
    task: NonNullable<FusionStatus['task']>;
    lang: Lang;
}): import("react").JSX.Element | null;
