import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client';
interface ImplementationPlan {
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
