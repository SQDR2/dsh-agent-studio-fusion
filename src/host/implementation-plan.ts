import * as sessionApi from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { WorkOrder } from '../contracts.js'
import { digestOf } from '../digest.js'
import { FUSION_SOURCE_KIND } from '../message-source.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'

const implementationPlanKey = (order: WorkOrder) => `implementation-plan:${order.taskId}:${order.id}`

/** A visible plan is task data. It never grants permission or consumes a Plan-mode approval. */
export function publishImplementationPlan(store: SqliteFusionStore, agent: Agent, order: WorkOrder, brief: string, goals: boolean) {
  if (!order.goal.trim() || !brief.trim()) throw new Error('Provide a nonempty implementation goal and plan before delegation')
  const zh = /[\u3400-\u9fff]/u.test(order.goal + brief)
  const text = [order.goal.trim(), brief.trim(),
    ...(order.constraints.length ? [zh ? '要求与约束' : 'Requirements and constraints', ...order.constraints.map(item => `• ${item.text}`)] : []),
    `${zh ? '修改范围' : 'Scope'}: ${order.allowedPaths.join(', ')}`,
    zh ? '验收' : 'Acceptance', ...order.acceptance.map(check => `• ${check.description}`),
    zh ? '• Sidekick 提交报告，Lead 审查结果。' : '• Sidekick submits a report for Lead review.',
  ].join('\n').trim()
  const summary = zh ? 'Lead 实施计划' : 'Lead implementation plan'
  const fallback = zh ? '宿主未提供 Goal 服务，使用普通工单。' : 'Host Goal service unavailable. Using a regular work order.'
  const message = createUserMessage({ source: { kind: FUSION_SOURCE_KIND, form: 'notice', summary },
    content: [{ type: 'text', text: goals ? text : `${text}\n\n${fallback}` }] })
  store.writeDocument(implementationPlanKey(order), 0, { operationId: order.operationId, digest: digestOf(text), text })
  // V4 log-only records avoid inserting a synthetic user message between
  // the assistant tool call and its result. Older hosts use a plugin notice.
  const append = (sessionApi as unknown as { appendPluginRecord?: (session: Agent['session'], type: string, data: unknown) => void }).appendPluginRecord
  if (append) append(agent.session, 'plugin:dsh-agent-studio-fusion/plan', { id: order.id, text, goals })
  else agent.session.append('user/message', message, { surfaceOp: 'append' })
}

export function readImplementationPlan(store: SqliteFusionStore, order: WorkOrder): string | undefined {
  const row = store.readDocument(implementationPlanKey(order))
  if (!row) return undefined
  const plan = row.value as { operationId: string; digest: string; text: string }
  if (plan.operationId !== order.operationId || typeof plan.text !== 'string' || !plan.text.trim() || digestOf(plan.text) !== plan.digest) {
    throw new Error('Implementation plan does not match the active work order')
  }
  return plan.text
}
