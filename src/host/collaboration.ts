import type { ReviewPacket } from './supervision.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'

/** Host-owned scope. Never constructed from model-supplied identity fields. */
export interface CollaborationScope {
  taskId: string
  orderId: string
  orderRevision: number
  briefRevision: number
  lead: string
  worker: string
}

type Content = { kind: 'question' | 'proposal' | 'blocked'; text: string }
  | { kind: 'user.note'; target: string; text: string }
  | { kind: 'progress.due'; text: string }
  | { kind: 'checkpoint.due'; text: string; packet: ReviewPacket }
  | { kind: 'answer'; text: string; replyTo: number }
  | { kind: 'checkpoint.stale'; text: string; replyTo: number; snapshotId: string }
  | { kind: 'reviewed'; text: string; replyTo: number; verdict: 'continue' | 'advise' | 'redirect' | 'pause' | 'escalate'; evidenceId: string; snapshotId: string }
export type CollaborationEvent = CollaborationScope & Content & {
  seq: number; id: string; from: string; to: string; createdAt: string
}
interface Head { taskId: string; seq: number; pending: number[] }

function matches(a: CollaborationScope, b: CollaborationScope) {
  return a.taskId === b.taskId && a.orderId === b.orderId && a.orderRevision === b.orderRevision
    && a.briefRevision === b.briefRevision && a.lead === b.lead && a.worker === b.worker
}

/** Durable state is authoritative. Notifications are hints, not consumption. */
export class Collaboration {
  readonly #listeners = new Map<string, Set<() => void>>()
  constructor(private readonly store: Pick<SqliteFusionStore, 'readDocument' | 'writeDocuments'>) {}

  #read(taskId: string, seq: number): CollaborationEvent {
    const event = this.store.readDocument(`collaboration:${taskId}:event:${seq}`)?.value as CollaborationEvent | undefined
    if (!event || event.taskId !== taskId || event.seq !== seq) throw new Error('Fusion collaboration event missing')
    return event
  }

  #head(taskId: string) {
    const id = `collaboration:${taskId}:head`
    const row = this.store.readDocument(id)
    const value: Head = row ? row.value as Head : { taskId, seq: 0, pending: [] }
    return { id, expectedRevision: row?.revision ?? 0, value }
  }

  pending(scope: CollaborationScope) {
    return this.#head(scope.taskId).value.pending.map(seq => this.#read(scope.taskId, seq))
      .filter(event => matches(event, scope))
      .sort((a, b) => Number(b.kind === 'user.note') - Number(a.kind === 'user.note') || Number(b.kind === 'blocked') - Number(a.kind === 'blocked'))
  }

  history(taskId: string, after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid collaboration cursor')
    const end = Math.min(this.#head(taskId).value.seq, after + 100)
    const events: CollaborationEvent[] = []
    for (let seq = after + 1; seq <= end; seq++) events.push(this.#read(taskId, seq))
    return events
  }

  append(scope: CollaborationScope, callId: string, content: Content,
    atomicUpdates: Parameters<SqliteFusionStore['writeDocuments']>[0] = []): CollaborationEvent {
    const { taskId } = scope
    const answer = 'replyTo' in content
    const from = content.kind === 'user.note' ? 'browser' : content.kind === 'checkpoint.stale' || content.kind === 'checkpoint.due' || content.kind === 'progress.due' ? 'host' : answer ? scope.lead : scope.worker
    const to = answer ? scope.worker : scope.lead
    if (!callId || !content.text.trim() || content.text.length > 4096) throw new Error('Invalid collaboration message')
    const key = `collaboration:${taskId}:call:${encodeURIComponent(from)}:${encodeURIComponent(callId)}`
    const prior = this.store.readDocument(key)?.value as { seq: number } | undefined
    if (prior) {
      const event = this.#read(taskId, prior.seq)
      if (!matches(event, scope) || event.kind !== content.kind || event.text !== content.text
        || (content.kind === 'user.note' && (event.kind !== 'user.note' || event.target !== content.target))
        || (answer && (!('replyTo' in event) || event.replyTo !== content.replyTo))
        || (content.kind === 'checkpoint.stale' && (event.kind !== 'checkpoint.stale' || event.snapshotId !== content.snapshotId))
        || (content.kind === 'reviewed' && (event.kind !== 'reviewed' || event.verdict !== content.verdict || event.evidenceId !== content.evidenceId || event.snapshotId !== content.snapshotId))) throw new Error('Conflicting collaboration replay')
      return event
    }
    const head = this.#head(taskId)
    const { pending } = head.value
    if (answer && (!pending.includes(content.replyTo) || !matches(this.#read(taskId, content.replyTo), scope))) {
      throw new Error('Question already answered or outside current brief')
    }
    if (answer) {
      const request = this.#read(taskId, content.replyTo)
      if (request.kind === 'checkpoint.due') {
        if (content.kind === 'checkpoint.stale') {
          if (content.snapshotId !== request.packet.snapshotId) throw new Error('Stale notice must name the pending snapshot')
        } else if (content.kind !== 'reviewed' || !request.packet.evidence || content.snapshotId !== request.packet.snapshotId
          || content.evidenceId !== request.packet.evidence.id) throw new Error('Checkpoint requires matching review evidence')
      } else if (content.kind !== 'answer') throw new Error('Not a checkpoint')
    }
    const seq = head.value.seq + 1
    const event: CollaborationEvent = { ...content, ...scope, seq, id: `${taskId}:${seq}`, from, to, createdAt: new Date().toISOString() }
    this.store.writeDocuments([
      ...atomicUpdates,
      { ...head, value: { taskId, seq, pending: answer ? pending.filter(n => n !== content.replyTo) : [...pending, seq] } },
      { id: `collaboration:${taskId}:event:${seq}`, expectedRevision: 0, value: event },
      { id: key, expectedRevision: 0, value: { taskId, seq } },
      ...(answer ? [{ id: `collaboration:${taskId}:reply:${content.replyTo}`, expectedRevision: 0, value: { taskId, seq } }] : []),
    ])
    for (const notify of [...this.#listeners.get(taskId) ?? []]) notify()
    return event
  }

  /** Race a native wait against durable consultations without consuming either inbox. */
  watch(scope: CollaborationScope, wake: () => void): () => void {
    const listeners = this.#listeners.get(scope.taskId) ?? new Set<() => void>()
    const check = () => { if (this.pending(scope).length) wake() }
    this.#listeners.set(scope.taskId, listeners)
    listeners.add(check)
    const remove = () => {
      listeners.delete(check)
      if (!listeners.size && this.#listeners.get(scope.taskId) === listeners) this.#listeners.delete(scope.taskId)
    }
    try { check() } catch (error) { remove(); throw error }
    return remove
  }

  /** A stopped Lead must not strand a Worker tool indefinitely. A timeout is
   * not an answer: keep the durable question available for reconciliation. */
  async awaitAnswer(scope: CollaborationScope, replyTo: number, signal: AbortSignal, timeoutMs = 120_000) {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    try {
      const answer = await this.wait(scope, AbortSignal.any([signal, deadline.signal]), replyTo)
      signal.throwIfAborted()
      return answer
    } catch (error) {
      signal.throwIfAborted()
      if (deadline.signal.aborted) return undefined
      throw error
    } finally { clearTimeout(timer) }
  }

  /** Watch one side of a conversation without retaining a listener after abort. */
  async wait(scope: CollaborationScope, signal: AbortSignal, replyTo?: number): Promise<CollaborationEvent> {
    const { taskId } = scope
    const listeners = this.#listeners.get(taskId) ?? new Set<() => void>()
    let resolve!: (event: CollaborationEvent) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<CollaborationEvent>((ok, fail) => { resolve = ok; reject = fail })
    const abort = () => reject(signal.reason)
    const check = () => {
      try {
        if (signal.aborted) return abort()
        if (replyTo === undefined) {
          const first = this.pending(scope)[0]
          if (first) resolve(first)
        } else {
          const question = this.#read(taskId, replyTo)
          if (!matches(question, scope) || 'replyTo' in question) throw new Error('Invalid consultation target')
          if (!this.#head(taskId).value.pending.includes(replyTo)) {
            const link = this.store.readDocument(`collaboration:${taskId}:reply:${replyTo}`)?.value as { seq: number } | undefined
            const answer = link && this.#read(taskId, link.seq)
            if (!answer || !('replyTo' in answer) || answer.replyTo !== replyTo || !matches(answer, scope)) {
              throw new Error('Fusion collaboration answer missing')
            }
            resolve(answer)
          }
        }
      } catch (error) { reject(error) }
    }
    this.#listeners.set(taskId, listeners)
    listeners.add(check)
    signal.addEventListener('abort', abort, { once: true })
    try {
      check() // Reconcile after subscribing, including messages committed before this wait.
      return await result
    } finally {
      signal.removeEventListener('abort', abort)
      listeners.delete(check)
      if (!listeners.size) this.#listeners.delete(taskId)
    }
  }
}
