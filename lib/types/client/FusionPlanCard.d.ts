import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client';
interface ReviewIdentity {
    sessionId: string;
    taskId: string;
    revision: number;
    digest: string;
}
interface ImplementationPlan extends Partial<ReviewIdentity> {
    id: string;
    text: string;
    goals: boolean;
}
declare module '@deepseek-ai/dsh-client-ui-chat/client' {
    interface ChatNodeDataMap {
        'fusion-implementation-plan': ImplementationPlan;
    }
}
export declare const planDefinition: ConversationNodeDefinition<ImplementationPlan>;
export declare function FusionPlanCard({ node }: {
    node: ChatNode<'fusion-implementation-plan'>;
}): import("react").JSX.Element;
export {};
