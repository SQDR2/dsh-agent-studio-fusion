import type { CollaborationView, FusionStatus, UsageSubtotal } from '../status.js';
import { type Lang } from './i18n.js';
type Helpers = NonNullable<FusionStatus['task']>['usage']['helpers'];
/** Read-only paging. Keep a historical cursor fixed while live polling advances. */
export declare function CollaborationPages({ lang, taskId, sessionId, live }: {
    lang: Lang;
    taskId: string;
    sessionId: string;
    live?: {
        view: CollaborationView;
        helpers: Helpers;
    };
}): import("react").JSX.Element;
export declare function HistoryCollaboration(props: {
    lang: Lang;
    taskId: string;
    sessionId: string;
}): import("react").JSX.Element;
export declare function FusionCollaboration({ lang, view, helpers, count }: {
    lang: Lang;
    view: CollaborationView;
    helpers?: Helpers;
    count: (v: UsageSubtotal) => string;
}): import("react").JSX.Element;
export {};
