import * as sessionApi from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { randomUUID } from 'node:crypto'
import type { WorkOrder } from '../contracts.js'
import { digestOf } from '../digest.js'
import { DeferredReviews } from './deferred-review.js'
import { BindingRepository } from './bindings.js'
import { isHumanMessage } from './native-plan.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'

const implementationPlanKey = (order: WorkOrder) => `implementation-plan:${order.taskId}:${order.id}`

export function implementationText(order: WorkOrder, brief: string) {
  if (!order.goal.trim() || !brief.trim()) throw new Error('Provide a nonempty implementation goal and plan before delegation')
  const zh = /[\u3400-\u9fff]/u.test(order.goal + brief)
  return [order.goal.trim(), brief.trim(),
    ...(order.constraints.length ? [zh ? '要求与约束' : 'Requirements and constraints', ...order.constraints.map(item => `• ${item.text}`)] : []),
    `${zh ? '修改范围' : 'Scope'}: ${order.allowedPaths.join(', ')}`,
    `${zh ? '授权操作' : 'Granted actions'}: ${order.authority?.join(', ') || (zh ? '无' : 'none')}`,
    `${zh ? '保留后台进程' : 'Keep background runtime'}: ${order.preserveRuntime ? (zh ? '是' : 'yes') : (zh ? '否' : 'no')}`,
    zh ? '验收' : 'Acceptance', ...order.acceptance.map(check => `• ${check.description}`),
    zh ? '• Sidekick 提交报告，Lead 审查结果。' : '• Sidekick submits a report for Lead review.',
  ].join('\n').trim()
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

type Decision = { status: 'approved' | 'feedback' | 'cancelled' | 'expired'; feedback?: string }
type ReviewStatus = { status: 'pending' | Decision['status'] }
interface Identity { id: string; sessionId: string; taskId: string; revision: number; digest: string }
interface ReviewCard extends Identity { text: string; goals: boolean; amendment: boolean }
interface Pending extends Identity {
  valid(): boolean
  finish(result: Decision): ReviewStatus
}
const expired = { status: 'expired' } as const
const reviewKey = (taskId: string, id: string) => `implementation-review:${taskId}:${id}`
const revisionKey = (taskId: string) => `implementation-revision:${taskId}`
export const appendPlan = (sessionApi as unknown as {
  appendPluginRecord?: (session: Agent['session'], type: string, data: unknown) => void
}).appendPluginRecord

export function humanSeq(agent: Agent): number | undefined {
  if (agent.inbox.nextStep.some(isHumanMessage) || agent.inbox.nextTurn.some(isHumanMessage)) return undefined
  return agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && isHumanMessage(event.data)
    || event.type === 'agent/inbox/spliced' && event.data.inserted.some(isHumanMessage))?.seq
}

/** Only a live review owns a continuation. Historical receipts are display-only. */
export class ImplementationReviews {
  readonly #pending = new Map<string, Pending>()
  #closed = false
  constructor(private readonly store: SqliteFusionStore, private readonly decideDeferred?: (body: Record<string, unknown>) => ReviewStatus | undefined) {}

  async review(agent: Agent, order: WorkOrder, brief: string, goals: boolean, signal: AbortSignal, amendment = false, timeoutMs?: number): Promise<Decision> {
    if (this.#closed || signal.aborted || !appendPlan || agent.session.header.parentSession) return expired
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs
    const { taskId } = order, sessionId = String(agent.id), id = randomUUID()
    const binding = new BindingRepository(this.store), selection = binding.read(sessionId)
    const userSeq = humanSeq(agent), initial = this.store.load(taskId)
    if (!selection?.binding.selected || selection.binding.taskId !== taskId || userSeq === undefined || !initial
      || initial.parent !== sessionId || initial.profileDigest !== selection.binding.profile.digest) return expired
    if ([...this.#pending.values()].some(item => item.sessionId === sessionId)) return expired
    const text = implementationText(order, brief)
    const previous = this.store.readDocument(revisionKey(taskId))?.revision ?? 0
    const revision = previous + 1
    const fingerprint = () => digestOf({ sessionId, taskId, id, revision, order, goals, text, amendment, userSeq })
    const identity = { sessionId, taskId, id, revision, digest: fingerprint() }
    const valid = () => {
      try {
        if (performance.now() >= deadline || this.#closed || signal.aborted || agent.status !== 'running' || agent.ctx.agents.get(agent.id) !== agent
          || agent.session.id !== sessionId || humanSeq(agent) !== userSeq || fingerprint() !== identity.digest) return false
        const state = this.store.load(taskId)
        return state?.seq === initial.seq && state.control.mode === 'running' && !state.control.recovering
          && !state.control.budgetBlocked && !state.control.outcomeUnknown && !state.control.pendingApprovalIds.length
          && binding.read(sessionId)?.revision === selection.revision
          && this.store.readDocument(revisionKey(taskId))?.revision === revision
      } catch { return false }
    }
    // The head revision also revokes an older waiter in another Host instance.
    const card: ReviewCard = { ...identity, text, goals, amendment }
    this.store.writeDocument(revisionKey(taskId), previous, card)
    if (!valid()) return expired
    return new Promise<Decision>(resolve => {
      const dispose: (() => void)[] = []
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (result: Decision): ReviewStatus => {
        if (!this.#pending.delete(id)) return expired
        if (timer !== undefined) clearTimeout(timer)
        for (const remove of dispose) {
          try { remove() } catch { result = expired }
        }
        try {
          const writes: { id: string; expectedRevision: number; value: unknown }[] = [
            { id: reviewKey(taskId, id), expectedRevision: 0, value: { ...identity, status: result.status } },
          ]
          if (result.status === 'approved' && !amendment) {
            writes.push({ id: implementationPlanKey(order), expectedRevision: 0,
              value: { operationId: order.operationId, digest: digestOf(text), text } })
          }
          this.store.writeDocuments(writes, result.status === 'expired' ? () => !!this.store.load(taskId) : valid)
        } catch { result = expired }
        resolve(result)
        return { status: result.status }
      }
      const invalidate = () => finish(expired)
      this.#pending.set(id, { ...identity, valid, finish })
      try {
        signal.addEventListener('abort', invalidate, { once: true })
        dispose.push(() => signal.removeEventListener('abort', invalidate))
        dispose.push(agent.ctx.on('agent/disposed', event => { if (event.agent === agent) invalidate() }))
        dispose.push(agent.ctx.on('agent/status', event => { if (event.agent === agent && event.status === 'idle') invalidate() }))
        dispose.push(agent.ctx.on('agent/inbox/inserted', event => {
          if (event.agent === agent && isHumanMessage(event.message)) invalidate()
        }))
        dispose.push(agent.ctx.on('session/event', (session, event) => {
          if (session === agent.session && (event.type === 'turn/end' || event.type === 'user/message' && isHumanMessage(event.data))) invalidate()
        }))
        if (timeoutMs !== undefined) timer = setTimeout(invalidate, Math.max(0, deadline - performance.now()))
        appendPlan(agent.session, 'plugin:dsh-agent-studio-fusion/plan', card)
      } catch { invalidate() }
    })
  }

  /** A stored card is display data, not authority to resurrect a waiter. */
  card(sessionId: string, taskId: string, id: string): ReviewCard | undefined {
    const deferred = new DeferredReviews(this.store).current(taskId, sessionId)?.record
    if (deferred?.card.id === id && deferred.status === 'pending' && Date.now() < deferred.expiresAt) return deferred.card
    const pending = this.#pending.get(id)
    if (!pending || pending.sessionId !== sessionId || pending.taskId !== taskId || !pending.valid()) return
    const card = this.store.readDocument(revisionKey(taskId))?.value as ReviewCard | undefined
    if (card?.sessionId === sessionId && card.taskId === taskId && card.id === id && card.revision === pending.revision
      && card.digest === pending.digest && typeof card.text === 'string' && typeof card.goals === 'boolean') return card
  }

  status(sessionId: string, taskId: string, id: string): ReviewStatus {
    if (!sessionId || !taskId || !id) return expired
    const pending = this.#pending.get(id)
    if (pending) {
      if (pending.sessionId !== sessionId || pending.taskId !== taskId) return expired
      return pending.valid() ? { status: 'pending' } : pending.finish(expired)
    }
    const deferred = new DeferredReviews(this.store).current(taskId, sessionId)?.record
    if (deferred?.card.id === id && deferred.status === 'pending') return Date.now() < deferred.expiresAt ? { status: 'pending' } : expired
    const record = this.store.readDocument(reviewKey(taskId, id))?.value as (Identity & Decision) | undefined
    return record?.sessionId === sessionId && record.taskId === taskId && record.id === id ? { status: record.status } : expired
  }

  decide(body: Record<string, unknown>): ReviewStatus {
    if (this.#closed) return expired
    const deferred = this.decideDeferred?.(body)
    if (deferred) return deferred
    const pending = typeof body.id === 'string' && this.#pending.get(body.id)
    if (!pending || pending.sessionId !== body.sessionId || pending.taskId !== body.taskId
      || pending.revision !== body.revision || pending.digest !== body.digest) return expired
    if (!pending.valid()) return pending.finish(expired)
    if (body.decision === 'cancel') return pending.finish({ status: 'cancelled' })
    if (body.decision === 'approve') return pending.finish({ status: 'approved' })
    if (body.decision === 'feedback' && typeof body.feedback === 'string' && body.feedback.trim()) {
      return pending.finish({ status: 'feedback', feedback: body.feedback.trim() })
    }
    throw new Error('Invalid implementation review decision or missing feedback')
  }

  close(): void {
    this.#closed = true
    for (const pending of this.#pending.values()) pending.finish(expired)
  }
}
