import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { accessSync, constants, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ArtifactId, OperationId, SessionId } from '../contracts.js'
import type { ToolEvidence, WorkOrder, WorkerReport } from '../contracts.js'
import { digestOf, sha256Hex } from '../digest.js'
import { evaluateReport } from '../evidence/gate.js'
import type { CheckPlan, PlannedReceipt } from '../evidence/receipts.js'
import { assertPlannedCheck, memoryVerificationRegistry } from '../evidence/receipts.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { snapshotWorkspace, workspacePath } from './workspace.js'
import type { WorkspaceSnapshot } from './workspace.js'
import { nativeShellTool, probeEnvironmentDrop, probeShells } from './shell.js'
import { executeSingleTool } from './tool-seam.js'
import type { ScopedToolService, ToolExecutionOutcome } from './tool-seam.js'

export interface CheckDefinition {
  id: string
  description: string
  command: string
  kind: 'test' | 'static-check'
  parser: TestParser | 'exit-code'
  /** Existing acceptance test files. Their bytes may not change during execution. May be empty for a new project. */
  definitionPaths: readonly string[]
  /** Per-check limit; defaults to the work-order policy. */
  timeoutSeconds?: number
  /**
   * `no-new-failures`: a broad regression suite measured against the untouched workspace. The Host runs it
   * once before the Worker starts and freezes the failing test ids; the candidate passes when every failure
   * it shows was already failing there. Default: every test must pass.
   */
  baseline?: 'no-new-failures'
  /**
   * This command touches no state another acceptance command also touches, so the Host may run it beside
   * them. Opt-in on purpose: two suites sharing a cache directory can corrupt each other and produce a
   * failure that is not about the candidate, and the Host cannot see which commands share what. Commands
   * that only read the tree (a linter, a type check over an ignored build cache) are safe; two runs of the
   * same test framework usually are not. Default: run alone.
   */
  independent?: boolean
}
/** Parsers that name each failing test, which baseline-relative checks need. Mocha's default report spreads a name over several lines. */
export const BASELINE_PARSERS = ['unittest', 'pytest', 'vitest', 'jest', 'tap', 'go', 'cargo'] as const
export type BaselineParser = typeof BASELINE_PARSERS[number]
export const TEST_PARSERS = ['unittest', 'pytest', 'vitest', 'jest', 'mocha', 'tap', 'go', 'cargo'] as const
export type TestParser = typeof TEST_PARSERS[number]
export const MAX_CHECK_SECONDS = 3_600
export interface FrozenCheck { definition: CheckDefinition; plan: CheckPlan }

/** Shell setup failures need a corrected check, rather than an implementation repair. */
export function checkCommandUnavailable(exitCode: number | null, stderr: string, platform: NodeJS.Platform = process.platform): boolean {
  if (exitCode === null || exitCode === 0) return false
  if (exitCode === 126 || exitCode === 127) return true
  if (platform !== 'win32') return false
  // PowerShell normally returns 1 for CommandNotFoundException. Its concise
  // error view omits the exception id, so also recognize its specific message.
  // A generic exit 1 or a missing data file must remain a normal check failure.
  const text = stderr.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+/g, ' ')
  return /\bCommandNotFoundException\b/.test(text)
    || /\bThe term ['"][^'"]+['"] is not recognized as (?:the |a )?name of a cmdlet, function, script file, or (?:executable|operable) program\b/i.test(text)
}

function definitionDigest(root: string, definition: CheckDefinition) {
  return digestOf({ definition, files: definition.definitionPaths.map(path => ({ path, digest: sha256Hex(readFileSync(workspacePath(root, path))) })) })
}

export function freezeChecks(order: WorkOrder, root: string, definitions: readonly CheckDefinition[]): FrozenCheck[] {
  // Zero checks is a review-only order: honest, and cheaper than forcing the Lead to do untestable work itself.
  if (definitions.length > 12) throw new Error('Delegate accepts at most 12 acceptance checks')
  const ids = new Set<string>()
  return definitions.map(definition => {
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(definition.id) || ids.has(definition.id)) throw new Error('Acceptance check ids must be unique')
    ids.add(definition.id)
    if (!definition.description.trim() || !definition.command.trim() || definition.command.length > 8000) throw new Error('Invalid acceptance command')
    if (definition.kind === 'test' && !(TEST_PARSERS as readonly string[]).includes(definition.parser)) {
      throw new Error(`Test checks need a count parser (${TEST_PARSERS.join(', ')}); a runner without one is a static-check with the exit-code parser`)
    }
    if (definition.timeoutSeconds !== undefined && (!Number.isSafeInteger(definition.timeoutSeconds)
      || definition.timeoutSeconds < 1 || definition.timeoutSeconds > MAX_CHECK_SECONDS)) throw new Error(`timeoutSeconds must be 1–${MAX_CHECK_SECONDS}`)
    if (definition.kind === 'static-check' && definition.parser !== 'exit-code') throw new Error('Static checks use the exit-code parser')
    if (definition.baseline !== undefined && (definition.baseline !== 'no-new-failures' || definition.kind !== 'test'
      || !(BASELINE_PARSERS as readonly string[]).includes(definition.parser))) {
      throw new Error(`Acceptance check ${definition.id}: baseline "no-new-failures" needs kind "test" with a parser that names each failing test (${BASELINE_PARSERS.join(', ')}); `
        + `this check has kind "${definition.kind}" and parser "${definition.parser}". Retry fusion_delegate with `
        + (definition.parser === 'mocha' ? 'the mocha command run with --reporter tap and parser "tap", ' : 'one of those parsers for this suite, ')
        + 'or without baseline so every test must pass.')
    }
    for (const path of definition.definitionPaths) {
      if (!lstatSync(workspacePath(root, path), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Acceptance check ${definition.id}: definitionPaths must name existing regular files whose bytes stay unchanged; ${JSON.stringify(path)} is not one. Keep existing acceptance files here; new regression tests belong in allowedPaths and can still run through the acceptance command. Retry fusion_delegate with corrected definitionPaths; do not create placeholders or finish the task to release a lease.`)
      }
    }
    return { definition: structuredClone(definition), plan: {
      id: `check:${order.id}:${definition.id}`, version: 2, taskId: order.taskId,
      workOrderId: order.id, revision: order.revision, criterionId: definition.id, kind: definition.kind,
      snapshot: order.baseSnapshot, snapshotBinding: 'candidate', cwdDigest: digestOf(root), argvDigest: digestOf(definition.command),
      definitionDigest: definitionDigest(root, definition), policyDigest: digestOf(order.policy),
      ...(definition.kind === 'test' ? { minExecutedTests: 1 } : {}),
    } }
  })
}

/**
 * Counts passed tests from a runner's summary. A suite passes when nothing failed or errored and at
 * least one test ran; skipped, deselected, pending, ignored and expected-failure tests were not
 * executed and do not veto the result (real projects routinely skip optional-dependency tests; study
 * 2026-09-26: "799 passed, 86 skipped" blocked an otherwise verified acceptance).
 */
export function parseTestCounts(parser: CheckDefinition['parser'], text: string): PlannedReceipt['counts'] {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '')
  let count: number | undefined
  if (parser === 'unittest') {
    // "OK", "OK (skipped=3)", "OK (skipped=1, expected failures=2)"; unexpected successes fail the run.
    const ok = [...clean.matchAll(/(?:^|\n)OK(?: \(([^)\n]*)\))?\s*(?:\n|$)/g)].at(-1)
    if (ok && !/unexpected successes=/.test(ok[1] ?? '')) count = Number([...clean.matchAll(/Ran (\d+) tests? in /g)].at(-1)?.[1])
      - Number(ok[1]?.match(/skipped=(\d+)/)?.[1] ?? 0) || undefined
  } else if (parser === 'pytest') {
    // The final summary line, e.g. "== 799 passed, 86 skipped, 3 warnings in 12.3s ==".
    const summary = [...clean.matchAll(/(?:^|\n)[=\s]*((?:\d+ \w+(?: \w+)?(?:, )?)+) in [\d.]+s/g)].at(-1)?.[1] ?? ''
    if (!/\b\d+ (?:failed|errors?)\b/.test(summary)) count = Number(summary.match(/\b(\d+) passed\b/)?.[1])
  } else if (parser === 'vitest') {
    // "Tests  12 passed (12)" or "Tests  12 passed | 2 skipped (14)"; any failure word disqualifies.
    const last = [...clean.matchAll(/(?:^|\n)\s*Tests\s+([^\n]*?)\s*\((\d+)\)/g)].at(-1)
    if (last && !/\bfailed\b/.test(last[1]!)) count = Number(last[1]!.match(/(\d+) passed/)?.[1])
  } else if (parser === 'jest') {
    // "Tests:       12 passed, 12 total" or "Tests: 2 skipped, 1 todo, 12 passed, 15 total".
    const last = [...clean.matchAll(/(?:^|\n)\s*Tests:\s+([^\n]*)/g)].at(-1)?.[1]
    if (last && !/\bfailed\b/.test(last)) count = Number(last.match(/(\d+) passed/)?.[1])
  } else if (parser === 'mocha' && !/\b\d+ failing\b/.test(clean)) {
    count = Number([...clean.matchAll(/(?:^|\n)\s*(\d+) passing\b/g)].at(-1)?.[1])
  } else if (parser === 'go' && !/(?:^|\n)\s*--- FAIL:|(?:^|\n)FAIL\b/.test(clean)) {
    // Needs `go test -v`: only verbose output names each passed test.
    const passed = [...clean.matchAll(/(?:^|\n)\s*--- PASS: /g)].length
    if (passed) count = passed
  } else if (parser === 'cargo') {
    const results = [...clean.matchAll(/test result: (\w+)\. (\d+) passed; (\d+) failed;/g)]
    if (results.length && results.every(match => match[1] === 'ok' && match[3] === '0')) {
      count = results.reduce((sum, match) => sum + Number(match[2]), 0)
    }
  } else if (parser === 'tap' && !/(?:^|\n)not ok\b(?![^\n]*#\s*SKIP)/i.test(clean)) {
    // "ok 3 # SKIP reason" is a skip, not a pass; "not ok ... # TODO" is still a failure here.
    const plan = [...clean.matchAll(/(?:^|\n)1\.\.(\d+)\s*(?:\n|$)/g)].at(-1)
    const ok = [...clean.matchAll(/(?:^|\n)ok\s+\d+\b(?![^\n]*#\s*SKIP)/gi)].length
    const skipped = [...clean.matchAll(/(?:^|\n)(?:not )?ok\s+\d+\b[^\n]*#\s*SKIP/gi)].length
    if (plan && Number(plan[1]) === ok + skipped) count = ok
  }
  return count && Number.isSafeInteger(count) && count > 0 ? { executed: count, passed: count, failed: 0 } : undefined
}

/** What a baseline run needs from each parser; shown when a baseline run cannot be read. */
const BASELINE_OUTPUT: Record<BaselineParser, string> = {
  pytest: 'the FAILED/ERROR/SUBFAILED ids of its short summary',
  unittest: 'a FAIL:/ERROR: header for each failure its FAILED (...) summary counts',
  vitest: 'a "FAIL file > test" line for each failure its Tests summary counts; a test file that fails to load names no tests',
  jest: 'a "● test" header for each failure its Tests: summary counts; a suite that fails to run names no tests',
  tap: 'a described top-level "not ok" line for each failure, matching the 1..N plan',
  go: 'go test -v output: --- FAIL lines and a final ok/FAIL line for each package',
  cargo: 'a "test name ... FAILED" line for each failure its test result lines count, with names unique across test binaries',
}

/**
 * Passed count and the ids of failing tests, only when the output names every failure the summary counts:
 * a failure without a name, or two failures under one name, would let a candidate trade a frozen failure for
 * a new one. Ids must stay the same across runs, so positions (TAP numbers, durations) are not part of them.
 */
export function parseTestFailures(parser: CheckDefinition['parser'], text: string): { passed: number; failedIds: string[] } | undefined {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r\n/g, '\n')
  const lines = clean.split('\n')
  const matches = (pattern: RegExp) => lines.flatMap(line => { const match = line.match(pattern); return match ? [match] : [] })
  let found: { passed: number; failed: number; ids: string[] } | undefined
  if (parser === 'pytest') {
    const summary = [...clean.matchAll(/(?:^|\n)[=\s]*((?:\d+ \w+(?: \w+)?(?:, )?)+) in [\d.]+s/g)].at(-1)?.[1]
    if (!summary) return undefined
    const count = (word: RegExp) => Number(summary.match(word)?.[1] ?? 0)
    found = { passed: count(/\b(\d+) passed\b/), failed: count(/\b(\d+) failed\b/) + count(/\b(\d+) errors?\b/),
      // A failed subtest is counted as a failure and listed as "SUBFAILED(i=1) <id>" (pytest 9) or "SUBFAIL <id>".
      ids: matches(/^(?:FAILED|ERROR|SUBFAIL(?:ED)?(\([^)]*\))?) (\S+)/).map(match => match[1] ? `${match[2]} ${match[1]}` : match[2]!) }
  } else if (parser === 'unittest') {
    const ran = [...clean.matchAll(/Ran (\d+) tests? in /g)].at(-1)
    const status = [...clean.matchAll(/(?:^|\n)(?:OK|FAILED)(?: \(([^)\n]*)\))?[ \t]*(?=\n|$)/g)].at(-1)
    if (!ran || !status) return undefined
    const count = (key: string) => Number(status[1]?.match(new RegExp(`\\b${key}=(\\d+)`))?.[1] ?? 0)
    // An unexpected success fails the run without a FAIL: header to name it.
    if (count('unexpected successes')) return undefined
    const failed = count('failures') + count('errors')
    found = { passed: Math.max(0, Number(ran[1]) - failed - count('skipped') - count('expected failures')), failed,
      ids: matches(/^(?:FAIL|ERROR): (.+?)\s*$/).map(match => match[1]!) }
  } else if (parser === 'vitest' || parser === 'jest') {
    const summary = parser === 'vitest' ? [...clean.matchAll(/(?:^|\n)\s*Tests\s+([^\n]*?)\s*\(\d+\)/g)].at(-1)?.[1]
      : [...clean.matchAll(/(?:^|\n)\s*Tests:\s+([^\n]*)/g)].at(-1)?.[1]
    if (summary === undefined) return undefined
    const count = (word: RegExp) => Number(summary.match(word)?.[1] ?? 0)
    let ids: string[]
    if (parser === 'vitest') {
      // "FAIL  file > suite > test"; a bare "FAIL  file" is a suite that failed to load, whose tests are not counted.
      const failures = matches(/^\s*FAIL\s+(.+?)\s*$/).map(match => match[1]!)
      if (failures.some(id => !id.includes(' > '))) return undefined
      ids = failures
    } else {
      if (/(?:^|\n)\s*● Test suite failed to run/.test(clean)) return undefined
      // "● suite › test" headers follow the "FAIL file" line of their test file; the file keeps equal titles apart.
      let file = ''
      ids = lines.flatMap(line => {
        file = line.match(/^\s*FAIL\s+(\S+)/)?.[1] ?? file
        const title = line.match(/^\s*● (.+?)\s*$/)?.[1]
        return title ? [file ? `${file} › ${title}` : title] : []
      })
    }
    found = { passed: count(/(\d+) passed/), failed: count(/(\d+) failed/), ids }
  } else if (parser === 'tap') {
    const plan = [...clean.matchAll(/(?:^|\n)1\.\.(\d+)\s*(?=\n|$)/g)].at(-1)
    const points = matches(/^(not )?ok\s+\d+\b(.*)$/)
    const skipped = (point: RegExpMatchArray) => /#\s*SKIP/i.test(point[2]!)
    if (!plan || Number(plan[1]) !== points.length) return undefined
    const failures = points.filter(point => point[1] && !skipped(point))
      .map(point => point[2]!.replace(/\s#\s*(?:TODO|SKIP)\b.*$/i, '').replace(/^\s*-?\s*/, '').trim())
    if (failures.some(id => !id)) return undefined
    found = { passed: points.filter(point => !point[1] && !skipped(point)).length, failed: failures.length, ids: failures }
  } else if (parser === 'go') {
    // Verbose output lists each package's results, then its "ok"/"FAIL" line. A failed package with no
    // failing test (build failure, a panic outside a test) is itself the failure.
    const ids: string[] = []
    let pending: string[] = [], packages = 0
    for (const line of lines) {
      const test = line.match(/^\s*--- FAIL: (\S+)/)?.[1]
      if (test) { pending.push(test); continue }
      const result = line.match(/^(ok|FAIL)\s+(\S+)/)
      if (!result) continue
      packages++
      if (result[1] === 'FAIL') ids.push(...pending.length ? pending.map(name => `${result[2]} ${name}`) : [result[2]!])
      else if (pending.length) return undefined
      pending = []
    }
    if (!packages || pending.length) return undefined
    found = { passed: matches(/^\s*--- PASS: /).length, failed: ids.length, ids }
  } else if (parser === 'cargo') {
    const results = [...clean.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed;/g)]
    if (!results.length) return undefined
    found = { passed: results.reduce((sum, match) => sum + Number(match[1]), 0), failed: results.reduce((sum, match) => sum + Number(match[2]), 0),
      ids: matches(/^test (.+) \.\.\. FAILED$/).map(match => match[1]!) }
  }
  if (!found) return undefined
  const ids = [...new Set(found.ids)].sort()
  // A report may repeat a failure (jest and vitest list it again in their summaries); distinct names must match the count.
  if (ids.length !== found.failed) return undefined
  return { passed: found.passed, failedIds: ids }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const execFileAsync = promisify(execFile)
const WRAPPERS = new Set(['env', 'exec', 'time', 'nohup', 'command', 'nice'])
const WRAPPER_VALUE_OPTIONS: Record<string, string[]> = { env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'],
  nice: ['-n', '--adjustment'], time: ['-f', '--format', '-o', '--output'] }
// PowerShell language statements are not programs: Get-Command cannot resolve
// them, even though the shell can execute the statement (for example exit 127).
const PWSH_KEYWORDS = new Set(['exit', 'return', 'throw', 'break', 'continue', 'if', 'else', 'elseif', 'switch',
  'for', 'foreach', 'while', 'do', 'until', 'try', 'catch', 'finally', 'trap', 'function', 'filter',
  'param', 'begin', 'process', 'end', 'dynamicparam', 'class', 'enum', 'data', 'using'])

/**
 * Bare program names each simple command segment starts with. Paths are left
 * out because an earlier `cd` in the same command changes where they resolve;
 * anything this cannot parse is simply not probed.
 */
export function checkPrograms(command: string, platform: NodeJS.Platform = process.platform): string[] {
  const programs = new Set<string>()
  // Quoted text is an argument (for example `python3 -c "...; sys.exit(1)"`), never a command boundary.
  // Heredoc bodies are data (hash lists, scripts fed to stdin), not commands.
  // Both become NUL, which no program name contains: a quoted word in program position (`"$PY" -m pytest`)
  // is left unprobed, and a quoted assignment value (`FOO="a b" pytest`) stays one word.
  const noHeredocs = command.replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, ' \0 ')
  const unquoted = noHeredocs.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '\0')
  // A command that sets its own PATH resolves programs somewhere this probe cannot see; its recorded result decides.
  if (/(^|[\s;&|(])(export\s+)?PATH=/.test(unquoted)) return []
  for (const segment of unquoted.split(/&&|\|\||[;|\n&()]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean)
    let index = 0, wrapper: string | undefined
    while (index < words.length) {
      const word = words[index]!
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) index++
      else if (WRAPPERS.has(word)) { wrapper = word; index++ }
      else if (wrapper && word.startsWith('-')) {
        // A wrapper option that takes a separate value (`env -u NAME`, `nice -n 5`) consumes the next word too.
        index += WRAPPER_VALUE_OPTIONS[wrapper]?.includes(word) ? 2 : 1
      } else break
    }
    const word = words[index]
    // A program name has a letter and is not a long hex digest or a bare number.
    if (word && /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(word) && /[A-Za-z]/.test(word) && !/^[0-9a-f]{16,}$/i.test(word)
      && !(platform === 'win32' && PWSH_KEYWORDS.has(word.toLowerCase()))) programs.add(word)
  }
  return [...programs]
}

/**
 * Resolves program names the way the native bash tool will: `bash -c` with the
 * Host's own PATH (its subprocess scrub removes only credential-shaped and
 * DSH_* names). Running here instead of through the tool keeps this read-only
 * probe out of the user's approval flow. Returns undefined when inconclusive,
 * for example without bash; the recorded check result is then the fallback.
 */
export async function probeMissingPrograms(root: string, programs: readonly string[]): Promise<{ missing: string[]; alternatives: Record<string, string[]>; locations: Record<string, string[]> } | undefined> {
  const variants = (name: string) => [`${name}3`, ...(name === 'python' || name === 'python3' ? ['py'] : [])].filter(item => item !== name)
  const names = [...new Set(programs.flatMap(name => [name, ...variants(name)]))]
  // Written to the PowerShell 5.1 subset so `pwsh` and `powershell` answer identically
  // (see probeShells); the POSIX branch uses `command -v`, which is a shell builtin
  // and therefore needs no PATH entry of its own.
  const script = process.platform === 'win32'
    ? `foreach ($p in @(${names.map(name => `'${name}'`).join(',')})) { if (Get-Command $p -ErrorAction SilentlyContinue) { Write-Output "FOUND $p" } }; Write-Output 'PROBE-DONE'`
    : `for p in ${names.map(name => `'${name}'`).join(' ')}; do command -v -- "$p" >/dev/null 2>&1 && printf 'FOUND %s\\n' "$p"; done; printf 'PROBE-DONE\\n'`
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => !probeEnvironmentDrop(key, value))) as Record<string, string>
  // Try each shell this Host can actually spawn. The first one that answers decides;
  // an unspawnable name is not an inconclusive probe, it is simply not this machine's shell.
  let text: string | undefined
  for (const shell of probeShells) {
    // PowerShell takes `-Command`, bash takes `-c`; both run the same probe script.
    const args = shell === 'bash' ? ['-c', script] : ['-NoProfile', '-NonInteractive', '-Command', script]
    try {
      const stdout = (await execFileAsync(shell, args, { cwd: root, env,
        timeout: process.platform === 'win32' ? 15_000 : 5_000 })).stdout
      if (stdout.includes('PROBE-DONE')) { text = stdout; break }
    } catch { /* this shell is absent or unusable; try the next one */ }
  }
  if (text === undefined) return undefined
  const found = new Set([...text.matchAll(/^FOUND (\S+)$/gm)].map(match => match[1]!))
  const missing = programs.filter(name => !found.has(name))
  return { missing, alternatives: Object.fromEntries(missing.map(name => [name, variants(name).filter(item => found.has(item))])),
    locations: Object.fromEntries(missing.map(name => [name, programLocations(name)])) }
}

/**
 * Where a program missing from the Host PATH is installed anyway. A desktop app started from the Dock gets only
 * the system PATH, so Homebrew, version-manager and per-user tools are invisible to bash there; naming the
 * absolute path lets the Lead retry once instead of searching.
 */
export function programLocations(name: string, home = homedir()): string[] {
  const windows = process.platform === 'win32'
  const dirs = windows
    ? [join(home, '.bun/bin'), join(home, '.deno/bin'), join(home, '.cargo/bin'),
      join(home, 'scoop/shims'), join(home, 'AppData/Roaming/npm'), join(home, 'AppData/Local/Programs'),
      join(home, 'AppData/Local/Microsoft/WinGet/Links')]
    : ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local/bin'), join(home, '.cargo/bin'), join(home, '.bun/bin'),
      join(home, '.deno/bin'), join(home, '.volta/bin'), join(home, '.local/share/mise/shims'), join(home, '.asdf/shims')]
  try {
    const nvm = join(home, '.nvm/versions/node')
    dirs.push(...readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(version => join(nvm, version, 'bin')))
  } catch { /* no nvm */ }
  // Windows resolves executables through PATHEXT — an extensionless file is not runnable; POSIX checks the exec bit.
  const candidates = windows
    ? (name.includes('.') ? [name] : [])
      .concat((process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.PS1').split(';').map(ext => `${name}${ext.toLowerCase()}`))
    : [name]
  return dirs.flatMap(dir => candidates.map(file => join(dir, file))).filter(path => {
    try { accessSync(path, windows ? constants.F_OK : constants.X_OK); return true } catch { return false }
  }).slice(0, 3)
}

/** Structural subset of `@deepseek-ai/dsh-jobs` used when `bash`/`pwsh` promotes a slow check. */
interface NativeJobChunk { readonly channel?: string; readonly text: string }
interface NativeJobView { readonly status: string; readonly detail?: string }
interface NativeJobRead { readonly chunks: readonly NativeJobChunk[]; readonly lossy: boolean; readonly job: NativeJobView }
interface NativeJobsLike {
  wait(id: unknown, timeoutMs: number, owner?: unknown, signal?: AbortSignal): Promise<NativeJobView>
  read(id: unknown, owner?: unknown): NativeJobRead
  kill(id: unknown, owner?: unknown, reason?: string): void
  remove(id: unknown, owner?: unknown): void
}

const PROMOTED_KILL_WAIT_MS = 5_000

/** Parse the shell job's terminal `exit code: N` detail (may be followed by `; [sandbox: ...]`). */
export function parsePromotedExitCode(detail: string | undefined): number | null {
  if (!detail) return null
  const match = /^exit code:\s*(-?\d+)\b/.exec(detail.trim())
  return match ? Number(match[1]) : null
}

/**
 * Settle a foreground check command that DSH 0.3.0 promoted to a background job on timeout.
 * Waiting through `ctx.jobs` keeps `awaited=true` (preventing stray `tool-jobs` notices) and
 * turns a slow but healthy test/build into a normal completed receipt instead of `outcome-unknown`.
 */
async function collectPromotedCheck(
  jobs: NativeJobsLike,
  jobId: string,
  owner: unknown,
  initialOutput: string,
  remainingMs: number,
  signal: AbortSignal,
): Promise<{ state: ToolEvidence['state']; exitCode: number | null; outText: string; errText: string; truncated: boolean }> {
  let outText = initialOutput
  let errText = ''
  let truncated = initialOutput.includes('(Omitted ') || initialOutput.includes('[output truncated')
  const drain = () => {
    try {
      const read = jobs.read(jobId, owner)
      if (read.lossy) truncated = true
      const stdoutDelta = read.chunks.filter(chunk => chunk.channel !== 'stderr').map(chunk => chunk.text).join('')
      const stderrDelta = read.chunks.filter(chunk => chunk.channel === 'stderr').map(chunk => chunk.text).join('')
      if (stdoutDelta) outText = outText ? `${outText}\n${stdoutDelta}` : stdoutDelta
      if (stderrDelta) errText = errText ? `${errText}\n${stderrDelta}` : stderrDelta
    } catch { /* job may already be removed or unreadable */ }
  }
  const stopAndClean = async (reason: string): Promise<boolean> => {
    try {
      jobs.kill(jobId, owner, reason)
      const stopped = await jobs.wait(jobId, PROMOTED_KILL_WAIT_MS, owner)
      drain()
      // A failed cancellation can leave the process alive (see NativeEffects).
      if (stopped.status === 'killed' || stopped.status === 'completed') {
        try { jobs.remove(jobId, owner) } catch { /* already gone */ }
        return true
      }
      return false
    } catch {
      return false
    }
  }
  let view: NativeJobView
  try {
    view = await jobs.wait(jobId, Math.max(0, remainingMs), owner, signal)
  } catch {
    if (signal.aborted) {
      const settled = await stopAndClean('tool call aborted')
      return { state: settled ? 'cancelled' : 'outcome-unknown', exitCode: null, outText, errText, truncated }
    }
    return { state: 'outcome-unknown', exitCode: null, outText, errText, truncated }
  }
  if (view.status === 'running' || view.status === 'stopping') {
    const settled = await stopAndClean('check timed out')
    errText = errText ? `${errText}\n[check timed out]` : '[check timed out]'
    return { state: settled ? 'cancelled' : 'outcome-unknown', exitCode: null, outText, errText, truncated }
  }
  drain()
  try { jobs.remove(jobId, owner) } catch { /* already gone */ }
  if (view.status === 'completed') {
    const exitCode = parsePromotedExitCode(view.detail)
    if (exitCode !== null) return { state: 'completed', exitCode, outText, errText, truncated }
  }
  if (view.status === 'killed') {
    if (view.detail) errText = errText ? `${errText}\n[${view.detail}]` : `[${view.detail}]`
    return { state: 'cancelled', exitCode: null, outText, errText, truncated }
  }
  if (view.detail) errText = errText ? `${errText}\n[${view.detail}]` : `[${view.detail}]`
  return { state: 'outcome-unknown', exitCode: null, outText, errText, truncated }
}

/** Trusted producer: commands run through native dispatch/permission and retain the enclosing tool token. */
interface CheckInput {
  ctx: Context; store: SqliteFusionStore; exec: ToolRunContext; root: string; order: WorkOrder;
  nativeTimeout?: boolean; signal?: AbortSignal; authorizeNested(callId: string): () => void; uncertain?(evidence: ToolEvidence): void
}

/**
 * One frozen command through the native bash tool, recorded as invocation evidence.
 *
 * `before` is supplied by the caller rather than taken here. A per-check snapshot
 * would be wrong the moment two checks run at once: the sibling's cache write
 * lands between this check's `before` and `after`, and the "command changed the
 * source snapshot" verdict would fire against a command that changed nothing.
 * The batch takes one snapshot before the first command and one after the last,
 * which is also the honest unit for that question.
 */
async function invokeCheck(input: CheckInput, check: FrozenCheck, before: WorkspaceSnapshot) {
  const { ctx, store, exec, root, order } = input
  const signal = input.signal ?? exec.signal
  if (definitionDigest(root, check.definition) !== check.plan.definitionDigest) throw new Error(`Frozen acceptance definition changed: ${check.definition.id}`)
  const startedAt = new Date().toISOString()
  const budgetMs = (check.definition.timeoutSeconds ?? order.policy.commandMaxSeconds) * 1000
  const deadline = Date.now() + budgetMs
  const callId = ToolCallId(`fusion-check-${randomUUID()}`)
  const operationId = OperationId(callId)
  const empty = store.putArtifact(order.taskId, Buffer.from(''), 'text/plain')
  const started: ToolEvidence = { schemaVersion: 1, taskId: order.taskId, operationId,
    actor: SessionId(exec.agent!.id), nativeToolCallId: callId,
    argvDigest: check.plan.argvDigest, cwdDigest: check.plan.cwdDigest,
    inputSnapshot: before.id, exitCode: null, startedAt, endedAt: null, stdout: empty, stderr: empty, state: 'started' }
  const key = `check-invocation:${order.taskId}:${callId}`
  store.writeDocument(key, 0, { check, evidence: started })
  const remove = input.authorizeNested(callId)
  let result: ToolExecutionOutcome
  try {
    // One call through the release seam: 0.2.1 takes the single input below, 0.2.2 derives a
    // one-call raw batch from it. `rootCallId`/`parent` are the 0.2.1 nested-dispatch
    // correlation — the enclosing tool token is what keeps PTC mode from collapsing this call.
    // Always pass the check's timeout budget so DSH 0.3.0's 60s default does not prematurely
    // promote ordinary test/build suites into background jobs.
    result = await executeSingleTool(ctx.tools as unknown as ScopedToolService, {
      callId, rootCallId: exec.rootCallId, parent: exec.token,
      name: nativeShellTool, arguments: { command: check.definition.command, description: check.definition.description,
        workdir: root, timeoutMs: budgetMs, run_in_background: false },
      agent: exec.agent, signal,
    })
  } catch (error) {
    const evidence: ToolEvidence = { ...started, state: signal.aborted ? 'cancelled' : 'outcome-unknown', endedAt: new Date().toISOString(),
      stderr: store.putArtifact(order.taskId, Buffer.from(String(error)), 'text/plain') }
    store.writeDocument(key, 1, { check, evidence })
    if (evidence.state === 'outcome-unknown') input.uncertain?.(evidence)
    throw error
  } finally { remove() }
  // Both releases type deferred context as `UserMessage`; the seam keeps the outcome
  // structural so it can describe either shape.
  for (const context of result.additionalContexts ?? []) exec.deferContext(context as UserMessage)
  const raw = record(result.value)

  // DSH 0.3.0's `bash`/`pwsh` may still promote a command to a background job if its executor
  // caps `timeoutMs` below the check's budget. Wait on that job through `ctx.jobs` instead of
  // falsely marking a healthy running build/test as `outcome-unknown`.
  if (!result.isError && raw?.kind === 'promoted' && typeof raw.jobId === 'string') {
    const jobs = ctx.get('jobs') as NativeJobsLike | undefined
    if (jobs && typeof jobs.wait === 'function' && typeof jobs.read === 'function'
      && typeof jobs.kill === 'function' && typeof jobs.remove === 'function') {
      const promoted = await collectPromotedCheck(
        jobs, raw.jobId, exec.agent?.id,
        typeof raw.output === 'string' ? raw.output : '',
        Math.max(0, deadline - Date.now()), signal,
      )
      const evidence: ToolEvidence = { ...started,
        exitCode: promoted.exitCode, endedAt: new Date().toISOString(),
        stdout: store.putArtifact(order.taskId, Buffer.from(promoted.outText), 'text/plain'),
        stderr: store.putArtifact(order.taskId, Buffer.from(promoted.errText), 'text/plain'),
        state: promoted.state }
      return { key, evidence, text: `${promoted.outText}\n${promoted.errText}`, truncated: promoted.truncated, before }
    }
  }

  const stdout = record(raw?.stdout), stderr = record(raw?.stderr)
  const nativeForeground = !result.isError && raw?.kind === 'foreground'
  const completed = nativeForeground && raw.aborted === false && raw.timedOut === false
    && raw.signal === null && typeof raw.exitCode === 'number'
  // DSH returns a foreground signal only after process settlement. Like a killed
  // promoted job, it cannot prove acceptance but needs no effect recovery.
  const killed = nativeForeground && raw.exitCode === null && typeof raw.signal === 'string' && /^SIG[A-Z0-9]+$/.test(raw.signal)
  const outText = typeof stdout?.text === 'string' ? stdout.text : ''
  const diagnostic = typeof stderr?.text === 'string' ? stderr.text : JSON.stringify(result.content)
  const errText = killed ? `${diagnostic}\n[signal: ${raw.signal}]` : diagnostic
  // No `after` snapshot here: the batch takes it once every command has finished.
  const evidence: ToolEvidence = { ...started,
    exitCode: completed ? Number(raw.exitCode) : null, endedAt: new Date().toISOString(),
    stdout: store.putArtifact(order.taskId, Buffer.from(outText), 'text/plain'),
    stderr: store.putArtifact(order.taskId, Buffer.from(errText), 'text/plain'),
    state: completed ? 'completed' : killed || signal.aborted ? 'cancelled' : 'outcome-unknown' }
  return { key, evidence, text: `${outText}\n${errText}`, truncated: Boolean(stdout?.truncated || stderr?.truncated), before }
}

/** Counts for a receipt; a baseline-relative check discounts failures frozen from the untouched workspace. */
function receiptCounts(check: FrozenCheck, text: string): PlannedReceipt['counts'] {
  const allowed = check.plan.allowedFailures
  if (!allowed) return parseTestCounts(check.definition.parser, text)
  const parsed = parseTestFailures(check.definition.parser, text)
  if (!parsed) return undefined
  const known = parsed.failedIds.filter(id => allowed.includes(id))
  const fresh = parsed.failedIds.filter(id => !allowed.includes(id))
  return { executed: parsed.passed + fresh.length, passed: parsed.passed, failed: fresh.length,
    ...(known.length ? { knownFailures: known } : {}), ...(fresh.length ? { newFailures: fresh } : {}) }
}

/**
 * Runs every baseline-relative check on the untouched workspace before the Worker starts and freezes the
 * failing test ids into its plan. An unreadable baseline refuses the delegation: guessing would let a
 * candidate hide new failures.
 */
export async function runBaselineChecks(input: CheckInput & { checks: readonly FrozenCheck[] }): Promise<FrozenCheck[]> {
  const signal = input.signal ?? input.exec.signal
  const out: FrozenCheck[] = []
  // A baseline is measured on the untouched workspace, so the commands run one at
  // a time here: a baseline that a sibling command perturbed would freeze the
  // wrong set of pre-existing failures, and that set decides every later verdict.
  const before = input.checks.some(check => check.definition.baseline === 'no-new-failures') ? snapshotWorkspace(input.root) : undefined
  for (const check of input.checks) {
    if (check.definition.baseline !== 'no-new-failures') { out.push(check); continue }
    signal.throwIfAborted()
    const run = await invokeCheck(input, check, before!)
    // The closing snapshot is the real state after this command. Recording it is what
    // lets a later receipt prove the command changed nothing; leaving it undefined made
    // every completed run fail verification as CHECK_SNAPSHOT_MISMATCH.
    const after = snapshotWorkspace(input.root)
    const evidence: ToolEvidence = run.evidence.state === 'completed'
      ? { ...run.evidence, outputSnapshot: after.id } : run.evidence
    input.store.writeDocument(run.key, 1, { check, evidence, baseline: true })
    if (after.id !== before!.id) throw new Error('A baseline command changed the source snapshot; use a command that does not write source files')
    if (evidence.state === 'outcome-unknown') {
      input.uncertain?.(evidence)
      throw new Error('Baseline command outcome is unknown; inspect the recorded effects before delegating')
    }
    const parsed = evidence.state === 'completed' && !run.truncated ? parseTestFailures(check.definition.parser, run.text) : undefined
    if (!parsed) {
      throw new Error(`Baseline run of ${check.definition.id} could not be read (exit ${evidence.exitCode}, state ${evidence.state}). `
        + `It needs a completed run with ${BASELINE_OUTPUT[check.definition.parser as BaselineParser]}. Retry fusion_delegate with a runnable command, or drop baseline to require every test to pass. `
        + `Output tail: ${run.text.slice(-600)}`)
    }
    out.push({ definition: check.definition, plan: { ...check.plan, allowedFailures: parsed.failedIds } })
  }
  return out
}

/**
 * How many acceptance commands may run at once.
 *
 * Two is the ceiling on purpose. Each command is a real build or test process;
 * the point is to overlap one suite's I/O wait with another's, not to saturate the
 * machine. A higher limit would make the check phase compete with whatever the
 * user is running and turn a slow check into a timeout.
 */
export const MAX_CONCURRENT_CHECKS = 2

/**
 * Group the checks into batches that may run concurrently.
 *
 * A batch is either one command that must run alone, or a run of consecutive
 * commands the Lead marked `independent`. Consecutive matters: it keeps the
 * order the Lead wrote for the serial ones, which is the order they were
 * validated in.
 */
export function checkBatches(checks: readonly FrozenCheck[]): FrozenCheck[][] {
  const batches: FrozenCheck[][] = []
  let current: FrozenCheck[] = []
  for (const check of checks) {
    if (!check.definition.independent) {
      if (current.length) { batches.push(current); current = [] }
      batches.push([check])
      continue
    }
    current.push(check)
    if (current.length >= MAX_CONCURRENT_CHECKS) { batches.push(current); current = [] }
  }
  if (current.length) batches.push(current)
  return batches
}

export async function runNativeChecks(input: CheckInput & {
  report: WorkerReport; checks: readonly FrozenCheck[];
}): Promise<{ report: WorkerReport; receipts: PlannedReceipt[]; verdict: ReturnType<typeof evaluateReport> }> {
  const { store, exec, root, order, checks } = input
  const signal = input.signal ?? exec.signal
  if (order.mode === 'text' && checks.length) throw new Error('Text assignments cannot run workspace checks')
  const receipts: PlannedReceipt[] = []
  // One snapshot for the whole batch of commands, compared once at the end: see
  // invokeCheck for why a per-command snapshot is wrong under concurrency.
  for (const batch of checkBatches(checks)) {
    signal.throwIfAborted()
    const before = snapshotWorkspace(root)
    const runs = await Promise.all(batch.map(check => invokeCheck(input, check, before)))
    // The batch's closing snapshot is the honest post-command state: every command in
    // it has finished, so a concurrent sibling's writes are already accounted for.
    // Every completed receipt records it, which is what proves the command changed
    // nothing; a missing `outputSnapshot` made every checked task unverifiable.
    const after = snapshotWorkspace(root)
    // Record every run before deciding anything: a sibling that finished must not
    // lose its evidence because another command in its batch failed the check.
    const pending: PlannedReceipt[] = []
    for (const [index, run] of runs.entries()) {
      const check = batch[index]!
      const counts = run.truncated ? undefined : receiptCounts(check, run.text)
      const evidence: ToolEvidence = run.evidence.state === 'completed'
        ? { ...run.evidence, outputSnapshot: after.id } : run.evidence
      const receipt: PlannedReceipt = { id: `receipt:${evidence.nativeToolCallId}`, planDigest: digestOf(check.plan), evidence, ...(counts ? { counts } : {}) }
      store.writeDocument(run.key, 1, { check, evidence, receipt })
      if (evidence.state === 'outcome-unknown') {
        input.uncertain?.(evidence)
        throw new Error('Acceptance command outcome is unknown; inspect the recorded effects before continuing')
      }
      pending.push(receipt)
    }
    signal.throwIfAborted()
    receipts.push(...pending)
    if (after.id !== before.id) throw new Error('Acceptance command changed the source snapshot; rework is required')
  }
  const report: WorkerReport = { ...input.report,
    verification: receipts.flatMap(receipt => [receipt.evidence.stdout, receipt.evidence.stderr]),
    coverage: checks.map((check, index) => {
      const receipt = receipts[index]!
      let state: 'satisfied' | 'not-satisfied' | 'not-verified' = 'satisfied'
      let explanation = 'The frozen acceptance check passed on this exact candidate.'
      try { assertPlannedCheck(order, check.definition.id, check.plan, receipt, input.report.snapshot) }
      catch (error) {
        state = receipt.evidence.state === 'completed' && receipt.evidence.exitCode !== 0 ? 'not-satisfied' : 'not-verified'
        explanation = `Native check does not prove this criterion: ${String(error)}`
      }
      return { criterionId: check.definition.id, state, evidenceIds: [ArtifactId(receipt.id)], explanation }
    }) }
  const registry = memoryVerificationRegistry(checks.map(check => check.plan), receipts)
  if (order.mode === 'text' && checks.length) throw new Error('Text work cannot run filesystem checks')
  const verdict = evaluateReport(order, report, [], order.mode === 'text' ? report.snapshot : snapshotWorkspace(root).id, { registry })
  return { report, receipts, verdict }
}
