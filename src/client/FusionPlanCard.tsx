import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { tr, useLang } from './i18n.js'

interface ImplementationPlan { id: string; text: string; goals: boolean }
declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap { 'fusion-implementation-plan': ImplementationPlan }
}

function planOf(event: { type: string; data?: unknown }): ImplementationPlan | undefined {
  if (event.type !== 'plugin:dsh-agent-studio-fusion/plan') return
  const data = event.data as Partial<ImplementationPlan> | null
  if (typeof data?.id === 'string' && data.id && typeof data.text === 'string' && typeof data.goals === 'boolean') return data as ImplementationPlan
}

export const planDefinition: ConversationNodeDefinition<ImplementationPlan> = {
  kind: 'fusion-implementation-plan', target: 'chat',
  match(event) {
    const plan = planOf(event)
    return plan ? { id: plan.id, role: 'start' } : null
  },
  start: (_, match) => planOf(match.event)!,
  update: context => context.state,
  buildViewNode(context) {
    const start = context.start
    if (!start || !context.state) return null
    return { key: context.key, kind: 'fusion-implementation-plan', target: 'chat', id: context.id,
      anchorSeq: start.event.seq, location: start.location, visibility: 'visible', data: context.state } satisfies ChatNode<'fusion-implementation-plan'>
  },
}

export function FusionPlanCard({ node }: { node: ChatNode<'fusion-implementation-plan'> }) {
  const lang = useLang()
  return <details open style={{ marginBlock: 12, padding: 12, border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8 }}>
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{tr(lang, 'Lead 实施计划', 'Lead implementation plan')}</summary>
    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '40vh', overflow: 'auto', marginTop: 8 }} tabIndex={0}>{node.data.text}</div>
    {!node.data.goals && <small>{tr(lang, '宿主未提供 Goal 服务，使用普通工单。', 'Host Goal service unavailable. Using a regular work order.')}</small>}
  </details>
}
