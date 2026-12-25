import type { TestParser } from './native-checks.js'

/** A command segment that starts with a known countable test runner. */
const RUNNER = /^(?:unittest|pytest|vitest|jest|mocha|cargo[ \t]+test|go[ \t]+test(?:[ \t]|$)|tap)(?:\s|$)/
/** A command that names a test suite we cannot count: refused as `unknown`, never downgraded. */
const UNCCOUNTED = /^(?:(?:npm(?: run)?|go|flutter|dart|bun|deno|swift|mix|stack|cabal|dune|sbt|zig|dotnet|gradle|mvn|mvnw|gradlew)(?:[ \t]+[\w:.-]+)*?[ \t]+test|test|node[ \t]+--test|make[ \t]+.*\btest\b|tox|rspec|phpunit|ctest|bats|shellspec|minitest|nosetests|nunit|vstest)(?:\s|$)/
/** Package-manager script invocation (`npm run test`, `pnpm test:unit`, `yarn test`). */
const PACKAGE_SCRIPT = /^(npm|pnpm|yarn|bun)[ \t]+(?:(run|run-script)[ \t]+)?([\w:@./-]+)/
/** Script-name tokens that mean a test run rather than a build/lint step. */
const TEST_TOKENS = new Set(['test', 'tests', 'spec', 'specs', 'vitest', 'jest', 'mocha', 'tap', 'e2e', 'unit', 'integration'])
/** Shell operators/redirections that join several commands or redirect output. */
const SHELL_OPERATOR = /&&|\|\||[;|&`\n<>]|\$\(|<\(/
const SEGMENT_SPLIT = /&&|\|\||[;|&`\n<>]|\$\(|<\(/

/** Strip the `cd <dir> &&` prefix a shell command commonly starts with. */
const withoutCd = (command: string) => command.trim().replace(/^cd[ \t]+[\w./-]+[ \t]*&&[ \t]*/, '').trim()
/** Strip the interpreter prefixes that do not change the runner's output. */
const withoutInterpreter = (run: string) => run
  .replace(/^(?:npx|pnpm(?:[ \t]+exec)?|yarn(?:[ \t]+exec)?)[ \t]+/, '')
  .replace(/^python(?:3(?:\.\d+)?)?(?:[ \t]+-B)?[ \t]+-m[ \t]+/, '')

/** Whether a package-manager invocation runs a test-named script. */
function testScript(run: string): boolean {
  const match = PACKAGE_SCRIPT.exec(run)
  if (!match) return false
  const [, manager, runKind, name] = match
  // `pnpm exec vitest`/`pnpm dlx` are binary invocations, not package scripts.
  if (name === 'exec' || name === 'dlx') return false
  // `npm test` only runs the conventional script; other managers take a script name directly.
  if (!runKind && manager === 'npm' && !['test', 't'].includes(name!)) return false
  return name!.split(/[:_-]/).some(token => TEST_TOKENS.has(token.toLowerCase()))
}

/**
 * Remove one or more wrapper prefixes (`FOO=1`, `env`, `timeout`, `sudo`,
 * `nohup`, `exec`, `xargs`, `sh -c`) and return the wrapped command, or
 * `undefined` when the command is not wrapped.
 */
function unwrap(run: string): string | undefined {
  let rest = run.trim(), wrapped = false
  for (;;) {
    const assign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)[ \t]+/.exec(rest)
    if (assign) { rest = rest.slice(assign[0].length); wrapped = true; continue }
    const env = /^env[ \t]+/.exec(rest)
    if (env) {
      rest = rest.slice(env[0].length); wrapped = true
      for (;;) {
        const arg = /^(?:-[A-Za-z-]+(?:=\S*)?|[A-Za-z_][A-Za-z0-9_]*=\S*)[ \t]+/.exec(rest)
        if (!arg) break
        rest = rest.slice(arg[0].length)
      }
      continue
    }
    const timeout = /^timeout[ \t]+/.exec(rest)
    if (timeout) {
      rest = rest.slice(timeout[0].length); wrapped = true
      for (;;) {
        const arg = /^(?:--[\w-]+(?:=\S*)?|-[\w-]+|[0-9]+(?:\.[0-9]+)?[smhd]?)[ \t]+/.exec(rest)
        if (!arg) break
        rest = rest.slice(arg[0].length)
      }
      continue
    }
    const other = /^(?:sudo|nohup|exec|xargs)[ \t]+(?:-[A-Za-z-]+[ \t]+)*/.exec(rest)
    if (other) { rest = rest.slice(other[0].length); wrapped = true; continue }
    const shell = /^(?:sh|bash|zsh|dash|pwsh|powershell|cmd)(?:[ \t]+-\w+)*[ \t]+(?:-c|\/c)[ \t]+/.exec(rest)
    if (shell) { rest = rest.slice(shell[0].length).replace(/^['"]|['"]$/g, ''); wrapped = true; continue }
    return wrapped ? rest.trim() : undefined
  }
}

/** Whether a command (possibly compound or wrapped) names a test invocation. */
function testLike(run: string): boolean {
  const trimmed = run.trim()
  if (!trimmed) return false
  if (SHELL_OPERATOR.test(trimmed)) return trimmed.split(SEGMENT_SPLIT).map(part => part.trim()).filter(Boolean).some(testLike)
  const inner = unwrap(trimmed)
  if (inner !== undefined) return testLike(inner)
  if (testScript(trimmed)) return true
  const clean = withoutInterpreter(trimmed)
  return RUNNER.test(clean) || UNCCOUNTED.test(clean)
}

/**
 * Recognize a single, unmodified test runner. Complex commands (pipelines, lists,
 * substitutions, trailing operators), wrapped commands (`timeout 60 pytest`,
 * `FOO=1 pytest`, `env CI=1 timeout 60 pytest | tee log`) and suites without a
 * count parser are `unknown`, so the Host never silently downgrades a test to an
 * exit-code check. An explicitly supplied parser or `kind: 'static-check'`
 * bypasses this in `normalizeChecks`.
 */
export function suiteParser(command: string): TestParser | 'unknown' | undefined {
  const run = withoutCd(command)
  if (!run) return undefined
  // Any shell operator means several commands or a redirection: never one runner.
  if (SHELL_OPERATOR.test(run)) return testLike(run) ? 'unknown' : undefined
  if (unwrap(run) !== undefined) return testLike(run) ? 'unknown' : undefined
  if (testScript(run)) return 'unknown'
  const clean = withoutInterpreter(run)
  const [name, sub] = clean.split(/\s+/)
  const parser = (['unittest', 'pytest', 'vitest', 'jest', 'mocha', 'tap'] as const).find(p => p === name)
    ?? (name === 'cargo' && sub === 'test' ? 'cargo' : name === 'go' && sub === 'test' && /\s-v(?:\s|$)/.test(clean) ? 'go' : undefined)
  if (parser) return parser
  if (UNCCOUNTED.test(clean)) return 'unknown'
  return undefined
}

/** References index the latest human message, not tool output or plugin notices. */
export function referencedLines(content: readonly { type: string; text?: string }[], refs: readonly number[] = []): string[] {
  if (!refs.length) return []
  const lines = content.filter(block => block.type === 'text').flatMap(block => (block.text ?? '').split(/\r?\n/))
  if (refs.length > 20 || refs.some(n => !Number.isSafeInteger(n) || n < 1 || !lines[n - 1]?.trim())) {
    throw new Error('requirementLines: select 1–20 nonempty lines by 1-based number in the latest user message, counting blank lines')
  }
  return refs.map(n => lines[n - 1]!)
}
