import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { lstatSync, readFileSync } from 'node:fs'
import { digestOf, sha256Hex } from '../digest.js'
import { workspacePath, type WorkspaceSnapshot } from './workspace.js'

/** Explicit opt-in is necessary but insufficient. Only a literal, unique numeric
 * substitution in an existing UI dimension is eligible. Never accept free-form
 * shell, arbitrary replacement text, a model's risk label or inherited grants. */
export interface LocalAdjustment {
  path: string
  property: string
  from: string
  to: string
}
export interface AdjustmentProof extends LocalAdjustment {
  policyRevision?: number
  before: string
  after: string
  original: string
  replacement: string
}
export interface PriorAdjustment {
  sessionId: string
  root: string
  profileDigest: string
  snapshotId: string
  files: readonly string[]
  checksDigest: string
  revoked: boolean
}
export function proveAdjustment(input: {
  enabled: boolean; sessionId: string; profileDigest: string; userText: string; snapshot: WorkspaceSnapshot
  paths: readonly string[]; checks: readonly unknown[]; authority: readonly string[]; preserveRuntime?: boolean
  adjustment: LocalAdjustment; prior?: PriorAdjustment
}): AdjustmentProof | undefined {
  const { adjustment: a, snapshot, prior } = input
  if (!input.enabled || input.authority.length || input.preserveRuntime || input.paths.length !== 1 || input.paths[0] !== a.path) return
  if (prior && (prior.revoked || prior.sessionId !== input.sessionId || prior.root !== snapshot.root || prior.profileDigest !== input.profileDigest
    || prior.snapshotId !== snapshot.id || !prior.files.includes(a.path) || prior.checksDigest !== digestOf(input.checks))) return
  // A continuation can omit the path only when the previous grant identifies
  // exactly one file. Reject extra instructions, ambiguous values and negation.
  const text = input.userText.trim().replace(/[。.!！]$/, '').trim()
  const names = a.property === 'rowHeight' ? ['rowHeight', '行高'] : [a.property]
  const targets = names.map(n => `${a.path} ${n}`)
  if (prior?.files.length === 1) targets.push(...names)
  if (!targets.some(target => [`${target}从${a.from}px改为${a.to}px`, `${target}改为${a.to}px`, `${target} from ${a.from}px to ${a.to}px`].includes(text))) return
  return literalDimension(snapshot, a)
}

/** File proof only; callers must separately establish authorization.
 * `strict` narrows the match to unambiguous named UI arguments: a Dart constant
 * declaration (`static const double rowHeight = ...`) is shared logic, not a UI
 * argument, and CSS only matches concrete declarations, never comments. */
export function literalDimension(snapshot: WorkspaceSnapshot, a: LocalAdjustment, opts: { strict?: boolean } = {}): AdjustmentProof | undefined {
  if (!/^[\w./-]+\.(dart|css|scss)$/.test(a.path) || !/^(rowHeight|itemHeight|height|width|gap|font-size|line-height)$/.test(a.property)) return
  if (![a.from, a.to].every(v => /^[1-9]\d{0,2}$/.test(v)) || a.from === a.to) return
  const entry = snapshot.entries.find(e => e.path === a.path && e.kind === 'file' && !e.executable)
  if (!entry) return
  const path = workspacePath(snapshot.root, a.path), stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) return
  const bytes = readFileSync(path)
  if (sha256Hex(bytes) !== entry.digest || bytes.includes(0)) return
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  if (opts.strict === true) return strictDimension(source, a, entry.digest)
  const dartPattern = new RegExp(`^([ \\t]*(?:(?:static|const|final|double|int)[ \\t]+)*${a.property}[ \\t]*[:=][ \\t]*)${a.from}((?:\\.0)?[ \\t]*[,;])`, 'gm')
  const pattern = a.path.endsWith('.dart')
    ? dartPattern
    : new RegExp(`^([ \\t]*${a.property}[ \\t]*:[ \\t]*)${a.from}(px[ \\t]*;)`, 'gm')
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) return
  const [original, prefix, suffix] = matches[0]!
  if (source.indexOf(original) !== source.lastIndexOf(original)) return
  const replacement = `${prefix}${a.to}${suffix}`
  const after = sha256Hex(Buffer.from(source.replace(original, () => replacement)))
  return { ...a, before: entry.digest, after, original, replacement }
}

/**
 * Flutter widgets whose own named `width`/`height` argument is a literal UI
 * size. Any other Dart constructor is refused: a matching named argument on an
 * unknown class cannot be proven to be a UI dimension rather than logic.
 */
const FLUTTER_SIZE_WIDGETS = new Set(['SizedBox', 'Container', 'Positioned', 'SizedBox.width', 'SizedBox.height'])
/** Dart properties a strict proof may rewrite: only the literal size arguments. */
const DART_SIZE_PROPERTIES = new Set(['height', 'width'])

/** Blank out Dart comments and string literals so they can never look like an argument. */
function maskDart(source: string): string {
  const chars = source.split('')
  const blank = (from: number, to: number) => { for (let k = from; k < to && k < chars.length; k++) if (chars[k] !== '\n') chars[k] = ' ' }
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '/' && chars[i + 1] === '/') { const end = source.indexOf('\n', i); const stop = end === -1 ? chars.length : end; blank(i, stop); i = stop; continue }
    if (chars[i] === '/' && chars[i + 1] === '*') { const end = source.indexOf('*/', i + 2); const stop = end === -1 ? chars.length : end + 2; blank(i, stop); i = stop - 1; continue }
    if (chars[i] === '"' || chars[i] === "'") {
      const triple = source.startsWith(chars[i]!.repeat(3), i)
      const quote = triple ? chars[i]!.repeat(3) : chars[i]!
      let j = i + quote.length
      while (j < source.length && !source.startsWith(quote, j)) { if (source[j] === '\\' && !triple) j++; j++ }
      const stop = Math.min(source.length, j + quote.length)
      blank(i + 1, stop - 1)
      i = stop - 1
    }
  }
  return chars.join('')
}

/** A balanced Dart call expression starting at `(`; the text is already masked. */
function dartArguments(masked: string, open: number): { body: string; end: number } | undefined {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i]
    if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth === 0) return { body: masked.slice(open + 1, i), end: i } }
  }
  return undefined
}

/**
 * A top-level named argument whose value is exactly the literal `from` (or
 * `from.0`). Returns the source span of `property: value` in the argument body
 * so the replacement is anchored and cannot hit another number in the file.
 */
function namedArgument(body: string, property: string, from: string): { start: number; end: number } | undefined {
  let depth = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if ('([{'.includes(ch!)) depth++
    else if (')]}'.includes(ch!)) depth--
    if (depth !== 0 || !body.startsWith(`${property}:`, i)) continue
    // The argument must start an argument-list position: after `(` or `,`
    // (whitespace and newlines allowed, so multiline argument lists work).
    const before = body.slice(0, i).replace(/\s+$/, '')
    if (before && !/[(,]$/.test(before)) continue
    const rest = body.slice(i + property.length + 1)
    const match = /^[ \t]*(\d+)(?:\.0)?[ \t]*(?=,|$)/.exec(rest)
    if (!match || match[1] !== from) continue
    const start = i
    const end = i + property.length + 1 + match[0].replace(/[ \t]+$/, '').length
    return { start, end }
  }
  return undefined
}

/**
 * Strict proof for Dart and CSS. Dart accepts only an unambiguous named UI
 * argument of a known Flutter widget (possibly multiline) whose value is the
 * single literal `from`; a constant, field, comment, string or unknown
 * constructor is refused. CSS accepts only one concrete declaration outside
 * comments, and the matched source substring must be unique in the file
 * including comments.
 */
function strictDimension(source: string, a: LocalAdjustment, before: string): AdjustmentProof | undefined {
  if (a.path.endsWith('.dart')) {
    if (!DART_SIZE_PROPERTIES.has(a.property)) return
    const masked = maskDart(source)
    const pattern = /\b([A-Z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)?)\s*\(/g
    const candidates: { start: number; end: number }[] = []
    for (const match of masked.matchAll(pattern)) {
      if (!FLUTTER_SIZE_WIDGETS.has(match[1]!)) continue
      const open = (match.index ?? 0) + match[0].length - 1
      const args = dartArguments(masked, open)
      if (!args) return
      const found = namedArgument(args.body, a.property, a.from)
      if (!found) continue
      // More than one matching widget argument is ambiguous: refuse.
      if (candidates.length) return
      candidates.push({ start: open + 1 + found.start, end: open + 1 + found.end })
    }
    if (candidates.length !== 1) return
    const edit = candidates[0]!
    const original = source.slice(edit.start, edit.end)
    // Anchor on the exact `property: value` span; the real source must contain
    // nothing between the colon and the number (e.g. `height: /*36*/ 36` is not
    // this argument) and the span must be unique in the file, comments included.
    if (!new RegExp(`^${a.property}:[ \\t]*${a.from}(?:\\.0)?$`).test(original)
      || source.indexOf(original) !== source.lastIndexOf(original)) return
    const replacement = original.replace(a.from, () => a.to)
    const afterSource = source.slice(0, edit.start) + replacement + source.slice(edit.end)
    return { ...a, before, after: sha256Hex(Buffer.from(afterSource)), original, replacement }
  }
  // CSS comments are never declarations: match only concrete declarations in
  // the comment-stripped text, then replace that exact span of the real source.
  const pattern = new RegExp(`^([ \\t]*${a.property}[ \\t]*:[ \\t]*)${a.from}(px[ \\t]*;)`, 'gm')
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length))
  const strictMatches = [...stripped.matchAll(pattern)]
  if (strictMatches.length !== 1) return
  const [original, prefix, suffix] = strictMatches[0]!
  const index = strictMatches[0]!.index ?? -1
  if (index < 0 || source.slice(index, index + original.length) !== original) return
  // The original span must be unique in the real source, comments included.
  if (source.indexOf(original) !== source.lastIndexOf(original)) return
  const replacement = `${prefix}${a.to}${suffix}`
  const afterSource = source.slice(0, index) + replacement + source.slice(index + original.length)
  return { ...a, before, after: sha256Hex(Buffer.from(afterSource)), original, replacement }
}

const policyId = 'local-adjustment-policy:v1'
export function adjustmentPolicy(store: SqliteFusionStore, configured = false) {
  const row = store.readDocument(policyId)
  return { revision: row?.revision ?? 0, enabled: row ? (row.value as { enabled?: unknown })?.enabled === true : configured === true }
}

/** A stale tab must not overwrite a newer revocation. */
export function saveAdjustmentPolicy(store: SqliteFusionStore, revision: number, enabled: boolean) {
  const current = adjustmentPolicy(store)
  if (current.revision !== revision) return undefined
  return { revision: store.writeDocument(policyId, revision, { enabled }), enabled }
}
