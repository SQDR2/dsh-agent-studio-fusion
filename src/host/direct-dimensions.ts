import { lstatSync, readFileSync } from 'node:fs'
import { sha256Hex } from '../digest.js'
import type { WorkOrder } from '../contracts.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import type { FrozenCheck } from './native-checks.js'
import { literalDimension, type LocalAdjustment, type AdjustmentProof } from './local-adjustment.js'
import { changedPaths, workspacePath, type WorkspaceSnapshot } from './workspace.js'

export type Dimensions = Omit<LocalAdjustment, 'path'>

/** One human message as recorded by the Host: only its content blocks matter here. */
export interface HumanContent { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }

/** Localized names a user may use for each supported UI property. */
const PROPERTY_NAMES: Record<string, readonly string[]> = {
  rowHeight: ['rowHeight', '行高'], itemHeight: ['itemHeight', '项高'], height: ['height', '高度'],
  width: ['width', '宽度'], gap: ['gap', '间距'], 'font-size': ['font-size', 'fontSize', '字体大小', '字号'],
  'line-height': ['line-height', 'lineHeight', '行高'],
}
const escapeText = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Own keys only: a prototype name such as `constructor` or `toString` is not a UI property. */
const propertyNames = (property: string): readonly string[] | undefined =>
  Object.hasOwn(PROPERTY_NAMES, property) ? PROPERTY_NAMES[property] : undefined

/**
 * Whether the user's own messages are exactly one text-only request for this
 * literal dimension change: same property, same from/to pixels, nothing else.
 * Extra instructions, issues, attachments, negation or other human asks reject.
 */
export function dimensionRequest(humans: readonly HumanContent[], spec: Dimensions): boolean {
  if (humans.length !== 1 || !/^[1-9]\d{0,2}$/.test(spec.from) || !/^[1-9]\d{0,2}$/.test(spec.to) || spec.from === spec.to) return false
  const blocks = humans[0]!.content ?? []
  // A single text block only: any attachment or extra block makes it ordinary input.
  if (blocks.length !== 1 || blocks[0]?.type !== 'text') return false
  const text = (blocks[0]!.text ?? '').trim().replace(/[。.!！]+$/, '').trim()
  if (!text || text.length > 200) return false
  const names = propertyNames(spec.property)
  if (!names) return false
  const zh = new RegExp(`^(?:请)?(?:统一)?(?:将|把)?(?:所有|全部)?(?:${names.map(escapeText).join('|')})(?:都)?`
    + `从${escapeText(spec.from)}px(?:改为|改成|调整为|调整到)${escapeText(spec.to)}px$`, 'i')
  const en = new RegExp(`^(?:please\\s+)?(?:(?:change|set|update)\\s+)?(?:the\\s+)?`
    + `(?:${names.map(name => escapeText(name).replace(/-/g, '[-\\s]?')).join('|')})`
    + `\\s+from\\s+${escapeText(spec.from)}px\\s+to\\s+${escapeText(spec.to)}px$`, 'i')
  return zh.test(text) || en.test(text)
}

/**
 * The Lead's goal and brief may restate the dimension change but must not add
 * other work, another target value, another property, an issue or an external action.
 */
export function dimensionBriefConflict(goal: string, brief: string, spec: Dimensions): boolean {
  const names = propertyNames(spec.property)
  if (!names) return true
  const own = names.map(name => name.toLowerCase())
  const others = Object.entries(PROPERTY_NAMES).filter(([key]) => key !== spec.property)
    .flatMap(([, names]) => names).map(name => name.toLowerCase())
    .filter(name => !own.some(mine => mine.includes(name)))
  for (const text of [goal, brief]) {
    if (!text.trim()) return true
    if ([...text.matchAll(/(\d{1,3})\s*px/gi)].some(match => match[1] !== spec.from && match[1] !== spec.to)) return true
    if (others.some(name => text.toLowerCase().includes(name))) return true
    if (/\b(?:issue|pr|pull request|commit|push|release|publish|deploy|merge|test|refactor|migrate|delete|remove)\b|提交|推送|发布|合并|删除|新增|重构|迁移|测试|工单|问题|同步/i.test(text)) return true
  }
  return false
}

/** Shared, protected or logic-bearing paths never enter the literal UI lane. */
const PROTECTED_PATH = /(?:^|\/)(?:\.|.*(?:auth|security|permission|credential|secret|migration|payment|billing|policy|test|spec|generated|shared|common|core|state|store|service|services|api|server|backend|database|model|models|theme|themes|token|tokens|workflow|router|routing|config|settings|schema|global|index))/i

/** Exact path segments that mark a security-, payment- or migration-sensitive area. */
const HIGH_RISK_SEGMENT = /^(?:auth|authentication|authorization|payment|payments|billing|security|migration|migrations|permission|permissions)$/i

/** Narrow high-risk path test: exact path segments only, never substrings like `canvasapi` or test files. */
export function highRiskPath(path: string): boolean {
  return path.split(/[\\/]/).some(segment => HIGH_RISK_SEGMENT.test(segment))
}

/** Whether a path is protected, shared, logic-bearing, a wildcard or the whole workspace. */
export function protectedPath(path: string): boolean {
  return path === '.' || path.includes('*') || PROTECTED_PATH.test(path)
}

/** Whether a path is a plain UI style file outside protected, shared or logic areas. */
export function dimensionPathEligible(path: string): boolean {
  return /\.(?:css|scss|dart)$/i.test(path) && !protectedPath(path)
}

/** Latest durable direct-dimension record for a task, surviving a restart. */
export function latestDirectDimensions(store: SqliteFusionStore, taskId: string): DirectDimensionsRecord | undefined {
  return store.listDocumentIds(`direct-dimensions:${taskId}:`)
    .map(id => store.readDocument(id)?.value as DirectDimensionsRecord | undefined)
    .filter((record): record is DirectDimensionsRecord => Boolean(record))
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))[0]
}

/** Durable evidence of a direct dimension application: started → progress → failed | applied. */
export interface DirectDimensionsRecord {
  order?: WorkOrder
  checks?: readonly FrozenCheck[]
  edits?: readonly AdjustmentProof[]
  /** Proofs actually applied so far; the partial evidence of an interrupted run. */
  applied?: readonly AdjustmentProof[]
  state: 'started' | 'progress' | 'failed' | 'applied'
  /** Human activity seq the request belongs to; a newer message permits a new handoff. */
  userSeq?: number
  manifest?: unknown
  receipts?: readonly unknown[]
  snapshot?: string
  error?: string
  at?: string
}

/** Only a proven literal substitution from the exact single user request can enter this lane.
 * The caller still needs a normal reviewed plan; this proof is not a user grant. Never run arbitrary shell. */
export function dimensionBatch(base: WorkspaceSnapshot, order: WorkOrder, checks: readonly FrozenCheck[], spec: Dimensions,
  request: { humans: readonly HumanContent[]; goal: string; brief: string }): AdjustmentProof[] | undefined {
  const paths = order.allowedPaths
  if (!propertyNames(spec.property)) return
  if (order.mode !== 'implement' || order.authority?.length || order.preserveRuntime || !paths.length || paths.length > 8
    || paths.length !== new Set(paths).size || checks.some(c => c.definition.baseline || c.definition.command !== 'git diff --check'
      || c.definition.kind !== 'static-check' || c.definition.definitionPaths.some(p => paths.includes(p)))) return
  // The user's words and the Lead's goal/brief must describe exactly this one literal change.
  if (!dimensionRequest(request.humans, spec) || dimensionBriefConflict(request.goal, request.brief, spec)) return
  const edits: AdjustmentProof[] = []
  for (const path of paths) {
    if (!dimensionPathEligible(path)) return
    const proof = literalDimension(base, { ...spec, path }, { strict: true })
    if (!proof) return
    edits.push(proof)
  }
  return edits
}
export function assertDimensionSnapshot(base: WorkspaceSnapshot, current: WorkspaceSnapshot, applied: readonly AdjustmentProof[]) {
  const changes = changedPaths(base, current)
  if (current.root !== base.root || changes.length !== applied.length || applied.some(edit => !changes.includes(edit.path)
    || !current.entries.some(e => e.path === edit.path && e.kind === 'file' && !e.executable && e.digest === edit.after))) {
    throw new Error('Unexpected workspace change during direct adjustment. Inspect the saved changes before continuing.')
  }
}

/** Verify one target's identity and bytes; a cheap per-file check between edits. */
function assertTarget(root: string, path: string, digest: string): void {
  try {
    const full = workspacePath(root, path), stat = lstatSync(full)
    if (stat.isFile() && stat.nlink === 1 && stat.size <= 512 * 1024 && sha256Hex(readFileSync(full)) === digest) return
  } catch { /* a missing or unreadable target is a workspace change */ }
  throw new Error('Unexpected workspace change during direct adjustment. Inspect the saved changes before continuing.')
}

/** Per-target stat/digest check instead of rescanning the whole tree after every edit. */
export function assertDimensionTargets(root: string, applied: readonly AdjustmentProof[], pending?: AdjustmentProof): void {
  for (const proof of applied) assertTarget(root, proof.path, proof.after)
  if (pending) assertTarget(root, pending.path, pending.before)
}
