import { reduce } from '../task/reducer.js'
import type { TaskId } from '../contracts.js'
import type { CollaborationView } from '../status.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { Collaboration, type CollaborationEvent } from './collaboration.js'
import { redactLine } from './agy/diagnostics.js'

/** Never forward model inputs, raw patch bodies, role notes or tool arguments. */
function preview(text: string) {
  if (/<\/?(?:think|reasoning)>|```|^\s*(?:\$ |stdout:|stderr:|diff --git)/im.test(text)) return '[redacted]'
  if (/-----BEGIN .*PRIVATE KEY-----/i.test(text)) return '[redacted]'
  return redactLine(text.replace(/\b(password|secret|token|api[_-]?key|access_token|client_secret|authorization|cookie)["']?\s*[:=]\s*[^\r\n]+/gi, '$1: [redacted]'))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, 640)
}

export function collaborationRecords(store: SqliteFusionStore, session: string) {
  return store.collaborationTasks(session).map(row => ({ id: String(row.id), at: String(row.at),
    stage: row.phase === 'COMPLETED' ? '完成' : row.phase === 'CANCELLED' ? '已取消' : '历史',
    summary: typeof row.goal === 'string' ? preview(row.goal).slice(0, 60) : '' }))
}

/** Public, sanitized counterpart of an event on either side of a reply link. */
function pair(event: CollaborationEvent): NonNullable<CollaborationView['events'][number]['paired']> {
  return { seq: event.seq, kind: event.kind, at: event.createdAt, text: preview(event.text),
    ...(event.kind === 'reviewed' ? { verdict: event.verdict } : {}) }
}

/** Answer-like kinds that carry a real replyTo link to the event they answer. */
const REPLY_KINDS = new Set(['answer', 'reviewed', 'checkpoint.stale'])
/** Question-like kinds a reply may answer. */
const ASK_KINDS = new Set(['question', 'proposal', 'blocked', 'checkpoint.due', 'progress.due'])

export function collaborationView(store: SqliteFusionStore, taskId: TaskId, before?: number): CollaborationView | undefined {
  const head = store.readDocument(`collaboration:${taskId}:head`)?.value as { seq: number } | undefined
  const total = head?.seq ?? 0
  const end = before ?? total + 1
  if (!Number.isSafeInteger(end) || end < 1 || end > total + 1) throw new Error('Invalid collaboration page')
  const after = Math.max(0, end - 21)
  const channel = new Collaboration(store)
  // Read one event by seq for cross-page pairing, without widening the page.
  const readEvent = (seq: number): CollaborationEvent | undefined => {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > total) return undefined
    try { return store.readDocument(`collaboration:${taskId}:event:${seq}`)?.value as CollaborationEvent | undefined } catch { return undefined }
  }
  // The answer recorded for a question-like event (may live on a later page).
  const answerFor = (seq: number): CollaborationEvent | undefined => {
    const link = store.readDocument(`collaboration:${taskId}:reply:${seq}`)?.value as { seq: number } | undefined
    const answer = link && readEvent(link.seq)
    return answer && 'replyTo' in answer && answer.replyTo === seq ? answer : undefined
  }
  // Whether a redirect was followed by real change evidence in the same order:
  // only the next same-order checkpoint or review counts, and the look-ahead is
  // bounded to one page of events (never a scan to the end of the log). A
  // checkpoint counts only when its packet names a newer snapshot and real
  // evidence, never a bare count.
  const LOOKAHEAD = 20
  const modifiedAfter = (redirect: CollaborationEvent): boolean => {
    if (redirect.kind !== 'reviewed' || redirect.verdict !== 'redirect') return false
    const end = Math.min(total, redirect.seq + LOOKAHEAD)
    for (let seq = redirect.seq + 1; seq <= end; seq++) {
      const later = readEvent(seq)
      if (!later || later.taskId !== redirect.taskId || later.orderId !== redirect.orderId
        || later.orderRevision !== redirect.orderRevision || later.briefRevision !== redirect.briefRevision) continue
      if (later.kind === 'checkpoint.due') {
        const packet = later.packet as { snapshotId?: string; changed?: number; evidence?: { id?: string } | null }
        return (packet.changed ?? 0) > 0 && Boolean(packet.evidence?.id) && Boolean(packet.snapshotId)
          && packet.snapshotId !== redirect.snapshotId
      }
      if (later.kind === 'reviewed') return later.verdict !== 'redirect' && later.snapshotId !== redirect.snapshotId
    }
    return false
  }
  const raw = channel.history(taskId, after).filter(e => e.seq < end)
  const mapped: CollaborationView['events'] = []
  // Consecutive "continue" reviews collapse into one pass row carrying the count:
  // a continue review only extends the run when nothing but its own checkpoint
  // sits between it and the previous continue review.
  let passRow: CollaborationView['events'][number] | undefined
  let pendingCheckpoint = false
  for (const e of raw) {
    if (e.kind === 'reviewed' && e.verdict === 'continue') {
      if (passRow && pendingCheckpoint) { passRow.passes = (passRow.passes ?? 1) + 1; pendingCheckpoint = false; continue }
      pendingCheckpoint = false
      const event = { seq: e.seq, kind: e.kind, at: e.createdAt, text: preview(e.text), replyTo: e.replyTo, verdict: e.verdict, snapshot: e.snapshotId, evidence: e.evidenceId, passes: 1 } as CollaborationView['events'][number]
      mapped.push(event)
      passRow = event
      continue
    }
    // A continue review's own checkpoint may sit between consecutive passes.
    if (e.kind === 'checkpoint.due' && passRow) { pendingCheckpoint = true }
    else if (e.kind !== 'checkpoint.due') { passRow = undefined; pendingCheckpoint = false }
    const event: CollaborationView['events'][number] = {
      seq: e.seq, kind: e.kind, at: e.createdAt, text: preview(e.text),
      ...(e.kind === 'user.note' ? { target: e.target } : {}),
      ...('replyTo' in e ? { replyTo: e.replyTo } : {}),
      ...(e.kind === 'reviewed' ? { verdict: e.verdict, snapshot: e.snapshotId, evidence: e.evidenceId } : {}),
      ...(e.kind === 'checkpoint.due' ? { files: e.packet.changed, path: e.packet.evidence && preview(e.packet.evidence.path) } : {}),
    }
    if (REPLY_KINDS.has(e.kind) && 'replyTo' in e) {
      const question = readEvent(e.replyTo)
      if (question && ASK_KINDS.has(question.kind)) event.paired = pair(question)
    } else if (ASK_KINDS.has(e.kind)) {
      const answer = answerFor(e.seq)
      if (answer) event.paired = pair(answer)
    }
    if (e.kind === 'reviewed' && e.verdict === 'redirect' && modifiedAfter(e)) event.modified = true
    mapped.push(event)
  }
  // A merged verdict is still on this page, not an off-page reply.
  for (const event of mapped) {
    if (event.paired && event.paired.seq > after && event.paired.seq < end && event.paired.verdict === 'continue') delete event.paired
  }
  const attempts = store.listDocumentIds(`team-attempt:${taskId}:`).flatMap(id => {
    const row = store.readDocument(id)?.value as { taskId: string; role: 'lead' | 'worker'; title: string; route: { model: string }; status: string }
    return row.taskId !== taskId || row.status === 'started' ? [] : [{ role: row.role, status: row.status, title: preview(row.title), model: row.route.model }]
  }).slice(-32)
  const helpers = store.listDocumentIds(`team:${taskId}:`).flatMap(id => {
    const row = store.readDocument(id)?.value as CollaborationView['helpers'][number] & { taskId: string; launched?: boolean }
    if (row.taskId !== taskId || id !== `team:${taskId}:${row.childId}`) throw new Error('Helper identity mismatch')
    if (row.launched === false || row.status === 'starting') return []
    return { childId: row.childId, role: row.role, route: { provider: row.route.provider, model: row.route.model }, status: row.status, title: row.title && preview(row.title),
      startedAt: row.startedAt, endedAt: row.endedAt, activations: row.activations, summary: row.summary && preview(row.summary) }
  }).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  const state = store.load(taskId)
  if (!mapped.length && !helpers.length && !attempts.length && !state?.acceptedChild) return undefined
  const milestones: NonNullable<CollaborationView['milestones']> = []
  // Use half-open time ranges so a milestone appears on exactly one page.
  // Count submissions before filtering to keep report numbers stable across pages.
  const from = after ? raw[0]?.createdAt : undefined
  const until = before === undefined ? undefined : readEvent(end)?.createdAt
  let number = 0, starts = 0
  // A stale digest can later be validated again. Replay only affected tasks
  // to attribute the stale outcome to its exact event, not every matching report.
  let replay: ReturnType<typeof reduce> | undefined
  if (state?.acceptedChild) for (const e of store.events(taskId)) {
    const staleBefore = replay?.staleValidations.length ?? 0
    if (state.staleValidations?.length) replay = reduce(replay, e)
    if (e.type === 'report/submitted') number++
    if (e.type === 'child/accepted') starts++
    const at = e.createdAt
    if ((from && at < from) || (until && at >= until)) continue
    if (e.type === 'report/submitted') {
      const { status, summary } = e.payload.report
      milestones.push({ at, kind: 'submitted', number, status, summary: preview(summary) })
    }
    if (e.type === 'report/validated') milestones.push({ at, kind: (replay?.staleValidations.length ?? 0) > staleBefore ? 'stale' : 'validated' })
    if (e.type === 'checkpoint/committed') milestones.push({ at, kind: 'saved' })
    if (e.type === 'review/requested') milestones.push({ at, kind: 'requested' })
    if (e.type === 'child/accepted') milestones.push({ at, kind: starts === 1 ? 'start' : 'resume' })
    if (e.type === 'review/completed' && e.payload.binding?.protocolValid && (e.payload.decision === 'rework'
      || (e.payload.decision === 'accept' && state.acceptedReview?.ticket.id === e.payload.binding.ticketId))) {
      milestones.push({ at: e.createdAt, kind: e.payload.decision })
    }
  }
  return { events: mapped, attempts, milestones, reportCount: milestones.filter(m => m.kind === 'submitted').length, helpers: helpers.slice(0, 32), helperCount: helpers.length, nextBefore: after ? after + 1 : null,
    ...(state ? { verification: state.verification, terminal: state.phase === 'COMPLETED' || state.phase === 'CANCELLED' } : {}) }
}
