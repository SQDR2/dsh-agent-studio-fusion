import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { digestOf, sha256Hex } from '../src/digest.js'
import { proveAdjustment } from '../src/host/local-adjustment.js'
import { snapshotWorkspace } from '../src/host/workspace.js'

let root: string
const path = 'resource_tree.dart', source = '  static const double rowHeight = 36.0;\n'
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'fusion-adjust-')); writeFileSync(join(root, path), source) })
afterEach(() => rmSync(root, { recursive: true }))
function fixture() {
  const snapshot = snapshotWorkspace(root), checks = ['flutter test']
  return { enabled: true, snapshot, checks, paths: [path], authority: [], sessionId: 'lead', profileDigest: 'pair',
    userText: '行高从36px改为32px。', adjustment: { path, property: 'rowHeight', from: '36', to: '32' },
    prior: { sessionId: 'lead', root: snapshot.root, profileDigest: 'pair', files: [path], snapshotId: snapshot.id, checksDigest: digestOf(checks), revoked: false } }
}
it('binds the exact 36 to 32 pixel change to the prior verified source', () => {
  expect(proveAdjustment(fixture())).toMatchObject({ original: source.trimEnd(), after: sha256Hex(Buffer.from(source.replace('36', '32'))) })
})
it('requires a path for a first adjustment and an explicit value for a continuation', () => {
  const input = { ...fixture(), prior: undefined }
  expect(proveAdjustment(input)).toBeUndefined()
  expect(proveAdjustment({ ...input, userText: `${path} 行高改为32px` })).toBeDefined()
  for (const userText of ['再少一点吧', '行高改为32px，提交并推送', '不要将行高改为32px', '行高改为28px']) expect(proveAdjustment({ ...fixture(), userText })).toBeUndefined()
})
it('does not inherit external actions or permit altered checks, workspace, selection or scope', () => {
  const input = fixture()
  for (const delta of [{ enabled: false }, { authority: ['commit'] }, { paths: ['.'] }, { preserveRuntime: true }, { checks: [] },
    { profileDigest: 'other' }, { sessionId: 'other' }, { prior: { ...input.prior, revoked: true } }, { prior: { ...input.prior, root: 'other' } }]) {
    expect(proveAdjustment({ ...input, ...delta })).toBeUndefined()
  }
  writeFileSync(join(root, path), source.repeat(2))
  expect(proveAdjustment(input)).toBeUndefined()
  expect(proveAdjustment(fixture())).toBeUndefined()
})

it('keeps revocation durable across reloads and rejects a stale enable request', async () => {
  const { adjustmentPolicy, saveAdjustmentPolicy } = await import('../src/host/local-adjustment.js')
  const { SqliteFusionStore } = await import('../src/task/sqlite-store.js')
  const file = join(root, 'settings.sqlite')
  let store = new SqliteFusionStore(file)
  try {
    expect(adjustmentPolicy(store)).toEqual({ enabled: false, revision: 0 })
    expect(saveAdjustmentPolicy(store, 0, true)).toEqual({ enabled: true, revision: 1 })
    expect(saveAdjustmentPolicy(store, 1, false)).toEqual({ enabled: false, revision: 2 })
    store.close(); store = new SqliteFusionStore(file)
    expect(adjustmentPolicy(store, true)).toEqual({ enabled: false, revision: 2 })
    expect(saveAdjustmentPolicy(store, 1, true)).toBeUndefined()
    expect(adjustmentPolicy(store).enabled).toBe(false)
  } finally { store.close() }
})
