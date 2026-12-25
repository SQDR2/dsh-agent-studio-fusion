import { randomUUID } from 'node:crypto'
import type { TaskId } from '../contracts.js'
import { digestOf } from '../digest.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'

/** All binding fields come from the Host. No client-supplied order is dispatched. */
export interface ReviewFence {
  taskId: TaskId
  sessionId: string
  profileDigest: string
  bindingRevision: number
  taskSeq: number
  userSeq: number
  baseline: string
}
export interface PlanIdentity { id: string; taskId: string; sessionId: string; revision: number; digest: string }
export interface PlanDisplay { text: string; goals: boolean; amendment: boolean }
export type DeferredStatus = 'pending' | 'approved' | 'feedback' | 'cancelled' | 'expired' | 'claimed'
export interface DeferredRecord<T> {
  fence: ReviewFence
  card: PlanIdentity & PlanDisplay
  /** The approved operation, including the normalized checks and exact grants. */
  payload: T
  status: DeferredStatus
  createdAt: number
  expiresAt: number
  feedback?: string
}
const key = (taskId: string) => `implementation-revision:${taskId}`
const slot = (taskId: string, id: string) => `implementation-deferred:${taskId}:${id}`
const receipt = (taskId: string, id: string) => `implementation-review:${taskId}:${id}`
const same = (a: PlanIdentity, b: PlanIdentity) => a.id === b.id && a.sessionId === b.sessionId && a.taskId === b.taskId
  && a.revision === b.revision && a.digest === b.digest

/** A receipt can outlive a tool, but cannot outlive its authorization fence.
 * A claimed receipt is never replayed, even if the process failed before dispatch. */
export class DeferredReviews<T> {
  constructor(private readonly store: SqliteFusionStore, private readonly now = Date.now) {}

  issue(fence: ReviewFence, display: PlanDisplay, payload: T) {
    const { taskId, sessionId } = fence
    const head = this.store.readDocument(key(taskId))
    const revision = (head?.revision ?? 0) + 1, id = randomUUID()
    const createdAt = this.now(), expiresAt = createdAt + 24 * 60 * 60 * 1000
    // The persisted JSON (not transient undefined fields) is the authorization input.
    const normalized = JSON.parse(JSON.stringify(payload)) as T
    const digest = digestOf({ fence, display, payload: normalized, revision, id, expiresAt })
    const card = { ...display, id, revision, digest, sessionId, taskId }
    const value: DeferredRecord<T> = { fence, card, payload: normalized, createdAt, expiresAt, status: 'pending' }
    this.store.writeDocuments([
      { id: key(taskId), expectedRevision: revision - 1, value: { ...card, deferred: true, expiresAt } },
      { id: slot(taskId, id), expectedRevision: 0, value },
    ])
    return card
  }

  current(taskId: string, sessionId: string) {
    const head = this.store.readDocument(key(taskId))
    const card = head?.value as (PlanIdentity & { deferred?: boolean }) | undefined
    if (!head || !card?.deferred || card.taskId !== taskId || card.sessionId !== sessionId || card.revision !== head.revision) return
    const row = this.store.readDocument(slot(taskId, card.id))
    const record = row?.value as DeferredRecord<T> | undefined
    if (!row || !record || !same(card, record.card)) throw new Error('Deferred review identity mismatch')
    const { text, goals, amendment, revision, id } = record.card
    const expected = digestOf({ fence: record.fence, display: { text, goals, amendment }, payload: record.payload, revision, id, expiresAt: record.expiresAt })
    if (expected !== card.digest || record.fence.taskId !== taskId || record.fence.sessionId !== sessionId) throw new Error('Deferred review content mismatch')
    return { record, revision: row.revision }
  }

  decide(identity: PlanIdentity, status: 'approved' | 'feedback' | 'cancelled' | 'expired', feedback?: string): DeferredStatus {
    const { taskId, sessionId, id } = identity
    const current = this.current(taskId, sessionId)
    if (!current || !same(current.record.card, identity)) return 'expired'
    const { record, revision } = current
    if (record.status !== 'pending') return record.status
    if (this.now() >= record.expiresAt) status = 'expired'
    if (status === 'feedback' && !feedback?.trim()) throw new Error('Missing plan feedback')
    this.store.writeDocuments([
      { id: slot(taskId, id), expectedRevision: revision, value: { ...record, status, ...(status === 'feedback' ? { feedback: feedback!.trim() } : {}) } },
      { id: receipt(taskId, id), expectedRevision: 0, value: { ...record.card, status } },
    ], () => this.current(taskId, sessionId)?.record.card.id === id)
    return status
  }

  /** Superseding human instructions invalidate even an approved, unclaimed card. */
  invalidate(taskId: string, sessionId: string) {
    const current = this.current(taskId, sessionId)
    if (!current) return
    const { record, revision } = current
    if (record.status !== 'pending' && record.status !== 'approved') return
    const id = receipt(taskId, record.card.id)
    this.store.writeDocuments([
      { id: slot(taskId, record.card.id), expectedRevision: revision, value: { ...record, status: 'expired' } },
      { id, expectedRevision: this.store.readDocument(id)?.revision ?? 0, value: { ...record.card, status: 'expired' } },
    ], () => this.current(taskId, sessionId)?.record.card.id === record.card.id)
  }

  claim(identity: PlanIdentity, live: ReviewFence): T {
    const current = this.current(live.taskId, live.sessionId)
    if (!current || !same(current.record.card, identity) || current.record.status !== 'approved') throw new Error('No unclaimed approval')
    const { record, revision } = current
    if (this.now() >= record.expiresAt || digestOf(record.fence) !== digestOf(live)) throw new Error('Approval expired or task changed; submit a fresh plan')
    this.store.writeDocuments([{ id: slot(live.taskId, identity.id), expectedRevision: revision, value: { ...record, status: 'claimed' } }],
      () => this.current(live.taskId, live.sessionId)?.record.card.id === identity.id)
    return record.payload
  }
}
