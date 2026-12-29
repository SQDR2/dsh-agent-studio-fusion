import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { captureChangeBase, EvidenceSnapshotMismatch } from '../src/host/change-evidence.js'
import { snapshotWorkspace } from '../src/host/workspace.js'
import { afterReview, captureReview, checkpointReason, intervals, recordStep, reviewedBase, supervisionClock, type ReviewBase } from '../src/host/supervision.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { created, TASK } from './helpers.js'

import { importCleanup } from '../src/host/supervision.js'

it('does not mistake an isolated import removal for a feature slice', () => {
  const packet = { changed: 1, snapshotId: 's', baseId: 'b', manifestId: 'm', attribution: 'workspace-delta-only' as const,
    evidence: { id: 'i', path: 'a.ts', patch: '--- a\n+++ b\n@@ -1 +1 @@\n-import { x } from "a"', truncated: false } }
  expect(importCleanup(packet)).toBe(true)
  expect(importCleanup({ ...packet, changed: 2 })).toBe(false)
})

let dir: string, project: string, store: SqliteFusionStore, original: ReviewBase
const allowed = ['filter.ts']
const write = (text: string | Buffer) => writeFileSync(join(project, 'filter.ts'), text)
const capture = (from = original) => captureReview(store, TASK, from, snapshotWorkspace(project), allowed)
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fusion-supervision-'))
  project = join(dir, 'project'); mkdirSync(project)
  store = new SqliteFusionStore(join(dir, 'state.sqlite')); store.create(created())
  write('return existingUserEdit()\n')
  const base = snapshotWorkspace(project)
  original = { base, changeBase: captureChangeBase(store, TASK, base, allowed) }
})
afterEach(() => { store.close(); rmSync(dir, { recursive: true }) })

it('rejects changed evidence bytes even when the file size remains stable', () => {
  write('first')
  const current = snapshotWorkspace(project)
  write('other')
  expect(() => captureReview(store, TASK, original, current, allowed)).toThrow(EvidenceSnapshotMismatch)
})

it('requests direction review immediately and bounds silent runs even at light supervision', () => {
  const sample = { level: 'light', firstRequired: true, steps: 1, changed: 0 } as const
  expect(checkpointReason(sample)).toBeUndefined()
  expect(checkpointReason({ ...sample, changed: 1 })).toBe('first-slice')
  expect(checkpointReason({ ...sample, stalled: true })).toBe('stall')
  expect(checkpointReason({ ...sample, steps: intervals.light })).toBe('step-limit')
  expect(checkpointReason({ ...sample, manual: true })).toBe('manual')
})

it('presents the pagination mistake and then only the correction relative to the reviewed slice', () => {
  expect(capture()).toBeUndefined()
  write('return currentPage.filter(predicate)\n')
  const packet = capture()!
  expect(packet.evidence?.patch).toContain('-return existingUserEdit()')
  expect(packet.evidence?.patch).toContain('+return currentPage.filter(predicate)')
  const proof = { snapshotId: packet.snapshotId, evidenceId: packet.evidence!.id, reason: 'Filtering one page omits results' }
  const next = reviewedBase(store, TASK, original, packet, snapshotWorkspace(project), proof)
  expect(capture(next)).toBeUndefined()
  write('return queryServer(predicate)\n')
  const correction = capture(next)!
  expect(correction.evidence?.patch).toContain('-return currentPage.filter(predicate)')
  expect(correction.evidence?.patch).toContain('+return queryServer(predicate)')
  expect(correction.evidence?.patch).not.toContain('existingUserEdit')
  expect(capture()?.evidence?.patch).toContain('existingUserEdit')
  expect(() => reviewedBase(store, TASK, original, packet, snapshotWorkspace(project), proof)).toThrow(/Stale/)
})

it('rejects unrelated evidence, missing reasoning and outside changes', () => {
  write('return all()')
  const packet = capture()!
  const proof = { snapshotId: packet.snapshotId, evidenceId: packet.manifestId, reason: 'ok' }
  expect(() => reviewedBase(store, TASK, original, packet, snapshotWorkspace(project), proof)).toThrow(/evidence/)
  expect(() => reviewedBase(store, TASK, original, packet, snapshotWorkspace(project), { ...proof, evidenceId: packet.evidence!.id, reason: ' ' })).toThrow(/rationale/)
  writeFileSync(join(project, 'unrelated.txt'), 'outside')
  expect(() => capture()).toThrow(/outside/)
})

it('does not certify binary-only changes as code review', () => {
  write(Buffer.from([0, 1, 2]))
  const packet = capture()!
  expect(packet.evidence).toBeUndefined()
  expect(() => reviewedBase(store, TASK, original, packet, snapshotWorkspace(project), {
    snapshotId: packet.snapshotId, evidenceId: packet.manifestId, reason: 'looks fine',
  })).toThrow(/evidence/)
})

it('keeps the step ceiling across restart and resets supervision per order', () => {
  for (let i = 0; i < intervals.normal; i++) {
    recordStep(store, TASK, 'order', `worker:1:${i}`)
    recordStep(store, TASK, 'order', `worker:1:${i}`)
  }
  store.close(); store = new SqliteFusionStore(join(dir, 'state.sqlite'))
  const clock = supervisionClock(store, TASK, 'order').value
  expect(clock.steps).toBe(intervals.normal)
  expect(checkpointReason({ ...clock, firstRequired: false, changed: 1 })).toBe('step-limit')
  expect(supervisionClock(store, TASK, 'new').value.steps).toBe(0)
})

it('tightens on redirect and relaxes only after two clean reviews', () => {
  const initial = supervisionClock(store, TASK, 'order').value
  const redirect = afterReview(initial, 'redirect', 'light')
  expect(redirect).toMatchObject({ level: 'intensive', requiresCorrection: true })
  const clean = afterReview(redirect, 'continue')
  expect(clean).toMatchObject({ level: 'intensive', requiresCorrection: false })
  expect(afterReview(clean, 'continue').level).toBe('close')
  expect(afterReview(clean, 'advise').clean).toBe(0)
  expect(afterReview(initial, 'continue', 'close').level).toBe('close')
})

it('reuses a scoped review only for explicitly independent changes and leaves every unreviewed file pending', () => {
  const paths = ['filter.ts', 'labels.dart', 'contract.ts', 'other.ts']
  writeFileSync(join(project, 'contract.ts'), 'type Page = string[]')
  const base = snapshotWorkspace(project)
  const previous = { base, changeBase: captureChangeBase(store, TASK, base, paths) }
  write('return queryServer(predicate)')
  writeFileSync(join(project, 'other.ts'), 'unreviewed')
  const packet = captureReview(store, TASK, previous, snapshotWorkspace(project), paths)!
  const proof = { snapshotId: packet.snapshotId, evidenceId: packet.evidence!.id, reason: 'Filtering precedes pagination',
    dependencies: ['contract.ts'], independentPaths: ['labels.dart'] }
  expect(packet.evidence?.path).toBe('filter.ts')
  writeFileSync(join(project, 'labels.dart'), 'String label = "OK";')
  const current = snapshotWorkspace(project)
  const next = reviewedBase(store, TASK, previous, packet, current, proof, paths)
  expect(captureReview(store, TASK, next, current, paths)).toMatchObject({ changed: 2, evidence: { path: 'labels.dart' } })
  expect(() => reviewedBase(store, TASK, previous, packet, current, { ...proof, dependencies: undefined }, paths)).toThrow(/Stale/)
  writeFileSync(join(project, 'contract.ts'), 'type Page = number[]')
  expect(() => reviewedBase(store, TASK, previous, packet, snapshotWorkspace(project), { ...proof,
    independentPaths: [...proof.independentPaths, 'contract.ts'] }, paths)).toThrow(/Stale/)
})

it('does not verify a redirect against a different pending file', () => {
  const paths = ['filter.ts', 'a.ts']
  write('return page.filter(predicate)')
  const packet = capture()!
  const next = reviewedBase(store, TASK, original, packet, snapshotWorkspace(project), {
    snapshotId: packet.snapshotId, evidenceId: packet.evidence!.id, reason: 'Fix filtering',
  })
  writeFileSync(join(project, 'a.ts'), 'unrelated')
  expect(captureReview(store, TASK, next, snapshotWorkspace(project), paths, 'filter.ts')).toBeUndefined()
  write('return queryServer(predicate)')
  const fix = captureReview(store, TASK, next, snapshotWorkspace(project), paths, 'filter.ts')!
  expect(fix.evidence?.path).toBe('filter.ts')
  expect(fix.changedFiles).toEqual(['a.ts', 'filter.ts'])
})
