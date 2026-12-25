import { expect, it } from 'vitest'
import { normalizeChecks } from '../src/host/coordinator.js'
import { referencedLines, suiteParser } from '../src/host/dispatch-input.js'

it('recognizes countable suites without silently accepting uncounted tests', () => {
  for (const [command, parser] of [['cd app && go test -v ./...', 'go'], ['pnpm exec vitest run', 'vitest'], ['python3 -B -m unittest -v', 'unittest'], ['python -m pytest', 'pytest'], ['cargo test', 'cargo']] as const) {
    expect(normalizeChecks([{ command }])[0]).toMatchObject({ parser, kind: 'test', command })
  }
  for (const command of ['go test ./...', 'flutter test --no-pub', 'npm test', 'pytest | tail']) {
    expect(normalizeChecks([{ command }])[0]).toMatchObject({ kind: 'test', parser: undefined })
  }
  expect(normalizeChecks([{ command: 'flutter test', kind: 'static-check' }])[0]).toMatchObject({ kind: 'static-check', parser: 'exit-code' })
  expect(normalizeChecks([{ command: 'echo pytest' }])[0]?.kind).toBe('static-check')
})

it('rejects complex, wrapped and unknown test commands instead of downgrading them', () => {
  for (const command of ['pytest && echo done', 'pytest | tee log', 'pytest &&', 'pytest &', 'pytest |', 'pytest;', 'pytest 2>&1',
    'timeout 60 pytest', 'FOO=1 vitest run', 'env CI=1 jest', 'env CI=1 timeout 60 pytest', 'env CI=1 timeout 60 pytest | tee log',
    'bash -c "pnpm exec vitest run"', 'cd app && timeout 60 pytest']) {
    expect(suiteParser(command), command).toBe('unknown')
  }
  // Unknown suites stay unknown rather than becoming an exit-code check.
  for (const command of ['make test', 'tox', 'phpunit', 'rspec spec/', 'dotnet test', 'mix test', 'npm test', 'npm run test',
    'npm run test:unit', 'yarn test', 'yarn run test', 'pnpm test:unit', 'pnpm run test', 'pnpm run vitest', 'npm run test -- --watch',
    'go test ./...', 'flutter test --no-pub']) {
    expect(suiteParser(command), command).toBe('unknown')
  }
  // Ordinary non-test commands are not test-like.
  for (const command of ['git diff --check', 'pnpm run typecheck', 'pnpm lint', 'ls -la', 'echo pytest', 'pnpm run build']) {
    expect(suiteParser(command), command).toBeUndefined()
  }
})

it('recognizes tap as a countable suite only as a single plain command', () => {
  expect(suiteParser('tap')).toBe('tap')
  expect(suiteParser('tap test/*.tap')).toBe('tap')
  expect(suiteParser('tap test/*.tap | tail')).toBe('unknown')
})

it('rejects blank, out-of-range and malformed requirement lines', () => {
  const content = [{ type: 'text', text: 'first line\n\nsecond line' }]
  expect(referencedLines(content, [1, 3])).toEqual(['first line', 'second line'])
  // Blank lines count for numbering, so line 2 is rejected; 0 and beyond reject too.
  for (const refs of [[2], [0], [4], [-1], [1.5], Array.from({ length: 21 }, () => 1)]) {
    expect(() => referencedLines(content, refs), JSON.stringify(refs)).toThrow('requirementLines')
  }
  expect(referencedLines(content, [])).toEqual([])
})
