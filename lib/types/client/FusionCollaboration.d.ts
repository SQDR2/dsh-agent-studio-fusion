import type { CollaborationView } from '../status.js';
import { type Lang } from './i18n.js';
/** Read-only paging. Keep a historical cursor fixed while live polling advances. */
export declare function CollaborationPages({ lang, taskId, sessionId, live }: {
    lang: Lang;
    taskId: string;
    sessionId: string;
    live?: {
        view: CollaborationView;
    };
}): import("react").JSX.Element;
export declare function HelperActivity({ lang, view }: {
    lang: Lang;
    view: CollaborationView;
}): import("react").JSX.Element;
export declare function FusionCollaboration({ lang, view }: {
    lang: Lang;
    view: CollaborationView;
}): import("react").JSX.Element;
