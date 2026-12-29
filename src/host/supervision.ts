import { SnapshotId, type TaskId } from '../contracts.js'
import { digestOf } from '../digest.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { saveChangeManifest, type ChangeBase, type ChangeDiff } from './change-evidence.js'
import { changedPaths, pathAllowed, type WorkspaceSnapshot } from './workspace.js'

export const intervals = { intensive: 8, close: 15, normal: 30, light: 60 } as const
export type SupervisionLevel = keyof typeof intervals
export interface SupervisionClock {
  orderId: string
  level: SupervisionLevel
  steps: number
  lastRequest?: string
  manual?: boolean
  stalled?: boolean
  clean: number
  requiresCorrection?: boolean
  correction?: { path?: string; checkpoint: number; reason: string; snapshotId: string; evidenceId: string; briefRevision: number }
  promoted?: boolean
}

export function supervisionClock(store: SqliteFusionStore, task: TaskId, orderId: string) {
  const id = `collaboration:${task}:clock`
  const row = store.readDocument(id)
  const saved = row?.value as SupervisionClock | undefined
  const value: SupervisionClock = saved?.orderId === orderId ? saved : { orderId, level: 'normal', steps: 0, clean: 0 }
  return { id, expectedRevision: row?.revision ?? 0, value }
}

export function recordStep(store: SqliteFusionStore, task: TaskId, orderId: string, request: string) {
  const clock = supervisionClock(store, task, orderId)
  if (clock.value.lastRequest === request) return
  store.writeDocument(clock.id, clock.expectedRevision, { ...clock.value, lastRequest: request, steps: clock.value.steps + 1 })
}

export function afterReview(clock: SupervisionClock, verdict: 'continue' | 'advise' | 'redirect' | 'pause' | 'escalate',
  requested?: SupervisionLevel): SupervisionClock {
  const levels: SupervisionLevel[] = ['intensive', 'close', 'normal', 'light']
  const clean = verdict === 'continue' ? clock.clean + 1 : 0
  const relaxed = levels[Math.min(levels.length - 1, levels.indexOf(clock.level) + 1)]!
  const level = verdict === 'redirect' ? 'intensive' : requested ?? (clean >= 2 ? relaxed : clock.level)
  return { ...clock, manual: false, level, clean: clean % 2, stalled: false, steps: 0, promoted: true,
    correction: verdict === 'pause' || verdict === 'escalate' ? clock.correction : undefined,
    requiresCorrection: verdict === 'redirect' || (clock.requiresCorrection === true && (verdict === 'pause' || verdict === 'escalate')) }
}

export interface ProgressSample {
  level: SupervisionLevel
  steps: number
  changed: number
  firstRequired: boolean
  stalled?: boolean
  manual?: boolean
  milestone?: boolean
}

/** Only active model steps count. A read-only investigation can need a progress
 * decision, but cannot satisfy the first *code* review requirement. */
export function checkpointReason(sample: ProgressSample) {
  if (sample.manual) return 'manual'
  if (sample.firstRequired && sample.changed > 0) return 'first-slice'
  if (sample.stalled) return 'stall'
  if (sample.milestone) return 'milestone'
  if (sample.steps >= intervals[sample.level]) return 'step-limit'
  return undefined
}

export function importCleanup(packet: ReviewPacket) {
  if (packet.changed !== 1 || !packet.evidence || packet.evidence.truncated) return false
  const lines = packet.evidence.patch.split('\n').filter(line => /^[+-](?![+-])\s*\S/.test(line))
  return lines.length === 1 && /^-\s*(?:import\s|from\s+\S+\s+import\s)/.test(lines[0]!)
}

export interface ReviewBase { base: WorkspaceSnapshot; changeBase: ChangeBase }
export interface ReviewPacket {
  snapshotId: string
  baseId: string
  manifestId: string
  changed: number
  changedFiles?: readonly string[]
  attribution: 'workspace-delta-only'
  evidence?: { id: string; path: string; patch: string; truncated: boolean }
}

export class ReviewScopeConflict extends Error {}

/** Reuse the same durable, digest-checked before/after bytes as final review.
 * A change since the baseline is not proof that the Worker authored it. */
export function captureReview(store: SqliteFusionStore, task: TaskId, previous: ReviewBase,
  current: WorkspaceSnapshot, allowed: readonly string[], correctionPath?: string): ReviewPacket | undefined {
  const changes = changedPaths(previous.base, current)
  if (!changes.length) return undefined
  if (changes.some(path => !pathAllowed(path, allowed))) throw new ReviewScopeConflict('Review requires reconciliation: changes outside the approved scope')
  if (correctionPath && !changes.includes(correctionPath)) return undefined
  const manifest = saveChangeManifest(store, task, previous.base, current, previous.changeBase)
  const { diffs } = readManifest(store, task, manifest.id)
  const packet: ReviewPacket = { snapshotId: current.id, baseId: previous.base.id, manifestId: manifest.id,
    changed: changes.length, changedFiles: changes.slice(0, 40), attribution: 'workspace-delta-only' }
  for (const diff of diffs) {
    if (correctionPath && diff.path !== correctionPath) continue
    if (!diff.patch || diff.status !== 'text') continue
    const patch = Buffer.from(store.readArtifact(task, diff.patch.id)).toString('utf8')
    // Empty files and executable-bit changes have no code hunk. Never count
    // a truncated header or just unchanged context as presented code.
    const excerpt = patch.slice(0, 6000)
    const hunk = excerpt.indexOf('\n@@ ')
    if (hunk < 0 || !/^[-+].*\S/m.test(excerpt.slice(hunk))) continue
    packet.evidence = { id: diff.patch.id, path: diff.path, patch: excerpt, truncated: patch.length > excerpt.length }
    break
  }
  return packet
}

function readManifest(store: SqliteFusionStore, task: TaskId, id: string) {
  return JSON.parse(Buffer.from(store.readArtifact(task, id)).toString('utf8')) as {
    base: string; candidate: WorkspaceSnapshot; diffs: ChangeDiff[]
  }
}

export class StaleCheckpoint extends Error {
  constructor() { super('Stale checkpoint; inspect the current workspace delta') }
}

interface ReviewProof {
  snapshotId: string
  evidenceId: string
  reason: string
  dependencies?: readonly string[]
  independentPaths?: readonly string[]
}

/** A local review never certifies the whole workspace. A missing dependency
 * declaration is unknown, not an empty set. Only exact independent paths may
 * drift; the reviewed file, dependencies, links and scope changes always win. */
export function reviewedBase(store: SqliteFusionStore, task: TaskId, previous: ReviewBase, packet: ReviewPacket,
  current: WorkspaceSnapshot, proof: ReviewProof, allowed: readonly string[] = []): ReviewBase {
  if (packet.baseId !== previous.base.id || proof.snapshotId !== packet.snapshotId) throw new StaleCheckpoint()
  if (!packet.evidence || proof.evidenceId !== packet.evidence.id || !proof.reason.trim()) throw new Error('A code checkpoint requires presented patch evidence and a decision rationale')
  const manifest = readManifest(store, task, packet.manifestId)
  const reviewed = manifest.diffs.find(d => d.path === packet.evidence?.path && d.patch?.id === proof.evidenceId)
  if (manifest.base !== previous.base.id || manifest.candidate.id !== packet.snapshotId || !reviewed) throw new Error('Checkpoint manifest mismatch')
  if (current.id !== packet.snapshotId) {
    const drift = changedPaths(manifest.candidate, current)
    const dependencies = proof.dependencies, independent = new Set(proof.independentPaths)
    const files = new Map(manifest.candidate.entries.map(e => [e.path, e]))
    const live = new Map(current.entries.map(e => [e.path, e]))
    if (!drift.length || !dependencies || packet.evidence.truncated || manifest.candidate.ignoreRules !== current.ignoreRules
      || dependencies.some(path => files.get(path)?.kind !== 'file')
      || drift.some(path => !independent.has(path) || !pathAllowed(path, allowed) || path === reviewed.path
        || dependencies.includes(path) || live.get(path)?.kind !== 'file' || files.get(path)?.kind === 'symlink')) throw new StaleCheckpoint()
  }
  const contents = new Map(Object.entries(previous.changeBase.contents))
  const entries = new Map(previous.base.entries.map(entry => [entry.path, entry]))
  if (reviewed.after) {
    contents.set(reviewed.path, reviewed.after.content)
    entries.set(reviewed.path, reviewed.after.entry)
  } else {
    contents.delete(reviewed.path)
    entries.delete(reviewed.path)
  }
  // This composite is a diff cursor, never a final acceptance candidate.
  const base = manifest.diffs.length === 1 ? manifest.candidate : { ...previous.base,
    entries: [...entries.values()], id: SnapshotId(`review:${digestOf([...entries.values()])}`) }
  return { base, changeBase: { schemaVersion: 1, snapshot: base.id, contents: Object.fromEntries(contents),
    unavailable: (previous.changeBase.unavailable ?? []).filter(path => path !== reviewed.path) } }
}
