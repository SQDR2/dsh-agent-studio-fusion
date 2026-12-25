import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { dimensionBatch, dimensionBriefConflict, dimensionPathEligible, dimensionRequest, highRiskPath, protectedPath } from '../src/host/direct-dimensions.js'
import { literalDimension } from '../src/host/local-adjustment.js'
import { snapshotWorkspace } from '../src/host/workspace.js'
import { WorkOrderId, OperationId, TaskId } from '../src/contracts.js'
import { digestOf, sha256Hex } from '../src/digest.js'
import type { WorkOrder } from '../src/contracts.js'

let root: string
const css = 'a.css', dart = 'tree.dart'
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fusion-dims-'))
  writeFileSync(join(root, css), '.row {\n  line-height: 36px;\n}\n')
  writeFileSync(join(root, dart), 'Widget build() => SizedBox(height: 36.0);\n')
})
afterEach(() => rmSync(root, { recursive: true }))

const text = (value: string) => ({ content: [{ type: 'text', text: value }] })
const digestOfProof = (value: string) => sha256Hex(Buffer.from(value))
const spec = { property: 'line-height', from: '36', to: '32' }

function order(paths: string[]): WorkOrder {
  return { schemaVersion: 1, mode: 'implement', taskId: TaskId('t1'), id: WorkOrderId('wo-1'), operationId: OperationId('op-1'), revision: 1,
    goal: '统一将行高从36px改为32px', constraints: [], acceptance: [], allowedPaths: paths, forbiddenActions: [],
    baseSnapshot: snapshotWorkspace(root).id, evidence: [], decisions: [], uncertainties: [],
    policy: { maxWorkerSteps: 10, maxReworkRounds: 2, maxCapabilityUpgrades: 0, commandMaxSeconds: 30 } }
}
const check = () => ({ definition: { id: 'diff', description: 'git diff --check', command: 'git diff --check', kind: 'static-check' as const,
  parser: 'exit-code' as const, definitionPaths: [] }, plan: { id: 'check:wo-1:diff', version: 2 as const, taskId: TaskId('t1'),
  workOrderId: WorkOrderId('wo-1'), revision: 1, criterionId: 'diff', kind: 'static-check' as const, snapshot: snapshotWorkspace(root).id,
  snapshotBinding: 'candidate' as const, cwdDigest: digestOf(root), argvDigest: digestOf('git diff --check'),
  definitionDigest: digestOf({}), policyDigest: digestOf({}) } })

it('accepts only one exact text-only request with the property and both pixel values', () => {
  expect(dimensionRequest([text('统一将行高从36px改为32px')], spec)).toBe(true)
  expect(dimensionRequest([text('Change line-height from 36px to 32px')], spec)).toBe(true)
  for (const bad of ['统一将行高从36px改为32px，并同步 Issue', '不要将行高从36px改为32px', '统一将行高从36px改为28px',
    '把字体大小从36px改为32px', '统一将行高从36px改为32px', '将高度从36px改为32px']) {
    const human = bad === '统一将行高从36px改为32px' ? [text(bad), text('再检查一下')] : [text(bad)]
    expect(dimensionRequest(human, spec), bad).toBe(false)
  }
  // Attachments and other human asks reject.
  expect(dimensionRequest([{ content: [{ type: 'text', text: '统一将行高从36px改为32px' }, { type: 'file' }] }], spec)).toBe(false)
  expect(dimensionRequest([text('统一将行高从36px改为32px'), text('也改一下宽度')], spec)).toBe(false)
})

it('rejects a goal or brief that adds other work, values, properties or an issue', () => {
  expect(dimensionBriefConflict('统一将行高从36px改为32px', '统一将行高从36px改为32px', spec)).toBe(false)
  for (const [goal, brief] of [['改行高并提交', '统一将行高从36px改为32px'], ['统一将行高从36px改为32px', '顺便把宽度从10px改为20px'],
    ['统一将行高从36px改为32px', '同步更新 Issue #12'], ['统一将行高从36px改为32px', '调整 font-size 到 32px'], ['', '统一将行高从36px改为32px']]) {
    expect(dimensionBriefConflict(goal, brief, spec), `${goal} / ${brief}`).toBe(true)
  }
})

it('flags high-risk paths by exact segment only, not substrings or test files', () => {
  for (const path of ['src/auth/login.ts', 'app/payment/checkout.ts', 'security/policy.py', 'db/migration/001.sql', 'routes/permissions/index.ts']) {
    expect(highRiskPath(path), path).toBe(true)
  }
  for (const path of ['src/canvasapi/client.ts', 'lib/payment_test.py', 'test/auth_test.py', 'src/authorization.md', 'src/authx.ts']) {
    expect(highRiskPath(path), path).toBe(false)
  }
})

it('rejects protected, shared, non-UI and wildcard paths', () => {
  for (const path of ['.', 'lib/*.ts', 'src/auth.css', 'app/shared/theme.css', 'src/config/settings.scss', 'src/app.ts', 'src/index.css']) {
    expect(dimensionPathEligible(path), path).toBe(false)
  }
  for (const path of ['a.css', 'styles/list.scss', 'resource_tree.dart']) expect(dimensionPathEligible(path), path).toBe(true)
  expect(protectedPath('src/shared/a.css')).toBe(true)
})

it('restricts strict Dart proofs to named UI arguments of known Flutter widgets', () => {
  const dims = { path: dart, property: 'height', from: '36', to: '32' }
  // A Dart constant, a non-widget named argument, a comment, a string or an
  // ambiguous repeat is never a proven UI size.
  for (const body of ['static const double height = 36.0;\n', 'Widget build() => MyBox(height: 36.0);\n',
    'Widget build() => ListView(height: 36);\n', 'final text = "SizedBox(height: 36)";\n',
    '// SizedBox(height: 36)\n', 'Widget build() => SizedBox(width: 36);\n',
    'Widget build() => SizedBox(height: 36) + SizedBox(height: 36);\n']) {
    writeFileSync(join(root, dart), body)
    expect(literalDimension(snapshotWorkspace(root), dims, { strict: true }), body).toBeUndefined()
  }
  // A comment between the colon and the number is not the anchored span.
  writeFileSync(join(root, dart), 'Widget build() => SizedBox(height: /*36*/ 36);\n')
  expect(literalDimension(snapshotWorkspace(root), dims, { strict: true })).toBeUndefined()
  // A multiline named argument is accepted and only its value changes.
  writeFileSync(join(root, dart), 'Widget build() => SizedBox(\n  height: 36,\n  child: Text("x"),\n);\n')
  const proof = literalDimension(snapshotWorkspace(root), dims, { strict: true })
  expect(proof).toMatchObject({ original: 'height: 36', replacement: 'height: 32' })
  expect(proof!.after).toBe(digestOfProof('Widget build() => SizedBox(\n  height: 32,\n  child: Text("x"),\n);\n'))
  // A non-size property is not provable even on a known widget.
  writeFileSync(join(root, dart), 'Widget build() => SizedBox(height: 36);\n')
  expect(literalDimension(snapshotWorkspace(root), { ...dims, property: 'rowHeight' }, { strict: true })).toBeUndefined()
})

it('accepts CSS only for a unique concrete declaration outside comments', () => {
  const dims = { path: css, property: 'line-height', from: '36', to: '32' }
  // CSS inside a comment is not a declaration.
  writeFileSync(join(root, css), '/* line-height: 36px; */\n.row { height: 10px; }\n')
  expect(literalDimension(snapshotWorkspace(root), dims, { strict: true })).toBeUndefined()
  // A concrete declaration beside a comment is accepted and only that span changes.
  writeFileSync(join(root, css), '/* note */\n.row {\n  line-height: 36px;\n}\n')
  expect(literalDimension(snapshotWorkspace(root), dims, { strict: true }))
    .toMatchObject({ original: '  line-height: 36px;', replacement: '  line-height: 32px;' })
  // The matched span must be unique in the real source, comments included.
  writeFileSync(join(root, css), '.row {\n  line-height: 36px;\n}\n/*\n  line-height: 36px;\n*/\n')
  expect(literalDimension(snapshotWorkspace(root), dims, { strict: true })).toBeUndefined()
  // Two real declarations are ambiguous.
  writeFileSync(join(root, css), '.a { line-height: 36px; }\n.b { line-height: 36px; }\n')
  expect(literalDimension(snapshotWorkspace(root), dims, { strict: true })).toBeUndefined()
})

it('rejects prototype property names and unsupported properties outright', () => {
  const request = { humans: [text('统一将行高从36px改为32px')], goal: '统一将行高从36px改为32px', brief: '统一将行高从36px改为32px' }
  for (const property of ['constructor', 'toString', '__proto__', 'margin', 'unknown']) {
    const bad = { property, from: '36', to: '32' }
    expect(dimensionRequest([text('统一将行高从36px改为32px')], bad), property).toBe(false)
    expect(dimensionBriefConflict('统一将行高从36px改为32px', '统一将行高从36px改为32px', bad), property).toBe(true)
    expect(dimensionBatch(snapshotWorkspace(root), order([css]), [check()], bad, request), property).toBeUndefined()
  }
})

it('proves a batch only for an exact request, eligible paths and a literal diff check', () => {
  const request = { humans: [text('统一将行高从36px改为32px')], goal: '统一将行高从36px改为32px', brief: '统一将行高从36px改为32px' }
  const base = snapshotWorkspace(root)
  expect(dimensionBatch(base, order([css]), [check()], spec, request)).toHaveLength(1)
  expect(dimensionBatch(base, order(['auth.css']), [check()], spec, request)).toBeUndefined()
  expect(dimensionBatch(base, order([css]), [{ ...check(), definition: { ...check().definition, command: 'rm -rf .' } }], spec, request)).toBeUndefined()
  expect(dimensionBatch(base, order([css]), [check()], spec, { ...request, humans: [text('统一将行高从36px改为32px，并同步 Issue')] })).toBeUndefined()
  expect(dimensionBatch(base, { ...order([css]), authority: ['commit'] }, [check()], spec, request)).toBeUndefined()
})
