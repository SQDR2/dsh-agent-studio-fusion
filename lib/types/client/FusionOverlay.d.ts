import type { CollaborationView } from '../status.js';
export declare function progressRows(view?: CollaborationView): {
    event: CollaborationView["events"][number];
    answer?: CollaborationView["events"][number];
}[];
export declare function FusionOverlay({ sessionId }: {
    sessionId: string;
}): import("react").JSX.Element | null;
