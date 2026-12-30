import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { freezeChecks, parsePromotedExitCode, runNativeChecks } from '../src/host/native-checks.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { OperationId, SessionId, TaskId, WorkOrderId } from '../src/contracts.js'
import type { WorkOrder, WorkerReport } from '../src/contracts.js'
import { snapshotWorkspace } from '../src/host/workspace.js'
import { digestOf } from '../src/digest.js'

const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })

function makeFixture(commandMaxSeconds = 300) {
  const dir = mkdtempSync(join(tmpdir(), 'fusion-promoted-check-'))
  writeFileSync(join(dir, 'app.ts'), 'export const x = 1\n')
  const store = new SqliteFusionStore(':memory:')
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const taskId = TaskId('task-promoted')
  store.create({
    schemaVersion: 1, id: 'ev-1', taskId, seq: 1, revision: 1, type: 'task/created',
    createdAt: new Date().toISOString(), causeId: 'test',
    payload: { parent: SessionId('lead-1'), selection: { kind: 'profile', profileId: 'p' } },
  })
  const base = snapshotWorkspace(dir)
  const order: WorkOrder = {
    schemaVersion: 1, mode: 'implement', taskId, id: WorkOrderId('wo-1'), operationId: OperationId('op-1'),
    revision: 1, goal: 'Build project', constraints: [], acceptance: [], allowedPaths: ['app.ts'],
    forbiddenActions: [], baseSnapshot: base.id, evidence: [], decisions: [], uncertainties: [],
    policy: { maxWorkerSteps: 10, maxReworkRounds: 2, maxCapabilityUpgrades: 0, commandMaxSeconds },
  }
  const checks = freezeChecks(order, dir, [{ id: 'build', description: 'Run build', command: 'pnpm build', kind: 'static-check', parser: 'exit-code', definitionPaths: [] }])
  order.acceptance = checks.map(c => ({ id: c.definition.id, description: c.definition.description, mandatory: true,
    verificationKind: c.plan.kind, planId: c.plan.id, planDigest: digestOf(c.plan) }))
  const manifestRef = store.putArtifact(taskId, Buffer.from(JSON.stringify({ schemaVersion: 1, baseSnapshot: base.id,
    candidateSnapshot: base.id, entries: [], truncated: false, totalChangedFiles: 0 })), 'application/json')
  const report: WorkerReport = {
    schemaVersion: 1, workOrderId: order.id, revision: 1, status: 'completed', summary: 'Built.',
    unresolved: [], snapshot: base.id, changeManifest: manifestRef,
    coverage: [], verification: [], questions: [],
  }
  const exec = {
    callId: 'wait-1', rootCallId: 'wait-1', token: Symbol('wait'),
    agent: { id: 'lead-1' }, signal: new AbortController().signal,
    deferContext: vi.fn(),
  }
  return { dir, store, taskId, order, checks, report, exec }
}

describe('parsePromotedExitCode', () => {
  it('extracts exit codes from DSH job settlement details', () => {
    expect(parsePromotedExitCode('exit code: 0')).toBe(0)
    expect(parsePromotedExitCode('exit code: 2')).toBe(2)
    expect(parsePromotedExitCode('exit code: 1; [sandbox: denied]')).toBe(1)
    expect(parsePromotedExitCode('signal: SIGTERM')).toBeNull()
    expect(parsePromotedExitCode(undefined)).toBeNull()
  })
})

describe('native acceptance check settlement', () => {
  it.each(['foreground', 'promoted'])('records a %s SIGABRT as cancelled without requesting effect recovery', async kind => {
    const { dir, store, order, checks, report, exec } = makeFixture()
    const text = 'FATAL ERROR: JavaScript heap out of memory'
    const execute = async () => ({ isError: false, content: [], value: kind === 'promoted' ? { kind, jobId: 'oom' } : {
      kind, exitCode: null, signal: 'SIGABRT', timedOut: false, aborted: false, stdout: { text: '' }, stderr: { text },
    } })
    const job = { status: 'killed', detail: 'signal: SIGABRT' }
    const jobs = {
      wait: async () => job, read: () => ({ chunks: [{ channel: 'stderr', text }], lossy: false, job }),
      kill: vi.fn(), remove: vi.fn(),
    }
    const uncertain = vi.fn()
    const result = await runNativeChecks({
      ctx: { tools: { execute }, get: () => jobs } as never, store, exec: exec as never, root: dir, order, report, checks,
      authorizeNested: () => () => {}, uncertain,
    })
    expect(uncertain).not.toHaveBeenCalled()
    expect(result.verdict.verification).not.toBe('verified')
    const evidence = result.receipts[0]!.evidence
    expect(evidence).toMatchObject({ state: 'cancelled', exitCode: null })
    const stderr = Buffer.from(store.readArtifact(order.taskId, evidence.stderr.id)).toString('utf8')
    expect(stderr).toContain('heap out of memory')
    expect(stderr).toContain('SIGABRT')
  })

  it('still requires recovery when foreground has neither an exit code nor a signal', async () => {
    const { dir, store, order, checks, report, exec } = makeFixture()
    const execute = async () => ({ isError: false, content: [], value: {
      kind: 'foreground', exitCode: null, signal: null, timedOut: false, aborted: false, stderr: { text: 'SIGABRT' },
    } })
    const uncertain = vi.fn()
    await expect(runNativeChecks({
      ctx: { tools: { execute } } as never, store, exec: exec as never, root: dir, order, report, checks,
      authorizeNested: () => () => {}, uncertain,
    })).rejects.toThrow('Acceptance command outcome is unknown')
    expect(uncertain).toHaveBeenCalledWith(expect.objectContaining({ state: 'outcome-unknown' }))
  })

  it('passes explicit timeoutMs even when nativeTimeout is set and collects promoted jobs to completion', async () => {
    const { dir, store, order, checks, report, exec } = makeFixture(300)
    const execute = vi.fn(async () => ({
      isError: false,
      value: { kind: 'promoted', jobId: 'bash-promoted-1', cwd: dir, timeoutMs: 60_000, output: 'building...\n' },
      content: [{ type: 'text', text: '[still running after 60000ms; moved to background job bash-promoted-1]' }],
    }))
    const jobs = {
      wait: vi.fn(async () => ({ status: 'completed', detail: 'exit code: 0' })),
      read: vi.fn(() => ({ chunks: [{ channel: 'stdout', text: 'done!\n' }], lossy: false, job: { status: 'completed', detail: 'exit code: 0' } })),
      kill: vi.fn(),
      remove: vi.fn(),
    }
    const ctx = {
      tools: { execute },
      get: (name: string) => name === 'jobs' ? jobs : undefined,
    }
    const uncertain = vi.fn()
    const result = await runNativeChecks({
      ctx: ctx as never, store, exec: exec as never, root: dir, order, report, checks,
      nativeTimeout: true, authorizeNested: () => () => {}, uncertain,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect((execute.mock.calls[0] as unknown as [{ arguments: { timeoutMs?: number } }])[0].arguments.timeoutMs).toBe(300_000)
    expect(uncertain).not.toHaveBeenCalled()
    expect(jobs.wait).toHaveBeenCalledWith('bash-promoted-1', expect.any(Number), 'lead-1', exec.signal)
    expect(jobs.remove).toHaveBeenCalledWith('bash-promoted-1', 'lead-1')
    expect(result.verdict.verification).toBe('verified')
    expect(result.receipts[0]!.evidence).toMatchObject({ state: 'completed', exitCode: 0 })
    const stdout = Buffer.from(store.readArtifact(order.taskId, result.receipts[0]!.evidence.stdout.id)).toString('utf8')
    expect(stdout).toContain('building...')
    expect(stdout).toContain('done!')
  })

  it.each(['failed', 'stopping', 'running'])('requires recovery if stopping a promoted check leaves status %s', async status => {
    const { dir, store, order, checks, report, exec } = makeFixture()
    const execute = async () => ({ isError: false, content: [], value: { kind: 'promoted', jobId: 'still-live' } })
    const jobs = {
      wait: vi.fn().mockResolvedValueOnce({ status: 'running' }).mockResolvedValue({ status }),
      read: () => ({ chunks: [], lossy: false, job: { status } }), kill: vi.fn(), remove: vi.fn(),
    }
    const uncertain = vi.fn()
    await expect(runNativeChecks({
      ctx: { tools: { execute }, get: () => jobs } as never, store, exec: exec as never, root: dir, order, report, checks,
      authorizeNested: () => () => {}, uncertain,
    })).rejects.toThrow('Acceptance command outcome is unknown')
    expect(uncertain).toHaveBeenCalledWith(expect.objectContaining({ state: 'outcome-unknown' }))
    expect(jobs.remove).not.toHaveBeenCalled()
  })

  it('kills and records cancelled (not outcome-unknown) when a promoted check exceeds its full budget', async () => {
    const { dir, store, order, checks, report, exec } = makeFixture(1)
    const execute = vi.fn(async () => ({
      isError: false,
      value: { kind: 'promoted', jobId: 'bash-slow-1', cwd: dir, timeoutMs: 1000, output: 'still running...\n' },
      content: [{ type: 'text', text: '[still running after 1000ms; moved to background job bash-slow-1]' }],
    }))
    let killed = false
    const jobs = {
      wait: vi.fn(async () => killed ? { status: 'killed', detail: 'signal: SIGTERM; check timed out' } : { status: 'running' }),
      read: vi.fn(() => ({ chunks: [], lossy: false, job: { status: 'killed' } })),
      kill: vi.fn(() => { killed = true }),
      remove: vi.fn(),
    }
    const ctx = {
      tools: { execute },
      get: (name: string) => name === 'jobs' ? jobs : undefined,
    }
    const uncertain = vi.fn()
    const result = await runNativeChecks({
      ctx: ctx as never, store, exec: exec as never, root: dir, order, report, checks,
      nativeTimeout: true, authorizeNested: () => () => {}, uncertain,
    })
    expect(uncertain).not.toHaveBeenCalled()
    expect(jobs.kill).toHaveBeenCalledWith('bash-slow-1', 'lead-1', 'check timed out')
    expect(jobs.remove).toHaveBeenCalledWith('bash-slow-1', 'lead-1')
    expect(result.receipts[0]!.evidence.state).toBe('cancelled')
    expect(result.verdict.verification).not.toBe('verified')
  })
})
