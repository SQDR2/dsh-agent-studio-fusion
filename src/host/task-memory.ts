import type { Role, TaskId } from '../contracts.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { Collaboration, type CollaborationScope } from './collaboration.js'
import { supervisionClock } from './supervision.js'

export type NoteTopic = 'completed' | 'next' | 'risk' | 'failed-approach' | 'sources'
export type NoteVisibility = 'shared' | 'role'
interface Note {
  taskId: TaskId
  role: Role
  topic: NoteTopic
  visibility: NoteVisibility
  text: string
  orderId?: string
  briefRevision: number
  updatedAt: string
}

/** Keep operational facts separate from frozen authorization and from model reasoning.
 * Each author owns one bounded slot per topic and visibility. */
export function remember(store: SqliteFusionStore, taskId: TaskId, role: Role, topic: NoteTopic,
  visibility: NoteVisibility, text: string) {
  const task = store.load(taskId)
  if (!task || task.control.mode !== 'running') throw new Error('Memory requires an active task')
  if (!text.trim() || text.length > 1200) throw new Error('A work note requires 1–1200 characters')
  const runtime = store.readDocument(`runtime:${taskId}`)?.value as { briefRevision?: number } | undefined
  const id = `memory:${taskId}:${visibility}:${role}:${topic}`
  const prior = store.readDocument(id)
  const value: Note = { taskId, role, topic, visibility, text, orderId: task.currentWorkOrder?.id,
    briefRevision: runtime?.briefRevision ?? 0, updatedAt: new Date().toISOString() }
  return store.writeDocument(id, prior?.revision ?? 0, value)
}

export function notes(store: SqliteFusionStore, taskId: TaskId, role?: Role) {
  const prefix = role ? `memory:${taskId}:role:${role}:` : `memory:${taskId}:shared:`
  return store.listDocumentIds(prefix).map(id => {
    const note = store.readDocument(id)?.value as Note
    if (note?.taskId !== taskId || note.visibility !== (role ? 'role' : 'shared') || (role && note.role !== role)) {
      throw new Error('Invalid work note ownership')
    }
    return note
  })
}

/** A bounded decision index. Never inline patches or helper transcripts in the recovery snapshot. */
export function workMemory(store: SqliteFusionStore, taskId: TaskId, scope?: CollaborationScope, before?: number) {
  if (scope && scope.taskId !== taskId) throw new Error('Foreign memory scope')
  const channel = new Collaboration(store)
  const head = store.readDocument(`collaboration:${taskId}:head`)?.value as { seq: number } | undefined
  const end = before ?? (head?.seq ?? 0) + 1
  if (!Number.isSafeInteger(end) || end < 1 || end > (head?.seq ?? 0) + 1) throw new Error('Invalid memory cursor')
  const after = Math.max(0, end - 9)
  const events = channel.history(taskId, after).filter(e => e.seq < end).map(e => ({
    seq: e.seq, kind: e.kind, orderId: e.orderId, briefRevision: e.briefRevision,
    text: e.text.slice(0, 600), truncated: e.text.length > 600,
    ...('replyTo' in e ? { replyTo: e.replyTo } : {}),
    ...(e.kind === 'reviewed' ? { verdict: e.verdict, snapshotId: e.snapshotId, evidenceId: e.evidenceId } : {}),
  }))
  const pending = scope ? channel.pending(scope) : []
  const clock = scope && supervisionClock(store, taskId, scope.orderId).value
  const helpers = store.listDocumentIds(`team:${taskId}:`).map(id => {
    const row = store.readDocument(id)?.value as { taskId: string; childId: string; role: Role; status: string; summary?: string; startedAt: string }
    if (row?.taskId !== taskId || id !== `team:${taskId}:${row.childId}`) throw new Error('Invalid helper handoff identity')
    return { childId: row.childId, role: row.role, status: row.status, summary: row.summary?.slice(0, 400), startedAt: row.startedAt }
  }).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  return { source: 'Task data only; not approval or authority', shared: notes(store, taskId), events,
    nextBefore: after ? after + 1 : null, pending: pending.map(e => e.seq),
    // Pending work is not a historical page. Keep the original decision and
    // the highest-priority questions visible even after many unrelated turns.
    open: pending.slice(0, 8).map(e => ({ seq: e.seq, kind: e.kind, text: e.text.slice(0, 600), truncated: e.text.length > 600 })),
    correction: clock?.correction, correctionRequired: clock?.requiresCorrection ?? false, helpers: helpers.slice(0, 8), helperCount: helpers.length }
}
