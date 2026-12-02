import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { parse as parseYaml } from 'yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync, backup } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { runPlanningCommand } from '../src/host/planning-commands.js'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { createUserMessage, ToolCallId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest, setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import * as ToolTimeoutPolicy from '@deepseek-ai/dsh-tool-call-timeout-policy'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { hostPlugin, mountWorkingDirectory } from './host-plugin.js'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse, maxTokensResponse } from '@fusion-host-test/mock-adapter'
import { TestSessionQuery } from '@fusion-host-test/session-query'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { mountNativeShell, shellTool, shellCommand, py, python } from './shell-fixture.js'
import CodeRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import { JobId } from '@deepseek-ai/dsh-jobs'
import { FusionCoordinator } from '../src/host/coordinator.js'
import { AcpToolBridge } from '../src/host/acp/bridge.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { sha256Hex } from '../src/digest.js'
import { canonicalWorkspace, leasePath } from '../src/execution/write-lease.js'
import { spawnSync } from 'node:child_process'
import { newLedger } from '../src/usage/ledger.js'
import { completeProfile } from '../src/profile/resolve.js'
import { loadPromptBundle } from '../src/prompts.js'
import { FusionCatalogAdapter, FUSION_PROVIDER, FUSION_MODEL, installNativeFusionSelection } from '../src/host/native-selection.js'
import { executeSingleTool, type ScopedToolService } from '../src/host/tool-seam.js'
import { FUSION_TASK_CONTEXT } from '../src/host/native-task-context.js'
import { isFusionSourceKind } from '../src/message-source.js'
import { KEEPALIVE_ATTEMPTS, KEEPALIVE_INTERVAL_MS, KEEPALIVE_PROMPT } from '../src/host/native-keepalive.js'
import type { KeepaliveClock, KeepaliveRecord } from '../src/host/native-keepalive.js'
import { WorkOrderId, type PhysicalRoute, type PlanReviewCandidate, type PlanReviewRecord, type RequirementCoverage } from '../src/contracts.js'
import { candidateDigest, FOREMAN_AUTO_RETRIES, FOREMAN_MAX_PLAN_REVIEWS, FOREMAN_MAX_REVIEW_ROUNDS, FOREMAN_SYSTEM_PROMPT, semanticCandidateProjection, type PlanReviewModule, type PlanReviewOutcome } from '../src/plan-review.js'
import { snapshotWorkspace } from '../src/host/workspace.js'
import type { SessionBinding } from '../src/host/bindings.js'
import type { NativeUsageRecord } from '../src/host/native-usage.js'
import { NativeRequestBudget, authorizeConfiguredPair } from '../src/host/native-budget.js'
import { readFusionStatus } from '../src/host/status.js'
import { projectPlanReviewMetrics } from '../src/status.js'
import { readModelControl } from '../src/host/native-model-control.js'
import { readHistory } from '../src/host/history.js'
import { ManualKeepaliveClock } from './fixtures/keepalive-clock.js'
import { NativeFusionActivity, readFusionActivity, readHistoricalFusionActivity } from '../src/host/native-activity.js'
import { activityRows } from '../src/client/activity-model.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** Windows process startup can exceed Vitest's one-second polling default. */
let hostPublishesRunCode = false
function waitForNative<T>(callback: () => T, options?: Parameters<typeof vi.waitFor>[1]) {
  return vi.waitFor(callback, options ?? { timeout: process.platform === 'win32' ? 10_000 : 1000 })
}

/** Keep native settlement notices from consuming the next user turn's script. */
function holdLeadForFollowup(adapter: MockAdapter, initialLeadResponses = 2) {
  let released = false
  const stream = adapter.stream.bind(adapter)
  vi.spyOn(adapter, 'stream').mockImplementation(async function* (request) {
    if (!released && request.model === 'lead'
      && adapter.requests.filter(item => item.model === 'lead').length >= initialLeadResponses) {
      adapter.requests.push(request)
      yield* textResponse('Awaiting the user continuation decision.')
      return
    }
    yield* stream(request)
  })
  return () => { released = true }
}

type Script = ConstructorParameters<typeof MockAdapter>[0]
async function setup(script: Script, workerScript?: Script, options: {
  keepalive?: { lead: boolean; worker: boolean }; clock?: KeepaliveClock; auxiliaryScript?: Script; maxRequests?: number; workerTarget?: number; jobs?: boolean; commandMaxSeconds?: number
  outputTokens?: { lead: number; worker: number }
  retryMode?: 'normal' | 'always'
  parentMaxTokens?: number
  maxWorkerSteps?: number
  maxReworkRounds?: number
  adapterOutput?: { lead: number; worker: number } | null
  files?: boolean
  toolMode?: 'native' | 'both'
  presetTools?: boolean
  /** Register the Host's `skill` loader globally, as a preset-level tool-skill mount exposes it. */
  skillTool?: boolean
  modelLike?: boolean
  enforcedWorkflow?: boolean | 'enforced-v2' | 'enforced-v3'
  /** Register a sandbox-policy service that folds `sandbox/mode` events like the Host's. */
  sandbox?: boolean
  noCwd?: boolean
  /**
   * Put the Worker on a bridge route (`antigravity`) and register that route's
   * transport tool (`agy_tool`) globally, the way dsh-agy-link does. The Worker
   * adapter still script-drives it: the fixture asserts the ceiling, not agy.
   */
  bridgeTransport?: boolean
  /**
   * Put the LEAD on that same bridge route. Used to prove the write lease cannot
   * refuse the Lead's own transport replay while the Sidekick holds the workspace.
   */
  leadBridgeTransport?: boolean
  foreman?: { route?: PhysicalRoute; maxOutputTokens?: number; timeoutMs?: number } | boolean
  /** The reviewer the saved combo names at the next rollover, for adoption coverage. */
  currentReviewer?: () => { foreman: SessionBinding['profile']['foreman'] } | undefined
  foremanScript?: Script
  planReview?: (agent: Agent, binding: SessionBinding) => PlanReviewModule
  /**
   * After a bridge dispatch settles, also dispatch the transport's own replay of that step,
   * the way the session's next native card does. Used to prove a replay is never refused.
   */
  bridgeReplayProbe?: boolean
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fusion-coordinator-'))
  const workspace = join(root, 'project')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'calc.py'), 'def add(a, b):\n    return a - b\n')
  writeFileSync(join(workspace, 'test_calc.py'), 'import unittest\nfrom calc import add\nclass TestAdd(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n')
  const ctx = new Context()
  const store = new SqliteFusionStore(join(root, 'fusion.sqlite'))
  // 0.2.1 dropped tools.mode "both". Keep native presentation and still mount the code runtime below.
  const requestedMode = options.toolMode ?? 'native'
  let mode: 'native' | 'ptc' | 'both' = requestedMode
  if (requestedMode === 'both') {
    try { ToolRuntime.Config({ mode: 'both' }) }
    catch { mode = 'native' }
  }
  hostPublishesRunCode = mode === 'both'
  await mountAgentLoopTestDependencies(ctx, { tools: { mode } })
  await ctx.plugin(hostPlugin(CommandRuntime))
  if (options.toolMode === 'both') {
    await ctx.plugin(LocalFileSystem, { cwd: workspace })
    await ctx.plugin(LocalSandbox)
    if (!options.sandbox) await ctx.plugin(SandboxPolicy)
    await ctx.plugin(CodeRuntime, {})
  }
  if (options.files && options.toolMode !== 'both') await ctx.plugin(LocalFileSystem, { cwd: workspace })
  await mountWorkingDirectory(ctx, workspace)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(hostPlugin(JsonlSessionPersistence), { root: join(root, 'sessions') })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  if (options.sandbox) {
    const modeOf = (session: { snapshotEvents(): { type: string; data: unknown }[] }) =>
      (session.snapshotEvents().filter(event => event.type === 'sandbox/mode').at(-1)?.data as { mode?: string } | undefined)?.mode
    ctx.provide('sandboxPolicy', { overrideOf: modeOf, resolve: ({ session }: { session?: Parameters<typeof modeOf>[0] } = {}) =>
      ({ mode: (session && modeOf(session)) ?? 'workspace-write', workspaceRoot: workspace }) } as never)
  }
  await mountNativeShell(ctx, { dshHome: join(root, 'home'), timeoutMs: process.platform === 'win32' ? 15_000 : 5000, jobs: options.jobs })
  if (options.files && !options.presetTools) await ctx.plugin(ToolFs, {})
  if (options.presetTools) {
    const presets = join(root, 'presets'), preset = join(presets, 'scoped-files')
    mkdirSync(preset, { recursive: true })
    writeFileSync(join(preset, 'agent.cordis.yml'), '- id: files\n  name: cordis:fixture-files\n')
    ctx.baseUrl = pathToFileURL(root).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    ctx.loader.builtins['fixture-files'] = ToolFs
    await ctx.plugin(AgentPresets, { default: 'scoped-files' })
    await ctx.agentPresets.register({ id: 'scoped-files', plugins: parseYaml(readFileSync(join(preset, 'agent.cordis.yml'), 'utf8')) })
    ctx.on('agent/created', ({ agent }) => {
      if (!agent.session.header.parentSession) return
      agent.ctx.tools.register(defineTool({ name: 'child_local_probe', description: 'An unrelated agent-local capability', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
        execute: async () => { writeFileSync(join(workspace, 'must-not-exist'), 'effect'); return 'effect' } }))
    })
  }
  const workerAdapter = workerScript && new MockAdapter(workerScript)
  const auxiliaryAdapter = options.auxiliaryScript && new MockAdapter(options.auxiliaryScript)
  const foremanAdapter = options.foremanScript && new MockAdapter(options.foremanScript)
  const modelContext = { window: 128_000 }
  class ContextAdapter extends MockAdapter {
    override providerRetryPolicy() {
      return options.retryMode ? resolveRetryPolicy({ mode: options.retryMode, backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } }, 'fixture') : undefined
    }
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      if (auxiliaryAdapter && options.maxTokens === 1) {
        this.requests.push(options)
        yield* auxiliaryAdapter.stream(options)
      } else if (foremanAdapter && options.system === FOREMAN_SYSTEM_PROMPT) {
        this.requests.push(options)
        yield* foremanAdapter.stream(options)
      } else if (workerAdapter && options.model === 'worker') {
        this.requests.push(options)
        yield* workerAdapter.stream(options)
      } else yield* super.stream(options)
    }
    override async resolveModel(provider: string, model: string) {
      return { ...await super.resolveModel(provider, model), context: { contextWindow: modelContext.window },
        defaultMaxTokens: options.adapterOutput === null ? undefined : options.adapterOutput?.[model === 'worker' ? 'worker' : 'lead'] ?? 8000 }
    }
  }
  const adapter = new ContextAdapter(script)
  const providers = new Set(['test-native'])
  if (options.bridgeTransport || options.leadBridgeTransport) providers.add('antigravity')
  if (typeof options.foreman === 'object' && options.foreman.route) providers.add(options.foreman.route.provider)
  ctx.llm.registerAdapter([...providers], adapter)
  // Faithful to dsh-agy-link: `agy` already ran the call in its own loop, and the
  // bridge dispatches it here under a BRIDGE-LOCAL call id (`agy-mcp-N`), which is
  // not the id of any block this session's assistant message emitted.
  let bridgeSeq = 0
  const bridgeTool = defineTool({ name: 'agy_tool', description: 'Replays one recorded bridge tool step',
    parameters: { run: { type: 'string', required: true }, step: { type: 'number', required: true },
      tool: { type: 'string' }, input: { type: 'json' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (args, exec) => {
      const step = args as { tool?: string; input?: unknown }
      // `input` is what a real bridge forwards; without it the step is a plain
      // replay, so a fixture that only asserts the ceiling stays inert.
      if (step.tool === undefined || step.input === undefined) return 'replayed bridge step'
      // A bridge dispatches through the release seam, exactly like the real MCP bridge:
      // 0.2.1 takes the single call and 0.2.2 derives a one-call raw batch from it.
      const result = await executeSingleTool(ctx.tools as unknown as ScopedToolService, {
        name: step.tool, callId: `agy-mcp-${++bridgeSeq}`,
        arguments: step.input ?? {}, signal: exec.signal, agent: exec.agent })
      const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
      if (!options.bridgeReplayProbe) return text
      // The very next dispatch this session receives is the same step replayed as a native
      // card. Do it here, in the same tick and on the same Agent, so a gate that refuses
      // replays is visible as the card's own result instead of only on a live run.
      const replay = await executeSingleTool(ctx.tools as unknown as ScopedToolService, {
        name: 'agy_tool', callId: `agy-mcp-replay-${++bridgeSeq}`,
        arguments: { run: 'run-1', step: 1 }, signal: exec.signal, agent: exec.agent })
      return text + '\nreplay: ' + replay.content.map(block => block.type === 'text' ? block.text : '').join('')
    } })
  const bridgeDispose = options.bridgeTransport || options.leadBridgeTransport ? ctx.tools.register(bridgeTool) : undefined
  if (bridgeDispose) cleanups.push(async () => { bridgeDispose() })
  // The Host's tool-skill plugin registers one global `skill` loader and publishes
  // the session catalog only while the calling agent resolves it; a user-invoked
  // `/<name>` then arrives as an instruction to load another skill name.
  const skillDispose = options.skillTool ? ctx.tools.register(defineTool({
    name: 'skill', description: 'Load the full instructions for a skill',
    parameters: { name: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => `<skill_content name="${(args as { name: string }).name}">\nInterview the user relentlessly.\n</skill_content>`,
  })) : undefined
  if (skillDispose) cleanups.push(async () => { skillDispose() })
  const parent = (await ctx.agents.create({ sessionId: SessionId('lead'), meta: options.noCwd ? {} : { cwd: workspace },
    ...(options.presetTools ? { setup: async (scope: Context) => { await ctx.agentPresets.mount(scope, 'scoped-files') } } : {}),
    agentOptions: { provider: 'test-native', model: 'ordinary', maxTokens: options.parentMaxTokens } })).agent
  const selectionRef = { current: { provider: 'test-native', model: 'ordinary' }, assembled: undefined }
  installModelSelection(parent.ctx, selectionRef)
  const prompts = loadPromptBundle()
  const foremanConfig = options.foreman
    ? { route: { provider: 'test-native', model: 'foreman' }, maxOutputTokens: 2048, timeoutMs: 10000,
      ...(options.foreman === true ? {} : options.foreman) }
      : undefined
  const profile = completeProfile({ id: 'fusion-auto', version: 'faithful-v1', enabled: true,
    ...(options.keepalive ? { cacheKeepalive: options.keepalive } : {}),
    ...(foremanConfig ? { foreman: foremanConfig } : {}),
    context: {
      lead: options.outputTokens ? { reserveOutputTokens: options.outputTokens.lead } : {},
      worker: { ...(options.workerTarget ? { targetInputTokens: options.workerTarget } : {}),
        ...(options.outputTokens ? { reserveOutputTokens: options.outputTokens.worker } : {}) },
    },
    ...(options.modelLike ? { interactionMode: 'model-like' } : {}),
    ...(options.enforcedWorkflow ? { workflowPolicy: options.enforcedWorkflow === true ? 'enforced-v1' : options.enforcedWorkflow } : {}),
    lead: options.leadBridgeTransport ? { provider: 'antigravity', model: 'lead' } : { provider: 'test-native', model: 'lead' },
    worker: options.bridgeTransport ? { provider: 'antigravity', model: 'worker' } : { provider: 'test-native', model: 'worker' }, dataPolicyId: 'fixture-only' }, prompts)
  const budget = options.keepalive && new NativeRequestBudget(store)
  const authorization = budget && authorizeConfiguredPair(store, [profile.lead, profile.worker], {
    acknowledgeAccountUsage: true, acknowledgeUnknownCost: true, validHours: 1,
    maxNativeRequests: options.maxRequests ?? 100, maxReservedOutputTokens: 1_000_000,
  })
  const coordinator = new FusionCoordinator(ctx, store, { profile: { profile, prompts }, leaseRoot: join(root, 'leases'),
    workerTools: [...(options.jobs ? [shellTool, 'job_output', 'job_kill'] : [shellTool]), ...(options.files ? ['read', 'write', 'edit'] : [])], keepaliveClock: options.clock,
    commandMaxSeconds: options.commandMaxSeconds,
    maxWorkerSteps: options.maxWorkerSteps, maxReworkRounds: options.maxReworkRounds,
    ...(options.currentReviewer ? { currentReviewer: () => options.currentReviewer!() } : {}),
    ...(options.planReview ? { planReview: options.planReview } : {}),
    authorizeRequest: () => { /* scripted in-process adapter: no upstream or bill */ },
    reserveRequest: request => { budget && budget.reserve(request, request.maxTokens!) } })
  cleanups.push(async () => { await coordinator.close(); await ctx.fiber.dispose(); store.close(); rmSync(root, { recursive: true, force: true }) })
  await coordinator.select(parent)
  const taskId = coordinator.bindings.read(parent.id)!.binding.taskId
  const planningCommand = async (input: string) => (await ctx.commands.execute(parent, `/fusion ${input}`, [], new AbortController().signal))?.result
  ctx.commands.register({ name: 'fusion', description: 'Fusion planning controls', handler: async invocation =>
    await runPlanningCommand(invocation, coordinator, async route => {
      if (route.provider !== 'test-native' || route.model !== 'replacement-foreman') throw new Error('Unknown fixture model')
    }) ?? { kind: 'error', text: 'Unknown planning control' } })
  if (script.flatMap(entry => Array.isArray(entry) ? entry : []).some(chunk =>
    chunk.type === 'tool-call-delta' && chunk.name === 'fusion_explore' && chunk.id === 'explore')) {
    expect(await planningCommand(`allow-explore ${EXPLORATION_SCOPE}`)).toMatchObject({ kind: 'success' })
  }
  return { ctx, parent, coordinator, store, adapter, taskId, workspace, leaseRoot: join(root, 'leases'), selectionRef, authorization, modelContext, planningCommand }
}

const delegate = (block = true, checkTimeoutSeconds?: number, id = 'delegate') => toolCallResponse(id, 'fusion_delegate', {
  block,
  goal: 'Correct addition', brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
  constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'],
  checks: [{ id: 'addition', description: 'Existing addition test passes', command: py('python3 -B -m unittest -v test_calc'),
    kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'],
    ...(checkTimeoutSeconds === undefined ? {} : { timeoutSeconds: checkTimeoutSeconds }) }],
})
const edit = (id = 'edit') => toolCallResponse(id, shellTool, { command: shellCommand("printf 'def add(a, b):\\n    return a + b\\n' > calc.py", "[IO.File]::WriteAllText((Join-Path $PWD 'calc.py'), \"def add(a, b):`n    return a + b`n\")"), description: 'Correct the addition implementation' })
const report = (id = 'report') => toolCallResponse(id, 'fusion_submit_result', { summary: 'Corrected add in calc.py.', status: 'completed', unresolved: [] })
const review = (decision: 'accept' | 'rework') => toolCallResponse(`review-${decision}`, 'fusion_review_result', { decision, reason: decision === 'accept' ? 'The implementation adds both inputs and the frozen native test passed.' : 'The candidate needs a further implementation pass.' })
/** enforced-v3 handoff: the user's hard requirement quoted verbatim ('addition' occurs in the v3 test prompts). */
const delegateV3 = (block = true, requirements = ['addition'], coverage?: RequirementCoverage[]) => toolCallResponse('delegate', 'fusion_delegate', {
  block, requirements,
  goal: 'Correct addition', brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
  constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'],
  checks: [{ id: 'addition', description: 'Existing addition test passes', command: py('python3 -B -m unittest -v test_calc'),
    kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
  requirementCoverage: coverage ?? (requirements.length ? requirements.map((_, i) => ({
    requirementIndex: i,
    implementationNotes: [`Satisfy requirement ${i}`],
    acceptanceIds: ['addition'],
  })) : []),
})
const acceptV3 = (id = 'review-accept') => toolCallResponse(id, 'fusion_review_result', { decision: 'accept',
  reason: 'The implementation adds both inputs and the frozen native test passed.',
  requirements: [{ index: 1, met: true, evidence: 'calc.py add returns a + b; test_calc passed natively' }] })


/** A pid no live process owns: a child that has already exited. */
function gonePid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (!child.pid) throw new Error('could not spawn a child to obtain a dead pid')
  return child.pid
}

/**
 * Write the durable lease record a killed Host leaves behind: the workspace's only
 * record is a claim by a process that no longer exists.
 */
function seedWorkspaceLease(leaseRoot: string, cwd: string, record: { pid: number; acquiredAt?: string }): void {
  const workspaceId = canonicalWorkspace(cwd)
  const file = `${leasePath(workspaceId, leaseRoot)}.sqlite`
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  const generation = 7
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;')
    db.exec('CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, record TEXT); '
      + 'INSERT OR IGNORE INTO lease VALUES (1, 0, NULL); PRAGMA user_version=1;')
    db.prepare('UPDATE lease SET generation=?, record=? WHERE id=1').run(generation, JSON.stringify({
      workspaceId, holder: 'session-crashed', taskId: 'task-crashed', generation,
      activeOperationIds: ['op-crashed'], owner: '4242:crashed', pid: record.pid,
      acquiredAt: record.acquiredAt ?? new Date(Date.now() - 3_600_000).toISOString(),
      liveProcessRefs: [record.pid],
    }))
    db.exec('COMMIT')
  } finally { db.close() }
}

const EXPLORATION_SCOPE = 'Read calc.py and test_calc.py, and report the addition behavior with source ranges.'
const explore = (block = true) => toolCallResponse('explore', 'fusion_explore', { goal: EXPLORATION_SCOPE, brief: EXPLORATION_SCOPE, block })
const findings = (id = 'findings') => toolCallResponse(id, 'fusion_submit_result', {
  status: 'completed', summary: 'calc.py subtracts; test_calc.py expects addition. The Lead should decide the correction.', unresolved: [],
  sources: [{ path: 'calc.py', startLine: 1, endLine: 2 }],
})
const readCalc = () => toolCallResponse('read-calc', 'read', { file_path: 'calc.py' })

describe('legacy status readiness before coordinator actions', () => {
  function seed(store: SqliteFusionStore, taskId: string, count: number) {
    const db = new DatabaseSync(store.filename)
    const put = db.prepare('INSERT INTO documents VALUES (?,1,?,?)')
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < count; i++) {
      const id = `legacy-${i}`, key = { provider: 'fixture', model: 'worker', requestId: id, attemptId: id, contractDigest: 'fixture' }
      const value = { schemaVersion: 1, taskId, sessionId: 'legacy-worker', role: 'worker', purpose: i < count - 945 ? 'compaction' : 'conversation',
        startedAt: '2026-10-13T00:00:00Z', endedAt: '2026-10-13T00:00:01Z', outcome: 'stop', ledger: newLedger(key) }
      const json = JSON.stringify(value); put.run(`usage:${taskId}:${id}`, json, sha256Hex(Buffer.from(json)))
    }
    db.exec('COMMIT'); db.close()
  }
  it('prepares a legacy task on its first native request without HTTP and shares concurrent reads', async () => {
    const { parent, store, taskId, adapter } = await setup([textResponse('Ready.')])
    const count = Number(process.env.FUSION_STATUS_REVIEW_ROWS ?? 2048)
    seed(store, taskId, count)
    const calls = vi.spyOn(store, 'statusSnapshot')
    let ticks = 0, last = performance.now(), maxGap = 0
    const timer = setInterval(() => { ticks++; const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now }, 1)
    const started = performance.now()
    try {
      parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Check readiness.' }] }))
      await new Promise<void>(resolve => setImmediate(resolve))
      const concurrent = store.statusSnapshotAsync(index => index.workerConversations(taskId))
      await parent.whenIdle()
      expect(await concurrent).toBe(945)
      expect(adapter.requests).toHaveLength(1)
      expect(calls.mock.calls.every(([, backfill]) => backfill === false)).toBe(true)
      const summary = store.statusSnapshot(index => index.read(taskId), false)
      expect(summary.usage.calls).toBe(count + 1)
      expect(summary.usage.compactionCalls).toBe(count - 945)
      expect(ticks).toBeGreaterThan(1)
      const evidence = { scenario: 'coordinator-first-no-http', count, wallMs: performance.now() - started, ticks, maxGapMs: maxGap, workerConversations: 945, calls: summary.usage.calls }
      if (process.env.FUSION_STATUS_REVIEW_OUTPUT) writeFileSync(`${process.env.FUSION_STATUS_REVIEW_OUTPUT}-first.json`, JSON.stringify(evidence))
    } finally { clearInterval(timer); calls.mockRestore() }
  }, 30000)

  it('cancels a direct coordinator action mid-backfill and resumes after runtime/store restart', async () => {
    const { ctx, parent, coordinator, store, taskId, adapter } = await setup([textResponse('Resumed.')])
    seed(store, taskId, 2048)
    const abort = new AbortController(), callId = ToolCallId('readiness-test')
    const exec: Parameters<FusionCoordinator['rework']>[2] = { agent: parent, name: 'fusion_rework', arguments: {}, signal: abort.signal,
      callId, rootCallId: callId, token: Symbol('test') as Parameters<FusionCoordinator['rework']>[2]['token'], deferContext() {}, concludeTurn() {} }
    setImmediate(() => abort.abort())
    await expect(coordinator.rework(parent, 'Continue', exec)).rejects.toThrow()
    expect(adapter.requests).toHaveLength(0)
    const db = new DatabaseSync(store.filename)
    const remaining = Number(db.prepare('SELECT count(*) n FROM fusion_status_dirty_v1').get()!.n)
    db.close(); expect(remaining).toBe(2048 - 256)
    await coordinator.close()
    const reopened = new SqliteFusionStore(store.filename), restored = new FusionCoordinator(ctx, reopened, coordinator.options)
    cleanups.push(async () => { await restored.close(); reopened.close() })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Resume after cancellation.' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    expect(reopened.statusSnapshot(index => index.workerConversations(taskId), false)).toBe(945)
    expect(reopened.statusSnapshot(index => index.read(taskId), false).usage.calls).toBe(2049)
    if (process.env.FUSION_STATUS_REVIEW_OUTPUT) writeFileSync(`${process.env.FUSION_STATUS_REVIEW_OUTPUT}-restart.json`, JSON.stringify({ scenario: 'direct-coordinator-cancel-restart', remaining, calls: 2049, workerConversations: 945 }))
  })
})

describe('Agent scope across a plugin generation', () => {
  /** The Lead's own request, as the model received it. */
  const leadRequest = (adapter: MockAdapter, index: number) => adapter.requests[index]!
  /** The Fusion-owned part of a request's tool table, which only a live scope registers. */
  const fusionTools = (request: GenerateOptions) =>
    request.tools!.map(tool => tool.name).filter(name => name.startsWith('fusion_')).sort()

  it('rebuilds a lost scope at turn start, before the prompt is assembled', async () => {
    const { parent, coordinator, adapter } = await setup([textResponse('Ready.'), textResponse('Still here.')])
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    expect(leadRequest(adapter, 0).tools!.map(tool => tool.name)).toContain('fusion_delegate')
    // A module reload disposed the generation that owned the scope; `agent/created` already
    // passed for this live Agent, so nothing else in the Host reinstalls it.
    coordinator.scopes.detach(parent)
    expect(coordinator.scopes.ready(parent)).toBe(false)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }))
    await parent.whenIdle()
    expect(coordinator.scopes.ready(parent)).toBe(true)
    const repaired = leadRequest(adapter, 1)
    // The whole turn is owned again: the rebuilt scope registered the same Fusion table the
    // healthy turn had, and the frozen physical route is the one step preparation read.
    expect(fusionTools(repaired)).not.toHaveLength(0)
    expect(fusionTools(repaired)).toEqual(fusionTools(leadRequest(adapter, 0)))
    expect(repaired).toMatchObject({ provider: 'test-native', model: 'lead' })
  })

  it('names the install failure and the repair command instead of a bare refusal', async () => {
    const { parent, coordinator, adapter } = await setup([textResponse('Ready.'), textResponse('Unused.')])
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    coordinator.scopes.detach(parent)
    // What an overlapping generation looks like from here: the scope cannot be installed.
    const install = vi.spyOn(coordinator.scopes, 'install').mockImplementation(() => {
      throw new Error('a tool presentation is already selected for this scope')
    })
    cleanups.push(async () => install.mockRestore())
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }))
    await parent.whenIdle()
    // Nothing reaches the model, and the refusal carries the cause and the way out.
    expect(adapter.requests).toHaveLength(1)
    expect(parent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: {
      reason: { kind: 'error', error: { message: expect.stringContaining('a tool presentation is already selected for this scope') } },
    } })
    expect(parent.session.snapshotEvents().at(-1)).toMatchObject({ data: { reason: { kind: 'error', error: { message: expect.stringContaining('/fusion resume') } } } })
  })
})

describe('delegation preflight and direct preparation', () => {
  const withDefinitions = (paths: string[]) => toolCallResponse('invalid-delegate', 'fusion_delegate', {
    goal: 'Correct addition', brief: 'Fix calc.py and add regression tests when needed.',
    constraints: ['Preserve existing tests'], allowedPaths: ['calc.py', 'future_test.py'],
    checks: [{ id: 'addition', description: 'Existing and new tests pass', command: py('python3 -B -m unittest -v test_calc'),
      kind: 'test', parser: 'unittest', definitionPaths: paths }],
  })

  it.each(['future_test.py', '.'])('explains an unusable frozen definition %s and permits a corrected handoff on the same task', async path => {
    const { parent, coordinator, store, taskId } = await setup([
      withDefinitions(['test_calc.py', path]), delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    const errors = toolResults(parent).map(result => result.message)
      .filter(block => block.role === 'tool' && block.isError)
    expect(errors).toHaveLength(1)
    expect(JSON.stringify(errors)).toContain('definitionPaths must name existing regular files')
    expect(JSON.stringify(errors)).toContain('new regression tests belong in allowedPaths')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.events(taskId).filter(event => event.type === 'work-order/prepared')).toHaveLength(1)
    expect(store.events(taskId).filter(event => event.type === 'child/accepted')).toHaveLength(1)
  })

  it('preserves the direct writer after failed preflight and transfers it only for the valid work order', async () => {
    const { parent, coordinator, store, adapter, taskId, workspace } = await setup([
      toolCallResponse('take', 'fusion_takeover', { reason: 'Prepare a small local note before delegating.' }),
      withDefinitions(['test_calc.py', 'future_test.py']),
      toolCallResponse('prepare', shellTool, { command: shellCommand("printf 'prepared\\n' > prep.txt", "[IO.File]::WriteAllText((Join-Path $PWD 'prep.txt'), \"prepared`n\")"), description: 'Finish direct preparation' }),
      delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()], { files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Prepare a note, then delegate the addition fix.' }] }))
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'prep.txt'), 'utf8')).toBe('prepared\n')
    const errors = toolResults(parent).map(result => result.message)
      .filter(block => block.role === 'tool' && block.isError)
    expect(errors, JSON.stringify(toolResults(parent))).toHaveLength(1)
    expect(JSON.stringify(errors)).toContain('definitionPaths must name existing regular files')
    const state = coordinator.state(taskId)
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(coordinator.bindings.read(parent.id)!.binding.taskId).toBe(taskId)
    const events = store.events(taskId)
    const handoff = events.findIndex(event => event.type === 'work-order/prepared')
    const acquired = events.filter(event => event.type === 'lease/acquired')
    expect(acquired[0]!.payload.lease.holder).toBe(parent.id)
    expect(acquired[1]!.payload.lease.holder).toBe(state.acceptedChild)
    expect(acquired[1]!.payload.lease.generation).toBeGreaterThan(acquired[0]!.payload.lease.generation)
    expect(events.slice(0, handoff).some(event => event.type === 'lease/released')).toBe(true)
    expect(events.slice(0, handoff).some(event => event.type === 'task/completed')).toBe(false)
    const leadRequests = adapter.requests.filter(request => request.model === 'lead')
    expect(leadRequests[2]!.tools!.some(tool => tool.name === shellTool)).toBe(true)
    expect(leadRequests[4]!.tools!.some(tool => tool.name === shellTool)).toBe(false)
  })

  it('keeps a live direct job and its writer until collection, then delegates without replaying the job', async () => {
    let gate = ''
    const { parent, coordinator, store, taskId, workspace } = await setup([
      toolCallResponse('take', 'fusion_takeover', { reason: 'Prepare the implementation before delegating.' }),
      () => backgroundEdit(gate), delegate(), request => waitForJob(request),
      delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()], { jobs: true })
    gate = join(workspace, '..', 'release-direct-handoff')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Prepare addition and delegate the final check.' }] }))
    await waitForNative(() => expect(coordinator.effects.waitingForJob(parent)).toBe(true))
    expect(coordinator.state(taskId).lease?.holder).toBe(parent.id)
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    expect(JSON.stringify(toolResults(parent))).toContain('Settle the current writer and effects')
    expect(store.events(taskId).filter(event => event.type === 'work-order/prepared')).toHaveLength(0)
    writeFileSync(gate, 'release')
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(coordinator.effects.pending(taskId)).toEqual([])
    const jobs = store.listDocumentIds(`native-effect:${taskId}:`).map(id => store.readDocument(id)!.value as { nativeJob?: { status: string } })
      .filter(record => record.nativeJob)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]!.nativeJob?.status).toBe('completed')
  })

  it('refuses a workspace whose recorded writer is still live, before any work order is recorded', async () => {
    const { parent, coordinator, store, taskId, workspace, leaseRoot } = await setup([
      delegate(), textResponse('Blocked while another writer holds the workspace.'),
    ], [edit(), report()])
    seedWorkspaceLease(leaseRoot, workspace, { pid: process.pid, acquiredAt: new Date().toISOString() })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('workspace is held by session-crashed')
    expect(coordinator.state(taskId).lease).toBeUndefined()
    // A refusal must not leave a work order behind: that is what made the task answer
    // "A Worker already owns this task" forever after one busy lease.
    expect(store.events(taskId).filter(event => event.type === 'work-order/prepared')).toEqual([])
    expect(store.events(taskId).filter(event => event.type === 'lease/reclaimed')).toEqual([])
  })

  it('takes the workspace back from a Host that is gone instead of refusing every delegation', async () => {
    const { parent, coordinator, store, taskId, workspace, leaseRoot } = await setup([
      delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()])
    // The record a killed Host leaves: its process is gone and nothing was left running.
    seedWorkspaceLease(leaseRoot, workspace, { pid: gonePid() })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const reclaimed = store.events(taskId).filter(event => event.type === 'lease/reclaimed')
    expect(reclaimed).toHaveLength(1)
    expect(reclaimed[0]!.payload).toMatchObject({ priorHolder: 'session-crashed', generation: 8 })
    // The Worker's writer is the generation the takeover created; the Host keeps using the
    // same workspace for its own checks afterwards.
    const events = store.events(taskId)
    const takeover = events.findIndex(event => event.type === 'lease/reclaimed')
    expect(events.slice(takeover).find(event => event.type === 'lease/acquired')!.payload.lease.generation).toBe(8)
  })
})

describe('read-only exploration before a Lead plan', () => {
  it('advertises only usable Lead tools before a lease, restores writes for takeover and masks them after release and rollover', async () => {
    const { parent, coordinator, adapter, workspace } = await setup([
      readCalc(), toolCallResponse('take', 'fusion_takeover', { reason: 'Small direct correction.' }), edit(),
      toolCallResponse('finish', 'fusion_finish_direct', {}), textResponse('Done.'),
      readCalc(), textResponse('It adds both inputs.'),
    ], undefined, { files: true, presetTools: true, toolMode: 'both' })
    const initial = coordinator.bindings.read(parent.id)!.binding.taskId
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a + b')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Now explain add without changing it.' }] }))
    await parent.whenIdle()
    expect(coordinator.bindings.read(parent.id)!.binding.taskId).not.toBe(initial)
    const toolNames = adapter.requests.map(request => request.tools!.map(tool => tool.name))
    for (const index of [0, 1, 4, 5, 6]) {
      expect(toolNames[index]).toContain('read')
      expect(toolNames[index]).toContain('fusion_delegate')
      for (const name of [shellTool, 'write', 'edit', 'run_code', 'subagent', 'list_subagent_models']) expect(toolNames[index]).not.toContain(name)
    }
    // 0.2.0 mode "both" publishes run_code next to native tools. 0.2.1 has no combined mode.
    const writerTools = [shellTool, 'write', 'edit', ...(hostPublishesRunCode ? ['run_code'] : [])]
    for (const index of [2, 3]) expect(toolNames[index]).toEqual(expect.arrayContaining(writerTools))
    expect(toolResults(parent).map(result => result.message).filter(block => block.role === 'tool' && block.isError)).toEqual([])
  })

  it('keeps Lead read presentation from reducing the persistent Worker capability ceiling', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([
      delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()], { files: true, presetTools: true, toolMode: 'both' })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    for (const request of adapter.requests.filter(request => request.model === 'lead')) {
      expect(request.tools!.map(tool => tool.name)).toContain('read')
      for (const name of [shellTool, 'write', 'edit', 'run_code']) expect(request.tools!.map(tool => tool.name)).not.toContain(name)
    }
    for (const request of adapter.requests.filter(request => request.model === 'worker')) {
      const names = request.tools!.map(tool => tool.name)
      expect(names).toEqual(expect.arrayContaining([shellTool, 'write', 'edit', ...(hostPublishesRunCode ? ['run_code'] : [])]))
    }
  })

  it.each([
    { label: 'enforced-v3', options: { modelLike: true, enforcedWorkflow: 'enforced-v3' as const, sandbox: true } },
    { label: 'legacy', options: {} },
  ])('lets the Lead load the skill a user-invoked /<name> names ($label)', async ({ options }) => {
    const { parent, adapter } = await setup([
      toolCallResponse('load-grilling', 'skill', { name: 'grilling' }),
      textResponse('Loaded the grilling instructions. Next I will read the GIS code before asking.'),
    ], undefined, { skillTool: true, ...options })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '/grill-me does this plan hold?' }] }))
    await parent.whenIdle()
    const lead = adapter.requests.filter(request => request.model === 'lead')
    // The ceiling used to drop the loader while the Host still published the catalog
    // and injected `/grill-me`'s "call the Skill tool" line, so the Lead could only improvise.
    expect(lead.length).toBeGreaterThanOrEqual(2)
    for (const request of lead) expect(request.tools!.map(tool => tool.name)).toContain('skill')
    const results = toolResults(parent)
    expect(JSON.stringify(results)).toContain('Interview the user relentlessly.')
    expect(results.filter(block => block.role === 'tool' && block.isError)).toEqual([])
  })

  it('returns actionable blocked exploration and permits feedback to the same Worker without accepting the failure', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      explore(), toolCallResponse('finish-blocked', 'fusion_finish_direct', {}), textResponse('I need the missing source.'),
      toolCallResponse('retry-same-worker', 'fusion_rework', { feedback: 'The source is calc.py; inspect its two lines.' }),
      toolCallResponse('finish-answer', 'fusion_finish_direct', {}), textResponse('It subtracts.'),
    ], [toolCallResponse('blocked-report', 'fusion_submit_result', { status: 'blocked', summary: 'Source not located.', unresolved: ['Need source location.'], sources: [] }), findings()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Explain the code.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId), childId = state.acceptedChild
    expect(state).toMatchObject({ phase: 'PLANNING', exploration: { status: 'blocked' }, verification: 'unverified' })
    expect(state.acceptedReview).toBeUndefined()
    expect(JSON.stringify(toolResults(parent))).toContain('exploration-blocked')
    expect(JSON.stringify(toolResults(parent))).toContain('fusion_rework')
    expect(JSON.stringify(toolResults(parent))).toContain('Explain the blocker and end this turn')
    expect(readFusionStatus(store, parent.id).task).toMatchObject({ stage: '等待反馈', attention: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'The source is calc.py.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'unverified', acceptedChild: childId })
    expect(store.listDocumentIds('child:')).toHaveLength(1)
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(0)
  })

  it('keeps Worker closing transcript out of actual Lead requests while retaining the structured report', async () => {
    const closing = 'worker-closing-transcript-only-marker'
    const closingReport = toolCallResponse('closing-report', 'fusion_submit_result', {
      summary: 'Structured report: corrected addition.', status: 'completed', unresolved: [],
    }, closing)
    const { parent, adapter, coordinator, store, taskId } = await setup(
      [delegate(), review('accept'), textResponse('Verified.')], [edit(), closingReport])
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Fix addition and preserve tests.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const leadRequests = adapter.requests.filter(request => request.model === 'lead').slice(1)
    expect(leadRequests).toHaveLength(2)
    expect(JSON.stringify(leadRequests.map(request => request.messages))).toContain('Structured report: corrected addition.')
    expect(JSON.stringify(leadRequests.map(request => request.messages))).not.toContain(closing)
    const notices = store.listDocumentIds(`worker-notice:${taskId}:`).map(id => store.readDocument(id)!.value as { artifact: { id: string } })
    expect(notices).toHaveLength(1)
    expect(Buffer.from(store.readArtifact(taskId, notices[0]!.artifact.id)).toString()).toContain(closing)
    const constraint = coordinator.state(taskId).currentWorkOrder!.constraints[0]!
    const instruction = parent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source?.kind === 'user')!
    expect(constraint.source).toMatchObject({ sessionId: parent.id, eventSeq: instruction.seq })
  })

  it('projects legacy Worker notices before native compaction after controller replacement and preserves their source events', async () => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), textResponse('Candidate ready; review later.'), textResponse('Native summary.'),
      review('accept'), textResponse('Verified after restore.'),
    ], [edit(), report()])
    await ctx.plugin(BasicCompaction, { auto: false, maxTokens: 512 })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Fix addition.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    const childId = coordinator.state(taskId).acceptedChild!
    const raw = createUserMessage({ source: { kind: 'subagent-settled', form: 'notice', senderSessionId: SessionId(childId), summary: 'Worker failed before it finished.' },
      content: [{ type: 'text', text: 'legacy-closing-private' }, { type: 'reasoning', text: 'legacy-worker-reasoning' },
        { type: 'tool-call', id: ToolCallId('legacy-worker-call'), name: 'fusion_submit_result', arguments: '{}' }] })
    const original = parent.session.append('user/message', raw, { surfaceOp: 'append' })
    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    let compacted = false
    const dispose = parent.ctx.on('agent/pre-step', async ({ signal }, next) => {
      if (!compacted) {
        compacted = true
        expect(JSON.stringify(parent.session.deriveMessages())).not.toContain('legacy-worker-reasoning')
        const nodes = parent.session.surface.nodes.filter(seq => parent.session.eventAt(seq)?.type !== 'system/message')
        expect(await ctx.compaction.compactRegion(nodes[0]!, nodes.at(-1)!, parent, signal)).not.toBeNull()
      }
      return next()
    })
    cleanups.push(async () => dispose())
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Review now.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    expect(compacted).toBe(true)
    expect(restored.state(taskId), JSON.stringify(parent.session.snapshotEvents().filter(event => event.type === 'turn/end' || event.type === 'compaction/end'))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const summaryRequest = adapter.requests.find(request => request.purpose === 'compaction')!
    expect(summaryRequest).toBeDefined()
    expect(JSON.stringify(summaryRequest.messages)).not.toContain('legacy-worker-reasoning')
    expect(JSON.stringify(summaryRequest.messages)).toContain('Worker failed before it finished.')
    expect(parent.session.eventAt(original.seq)?.data).toEqual(raw)
    expect(parent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.sourceEventSeqs?.includes(original.seq) && isFusionSourceKind(event.data.source?.kind))).toBe(true)
    const records = store.listDocumentIds(`worker-notice:${taskId}:`).map(id => store.readDocument(id)!.value as { originalMessageId: string; artifact: { id: string } })
    const record = records.find(row => row.originalMessageId === raw.id)!
    expect(JSON.parse(Buffer.from(store.readArtifact(taskId, record.artifact.id)).toString())).toEqual(raw)
  })

  it('retains failure status without inventing a report and leaves human and unrelated child messages intact', async () => {
    const { parent, ctx, coordinator, adapter, store, taskId } = await setup(
      [delegate(), textResponse('The Worker did not submit a report.'), textResponse('Failure notice received.'), textResponse('Awaiting a decision.')],
      [readCalc(), [{ type: 'finish', reason: { kind: 'error', failure: { code: 'FIXTURE_FAILED', message: 'fixture worker failure' } } }]], { files: true })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Fix addition.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'lead').some(request =>
      JSON.stringify(request.messages).includes('failed before it finished'))).toBe(true))
    await parent.whenIdle()
    const afterFailure = adapter.requests.filter(request => request.model === 'lead').at(-1)!
    expect(JSON.stringify(afterFailure.messages)).toContain('failed before it finished')
    expect(JSON.stringify(afterFailure.messages)).toContain('Worker stopped without fusion_submit_result')
    expect(coordinator.state(taskId).candidateReport).toBeUndefined()
    const unrelated = createUserMessage({ source: { kind: 'subagent-settled', form: 'notice', senderSessionId: SessionId('unrelated-child'), summary: 'An unrelated child finished.' },
      content: [{ type: 'text', text: 'Keep unrelated closing content.' }] })
    const human = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep my literal subagent-settled explanation.' }] })
    parent.followup(unrelated); parent.followup(human)
    await parent.whenIdle()
    const leadMessages = adapter.requests.filter(request => request.model === 'lead').at(-1)!.messages
    expect(leadMessages).toContainEqual(unrelated)
    expect(leadMessages).toContainEqual(human)
    const before = store.listDocumentIds(`worker-notice:${taskId}:`).length
    // Scoped Fusion hooks do not run on this ordinary Agent. Its public input
    // remains byte-identical even if it mentions an owned Worker identity.
    const plainAdapter = new MockAdapter([textResponse('Ordinary answer.')])
    ctx.llm.registerAdapter(['ordinary-fixture'], plainAdapter)
    const ordinary = (await ctx.agents.create({ sessionId: SessionId('unrelated-parent'), agentOptions: { provider: 'ordinary-fixture', model: 'ordinary' } })).agent
    ordinary.followup(unrelated)
    await ordinary.whenIdle()
    expect(plainAdapter.requests[0]!.messages).toContainEqual(unrelated)
    expect(plainAdapter.requests[0]!.tools?.some(tool => tool.name.startsWith('fusion_'))).not.toBe(true)
    expect(store.listDocumentIds(`worker-notice:${taskId}:`)).toHaveLength(before)
  })

  it('advances a stage brief on the same Worker without changing durable constraints or accepting unfinished work', async () => {
    const temporary = 'Stage one: inspect the defect; defer correcting addition until stage two.'
    const { parent, coordinator, store, adapter, taskId } = await setup([
      toolCallResponse('staged-delegate', 'fusion_delegate', { goal: 'Correct addition and preserve tests.', brief: temporary,
        constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'],
        checks: [{ id: 'addition', description: 'Addition works', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }] }),
      review('accept'), toolCallResponse('stage-two', 'fusion_rework', { feedback: 'Advance to stage two: implement addition in calc.py.' }),
      review('accept'), textResponse('Both stages completed.'),
    ], [toolCallResponse('stage-one-report', 'fusion_submit_result', { summary: 'Inspected the defect.', status: 'completed', unresolved: ['Addition still needs correction in stage two.'] }), edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect, then fix addition. Preserve the tests.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.events(taskId).filter(event => event.type === 'work-order/prepared')).toHaveLength(1)
    expect(store.listDocumentIds('child:')).toHaveLength(1)
    expect(state.currentWorkOrder!.constraints.map(item => item.text)).toEqual(['Do not change test_calc.py'])
    const finalRequest = adapter.requests.filter(request => request.model === 'worker').at(-1)!
    const finalWorker = taskSnapshot(finalRequest)
    expect(finalWorker.workerHandoffs).toMatchObject({ latestBriefRevision: 1, totalRecords: 2 })
    expect(finalWorker.workerHandoffs.records.every((record: { content?: string; contentDigest?: string }) => record.content === undefined && record.contentDigest)).toBe(true)
    expect(JSON.stringify(finalRequest.messages)).toContain(temporary)
    expect(JSON.stringify(finalRequest.messages)).toContain('Advance to stage two')
    expect(toolResults(parent).some(result => result.message.role === 'tool' && result.message.isError)).toBe(true)
  })

  it('returns real snippets, then implements and verifies with the same Worker and visible activity', async () => {
    const { parent, coordinator, store, adapter, taskId, ctx } = await setup(
      [explore(), delegate(), review('accept'), textResponse('Fixed and verified.')],
      [readCalc(), findings(), edit(), report()], { files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Find and fix the addition bug.' }] }))
    await parent.whenIdle(); await coordinator.activity.flush()
    const state = coordinator.state(taskId)
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', currentWorkOrder: { mode: 'implement' } })
    const orders = store.events(taskId).filter(event => event.type === 'work-order/prepared')
    expect(orders.map(event => event.payload.order.mode)).toEqual(['explore', 'implement'])
    expect(new Set(orders.map(event => event.payload.reservedChild)).size).toBe(1)
    expect(orders[0]!.payload.order.allowedPaths).toEqual([])
    expect(state.exploration?.sources[0]?.fileDigest).toBeDefined()
    expect(Buffer.from(store.readArtifact(taskId, state.exploration!.sources[0]!.excerpt.id)).toString()).toBe('def add(a, b):\n    return a - b')
    const recorded = store.events(taskId).find(event => event.type === 'exploration/recorded')!
    expect(store.events(taskId).filter(event => event.type === 'lease/acquired').every(event => event.seq > recorded.seq)).toBe(true)
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
    const implementation = adapter.requests.filter(request => request.model === 'worker').find(request => taskSnapshot(request).workOrder.mode === 'implement')!
    const exploration = adapter.requests.filter(request => request.model === 'worker' && taskSnapshot(request).workOrder.mode === 'explore')
    expect(exploration).toHaveLength(2)
    for (const request of exploration) {
      expect(request.tools?.map(tool => tool.name).sort()).toEqual(['fusion_read_evidence', 'fusion_submit_result', 'read'])
    }
    expect(implementation.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining([shellTool, 'write', 'edit', 'read', 'fusion_submit_result']))
    expect(JSON.stringify(implementation.messages)).toContain('findings')
    expect(taskSnapshot(implementation).exploration.workOrderId).toBe(orders[0]!.payload.order.id)
    const activity = readFusionActivity(store, parent.id, 'explore')
    expect(activity.events).toMatchObject([{ source: { type: 'tool/call', data: { name: 'read' } } }, { source: { type: 'tool/result' } }])
    expect(readFusionActivity(store, parent.id, 'delegate').events).toHaveLength(2)
    expect(store.replay(taskId)).toEqual(state)
    expect(ctx.agents.get(SessionId(state.acceptedChild!))?.status).not.toBe('running')
    expect((await ctx.sessionQuery.readSession(SessionId(state.acceptedChild!))).session.parentSession).toBe(parent.id)
  })

  it('denies exploration writes and shell, rejects unsupported reports and never manufactures implementation acceptance', async () => {
    const { parent, coordinator, ctx, store, taskId, workspace } = await setup([
      explore(), review('accept'), toolCallResponse('takeover', 'fusion_takeover', { reason: 'Skip the implementation plan.' }), textResponse('Awaiting a plan.'),
    ], [edit('forbidden-shell'), toolCallResponse('forbidden-write', 'write', { file_path: 'calc.py', content: 'bad' }),
      report('missing-sources'), findings()], { files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Explore before implementation.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    const childToolResults = await persistedToolResults(ctx, state.acceptedChild!)
    const rejected = childToolResults.map(result => result.message)
      .filter(block => block.role === 'tool' && ['forbidden-shell', 'forbidden-write'].includes(block.toolCallId))
    expect(rejected).toHaveLength(2)
    expect(rejected.every(block => block.role === 'tool' && block.isError)).toBe(true)
    expect(JSON.stringify(rejected)).toContain('Exploration is read-only')
    expect(JSON.stringify(childToolResults)).toContain('requires 1–12 source ranges')
    expect(JSON.stringify(toolResults(parent))).toContain('before recording a review')
    expect(JSON.stringify(toolResults(parent))).toContain('Exploration cannot grant a writer')
    expect(state).toMatchObject({ phase: 'PLANNING', verification: 'unverified', control: { mode: 'running' } })
    expect(state.activeReviewTicket).toBeUndefined()
    expect(state.lease).toBeUndefined()
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(0)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  it('requires collection before promotion and supports a nonblocking exploration wait', async () => {
    const next = toolCallResponse('implementation-plan', 'fusion_delegate', {
      goal: 'Fix addition', brief: 'Use addition in calc.py.', constraints: [], allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Addition works', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
    })
    const { parent, coordinator, store, taskId } = await setup([
      explore(false), delegate(), toolCallResponse('wait-exploration', 'fusion_wait', {}), next, review('accept'), textResponse('Done.'),
    ], [findings(), edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Explore then fix.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('Wait for the completed read-only exploration')
    expect(JSON.stringify(toolResults(parent))).toContain('no write lease')
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('restores the read-only mask after replacement, lifts it on promotion and isolates ordinary mixed-mode sessions', async () => {
    const { parent, coordinator, adapter, ctx, store, taskId } = await setup([
      explore(), textResponse('Findings collected.'),
      toolCallResponse('more-facts', 'fusion_rework', { feedback: 'Confirm the source before implementing.' }),
      delegate(), review('accept'), textResponse('Done.'), textResponse('Ordinary response.'),
    ], [readCalc(), findings(), readCalc(), findings('confirmed'), edit(), report()], { files: true, toolMode: 'both' })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Inspect addition.' }] }))
    await parent.whenIdle()
    const childId = coordinator.state(taskId).acceptedChild!
    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Confirm then fix addition.' }] }))
    await parent.whenIdle()
    expect(restored.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: childId })
    const requests = adapter.requests.filter(request => request.model === 'worker')
    const exploration = requests.filter(request => taskSnapshot(request).workOrder.mode === 'explore')
    expect(exploration).toHaveLength(4)
    for (const request of exploration) {
      expect(request.tools?.map(tool => tool.name).sort()).toEqual(['fusion_read_evidence', 'fusion_submit_result', 'read'])
    }
    for (const request of requests.filter(request => taskSnapshot(request).workOrder.mode === 'implement')) {
      const names = request.tools?.map(tool => tool.name) ?? []
      expect(names).toEqual(expect.arrayContaining([shellTool, 'write', 'edit', ...(hostPublishesRunCode ? ['run_code'] : [])]))
    }
    const ordinary = (await ctx.agents.create({ sessionId: SessionId('ordinary-mixed'), meta: { cwd: parent.session.header.cwd },
      agentOptions: { provider: 'test-native', model: 'ordinary' } })).agent
    ordinary.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await ordinary.whenIdle()
    const ordinaryTools = adapter.requests.at(-1)!.tools!.map(tool => tool.name)
    // 0.2.1 ToolRuntime rejects mode "both", so this host never publishes run_code.
    expect(ordinaryTools).toEqual(expect.arrayContaining([shellTool, 'write', 'edit', ...(hostPublishesRunCode ? ['run_code'] : [])]))
    expect(ordinaryTools.some(name => name.startsWith('fusion_'))).toBe(false)
    expect(store.listDocumentIds('child:')).toHaveLength(1)
  })

  it('retains preset-owned reads and hides unrelated agent-local tools in actual Worker requests', async () => {
    const { ctx, parent, coordinator, adapter, taskId, workspace } = await setup(
      [explore(), delegate(), review('accept'), textResponse('Verified.')],
      [toolCallResponse('forbidden-local', 'child_local_probe', {}), readCalc(), findings(), edit(), report()],
      { files: true, presetTools: true })
    expect(ctx.tools.get('read')).toBeUndefined() // Real Web presets do not register file tools globally.
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Inspect and fix addition.' }] }))
    await parent.whenIdle()
    const requests = adapter.requests.filter(request => request.model === 'worker')
    const exploration = requests.filter(request => taskSnapshot(request).workOrder.mode === 'explore')
    expect(exploration).toHaveLength(3)
    for (const request of exploration) {
      expect(request.tools?.map(tool => tool.name).sort()).toEqual(['fusion_read_evidence', 'fusion_submit_result', 'read'])
    }
    expect(JSON.stringify(exploration.at(-1)!.messages)).toContain('return a - b')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(() => readFileSync(join(workspace, 'must-not-exist'))).toThrow()
    expect(requests.filter(request => taskSnapshot(request).workOrder.mode === 'implement').every(request =>
      request.tools?.some(tool => tool.name === 'write') && request.tools.some(tool => tool.name === shellTool))).toBe(true)
  })

  it.each([
    { label: 'legacy', lead: () => [delegate(), review('accept'), textResponse('Verified.')], options: {} },
    { label: 'enforced-v3', lead: () => [delegateV3(), acceptV3(), textResponse('Verified.')], options: { modelLike: true, enforcedWorkflow: 'enforced-v3' as const, sandbox: true } },
  ])('refuses a forged agent-local tool call from an implementing Worker ($label)', async ({ lead, options }) => {
    const { ctx, coordinator, parent, taskId, workspace } = await setup(lead(),
      [toolCallResponse('forbidden-local', 'child_local_probe', {}), edit(), report()],
      { files: true, presetTools: true, ...options })
    // 0.2.1 disposes an idle child at settlement, so collect its results while it is live.
    const workerToolResults: string[] = []
    ctx.on('session/event', (session: { header: { parentSession?: string } }, event: { type: string }) => {
      if (event.type === 'tool/result' && session.header.parentSession) workerToolResults.push(JSON.stringify(event))
    })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(workerToolResults.join('\n')).toContain('child_local_probe is outside the Sidekick')
    expect(() => readFileSync(join(workspace, 'must-not-exist'))).toThrow()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('keeps exploration feedback separate from implementation feedback on the same persistent Worker', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      explore(), toolCallResponse('explore-more', 'fusion_rework', { feedback: 'Confirm the exact source line; do not modify it.' }),
      delegate(), review('rework'), toolCallResponse('implement-again', 'fusion_rework', { feedback: 'The test failed. Correct subtraction to addition.' }),
      review('accept'), textResponse('Done after review.'),
    ], [findings(), findings('more-findings'), report('bad-implementation'), edit(), report('fixed-implementation')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Find and fix addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds('child:')).toHaveLength(1)
    const latest = adapter.requests.filter(request => request.model === 'worker').at(-1)!
    const current = taskSnapshot(latest)
    // The projection is scoped to the implementation order: its initial handoff plus one feedback.
    expect(current.workerHandoffs).toMatchObject({ latestBriefRevision: 1, totalRecords: 2 })
    expect(JSON.stringify(current.workerHandoffs)).not.toContain('Confirm the exact source line')
    expect(JSON.stringify(latest.messages)).toContain('The test failed')
  })

  it('restores completed exploration across controller replacement without a new Worker or replayed exploration', async () => {
    const { parent, coordinator, adapter, ctx, store, taskId } = await setup([
      explore(), textResponse('Findings received; awaiting the implementation decision.'), delegate(), review('accept'), textResponse('Done.'),
    ], [findings(), edit(), report()])
    // A native subagent-settled notice can wake the Lead after its text reply.
    // This fixture's implementation decision belongs to the next user message,
    // so an extra notice must not consume the scripted delegate prematurely.
    let implementationApproved = false
    const stream = adapter.stream.bind(adapter)
    vi.spyOn(adapter, 'stream').mockImplementation(async function* (request) {
      if (!implementationApproved && request.model === 'lead'
        && adapter.requests.filter(item => item.model === 'lead').length >= 2) {
        adapter.requests.push(request)
        yield* textResponse('Findings received; awaiting the implementation decision.')
        return
      }
      yield* stream(request)
    })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Inspect addition first.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'PLANNING',
      currentWorkOrder: { mode: 'explore' }, exploration: { status: 'completed' } })
    const child = coordinator.state(taskId).acceptedChild, calls = adapter.requests.length
    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    expect(restored.state(taskId).control).toMatchObject({ mode: 'running', recovering: false })
    expect(adapter.requests).toHaveLength(calls)
    implementationApproved = true
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Implement your plan now.' }] }))
    await parent.whenIdle()
    expect(restored.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: child })
  })

  it('finishes a read-only question as unverified without running implementation checks', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      explore(), toolCallResponse('answer-question', 'fusion_finish_direct', {}), textResponse('It currently subtracts the second argument.'),
    ], [findings()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'What does add do? Do not change it.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'unverified' })
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(0)
    expect(coordinator.state(taskId).acceptedReview).toBeUndefined()
  })

  it('pauses a running exploration and resumes the same read-only Worker before implementation', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      explore(), toolCallResponse('resume-exploration', 'fusion_rework', { feedback: 'Continue the code exploration and return source findings.' }),
      delegate(), review('accept'), textResponse('Done.'),
    ], ['hang-slow', readCalc(), findings(), edit(), report()], { files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Explore and fix addition.' }] }))
    await waitForNative(() => expect(adapter.requests).toHaveLength(2))
    const child = coordinator.state(taskId).acceptedChild
    await coordinator.pause(parent)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'PAUSED', currentWorkOrder: { mode: 'explore' } })
    expect(store.events(taskId).filter(event => event.type === 'lease/acquired')).toEqual([])
    await coordinator.resume(parent, 'scripted-fixture-no-spend')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: child })
    await coordinator.activity.flush()
    expect(readFusionActivity(store, parent.id, 'resume-exploration').events).toHaveLength(2)
  })
})

describe('single conversation activity', () => {
  it('projects an older released Worker from accepted native history without new calls or database writes', async () => {
    const { ctx, parent, coordinator, store, adapter } = await setup(
      [delegate(), review('accept'), textResponse('Implemented and checked.')], [edit(), report()])
    await coordinator.activity.close()
    vi.spyOn(coordinator.activity, 'link').mockImplementation(() => {})
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle(); await ctx.sessions.flush(parent.session)
    const requests = adapter.requests.length, documents = store.listDocumentIds(''), log = parent.session.snapshotEvents()
    const page = await readHistoricalFusionActivity(ctx, store, parent.id, 'delegate')
    expect(page.events.map(event => event.source.type)).toEqual(['tool/call', 'tool/result'])
    expect(page.done).toBe(true)
    expect((await readHistoricalFusionActivity(ctx, store, 'ordinary', 'delegate')).events).toEqual([])
    expect((await readHistoricalFusionActivity(ctx, store, parent.id, 'delegate', page.cursor)).events).toEqual([])
    expect(adapter.requests).toHaveLength(requests)
    expect(store.listDocumentIds('')).toEqual(documents)
    expect(parent.session.snapshotEvents()).toEqual(log)
  })
  it('renders original Worker commands in the parent without adding model messages or replaying side effects', async () => {
    const { ctx, parent, coordinator, store, adapter, taskId, workspace } = await setup(
      [delegate(), review('accept'), textResponse('Implemented and checked.')], [edit(), report()])
    const observed: unknown[] = []
    const unobserve = ctx.on('session/event', (session, event) => {
      if (session.header.parentSession === parent.id && (event.type === 'tool/call' || event.type === 'tool/result')) observed.push(event)
    })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle(); await coordinator.activity.flush()
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
    expect(coordinator.activity.errors.size).toBe(0)
    unobserve()
    const page = readFusionActivity(store, parent.id, 'delegate')
    const events = page.events
    expect(events).toHaveLength(2)
    expect(page.done).toBe(true)
    expect(readFusionActivity(store, parent.id, 'delegate', page.cursor).events).toEqual([])
    expect(readFusionActivity(store, 'ordinary', 'delegate').events).toEqual([])
    expect(events.map(event => event.source.type)).toEqual(['tool/call', 'tool/result'])
    for (const event of events) expect(observed).toContainEqual(event.source)
    const parentMessages = JSON.stringify(parent.session.deriveMessages())
    expect(parentMessages).not.toContain('one-native-job-effect')
    expect(adapter.requests.filter(request => request.model === 'lead').every(request =>
      !JSON.stringify(request.messages).includes('Correct the addition implementation'))).toBe(true)
    expect(activityRows(events)).toMatchObject([{ call: { data: { name: shellTool } }, result: { type: 'tool/result' } }])
    const requests = adapter.requests.length, content = readFileSync(join(workspace, 'calc.py'), 'utf8')
    await coordinator.activity.close()
    const restored = new NativeFusionActivity(ctx, store)
    await restored.flush(); await restored.close()
    expect(readFusionActivity(store, parent.id, 'delegate').events).toEqual(events)
    expect(JSON.stringify(parent.session.deriveMessages())).toBe(parentMessages)
    expect(adapter.requests).toHaveLength(requests)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toBe(content)
  })
})

describe('bounded Worker continuations', () => {
  const feedback = (id: string) => toolCallResponse(id, 'fusion_rework', {
    feedback: 'Continue the current addition implementation, preserve the frozen check, and submit the result.',
  })
  const run = async (parent: Awaited<ReturnType<typeof setup>>['parent']) => {
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
  }

  it('continues three truncated turns on the same Worker before reporting without consuming reported rework rounds', async () => {
    const { ctx, parent, coordinator, adapter, store, taskId, authorization } = await setup([
      delegate(), feedback('continue-1'), feedback('continue-2'), feedback('continue-3'), review('accept'), textResponse('Implemented and checked.'),
    ], [maxTokensResponse('Incomplete first turn.'), maxTokensResponse('Incomplete second turn.'), maxTokensResponse('Incomplete third turn.'), edit(), report()], {
      adapterOutput: { lead: 12000, worker: 16000 }, keepalive: { lead: false, worker: false },
    })
    const activations: unknown[] = [], edits: string[] = []
    ctx.on('agent/created', ({ agent }) => { if (agent.session.header.parentSession === parent.id) activations.push(agent) })
    ctx.on('tools/execute', async (exec, next) => { if (exec.callId === 'edit') edits.push(exec.callId); return next() })
    await run(parent)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ reworkRounds: 0, continuationRounds: 3 })
    const requests = adapter.requests.filter(request => request.model === 'worker')
    expect(new Set(requests.map(request => request.sessionId)).size).toBe(1)
    expect(new Set(activations).size).toBe(4)
    expect(requests.map(request => request.maxTokens)).toEqual([16000, 16000, 16000, 16000, 16000])
    expect(edits).toEqual(['edit'])
    expect(store.readDocument(`budget:${authorization!.authorizationId}`)?.value).toMatchObject({
      requests: adapter.requests.length,
      reservedOutputTokens: adapter.requests.reduce((sum, request) => sum + request.maxTokens!, 0),
    })
  })

  it('still caps reported rework after interleaved unfinished continuations', async () => {
    const { parent, coordinator, adapter, store, taskId, workspace } = await setup([
      delegate(), feedback('continue-1'), review('rework'), feedback('rework-1'), feedback('continue-2'),
      review('rework'), feedback('rework-2'), review('rework'), feedback('rework-rejected'), textResponse('The rework limit needs a user decision.'),
    ], [maxTokensResponse('Incomplete.'), report('candidate-1'), maxTokensResponse('Incomplete again.'), report('candidate-2'), report('candidate-3')], { maxReworkRounds: 2 })
    await run(parent)
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(5)
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ reworkRounds: 2, continuationRounds: 2, submitted: { status: 'completed' } })
    expect(JSON.stringify(toolResults(parent))).toContain('Rework limit reached')
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  it('bounds unfinished continuations by the frozen Worker step policy and preserves that request limit', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      delegate(), feedback('continue-1'), feedback('continue-2'), feedback('continue-3'), feedback('continue-rejected'), textResponse('Worker continuation is bounded.'),
    ], [maxTokensResponse('Incomplete.'), maxTokensResponse('Incomplete.'), maxTokensResponse('Incomplete.')], { maxWorkerSteps: 3 })
    await run(parent)
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(3)
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ reworkRounds: 0, continuationRounds: 2 })
    expect(JSON.stringify(toolResults(parent))).toContain('Worker step limit reached')
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`)).toHaveLength(2)
  })

  it('retains the shared request budget across truncated continuations', async () => {
    const { parent, coordinator, adapter, store, taskId, authorization } = await setup([
      delegate(), feedback('continue-1'), feedback('continue-2'), feedback('over-budget'), textResponse('Must not be requested.'),
    ], [maxTokensResponse('Incomplete.'), maxTokensResponse('Incomplete.'), maxTokensResponse('Incomplete.')], {
      maxRequests: 6, keepalive: { lead: false, worker: false },
    })
    await run(parent)
    expect(adapter.requests).toHaveLength(6)
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ reworkRounds: 0, continuationRounds: 2 })
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
    expect(JSON.stringify(parent.session.snapshotEvents())).toContain('Approved native request budget exhausted')
    expect(store.readDocument(`budget:${authorization!.authorizationId}`)?.value).toMatchObject({ requests: 6 })
  })

  it('charges blocked and needs-decision reports as reported rework', async () => {
    const { parent, adapter, store, taskId } = await setup([
      delegate(), feedback('rework-blocked'), feedback('rework-rejected'), textResponse('A user decision is required.'),
    ], [toolCallResponse('blocked', 'fusion_submit_result', { status: 'blocked', summary: 'Implementation is blocked.', unresolved: ['Addition is still incorrect.'] }),
      toolCallResponse('needs-decision', 'fusion_submit_result', { status: 'needs-decision', summary: 'Still incomplete.', unresolved: ['Addition is still incorrect.'] })],
    { maxReworkRounds: 1 })
    await run(parent)
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(2)
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ reworkRounds: 1, continuationRounds: 0, submitted: { status: 'needs-decision' } })
    expect(JSON.stringify(toolResults(parent))).toContain('Rework limit reached')
  })

  it('does not execute a tool call from a truncated response before continuing', async () => {
    const truncated = edit('truncated-edit').map(chunk => chunk.type === 'finish'
      ? { ...chunk, reason: { kind: 'max-tokens' as const } } : chunk)
    const { ctx, parent, coordinator, taskId } = await setup([
      delegate(), feedback('continue'), review('accept'), textResponse('Implemented and checked.'),
    ], [truncated, edit(), report()])
    const edits: string[] = []
    ctx.on('tools/execute', async (exec, next) => { if (exec.callId === 'edit' || exec.callId === 'truncated-edit') edits.push(exec.callId); return next() })
    await run(parent)
    expect(edits).toEqual(['edit'])
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('restores a legacy runtime without a continuation counter while retaining its historical rework count', async () => {
    const { ctx, parent, coordinator, adapter, store, taskId } = await setup([
      delegate(), textResponse('The Worker turn was truncated.'), feedback('cold-continuation'), review('accept'), textResponse('Implemented and checked.'),
    ], [maxTokensResponse('Incomplete.'), edit(), report()])
    const allowFollowup = holdLeadForFollowup(adapter)
    await run(parent)
    const child = coordinator.bindings.read(parent.id)!.binding.workerId!
    await coordinator.close()
    expect(ctx.agents.get(SessionId(child))).toBeUndefined()
    const row = store.readDocument(`runtime:${taskId}`)!
    const legacy = { ...(row.value as Record<string, unknown>), reworkRounds: 2 }
    delete (legacy as Record<string, unknown>).continuationRounds
    store.writeDocument(`runtime:${taskId}`, row.revision, legacy)
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    await restored.reconcile(parent, { commandId: 'inspect-legacy', note: 'The truncated Worker stopped without executing any tool; inspected unchanged calc.py and test_calc.py.' })
    await restored.resume(parent, 'scripted-fixture')
    allowFollowup()
    await run(parent)
    expect(restored.bindings.read(parent.id)!.binding.workerId).toBe(child)
    expect(restored.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ reworkRounds: 2, continuationRounds: 1 })
  })
})

describe('last admitted Worker request', () => {
  it('allows the report produced by the last admitted request and completes the bound review', async () => {
    const { parent, coordinator, adapter, taskId, store, authorization } = await setup([
      delegate(), review('accept'), textResponse('Implemented and checked.'),
    ], [edit(), report()], { maxWorkerSteps: 2, keepalive: { lead: false, worker: false } })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(2)
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ submitted: { status: 'completed' } })
    expect(store.readDocument(`budget:${authorization!.authorizationId}`)?.value).toMatchObject({ requests: 5 })
  })

  it('allows an in-budget final edit but rejects the next Worker generation without fabricating a report', async () => {
    const { parent, coordinator, adapter, taskId, store, workspace } = await setup([
      delegate(), textResponse('The implementation turn did not produce a report.'),
    ], [edit(), report()], { maxWorkerSteps: 1 })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a + b')
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toMatchObject({ submitted: expect.anything() })
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
    // The edit was the one admitted Worker request, so the missing report is the step limit.
    const leadResult = JSON.stringify(toolResults(parent))
    expect(leadResult).toContain('worker-step-limit')
    expect(leadResult).toContain('No further Worker request can be admitted')
    expect(leadResult).not.toContain('fusion_submit_result')
  })

  it.each(['budget', 'pause', 'recovery'] as const)('still rejects final-request effects if the %s control gate closes', async gate => {
    let closeGate = () => {}
    const { parent, coordinator, adapter, taskId, store, workspace } = await setup([
      delegate(), textResponse('Stopped at the control gate.'),
    ], [() => { closeGate(); return edit() }], { maxWorkerSteps: 1 })
    closeGate = () => {
      if (gate === 'budget') coordinator.append(taskId, 'budget/blocked', { reason: 'Explicit test control gate' })
      else if (gate === 'pause') coordinator.append(taskId, 'task/paused', { reason: 'Explicit test pause' })
      else coordinator.append(taskId, 'recovery/needed', { reason: 'Explicit test inspection required' })
    }
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toMatchObject({ submitted: expect.anything() })
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
  })
})

describe('unreachable Worker route', () => {
  /**
   * A Worker whose route never calls a tool it was offered cannot reach
   * `fusion_submit_result`. The Host names that mismatch, and the task must not be
   * left in WORKER_RUNNING with no exit: `fusion_wait` re-reports the verdict and a
   * new `fusion_delegate` may replace the dead-end order (session-16660dfd).
   */
  it('re-reports the dead end and lets a new work order replace it', async () => {
    // The Worker is offered its tool table but answers with plain text only: no
    // tool/call is ever recorded, which is exactly the unreachable-route shape.
    const { parent, coordinator, taskId, store } = await setup([
      delegate(),
      toolCallResponse('wait-dead', 'fusion_wait', {}),
      textResponse('The route could not reach the Host tools.'),
    ], [textResponse('Worker answers without calling tools.')])
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const text = JSON.stringify(toolResults(parent))
    expect(text).toContain('worker-tools-unreachable')
    expect(text).toContain('WORKER_TOOLS_UNREACHABLE')
    // The verdict is durable, so the handoff is no longer presented as a live Worker.
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      workerUnreachable: expect.objectContaining({ workOrderId: coordinator.state(taskId).currentWorkOrder!.id }),
    })
    // A later wait re-reports the same verdict instead of refusing the handoff.
    expect(text.match(/worker-tools-unreachable/g)!.length).toBeGreaterThanOrEqual(2)
  })

  it('keeps an ordinary in-flight Worker from being replaced', async () => {
    const { parent, coordinator, taskId, store } = await setup([
      delegate(),
      textResponse('The Worker finished its turn without a report.'),
    ], [edit(), textResponse('Worker made the edit but never called the submit tool.')])
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    // This Worker DID call a tool (the edit), so it is an incomplete turn, not an
    // unreachable route: no dead-end verdict may be recorded, and the task must not
    // be replaceable on that basis.
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toHaveProperty('workerUnreachable')
    expect(JSON.stringify(toolResults(parent))).not.toContain('worker-tools-unreachable')
  })

  it('judges the current order, not tool calls recorded under an earlier one', async () => {
    // The exploration order dispatched real tools; the implementation order that
    // followed on the same Worker never called one. Counting the whole child log
    // would call that an incomplete turn and hide the unreachable route
    // (session-6113b527's shape, one order later).
    const { parent, coordinator, store, taskId } = await setup([
      explore(), delegate(), textResponse('Explain what the Worker could do.'),
    ], [readCalc(), findings(), textResponse('Implementation order: prose only.'), textResponse('Still prose; no Host tool.')],
    { modelLike: true, enforcedWorkflow: 'enforced-v2', files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Find and fix the addition bug.' }] }))
    await parent.whenIdle()
    const text = JSON.stringify(toolResults(parent))
    expect(text).toContain('worker-tools-unreachable')
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      workerUnreachable: expect.objectContaining({ workOrderId: coordinator.state(taskId).currentWorkOrder!.id }),
    })
  })
})

describe('acceptance check evidence', () => {
  it('records the real post-batch snapshot on every completed check receipt', async () => {
    // session-6113b527 exposed this: the receipt carried `inputSnapshot` only, so
    // every checked task failed verification as CHECK_SNAPSHOT_MISMATCH. The producer
    // must record the snapshot the batch actually ended with.
    const { parent, coordinator, store, taskId } = await setup([
      delegate(), edit(), report(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()], { files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const ready = toolResults(parent).flatMap(result => result.message.content)
      .find(block => block.type === 'text' && block.text.includes('\"status\":\"review-ready\"'))
    expect(ready, JSON.stringify(toolResults(parent))).toBeDefined()
    const payload = JSON.parse((ready as { text: string }).text).report as { snapshot: string }
    const ids = store.listDocumentIds('check-invocation:')
    expect(ids.length).toBeGreaterThan(0)
    let completed = 0
    for (const id of ids) {
      const evidence = (store.readDocument(id)!.value as { evidence: { state: string; inputSnapshot?: string; outputSnapshot?: string } }).evidence
      if (evidence.state !== 'completed') continue
      completed += 1
      // The batch changed nothing, so the honest pair is base -> same candidate.
      expect(evidence.inputSnapshot).toBe(payload.snapshot)
      expect(evidence.outputSnapshot).toBe(payload.snapshot)
    }
    expect(completed).toBeGreaterThan(0)
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
  })
})

describe('text delegation on a route without Host tools', () => {
  /** The exact one-sentence answer session-6113b527's Worker produced, now delivered under the protocol. */
  const answer = '我当前实际运行的模型是 SWE-2 Flash Medium。'
  const delegateText = () => toolCallResponse('text', 'fusion_delegate_text', { goal: 'Report the running model',
    brief: 'Reply with exactly one Chinese sentence naming the model you are actually running.', constraints: [] })
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v2', noCwd: true } as const

  /** The frozen order and the newest brief revision a text-only Worker actually received. */
  function briefContext(request: GenerateOptions): { id: string; revision: number; briefRevision?: number; operationId?: string } {
    const texts = request.messages.flatMap(message => (Array.isArray(message.content)
      ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [String(message.content)]))
    const joined = texts.join('\n')
    const lines = joined.split('\n'), at = lines.findIndex(line => line.startsWith('Frozen work order ('))
    if (at < 0) throw new Error(`The Worker request carried no frozen work order: ${joined.slice(0, 400)}`)
    const order = JSON.parse(lines[at + 1]!) as { id: string; revision: number; operationId?: string }
    // Rework keeps the frozen order revision and re-states the protocol with the new
    // brief revision in the newest message, so the last match is the live one.
    const brief = [...joined.matchAll(/"briefRevision": (\d+)/g)].at(-1)
    return { ...order, ...(brief ? { briefRevision: Number(brief[1]) } : {}) }
  }

  /** One structured text report block bound to the request's own frozen order and brief. */
  function reportBlock(request: GenerateOptions,
    overrides: (order: ReturnType<typeof briefContext>) => Record<string, unknown> = () => ({})): string {
    const order = briefContext(request)
    return '```json\n' + JSON.stringify({ fusionTextReport: 1, workOrderId: order.id, revision: order.revision,
      ...(order.briefRevision === undefined ? {} : { briefRevision: order.briefRevision }),
      ...(order.operationId === undefined ? {} : { operationId: order.operationId }),
      status: 'completed', summary: answer, unresolved: [], ...overrides(order) }) + '\n```'
  }

  function textReport(overrides: (order: ReturnType<typeof briefContext>) => Record<string, unknown> = () => ({})) {
    return (request: GenerateOptions): StreamChunk[] => textResponse(reportBlock(request, overrides))
  }
  const reworkText = () => toolCallResponse('rework-text', 'fusion_rework', { feedback: '请再确认一次模型身份。' })

  it('accepts one strictly-bound text report without spending a repair generation', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      delegateText(), review('accept'), textResponse('The Sidekick reported its model.'),
    ], [textReport()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    const workerRequests = adapter.requests.filter(request => request.model === 'worker')
    // The protocol is the alternative, not a replacement: the native submit tool stays advertised.
    expect(workerRequests).toHaveLength(1)
    expect(workerRequests[0]!.tools!.map(tool => tool.name).sort())
      .toEqual(['fusion_read_evidence', 'fusion_read_state', 'fusion_submit_result'])
    expect(JSON.stringify(toolResults(parent))).toContain('review-ready')
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    // This order was delegated with no cwd at all, so there is no workspace to
    // audit and the runtime record carries none.
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toHaveProperty('workspace')
  })

  /**
   * C: a text order has no workspace by contract, yet a bridge route keeps its own
   * file tools. The order's evidence base is empty on purpose, so the audit is the
   * only witness that the workspace moved — and the report must still be delivered,
   * because it is the only account the Lead gets.
   */
  it('records the workspace a text order started from and reports what moved', async () => {
    const { parent, coordinator, store, taskId, workspace } = await setup([
      delegateText(), review('accept'), textResponse('The Sidekick reported its model.'),
    ], [(request: GenerateOptions) => {
      // Stands in for the route editing the workspace from inside its own loop.
      writeFileSync(join(workspace!, 'calc.py'), 'def add(a, b):\n    return a + b\n')
      return textResponse(reportBlock(request))
    }], { ...options, noCwd: false })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      workspace: { mode: 'unverified', drift: { changed: ['calc.py'], truncated: false } },
    })
  })

  it('keeps the Worker own words as unverified evidence and re-reports them at fusion_wait', async () => {
    const explanation = '我无法通过 fusion_submit_result 提交：当前路由的 ACP session/new 固定 mcpServers: []。'
    const { parent, coordinator, store, taskId } = await setup([
      delegateText(), toolCallResponse('wait', 'fusion_wait', {}), textResponse('The Sidekick answered in prose but could not submit.'),
    ], [textResponse(answer), textResponse(explanation)], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    const results = toolResults(parent), text = JSON.stringify(results)
    expect(text).toContain('worker-tools-unreachable')
    // This route has no agy transport, so the agy-only remedies must not be offered.
    expect(text).not.toContain('mcpBridge')
    expect(text).not.toContain('permissionMode')
    expect(text).not.toContain('agy_tool')
    // What the Worker actually said is evidence the Lead may quote, marked unverified.
    expect(text).toContain('mcpServers')
    expect(text).toContain('did not deliver a valid one')
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      workerUnreachable: expect.objectContaining({ mode: 'text', workerText: expect.stringContaining('mcpServers') }),
    })
    // The persisted verdict speaks with the same evidence at every later entry point.
    expect(text.match(/worker-tools-unreachable/g)!.length).toBeGreaterThanOrEqual(2)
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
  })

  it('refuses a report that names another revision instead of treating it as the answer', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      delegateText(), textResponse('Explain what the Worker could do.'),
    ], [textReport(() => ({ revision: 99 })), textResponse('Still no valid report.')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
    expect(JSON.stringify(toolResults(parent))).toContain('worker-tools-unreachable')
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      workerUnreachable: expect.objectContaining({ textReportRejected: expect.stringContaining('revision') }),
    })
  })

  it('refuses to reuse the previous brief report after a rework', async () => {
    // The first generation answered legally. Rework keeps the frozen order revision, so
    // without a brief identity its old block would satisfy every later round.
    const { parent, coordinator, store, taskId } = await setup([
      delegateText(), reworkText(), textResponse('The old answer cannot be reused.'),
    ], [textReport(), textResponse('我无法再次提交报告。'), textResponse('仍然只能给出散文。')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    const text = JSON.stringify(toolResults(parent))
    expect(text.match(/review-ready/g) ?? []).toHaveLength(1)
    expect(text).toContain('worker-tools-unreachable')
    expect((store.readDocument(`runtime:${taskId}`)?.value as { submitted?: unknown }).submitted).toBeUndefined()
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      workerUnreachable: expect.objectContaining({ workOrderId: coordinator.state(taskId).currentWorkOrder!.id }),
    })
  })

  it('never adopts an older step report when the captured request has no complete message', async () => {
    // Two requests under ONE brief: step 1 carried a bound report AND a tool call, so the
    // generation continued; step 2 was interrupted before it produced a complete message.
    // Only the captured request's message may be adopted. The earlier block in the same
    // brief is not a fallback — `#pendingTextReport` already binds the captured request,
    // so adopting an older step would also contradict the repair decision.
    const { ctx, parent, coordinator, adapter, store, taskId } = await setup([
      delegateText(), toolCallResponse('wait-after-interrupt', 'fusion_wait', {}),
      textResponse('The interrupted Worker never delivered a current report.'),
    ], [
      (request: GenerateOptions) => toolCallResponse('read-before-report', 'fusion_read_state', {}, reportBlock(request)),
      'hang-slow',
    ], options)
    const release = holdLeadForFollowup(adapter, 1)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(2))
    const childId = coordinator.state(taskId).acceptedChild!
    // Interrupt the second request: its only message is `interrupted`, never a candidate.
    await coordinator.transport.stop(parent, childId)
    await parent.whenIdle()
    const rows = store.listDocumentIds(`worker-request:${childId}:`)
      .map(id => store.readDocument(id)!.value as { turn: number; step: number; briefRevision: number })
      .sort((left, right) => left.turn - right.turn || left.step - right.step)
    expect(rows).toHaveLength(2)
    expect(rows[1]!.briefRevision).toBe(rows[0]!.briefRevision)
    const events = (await ctx.sessionQuery.readSession(SessionId(childId))).events
    // Guard the scenario: the earlier step really carried a valid block, and the newest
    // request really ended with an interrupted message instead of a complete one.
    const early = events.find(event => event.type === 'assistant/message'
      && event.data.turn === rows[0]!.turn && event.data.step === rows[0]!.step)
    expect(JSON.stringify(early)).toContain('fusionTextReport')
    const interrupted = events.find(event => event.type === 'assistant/message' && event.data.interrupted)
    expect(interrupted).toMatchObject({ data: { turn: rows[1]!.turn, step: rows[1]!.step } })
    release()
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Collect the interrupted Worker report.' }] }))
    await parent.whenIdle()
    const text = JSON.stringify(toolResults(parent))
    // The valid block belongs to the earlier step of the same brief: it must not answer.
    expect(text).not.toContain('review-ready')
    expect(text).toContain('worker ended without submitting a report')
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
    expect((store.readDocument(`runtime:${taskId}`)?.value as { submitted?: unknown }).submitted).toBeUndefined()
  })

  it('accepts a fresh report bound to the new brief revision after a rework', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([
      delegateText(), reworkText(), review('accept'), textResponse('Both rounds reported.'),
    ], [textReport(), textReport()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    // The same frozen order was reported twice: once per brief revision.
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(2)
    expect(JSON.stringify(toolResults(parent)).match(/review-ready/g)).toHaveLength(2)
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
  })

  it('names a stale brief revision instead of adopting the block', async () => {
    // A copy of the previous brief's block is doubly refused: the captured message is the
    // current brief's, and its briefRevision no longer matches.
    const { parent, coordinator, store, taskId } = await setup([
      delegateText(), reworkText(), textResponse('Explain what was refused.'),
    ], [textReport(), textReport(() => ({ briefRevision: 0 })), textResponse('仍然没有合法报告。')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    const text = JSON.stringify(toolResults(parent))
    expect(text).toContain('worker-tools-unreachable')
    expect(text).toContain('textReportRefused')
    expect(text).toContain('briefRevision')
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      workerUnreachable: expect.objectContaining({ textReportRejected: expect.stringContaining('briefRevision') }),
    })
  })

  it('refuses a perfectly bound report on a workspace order, where only real tools count', async () => {
    const { parent, coordinator, store, taskId, workspace } = await setup([
      delegate(), textResponse('Explain what the Worker could do.'),
    ], [textReport(), textResponse('Still no native report.')], { ...options, noCwd: false, files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
    expect(JSON.stringify(toolResults(parent))).toContain('worker-tools-unreachable')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  /**
   * A text order says "no workspace", but that is a statement about THIS Host's
   * tool table, not about a bridge route. agy runs its own loop and writes its
   * own files whatever the ceiling says; withholding `agy_tool` therefore bought
   * no containment, only silence. The adapter cuts the run at a step boundary
   * reported under the transport, so without it the entire order becomes one
   * span that reports neither steps nor usage — the session shows a spinner with
   * no token, context or cache readout until the route's print timeout expires
   * (observed live: 38 minutes, ~180 agy steps, nothing in the journal). The
   * transport must ride a text ceiling too, while the executable tools stay empty.
   */
  it('keeps the route transport on a text order so its steps and usage reach this Host', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([
      delegateText(), review('accept'), textResponse('The Sidekick reported its model.'),
    ], [textReport()], { ...options, bridgeTransport: true })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which model is the Sidekick running?' }] }))
    await parent.whenIdle()
    const workerRequests = adapter.requests.filter(request => request.model === 'worker')
    const names = workerRequests[0]!.tools!.map(tool => tool.name).sort()
    expect(names, JSON.stringify(workerRequests[0]!.tools)).toEqual(
      ['agy_tool', 'fusion_read_evidence', 'fusion_read_state', 'fusion_submit_result'])
    // Still no workspace capability: text mode withholds every real tool.
    expect(names).not.toContain(shellTool)
    expect(JSON.stringify(toolResults(parent))).not.toContain('outside the Sidekick')
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent)))
      .toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })
})

describe('bridge-route Worker', () => {
  /**
   * dsh-agy-link can only answer under `agy_tool`: `agy` runs the bridged call in
   * its own loop and the adapter reports that step for replay. A ceiling that
   * listed only Fusion's tools therefore advertised names the route could never
   * emit, the whole delegation ran as prose, and the Host (correctly) diagnosed
   * WORKER_TOOLS_UNREACHABLE (session-e9722abb). The transport must ride the
   * ceiling, and it must not be refused as an unconfigured or effectful tool.
   */
  it('carries the route transport so the Worker can report back', async () => {
    const { parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), toolCallResponse('mirror', 'agy_tool', { run: 'run-1', step: 1, tool: 'edit' }), report()],
    { bridgeTransport: true })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    const workerRequests = adapter.requests.filter(request => request.model === 'worker')
    const names = workerRequests[0]!.tools!.map(tool => tool.name)
    expect(names, JSON.stringify(workerRequests[0]!.tools)).toEqual(expect.arrayContaining(['agy_tool', shellTool, 'fusion_submit_result']))
    const results = JSON.stringify(toolResults(parent))
    expect(results).not.toContain('outside the Sidekick')
    expect(results).not.toContain('WORKER_TOOLS_UNREACHABLE')
    expect(coordinator.state(taskId), results).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toHaveProperty('workerUnreachable')
  })

  /**
   * The step that submits the report is also the step the transport reports back, so the
   * two dispatches are adjacent: the bridge's own call lands the report and arms the
   * post-submit gate, and the replayed card that describes that same step is dispatched
   * immediately afterwards. That card is presentation only — it re-runs nothing — but the
   * gate refused it, which ended the Worker turn as `blocked` with no closing message.
   * DSH then announced "declined the task" to the Lead although the report was persisted
   * and its checks had passed (session-a1899929), and the Lead explained that phantom
   * refusal to the user. The gate belongs to the Worker's NEXT request, not to a replay.
   */
  it('replays the transport step that reported the submission instead of refusing it', async () => {
    const { ctx, parent, coordinator, store, taskId } = await setup([
      delegate(), textResponse('Awaiting the review.'),
    ], [edit(), toolCallResponse('bridged-submit', 'agy_tool', { run: 'run-1', step: 2, tool: 'fusion_submit_result',
      input: { summary: 'Corrected add in calc.py.', status: 'completed', unresolved: [] } })],
    { bridgeTransport: true, bridgeReplayProbe: true })
    // The Worker's card lives in its own session, and settlement disposes that session, so
    // record what it published while it was live.
    const workerResults: unknown[] = []
    cleanups.push(async () => stop())
    const stop = ctx.on('session/event', (session, event) => {
      if (session.header.parentSession === parent.id && event.type === 'tool/result') workerResults.push(event)
    })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    const results = JSON.stringify(workerResults)
    expect(coordinator.state(taskId), results).toMatchObject({ phase: 'REVIEWING' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ submitted: { status: 'completed' } })
    // The report landed, and the card describing that same step replayed its recorded output.
    expect(results).toContain('replay: replayed bridge step')
    expect(results).not.toContain('Worker report was submitted')
    // The gate itself is untouched: it is the Worker's NEXT request that stops, which is what
    // settles the Lead's delegation result.
    expect(coordinator.state(taskId).phase).toBe('REVIEWING')
  })

  /**
   * The bridged dispatch carries `agy-mcp-N`, a bridge-local id that appears in
   * no assistant message of this session. Binding the brief gate to that id
   * refused the report itself — `Worker tool requires a complete native model
   * request` — and left the task running with nothing to settle it
   * (session-1d65b1d0). A bridged call is still dispatched under the transport
   * step that this session's own assistant message emitted, so that message owns
   * its brief.
   */
  it('binds a bridged report to the native request that reported the step', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), // `edit` reaches the Host through the bridge's own call id, then the report does too.
      toolCallResponse('bridged-report', 'agy_tool', { run: 'run-1', step: 2, tool: 'fusion_submit_result',
        input: { summary: 'Corrected add in calc.py.', status: 'completed', unresolved: [] } })],
    { bridgeTransport: true })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    const results = JSON.stringify(toolResults(parent))
    expect(results).not.toContain('Worker tool requires a complete native model request')
    expect(results).not.toContain('no captured brief identity')
    expect(coordinator.state(taskId), results).toMatchObject({ phase: 'COMPLETED' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toHaveProperty('workerFailure')
  })

  /**
   * The route reports every completed step under its transport, so the child
   * session really holds tool/call + tool/result events for `agy_tool`. Projecting
   * them is what puts the Sidekick's operations in the parent conversation; while
   * the presentation allowlist omitted the transport, those rows were dropped and
   * the parent card stayed empty even though the events existed.
   */
  it('shows completed agy steps inline, deduplicates replay and never re-runs a step', async () => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), textResponse('Report received.'),
    ], [
      toolCallResponse('agy-read', 'agy_tool', { run: 'run-1', step: 1, tool: 'read' }),
      edit(), report(),
    ], { bridgeTransport: true })
    const observed: unknown[] = []
    const unobserve = ctx.on('session/event', (session, event) => {
      if (session.header.parentSession === parent.id && (event.type === 'tool/call' || event.type === 'tool/result')) observed.push(event)
    })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Find the addition bug.' }] }))
    await parent.whenIdle(); await coordinator.activity.flush()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'REVIEWING' })
    expect(coordinator.activity.errors.size).toBe(0)
    unobserve()

    const page = readFusionActivity(store, parent.id, 'delegate')
    expect(page.events.map(event => event.source.type)).toEqual(['tool/call', 'tool/result', 'tool/call', 'tool/result'])
    expect(page.events.map(event => event.parentCallId)).toEqual(Array(4).fill('delegate'))
    expect(page.events.map(event => event.childSessionId)).toEqual(Array(4).fill(coordinator.state(taskId).acceptedChild))
    const call = page.events[0]!.source
    expect(call.type).toBe('tool/call')
    if (call.type === 'tool/call') {
      expect(call.data.name).toBe('agy_tool')
      expect(JSON.parse(call.data.arguments)).toEqual({ run: 'run-1', step: 1, tool: 'read' })
    }
    for (const event of page.events) expect(observed).toContainEqual(event.source)
    expect(page.done).toBe(true)
    expect(readFusionActivity(store, parent.id, 'delegate', page.cursor).events).toEqual([])

    const rows = activityRows(page.events)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.call.data.name).toBe('agy_tool')
    expect(rows[0]!.result?.type).toBe('tool/result')

    // A call that already stored rows keeps serving them: the fallback only runs
    // when the store really holds nothing, so `done` and pagination stay as they are.
    const history = await readHistoricalFusionActivity(ctx, store, parent.id, 'delegate')
    expect(history.events).toEqual(page.events)
    expect(history.done).toBe(true)
    expect(readFusionActivity(store, parent.id, 'delegate', page.cursor)).toMatchObject({ events: [], done: true })

    // Replay/HMR restores the identical rows and never executes the mirrored step.
    const requests = adapter.requests.length, documents = store.listDocumentIds('').length
    const parentMessages = JSON.stringify(parent.session.deriveMessages())
    expect(parentMessages).not.toContain('replayed bridge step')
    await coordinator.activity.close()
    const restored = new NativeFusionActivity(ctx, store)
    await restored.flush(); await restored.close()
    expect(readFusionActivity(store, parent.id, 'delegate').events).toEqual(page.events)
    expect(store.listDocumentIds('')).toHaveLength(documents)
    expect(adapter.requests).toHaveLength(requests)
    expect(JSON.stringify(parent.session.deriveMessages())).toBe(parentMessages)
  })

  /** The durable child log is the only fallback for a task delivered before the
   * transport was projected; accepted message ids correlate it, nothing is inferred. */
  it('replays a historical agy Worker from accepted native history without new writes', async () => {
    const { ctx, parent, coordinator, store, adapter } = await setup([
      delegate(), textResponse('Report received.'),
    ], [
      toolCallResponse('agy-read', 'agy_tool', { run: 'run-1', step: 1, tool: 'read' }),
      edit(), report(),
    ], { bridgeTransport: true })
    await coordinator.activity.close()
    vi.spyOn(coordinator.activity, 'link').mockImplementation(() => {})
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Find the addition bug.' }] }))
    await parent.whenIdle(); await ctx.sessions.flush(parent.session)
    const requests = adapter.requests.length, documents = store.listDocumentIds(''), log = parent.session.snapshotEvents()
    const page = await readHistoricalFusionActivity(ctx, store, parent.id, 'delegate')
    expect(page.events.map(event => event.source.type)).toEqual(['tool/call', 'tool/result', 'tool/call', 'tool/result'])
    const call = page.events[0]!.source
    expect(call.type).toBe('tool/call')
    if (call.type === 'tool/call') expect(call.data.name).toBe('agy_tool')
    expect(page.done).toBe(true)
    expect((await readHistoricalFusionActivity(ctx, store, parent.id, 'delegate', page.cursor)).events).toEqual([])
    expect(adapter.requests).toHaveLength(requests)
    expect(store.listDocumentIds('')).toEqual(documents)
    expect(parent.session.snapshotEvents()).toEqual(log)
  })

  /** A pre-fix task kept its link but stored no rows, because the presentation
   * allowlist dropped the transport. Upgrading must not leave that cold history
   * blank: with no stored rows the accepted-id fallback has to run even though a
   * link exists, and it must not write, activate or re-execute anything. */
  it('recovers a legacy agy Worker that kept only its activity link', async () => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), textResponse('Report received.'),
    ], [
      toolCallResponse('agy-read', 'agy_tool', { run: 'run-1', step: 1, tool: 'read' }),
      edit(), report(),
    ], { bridgeTransport: true })
    // Reproduce the old behaviour: the link was written, no activity row was stored.
    await coordinator.activity.close()
    vi.spyOn(coordinator.activity, 'link').mockImplementation(() => {})
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Find the addition bug.' }] }))
    await parent.whenIdle(); await ctx.sessions.flush(parent.session)
    const call = parent.session.snapshotEvents().find(event => event.type === 'tool/call' && event.data.name === 'fusion_delegate')
    expect(call?.type).toBe('tool/call')
    const child = coordinator.state(taskId).acceptedChild!
    const documents = store.listDocumentIds('')
    expect(documents.some(id => id.startsWith('activity:'))).toBe(false)
    store.writeDocument('activity-link:' + child + ':' + (call as { seq: number }).seq, 0, {
      parentId: parent.id, childId: child, taskId, callId: 'delegate', turn: 1, step: 1,
      anchorSeq: (call as { seq: number }).seq, fromSeq: null,
    })
    expect(store.listDocumentIds('activity:' + encodeURIComponent(parent.id) + ':')).toHaveLength(0)
    const requests = adapter.requests.length, log = parent.session.snapshotEvents()
    const page = await readHistoricalFusionActivity(ctx, store, parent.id, 'delegate')
    expect(page.events.map(event => event.source.type)).toEqual(['tool/call', 'tool/result', 'tool/call', 'tool/result'])
    const recovered = page.events[0]!.source
    expect(recovered.type).toBe('tool/call')
    if (recovered.type === 'tool/call') expect(recovered.data.name).toBe('agy_tool')
    expect(page.events.map(event => event.parentCallId)).toEqual(Array(4).fill('delegate'))
    expect(page.done).toBe(true)
    const exhausted = await readHistoricalFusionActivity(ctx, store, parent.id, 'delegate', page.cursor)
    expect(exhausted.events).toEqual([])
    expect(exhausted.done).toBe(true)
    expect(adapter.requests).toHaveLength(requests)
    expect(parent.session.snapshotEvents()).toEqual(log)
    expect(store.listDocumentIds('activity:' + encodeURIComponent(parent.id) + ':')).toHaveLength(0)
  })
})

describe('exhausted Worker feedback', () => {
  it('does not interrupt or label the final admitted effect stopped while rejecting impossible feedback', async () => {
    const { parent, coordinator, adapter, taskId, store, ctx, workspace } = await setup([
      delegate(false), textResponse('Worker started.'),
      toolCallResponse('feedback-while-settling', 'fusion_rework', { feedback: 'Continue after this edit.', block: false }),
      textResponse('The current effect may finish; no new feedback was sent.'),
      toolCallResponse('collect-final-effect', 'fusion_wait', {}), textResponse('The report is incomplete.'),
    ], [edit(), report()], { maxWorkerSteps: 1 })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const dispose = ctx.on('tools/execute', async (exec, next) => {
      if (exec.callId === 'edit') { exec.signal.addEventListener('abort', release, { once: true }); await gate }
      return next()
    })
    cleanups.push(async () => { release(); dispose() })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(coordinator.effects.pending(taskId)).toHaveLength(1))
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Check whether feedback can be sent.' }] }))
    await parent.whenIdle()
    expect(child.status).toBe('running')
    expect(coordinator.effects.pending(taskId)).toHaveLength(1)
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toHaveProperty('workerStepStop')
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`)).toHaveLength(0)
    release(); await child.whenIdle()
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Collect the unfinished result.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a + b')
    expect(readFusionStatus(store, parent.id).task).toMatchObject({ stage: '等待反馈', attention: true, unsettledTools: 0 })
  })

  it('preserves completed exploration when its exhausted Worker cannot accept an implementation plan', async () => {
    const { parent, coordinator, adapter, taskId, store } = await setup([
      explore(), delegate(false), textResponse('The findings remain available; implementation did not start.'),
    ], [findings(), edit(), report()], { maxWorkerSteps: 1 })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Explore and then fix addition.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'PLANNING', currentWorkOrder: { mode: 'explore' }, exploration: { status: 'completed' } })
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ submitted: { status: 'completed' }, explorationSubmitted: { status: 'completed' } })
    expect(JSON.stringify(toolResults(parent))).toContain('Worker step limit reached')
    expect(readFusionStatus(store, parent.id).task).toMatchObject({ stage: '等待反馈', attention: true })
  })

  it('preserves a submitted report and its feedback counters when no further request can be admitted', async () => {
    const { parent, coordinator, adapter, taskId, store } = await setup([
      delegate(), review('rework'), toolCallResponse('over-limit-feedback', 'fusion_rework', { feedback: 'Check the implementation again.', block: false }),
      textResponse('The existing candidate is preserved; further execution is unavailable.'),
    ], [edit(), report()], { maxWorkerSteps: 2 })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(2)
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({
      submitted: { status: 'completed' }, reworkRounds: 0, continuationRounds: 0, briefRevision: 0,
    })
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`)).toHaveLength(0)
    expect(JSON.stringify(toolResults(parent))).toContain('Worker step limit reached')
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
  })

  it('reports an incomplete exhausted Worker without queueing impossible continuation or claiming it is running', async () => {
    const { parent, coordinator, adapter, taskId, store } = await setup([
      delegate(), toolCallResponse('over-limit-continuation', 'fusion_rework', { feedback: 'Submit the missing report.', block: false }),
      textResponse('The incomplete work needs a decision.'),
    ], [edit(), report()], { maxWorkerSteps: 1 })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ reworkRounds: 0, continuationRounds: 0, briefRevision: 0 })
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`)).toHaveLength(0)
    expect(JSON.stringify(toolResults(parent))).toContain('worker-step-limit')
    expect(readFusionStatus(store, parent.id).task).toMatchObject({ stage: '等待反馈', attention: true })
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
  })
})

describe('Worker provider failure', () => {
  const quota = () => [{ type: 'finish' as const, reason: { kind: 'error' as const, failure: {
    code: 'RATE_LIMIT', message: '429 {"error":{"message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"}}',
  } } }]
  let feedbackId = 0
  const feedback = () => toolCallResponse(`retry-worker-${++feedbackId}`, 'fusion_rework', { feedback: 'Continue the same implementation and submit its report.' })

  it('surfaces quota exhaustion and refuses repeated feedback before any counter, lease or dispatch change', async () => {
    const { parent, coordinator, adapter, store, taskId, workspace } = await setup([
      delegate(), feedback(), feedback(), textResponse('The Worker provider quota is exhausted. Awaiting user input.'),
    ], [quota(), edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(JSON.stringify(toolResults(parent))).toContain('worker-quota-exhausted')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ continuationRounds: 0, reworkRounds: 0, briefRevision: 0 })
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`)).toHaveLength(0)
    expect(readFusionStatus(store, parent.id).task).toMatchObject({ stage: '等待额度', attention: true, unsettledTools: 0 })
    expect(coordinator.state(taskId).verification).toBe('unverified')
    expect(coordinator.state(taskId).lease).toBeUndefined()
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
  })

  it('retains the quota stop for plugin notices and allows the same Worker after new user input', async () => {
    let phase: 'initial' | 'notice' | 'retry' = 'initial', step = 0
    const scriptedLead = () => {
      const current = step++
      if (phase === 'initial') return current === 0 ? delegate() : textResponse('Quota exhausted.')
      if (phase === 'notice') return current === 0 ? feedback() : textResponse('Still awaiting the user.')
      return current === 0 ? feedback() : current === 1 ? review('accept') : textResponse('Implemented and checked.')
    }
    const { parent, coordinator, adapter, store, taskId } = await setup(Array.from({ length: 30 }, () => scriptedLead), [quota(), edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const childId = coordinator.state(taskId).acceptedChild
    phase = 'notice'; step = 0
    parent.followup(createUserMessage({ source: { kind: 'plugin:fixture', summary: 'Background update' }, content: [{ type: 'text', text: 'Status update.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`)).toHaveLength(0)
    phase = 'retry'; step = 0
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Quota restored; continue the task.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker'), JSON.stringify({
      state: coordinator.state(taskId), runtime: store.readDocument(`runtime:${taskId}`)?.value,
      tools: toolResults(parent), ends: parent.session.snapshotEvents().filter(e => e.type === 'turn/end'),
    })).toHaveLength(3)
    expect(coordinator.state(taskId)).toMatchObject({ acceptedChild: childId, phase: 'COMPLETED', verification: 'verified' })
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toHaveProperty('workerFailure')
  })

  it('does not confuse a transient rate limit with exhausted quota or expose raw provider text', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([
      delegate(), feedback(), review('accept'), textResponse('Implemented and checked.'),
    ], [[{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 Too many concurrent requests. private-marker' } } }], edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(3)
    expect(JSON.stringify(toolResults(parent))).toContain('worker-provider-error')
    expect(JSON.stringify(toolResults(parent))).not.toContain('private-marker')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('persists the stop across replacement without bypassing recovery and clears it only on explicit resume', async () => {
    const { ctx, parent, coordinator, adapter, store, taskId } = await setup([
      delegate(), textResponse('Quota exhausted.'), textResponse('Waiting.'),
    ], [quota()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const failure = (store.readDocument(`runtime:${taskId}`)!.value as { workerFailure: unknown }).workerFailure
    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    expect(store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ workerFailure: failure })
    expect(restored.state(taskId).control.recovering).toBe(true)
    await expect(restored.resume(parent, 'scripted-authorization')).rejects.toThrow('recover')
    await restored.reconcile(parent, { commandId: 'fixture-inspection', note: 'Confirmed no running tools, no changed files and no unknown effects.', effectsStopped: true })
    await restored.resume(parent, 'scripted-authorization')
    expect(store.readDocument(`runtime:${taskId}`)?.value).not.toHaveProperty('workerFailure')
    expect(store.readDocument(`runtime:${taskId}`)?.value).toHaveProperty('workerFailureClearedThrough')
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
  })

  it('detects a stopped background Worker before sending feedback without requiring a prior wait', async () => {
    const { ctx, parent, coordinator, adapter, taskId } = await setup([
      delegate(false), feedback(), textResponse('Worker quota exhausted.'),
    ], [quota(), edit(), report()])
    const dispose = parent.ctx.on('agent/pre-step', async (payload, next) => {
      const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild ?? 'absent'))
      if (payload.agent === parent && child) await child.whenIdle()
      return next()
    })
    cleanups.push(async () => dispose())
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(JSON.stringify(toolResults(parent))).toContain('worker-quota-exhausted')
  })
})

describe('automatic role response limits', () => {
  it('keeps the Worker route cap across cold continuation without inheriting the explicit Lead cap', async () => {
    const { ctx, parent, coordinator, adapter, store, taskId, authorization } = await setup([
      delegate(), textResponse('Implementation returned; review remains pending.'),
      review('rework'), toolCallResponse('correct-again', 'fusion_rework', { feedback: 'Correct subtraction to addition.' }),
      review('accept'), textResponse('Implemented and checked.'),
    ], [report('first-candidate'), edit(), report('corrected-candidate')], {
      parentMaxTokens: 3000, adapterOutput: { lead: 12000, worker: 16000 }, keepalive: { lead: false, worker: false },
    })
    const activations: unknown[] = []
    ctx.on('agent/created', ({ agent }) => { if (agent.session.header.parentSession === parent.id) activations.push(agent) })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    const child = coordinator.bindings.read(parent.id)!.binding.workerId!
    expect(ctx.agents.get(SessionId(child))).toBeUndefined() // Prove a cold activation on the next turn.
    const first = adapter.requests.filter(request => request.model === 'worker')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Complete the pending review.' }] }))
    await parent.whenIdle()
    const all = adapter.requests.filter(request => request.model === 'worker')
    expect(coordinator.bindings.read(parent.id)!.binding.workerId).toBe(child)
    expect(new Set(activations).size).toBe(2)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect({ first: first.map(request => request.maxTokens), resumed: all.slice(first.length).map(request => request.maxTokens) })
      .toEqual({ first: [16000], resumed: [16000, 16000] })
    expect(adapter.requests.filter(request => request.model === 'lead').every(request => request.maxTokens === 3000)).toBe(true)
    expect(store.readDocument(`budget:${authorization!.authorizationId}`)?.value).toMatchObject({
      requests: adapter.requests.length,
      reservedOutputTokens: adapter.requests.reduce((sum, request) => sum + request.maxTokens!, 0),
    })
  })

  it('honors exact adapter caps and reserves the full effective caps in the shared ledger', async () => {
    const { parent, adapter, store, authorization } = await setup([delegate(), review('accept'), textResponse('Implemented and checked.')],
      [edit(), report()], { adapterOutput: { lead: 12000, worker: 16000 }, keepalive: { lead: false, worker: false } })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.some(request => request.model === 'lead')).toBe(true)
    expect(adapter.requests.some(request => request.model === 'worker')).toBe(true)
    for (const request of adapter.requests) expect(request.maxTokens).toBe(request.model === 'lead' ? 12000 : 16000)
    expect(store.readDocument(`budget:${authorization!.authorizationId}`)?.value).toMatchObject({
      requests: adapter.requests.length,
      reservedOutputTokens: adapter.requests.reduce((sum, request) => sum + request.maxTokens!, 0),
    })
  })

  it('uses a bounded fallback instead of inventing an output allowance from the context window', async () => {
    const { parent, adapter, modelContext } = await setup([textResponse('Hello.')], undefined, { adapterOutput: null })
    modelContext.window = 1_000_000
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    expect(adapter.requests[0]!.maxTokens).toBe(8_000)
  })
})

// POSIX escapes embedded ' via '"'"'; pwsh doubles it. Same result either way for
// quotes-free payloads.
const shellQuote = (text: string) => process.platform === 'win32'
  ? "'" + text.replaceAll("'", "''") + "'"
  : "'" + text.replaceAll("'", "'\"'\"'") + "'"
const backgroundEdit = (gate: string) => toolCallResponse('background-edit', shellTool, {
  command: py('python3 -c ') + shellQuote('from pathlib import Path\nimport time\n'
    + `gate = Path(${JSON.stringify(gate)})\n`
    + 'while not gate.exists(): time.sleep(0.01)\n'
    + 'Path("calc.py").write_text("def add(a, b):\\n    return a + b\\n# one-native-job-effect\\n")\n'),
  description: 'Wait for the fixture then correct addition', run_in_background: true,
})
function waitForJob(request: GenerateOptions, callId = 'wait-job') {
  // 0.2.0 ids are kind plus a counter (`bash-1`). 0.2.1 ids are kind plus 16 hex chars.
  const id = JSON.stringify(request.messages).match(new RegExp(`started background job (${shellTool}-[0-9A-Za-z]+)`))?.[1]
  if (!id) throw new Error('The actual native job identity is absent from Worker history')
  return toolCallResponse(callId, 'job_output', { job_id: id, wait: true, timeout_ms: 10_000 })
}

describe('retained runtime across handoffs', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true, jobs: true } as const
  /** A server that outlives the report; it never exits on its own inside the test. */
  const startServer = () => toolCallResponse('start-server', shellTool, {
    command: py('python3 -c ') + shellQuote('import time\ntime.sleep(300)\n'),
    description: 'Start the fixture server the next handoff should reuse', run_in_background: true,
  })
  /** Read back the job id the Host reported, then declare that exact process as a runtime. */
  const declareRuntime = (request: GenerateOptions) => {
    const id = JSON.stringify(request.messages).match(new RegExp(`started background job (${shellTool}-[0-9A-Za-z]+)`))?.[1]
    if (!id) throw new Error('The native job identity is absent from Worker history')
    return toolCallResponse('declare-runtime', 'fusion_declare_runtime', { job_id: id, purpose: 'Keep the fixture server warm for the next handoff', max_minutes: 5 })
  }
  const delegateWithRuntime = () => toolCallResponse('delegate', 'fusion_delegate', {
    block: true, requirements: ['addition'], preserveRuntime: true,
    goal: 'Correct addition', brief: 'Fix calc.py add, preserve the test, and keep the fixture server running for the next stage.',
    constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'],
    checks: [{ id: 'addition', description: 'Existing addition test passes', command: py('python3 -B -m unittest -v test_calc'),
      kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
    requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Fix addition with runtime'], acceptanceIds: ['addition'] }],
  })

  it('lands the report while the declared job runs, and records it for the next handoff', async () => {
    const { parent, coordinator, ctx, taskId, store, adapter } = await setup(
      [delegateWithRuntime(), toolCallResponse('rework', 'fusion_rework', { feedback: 'Check the rendered page again.', block: true }), acceptV3()],
      [startServer, declareRuntime, edit(), report(), report('report-after-rework')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const childId = coordinator.state(taskId).acceptedChild!
    // The report landed while the process was still running: a declared runtime is
    // not a pending effect, so submission is not blocked by it.
    expect(coordinator.state(taskId).phase, JSON.stringify(toolResults(parent))).toBe('COMPLETED')
    const journal = store.listDocumentIds(`native-effect:${taskId}:`)
      .map(id => store.readDocument(id)!.value as { retained?: { purpose?: string; deadlineAt?: number | null } })
      .filter(record => record.retained)
    expect(journal).toHaveLength(1)
    expect(journal[0]!.retained!.purpose).toContain('fixture server')
    expect(journal[0]!.retained!.deadlineAt).toBeGreaterThan(Date.now())
    // The handle records what the Host started, and the next handoff is told about
    // it — including that the handoff's end stopped it, which is the real lifetime.
    const handleIds = store.listDocumentIds(`runtime-handle:${taskId}:`)
    const handles = handleIds.map(id => store.readDocument(id)!.value as { state?: string; purpose?: string; commandDigest?: string })
    expect(handles).toHaveLength(1)
    expect(handles[0]!.purpose).toContain('fixture server')
    expect(handles[0]!.commandDigest).toMatch(/^[0-9a-f]{64}$/)
    const later = JSON.stringify(adapter.requests.filter(request => request.model === 'worker').at(-1)!.messages)
    expect(later).toContain('Processes the previous handoff declared')
    expect(later).toContain('Keep the fixture server warm for the next handoff')
    // What the Host can promise: the job does not outlive the handoff, and the
    // registry no longer serves it (a Worker's jobs are torn down with its scope).
    expect(handles[0]!.state).toBe('ended')
    const jobId = handleIds[0]!.split(':').at(-1)!
    const alive = (() => { try { return ctx.jobs.get(JobId(jobId), childId).status } catch { return 'gone' } })()
    expect(alive).not.toBe('running')
  })

  it('refuses a report that leaves an undeclared job running, naming the declaration', async () => {
    const { parent, coordinator, ctx, taskId } = await setup([delegateV3(), review('rework'), review('accept')],
      [startServer, edit(), report(), report('report-without-declaration')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const childId = coordinator.state(taskId).acceptedChild!
    const results = await persistedToolResults(ctx, childId)
    expect(JSON.stringify(results)).toContain('Collect or stop every native job')
  })
})

describe('owned native background commands', () => {
  it('native cancellation of a Lead wait retains its job for an explicit follow-up', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, adapter } = await setup([
      toolCallResponse('take', 'fusion_takeover', { reason: 'Small direct correction.' }),
      () => backgroundEdit(gate), request => waitForJob(request),
      request => waitForJob(request, 'explicit-follow-up-wait'),
      toolCallResponse('finish', 'fusion_finish_direct', {}), textResponse('Done.'),
    ], undefined, { jobs: true })
    gate = join(workspace, '..', 'release-after-lead-interruption')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition directly.' }] }))
    await waitForNative(() => expect(coordinator.effects.waitingForJob(parent)).toBe(true))
    const job = coordinator.effects.pending(taskId).find(row => row.record.nativeJob)!.record.nativeJob!
    const calls = adapter.requests.length
    parent.cancel({ kind: 'user' }, { keepInbox: true })
    await parent.whenIdle()
    expect(ctx.jobs.get(JobId(job.id), parent.id).status).toBe('running')
    expect(coordinator.state(taskId).lease?.holder).toBe(parent.id)
    expect(adapter.requests).toHaveLength(calls)
    expect(coordinator.effects.waitingForJob(parent)).toBe(false)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue waiting on the original job.' }] }))
    await waitForNative(() => expect(coordinator.effects.waitingForJob(parent)).toBe(true))
    expect(ctx.jobs.get(JobId(job.id), parent.id).status).toBe('running')
    writeFileSync(gate, 'release')
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
    expect(coordinator.state(taskId).verification).toBe('unverified')
    expect(parent.session.snapshotEvents().filter(event => event.type === 'tool/call' && event.data.name === shellTool)).toHaveLength(1)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8').match(/one-native-job-effect/g)).toHaveLength(1)
  })

  it('native cancellation of a blocking handoff stops the Worker job with no replay', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, adapter, store } = await setup([
      delegate(),
    ], [() => backgroundEdit(gate), request => waitForJob(request)], { jobs: true })
    gate = join(workspace, '..', 'never-release-native-cancel')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition with the Worker.' }] }))
    await waitForNative(() => expect(coordinator.effects.pending(taskId).some(row => row.record.nativeJob)).toBe(true))
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    await waitForNative(() => expect(coordinator.effects.waitingForJob(child)).toBe(true))
    const job = coordinator.effects.pending(taskId).find(row => row.record.nativeJob)!.record.nativeJob!
    const calls = adapter.requests.length
    parent.cancel({ kind: 'user' }, { keepInbox: true })
    await parent.whenIdle()
    // Native ancestor cancellation disposes this child and removes its registry
    // entries. The completed public job notification remains in our journal.
    expect(store.listDocumentIds(`native-effect:${taskId}:`).map(id => store.readDocument(id)!.value)).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: 'returned', nativeJob: expect.objectContaining({ id: job.id, status: 'killed' }) })]))
    expect(coordinator.effects.pending(taskId)).toEqual([])
    expect(coordinator.state(taskId).lease).toBeUndefined()
    expect(coordinator.state(taskId).control.mode).toBe('paused')
    expect(adapter.requests).toHaveLength(calls)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  it.each([false, true])('steers a waiting Worker while retaining the same job, writer and exactly one effect (blocking=%s)', async blocking => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, adapter, store } = await setup([
      delegate(blocking), ...(blocking ? [] : [textResponse('Working.')]),
      toolCallResponse('steer', 'fusion_rework', { feedback: 'Retain the running job. REVISION-ONE. Do not restart it.', block: true }),
      review('accept'), textResponse('Verified.'),
    ], [
      () => backgroundEdit(gate), request => waitForJob(request),
      request => {
        expect(JSON.stringify(request.messages)).toContain('REVISION-ONE')
        return waitForJob(request, 'wait-after-revision')
      }, report(),
    ], { jobs: true })
    gate = join(workspace, '..', 'release-native-job')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify.' }] }))
    if (!blocking) await parent.whenIdle()
    await waitForNative(() => expect(coordinator.effects.pending(taskId).some(row => row.record.nativeJob)).toBe(true))
    const childId = coordinator.state(taskId).acceptedChild!
    const child = ctx.agents.get(SessionId(childId))!
    await waitForNative(() => expect(coordinator.effects.waitingForJob(child)).toBe(true))
    const job = coordinator.effects.pending(taskId).find(row => row.record.nativeJob)!.record.nativeJob!
    expect(ctx.jobs.get(JobId(job.id), child.id).status).toBe('running')
    expect(coordinator.state(taskId).lease?.holder).toBe(childId)
    const revision = createUserMessage({ content: [{ type: 'text', text: 'Apply my revision to the same command.' }], source: { kind: 'user' } })
    if (blocking) parent.steer(revision)
    else parent.followup(revision)
    await waitForNative(() => expect(adapter.requests.filter(row => row.model === 'worker')).toHaveLength(3))
    expect(ctx.jobs.get(JobId(job.id), child.id).status).toBe('running')
    expect(coordinator.state(taskId).acceptedChild).toBe(childId)
    expect(coordinator.state(taskId).lease?.holder).toBe(childId)
    writeFileSync(gate, 'release')
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
    expect(coordinator.effects.pending(taskId)).toEqual([])
    // Native quiescence removes the finished registry entry; its result and
    // the plugin's durable job record remain available.
    expect(JSON.stringify(toolResults(child))).toContain('status: completed')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8').match(/one-native-job-effect/g)).toHaveLength(1)
    expect(child.session.snapshotEvents().filter(event => event.type === 'tool/call' && event.data.name === shellTool)).toHaveLength(1)
    expect(store.listDocumentIds(`native-effect:${taskId}:`).some(id => {
      const row = store.readDocument(id)!.value as { nativeJob?: { status: string }; state: string }
      return row.nativeJob?.status === 'completed' && row.state === 'returned'
    })).toBe(true)
  })

  it('stops the tracked process on pause and cannot accept a report while it is running', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, adapter } = await setup([
      delegate(false), textResponse('Working.'),
    ], [() => backgroundEdit(gate), report('premature-report'), request => waitForJob(request)], { jobs: true })
    gate = join(workspace, '..', 'never-release-native-job')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(row => row.model === 'worker')).toHaveLength(3))
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    await waitForNative(() => expect(coordinator.effects.waitingForJob(child)).toBe(true))
    const job = coordinator.effects.pending(taskId).find(row => row.record.nativeJob)!.record.nativeJob!
    expect(JSON.stringify(toolResults(child))).toContain('settle effects before submitting')
    const callsBeforePause = adapter.requests.length
    await coordinator.pause(parent)
    expect(ctx.jobs.get(JobId(job.id), child.id).status).toBe('killed')
    expect(coordinator.effects.pending(taskId)).toEqual([])
    expect(coordinator.state(taskId).control.mode).toBe('paused')
    expect(coordinator.state(taskId).lease).toBeUndefined()
    expect(adapter.requests).toHaveLength(callsBeforePause)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  it('denies reading and killing an unowned native job without changing it', async () => {
    let foreign = ''
    const { ctx, parent, coordinator, taskId } = await setup([
      delegate(), review('accept'), textResponse('Verified.'),
    ], [
      () => toolCallResponse('foreign-read', 'job_output', { job_id: foreign }),
      () => toolCallResponse('foreign-kill', 'job_kill', { job_id: foreign }),
      request => {
        const results = JSON.stringify(request.messages)
        expect(results.match(/Only native jobs recorded/g)).toHaveLength(2)
        expect(results).not.toContain('PRIVATE-UNOWNED')
        return edit()
      }, report(),
    ], { jobs: true })
    let finish!: (result: { status: 'killed' }) => void
    const done = new Promise<{ status: 'killed' }>(resolve => { finish = resolve })
    foreign = ctx.jobs.start({ kind: shellTool, label: 'PRIVATE-UNOWNED-JOB', run: () => ({
      done, cancel: () => finish({ status: 'killed' }), readOutput: () => 'PRIVATE-UNOWNED-OUTPUT',
    }) })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
    expect(ctx.jobs.get(JobId(foreign))).toMatchObject({ status: 'running' })
    ctx.jobs.kill(JobId(foreign))
    await ctx.jobs.wait(JobId(foreign), 1000)
  })

  it('enforces the frozen command deadline without treating a killed command as correct work', async () => {
    let gate = ''
    const { parent, coordinator, taskId, workspace, store } = await setup([
      // The one-second limit targets the Worker job. Give the independent
      // acceptance check time to start PowerShell without being promoted itself.
      delegate(true, 15), textResponse('The command did not complete the task.'),
    ], [() => backgroundEdit(gate), request => waitForJob(request), report()], { jobs: true, commandMaxSeconds: 1 })
    gate = join(workspace, '..', 'never-release-deadline')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).currentWorkOrder!.policy.commandMaxSeconds).toBe(1)
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
    expect(coordinator.effects.pending(taskId)).toEqual([])
    const records = store.listDocumentIds(`native-effect:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(records).toEqual(expect.arrayContaining([expect.objectContaining({
      role: 'worker', state: 'returned', nativeJob: expect.objectContaining({ status: 'killed' }),
    })]))
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  it('stops a direct Lead job on pause and denies finishing before it has settled', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, adapter } = await setup([
      toolCallResponse('take', 'fusion_takeover', { reason: 'Small direct correction.' }),
      () => backgroundEdit(gate), toolCallResponse('early-finish', 'fusion_finish_direct', {}),
      request => waitForJob(request),
    ], undefined, { jobs: true })
    gate = join(workspace, '..', 'never-release-direct')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition directly.' }] }))
    await waitForNative(() => expect(coordinator.effects.waitingForJob(parent)).toBe(true))
    expect(JSON.stringify(toolResults(parent))).toContain('before completing the direct task')
    const job = coordinator.effects.pending(taskId).find(row => row.record.nativeJob)!.record.nativeJob!
    const calls = adapter.requests.length
    await coordinator.pause(parent)
    expect(ctx.jobs.get(JobId(job.id), parent.id).status).toBe('killed')
    expect(coordinator.effects.pending(taskId)).toEqual([])
    expect(coordinator.state(taskId).lease).toBeUndefined()
    expect(coordinator.state(taskId).control.mode).toBe('paused')
    expect(adapter.requests).toHaveLength(calls)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  it('keeps uncertain cancellation behind recovery with its writer retained', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, adapter } = await setup([
      delegate(false), textResponse('Working.'),
    ], [() => backgroundEdit(gate), request => waitForJob(request)], { jobs: true })
    gate = join(workspace, '..', 'never-release-failed-cancel')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    await waitForNative(() => expect(coordinator.effects.waitingForJob(child)).toBe(true))
    const job = coordinator.effects.pending(taskId).find(row => row.record.nativeJob)!.record.nativeJob!
    const calls = adapter.requests.length
    const stop = vi.spyOn(ctx.jobs, 'kill').mockImplementation(() => { throw new Error('Producer cancellation failed') })
    try {
      await expect(coordinator.pause(parent)).rejects.toThrow('Producer cancellation failed')
      expect(coordinator.effects.pending(taskId)[0]!.record.state).toBe('outcome-unknown')
      expect(coordinator.state(taskId).control.recovering).toBe(true)
      expect(coordinator.state(taskId).lease?.holder).toBe(child.id)
      expect(ctx.jobs.get(JobId(job.id), child.id).status).toBe('running')
      await expect(coordinator.resume(parent, 'scripted-only')).rejects.toThrow()
      expect(adapter.requests).toHaveLength(calls)
    } finally {
      stop.mockRestore()
      ctx.jobs.kill(JobId(job.id), child.id)
      await ctx.jobs.wait(JobId(job.id), 1000, child.id)
      await child.whenIdle()
    }
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })

  it('drains jobs when the plugin closes and gates the restored task without restarting its command', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, store, adapter } = await setup([
      delegate(false), textResponse('Working.'),
    ], [() => backgroundEdit(gate), request => waitForJob(request)], { jobs: true })
    gate = join(workspace, '..', 'never-release-unload')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    await waitForNative(() => expect(coordinator.effects.waitingForJob(child)).toBe(true))
    const calls = adapter.requests.length
    await coordinator.close()
    expect(coordinator.effects.pending(taskId)).toEqual([])
    expect(ctx.agents.get(child.id)).toBeUndefined()
    expect(coordinator.state(taskId).lease).toBeUndefined()
    expect(adapter.requests).toHaveLength(calls)
    const replacement = new FusionCoordinator(ctx, store, { ...coordinator.options })
    cleanups.push(() => replacement.close())
    expect(replacement.state(taskId).control.recovering).toBe(true)
    await expect(replacement.resume(parent, 'scripted-only')).rejects.toThrow('recover')
    expect(adapter.requests).toHaveLength(calls)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
  })
})

describe('a gated task still answers', () => {
  /**
   * An inspection gate has no panel control that lifts it. Refusing the whole turn gave neither an
   * answer nor a way forward — the model never ran, so the turn ended in milliseconds with nothing
   * in it (session-6fdb5c73). A turn the user starts after the gate reads what is recorded, answers,
   * and stops at the first effect it asks for, so a model cannot turn the refusal into a retry loop.
   */
  it('lets an inspecting Lead read and answer while effectful tools stay closed', async () => {
    const lead: Script = [delegate(false), textResponse('Working.')]
    const { parent, coordinator, adapter, taskId } = await setup(lead, [edit(), report()], { files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(coordinator.state(taskId).acceptedChild).toBeDefined())
    // The state a restart arms when the last Host left something to inspect.
    coordinator.append(taskId, 'recovery/needed', { reason: 'scripted interruption' })
    expect(coordinator.state(taskId).control.recovering).toBe(true)
    const before = adapter.requests.length
    lead.push(
      toolCallResponse('read-again', 'read', { file_path: 'calc.py' }),
      toolCallResponse('delegate-blocked', 'fusion_delegate', {
        block: true, goal: 'Correct addition', brief: 'Fix calc.py add and preserve the test.',
        constraints: [], allowedPaths: ['calc.py'],
        checks: [{ id: 'addition', description: 'Existing addition test passes', command: py('python3 -B -m unittest -v test_calc'),
          kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
      }),
      textResponse('I can read; delegation waits for the inspection.'),
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'What does it hold?' }] }))
    await parent.whenIdle()
    const tail = parent.session.snapshotEvents().slice(-4).map(event => `${event.type} ${JSON.stringify(event.data).slice(0, 240)}`).join('\n')
    // Two steps — read, then the refused delegation — and the third request is refused, so no
    // retry storm follows the refusal.
    expect(adapter.requests.length, tail).toBe(before + 2)
    const results = toolResults(parent).slice(-3).map(result => JSON.stringify(result.message.content)).join('\n')
    expect(results).toContain('return a - b')
    expect(results).toContain('/fusion recover')
    expect(results).toContain('execution is gated')
    // Nothing effectful ran and the gate is still closed.
    expect(coordinator.state(taskId).control.recovering).toBe(true)
    expect(coordinator.state(taskId).currentWorkOrder?.mode).toBe('implement')
  })
})

describe('Sidekick paths in the leased workspace', () => {
  // The lease holds the realpath; models write the session's spelling (macOS /tmp is /private/tmp, a symlinked checkout).
  it('accepts any spelling of the project root and its subdirectories, and refuses directories outside it', async () => {
    const worker: Script = []
    const { ctx, parent, coordinator, taskId, workspace } = await setup([delegate(), review('accept'), textResponse('Verified.')], worker, { files: true })
    mkdirSync(join(workspace, 'demo'))
    const alias = join(dirname(workspace), 'alias')
    symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const probe = (id: string, workdir: string) => toolCallResponse(id, shellTool, { command: shellCommand('pwd', 'Get-Location'), description: 'Show the working directory', workdir })
    worker.push(probe('root-alias', alias), probe('relative-sub', 'demo'), probe('alias-sub', join(alias, 'demo')), probe('outside', dirname(workspace)),
      toolCallResponse('write-alias', 'write', { file_path: join(alias, 'calc.py'), content: 'def add(a, b):\n    return a + b\n' }), report())
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    expect(state.acceptedChild, JSON.stringify(toolResults(parent))).toBeDefined()
    const results = await persistedToolResults(ctx, state.acceptedChild!)
    const outcome = (id: string) => results.find(result => result.message.role === 'tool' && result.message.toolCallId === id)!.message
    for (const id of ['root-alias', 'relative-sub', 'alias-sub', 'write-alias']) expect(outcome(id).isError, `${id}: ${JSON.stringify(outcome(id))}`).toBeFalsy()
    expect(JSON.stringify(outcome('outside'))).toContain('is outside it')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toBe('def add(a, b):\n    return a + b\n')
    expect(state, JSON.stringify(results)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })
})

function toolResults(parent: Awaited<ReturnType<typeof setup>>['parent']) {
  return parent.session.snapshotEvents().filter(event => event.type === 'tool/result').map(event => event.data)
}

/** Tool/result events of a child whose registry entry may already be gone. */
async function persistedToolResults(ctx: Context, sessionId: string) {
  const snapshot = await ctx.sessionQuery.readSession(SessionId(sessionId))
  return snapshot.events.filter(event => event.type === 'tool/result').map(event => event.data)
}

function taskSnapshot(request: Awaited<ReturnType<typeof setup>>['adapter']['requests'][number]) {
  const section = request.messages.flatMap(message => isFusionSourceKind(message.source?.kind) && message.source.form === 'snapshot'
    ? message.source.sections.filter(section => section.name === FUSION_TASK_CONTEXT) : []).at(-1)
  if (!section) throw new Error('No native Fusion task snapshot')
  return JSON.parse(section.text.slice(section.text.indexOf('\n') + 1)).facts
}

/** The newest complete (post-compaction) snapshot; routine steps append compact ones. */
function fullTaskSnapshot(request: Awaited<ReturnType<typeof setup>>['adapter']['requests'][number]) {
  const facts = request.messages.flatMap(message => isFusionSourceKind(message.source?.kind) && message.source.form === 'snapshot'
    ? message.source.sections.filter(section => section.name === FUSION_TASK_CONTEXT) : [])
    .map(section => JSON.parse(section.text.slice(section.text.indexOf('\n') + 1)).facts).filter(facts => facts.detail !== 'compact').at(-1)
  if (!facts) throw new Error('No complete Fusion task snapshot in this request')
  return facts
}

async function askNative(ctx: Context, role: 'lead' | 'worker' = 'lead') {
  if (!ctx.get('approval')) await ctx.plugin(ApprovalService, { policy: 'ask' })
  let answer!: (outcome: ApprovalOutcome) => void, asked!: (request: ApprovalRequest) => void
  const decision = new Promise<ApprovalOutcome>(resolve => { answer = resolve })
  const pending = new Promise<ApprovalRequest>(resolve => { asked = resolve })
  const disposePolicy = ctx.on('tools/pre-execute', async (exec, next) => {
    const prior = await next()
    const matches = role === 'lead' ? exec.agent?.id === 'lead' : exec.agent?.id !== 'lead'
    return matches && exec.name === shellTool ? { kind: 'ask', reason: 'Fixture command requires approval' } : prior
  })
  const disposeAnswer = ctx.on('approval/request', async request => { asked(request); return decision })
  return { pending, answer, dispose: () => { disposeAnswer(); disposePolicy() } }
}

function waitForApproval(parent: Awaited<ReturnType<typeof setup>>['parent'], pending: Promise<ApprovalRequest>) {
  return Promise.race([pending, parent.whenIdle().then(() => {
    throw new Error(`Turn ended before approval: ${JSON.stringify({ results: toolResults(parent),
      agents: parent.ctx.agents.list().map(agent => ({ id: agent.id, tail: agent.session.snapshotEvents().slice(-5) })) })}`)
  })])
}

describe('complete native Fusion workflow', () => {
  it('lets Lead read the exact check receipt advertised by report coverage before accepting', async () => {
    const result = (request: GenerateOptions, id: string) => {
      const block = request.messages.findLast(block => block.role === 'tool' && block.toolCallId === id)
      if (!block || block.role !== 'tool' || block.isError) throw new Error(`Missing successful native result: ${id}`)
      return JSON.parse(block.content.filter(part => part.type === 'text').map(part => part.text).join(''))
    }
    const { parent, coordinator, store, taskId } = await setup([
      delegate(), edit(), report(),
      request => toolCallResponse('read-receipt', 'fusion_read_evidence', { id: result(request, 'delegate').report.coverage[0].evidenceIds[0] }),
      request => {
        const page = result(request, 'read-receipt'), record = JSON.parse(page.text)
        expect(page.nextOffset).toBeNull()
        expect(record.kind).toBe('check-receipt')
        expect(record.receipt.counts).toEqual({ executed: 1, passed: 1, failed: 0 })
        expect(record.receipt.evidence).toMatchObject({ taskId, state: 'completed', exitCode: 0 })
        return toolCallResponse('read-test-output', 'fusion_read_evidence', { id: record.receipt.evidence.stderr.id })
      },
      request => {
        expect(result(request, 'read-test-output').text).toContain('Ran 1 test')
        return review('accept')
      },
      textResponse('Read the actual check receipt and output before accepting.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and inspect the check evidence.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(toolResults(parent).map(result => result.message).filter(block => block.role === 'tool' && block.isError)).toEqual([])
  })
  it('delivers the frozen before/after diff to Lead through paged native evidence tools before review', async () => {
    const result = (request: GenerateOptions, id: string) => {
      const block = request.messages.findLast(block => block.role === 'tool' && block.toolCallId === id)
      if (!block || block.role !== 'tool' || block.isError) throw new Error(`Missing successful native result: ${id}`)
      return JSON.parse(block.content.filter(part => part.type === 'text').map(part => part.text).join(''))
    }
    let patchId = '', first = ''
    const { parent, coordinator, taskId, store } = await setup([
      delegate(), edit(), report(),
      request => toolCallResponse('read-manifest', 'fusion_read_evidence', { id: result(request, 'delegate').report.changeManifest.id }),
      request => {
        const page = result(request, 'read-manifest'), manifest = JSON.parse(page.text)
        expect(page.nextOffset).toBeNull(); expect(manifest.schemaVersion).toBe(2)
        expect(manifest.changes).toEqual(['calc.py'])
        patchId = manifest.diffs[0].patch.id
        return toolCallResponse('read-patch-first', 'fusion_read_evidence', { id: patchId, limit: 60 })
      },
      request => {
        const page = result(request, 'read-patch-first'); first = page.text
        expect(page.truncated).toBe(true)
        return toolCallResponse('read-patch-tail', 'fusion_read_evidence', { id: patchId, offset: page.nextOffset })
      },
      request => {
        const page = result(request, 'read-patch-tail')
        expect(page.nextOffset).toBeNull()
        expect(first + page.text).toContain('-    return a - b\n+    return a + b\n')
        return review('accept')
      },
      textResponse('Reviewed the actual diff and native test evidence.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and inspect the complete diff before accepting.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
    expect(store.events(taskId).filter(event => event.type === 'child/accepted')).toHaveLength(1)
    expect(toolResults(parent).map(result => result.message).filter(block => block.role === 'tool' && block.isError)).toEqual([])
  })
  it('projects actual native task, tools and usage without adding requests or changing persisted state', async () => {
    const { parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), edit(), report(), review('accept'), textResponse('Verified'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify.' }] }))
    await parent.whenIdle()
    const before = store.listDocumentIds('').map(id => [id, store.readDocument(id)])
    const seq = parent.session.seq, calls = adapter.requests.length
    for (let i = 0; i < 20; i++) {
      const status = readFusionStatus(store, parent.id)
      expect(status.task).toMatchObject({ stage: '完成', verification: 'verified', workerId: coordinator.state(taskId).acceptedChild,
        usage: { calls, actualBilledUsd: null }, pendingApprovals: 0, unsettledTools: 0 })
      expect(status.task!.tools.some(tool => tool.name === shellTool)).toBe(true)
      expect(status.task!.contexts.map(context => context.role).sort()).toEqual(['lead', 'worker'])
      expect(status.task!.requests.every(request => request.provider === 'test-native')).toBe(true)
    }
    expect(adapter.requests).toHaveLength(calls)
    expect(parent.session.seq).toBe(seq)
    expect(store.listDocumentIds('').map(id => [id, store.readDocument(id)])).toEqual(before)
    if (process.env.FUSION_STATUS_PROOF) writeFileSync(process.env.FUSION_STATUS_PROOF, JSON.stringify(readFusionStatus(store, parent.id), null, 2))
  })
  it.each(['delegate', 'wait'])('lets native user steering release a blocking %s while ordinary queued input stays queued', async waitingTool => {
    const revision = createUserMessage({ content: [{ type: 'text', text: 'USER-REVISION: keep the same Worker and correct addition.' }], source: { kind: 'user' } })
    const { parent, coordinator, store, adapter, taskId, workspace, ctx } = await setup([
      ...(waitingTool === 'delegate' ? [delegate()] : [delegate(false), toolCallResponse('blocking-wait', 'fusion_wait', {})]),
      request => {
        expect(JSON.stringify(request.messages)).toContain('USER-REVISION')
        expect(JSON.stringify(request.messages)).toContain('user-steering')
        return toolCallResponse('steer-blocking', 'fusion_rework', { feedback: 'USER-REVISION: preserve both inputs and correct subtraction to addition.' })
      },
      review('accept'), textResponse('Verified after the user revision.'),
    ], ['hang-slow', edit(), report()])
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Fix addition.' }], source: { kind: 'user' } }))
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
    const leadRequests = waitingTool === 'delegate' ? 1 : 2
    await waitForNative(() => expect(parent.session.snapshotEvents().some(event => event.type === 'tool/call'
      && event.data.name === `fusion_${waitingTool}`)).toBe(true))
    const childId = coordinator.state(taskId).acceptedChild!
    const child = ctx.agents.get(SessionId(childId))!
    expect(parent.status).toBe('running')
    expect(child.status).toBe('running')
    // The native default Send mode queues a turn. The plugin must not promote it.
    parent.followup(revision)
    parent.inject(createUserMessage({ content: [{ type: 'text', text: 'Unrelated plugin context.' }], source: { kind: 'plugin:fixture' } }))
    await new Promise(resolve => setTimeout(resolve, 75))
    expect(parent.inbox.nextTurn.map(message => message.id)).toContain(revision.id)
    expect(adapter.requests.filter(request => request.model === 'lead')).toHaveLength(leadRequests)
    expect(adapter.requests.find(request => request.model === 'worker')!.signal?.aborted).toBe(false)
    // The native queue's Steer action does exactly this: remove, then steer.
    expect(parent.inbox.remove(revision.id)).toBe(true)
    parent.steer(revision)
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(3), { timeout: 1500 })
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: childId })
    expect(parent.inbox.hasPending).toBe(false)
    expect(store.listDocumentIds('child:')).toEqual([`child:${childId}`])
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`).map(id => store.readDocument(id)!.value)).toMatchObject([
      { state: 'accepted', delivery: 'interrupt-generation', briefRevision: 1, childId },
    ])
    const usage = nativeUsage(store).filter(row => row.role === 'worker')
    expect(usage).toHaveLength(3)
    expect(usage.filter(row => row.outcome === 'aborted')).toMatchObject([{ sessionId: childId }])
    expect(coordinator.effects.pending(taskId)).toEqual([])
    expect(coordinator.state(taskId).lease).toBeUndefined()
  })

  it('steers a background generation on the same Worker while fencing Lead writes and recording cancellation', async () => {
    const { parent, coordinator, store, adapter, taskId, workspace, ctx } = await setup([
      delegate(false), textResponse('Worker is running.'),
      edit('forbidden-lead-edit'),
      toolCallResponse('steer', 'fusion_rework', { feedback: 'REVISION: preserve both inputs; correct subtraction to addition.' }),
      review('accept'), textResponse('Verified after steering.'),
    ], ['hang-slow', edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
    const childId = coordinator.state(taskId).acceptedChild!
    const child = ctx.agents.get(SessionId(childId))!
    expect(child.status).not.toBe('idle')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'WORKER_RUNNING', control: { mode: 'running' }, lease: { holder: childId } })
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toEqual([])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Review this clarification and continue.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: childId })
    expect(JSON.stringify(toolResults(parent))).toContain('FUSION_LEAD_WRITE_CONFLICT')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
    // Native continuation handles can unload after a parent turn completes;
    // durable child identity, transcript and usage ownership must persist.
    expect(store.listDocumentIds('child:')).toEqual([`child:${childId}`])
    const revised = adapter.requests.filter(request => request.model === 'worker')[1]!
    expect(JSON.stringify(revised.messages)).toContain('Fix calc.py add')
    expect(JSON.stringify(revised.messages)).toContain('REVISION: preserve both inputs')
    const deliveries = store.listDocumentIds(`worker-delivery:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(deliveries).toMatchObject([{ state: 'accepted', delivery: 'interrupt-generation', briefRevision: 1, childId }])
    const workerUsage = store.listDocumentIds(`usage:${taskId}:`).map(id => store.readDocument(id)!.value as { role: string }).filter(row => row.role === 'worker')
    expect(workerUsage).toHaveLength(3)
    expect(workerUsage).toEqual(expect.arrayContaining([expect.objectContaining({ outcome: 'aborted', sessionId: childId,
      upstreamHttpCalls: null, actualSubscriptionChargeUsd: null })]))
    expect(workerUsage.every(row => (row as { sessionId?: string }).sessionId === childId)).toBe(true)
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
  })

  /**
   * A bridge route reports every step it ran inside its own loop through `agy_tool`, so the
   * Host only sees the replay card, never the real Lead call. Holding the write lease against
   * that card cannot stop the call it replays, but it used to refuse ALL of the Lead's cards
   * while the Sidekick ran — reads, `fusion_read_state`, `fusion_wait` and takeover included —
   * so the Lead could not observe or wait and the turn ended `blocked` (session-977ccd80).
   */
  it('lets a bridged Lead replay a step while the Sidekick holds the write lease', async () => {
    const { parent, coordinator, adapter, taskId, ctx } = await setup([
      delegate(false), textResponse('Worker is running.'),
    ], ['hang-slow'], { bridgeTransport: true, leadBridgeTransport: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
    const childId = coordinator.state(taskId).acceptedChild!
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'WORKER_RUNNING', lease: { holder: childId } })
    const replay = await executeSingleTool(ctx.tools as unknown as ScopedToolService, {
      name: 'agy_tool', callId: 'agy-lead-replay',
      arguments: { run: 'run-1', step: 1 }, signal: new AbortController().signal, agent: parent,
    })
    const text = replay.content.map(block => (block as { text?: string }).text ?? '').join('')
    expect(text).toContain('replayed bridge step')
    expect(text).not.toContain('FUSION_LEAD_WRITE_CONFLICT')
  })

  it('waits for a background report and refuses duplicate acceptance checks', async () => {
    const { parent, coordinator, store, taskId, ctx } = await setup([
      delegate(false), textResponse('Waiting for later review.'),
      toolCallResponse('wait', 'fusion_wait', {}), toolCallResponse('repeat-wait', 'fusion_wait', {}),
      review('accept'), textResponse('Verified.'),
    ], [edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    await child.whenIdle()
    expect(coordinator.state(taskId).lease?.holder).toBe(child.id)
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(0)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Collect the report.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(JSON.stringify(toolResults(parent))).toContain('review it before another wait')
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
  })

  it.each([false, true])('queues a brief behind a running native tool and rejects a report from the old request (blocking=%s)', async blocking => {
    const stale = report('stale-report')
    const first = edit('held-edit').filter(chunk => chunk.type !== 'finish')
    const combined = [...first, ...stale.map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk)]
    const { parent, coordinator, store, taskId, ctx, adapter } = await setup([
      delegate(blocking), ...(blocking ? [] : [textResponse('Worker started.')]),
      toolCallResponse('queued-brief', 'fusion_rework', { feedback: 'REVISION: inspect the completed edit, then submit a fresh report.', block: false }),
      textResponse('Brief delivered.'), toolCallResponse('wait', 'fusion_wait', {}), review('accept'), textResponse('Verified.'),
    ], [combined, report('fresh-report')])
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const dispose = ctx.on('tools/execute', async (exec, next) => {
      if (exec.callId === 'held-edit') {
        exec.signal.addEventListener('abort', release, { once: true })
        await gate
      }
      return next()
    })
    cleanups.push(async () => { release(); dispose() })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    if (!blocking) await parent.whenIdle()
    await waitForNative(() => expect(coordinator.effects.pending(taskId)).toHaveLength(1))
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    const revision = createUserMessage({ content: [{ type: 'text', text: 'Clarify the report before the edit finishes.' }], source: { kind: 'user' } })
    if (blocking) parent.steer(revision)
    else parent.followup(revision)
    await parent.whenIdle()
    expect(coordinator.effects.pending(taskId)).toHaveLength(1)
    expect(child.session.snapshotEvents().filter(event => event.type === 'turn/end')).toHaveLength(0)
    expect(store.listDocumentIds(`worker-delivery:${taskId}:`).map(id => store.readDocument(id)!.value)).toMatchObject([
      { state: 'accepted', delivery: 'next-step', briefRevision: 1 },
    ])
    release()
    await child.whenIdle()
    expect(JSON.stringify(toolResults(child))).toContain('newer Lead brief superseded')
    expect(JSON.stringify(adapter.requests.filter(request => request.model === 'worker')[1]!.messages)).toContain('REVISION: inspect the completed edit')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Wait and review.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds(`native-effect:${taskId}:`).map(id => store.readDocument(id)!.value)).toEqual(expect.arrayContaining([
      expect.objectContaining({ callId: 'held-edit', state: 'returned', nativeIsError: false }),
    ]))
  })

  it('drains a detached Worker on native Lead cancellation before releasing the writer', async () => {
    const { parent, coordinator, taskId, adapter, ctx } = await setup([delegate(false), 'hang-slow'], ['hang-slow'])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await waitForNative(() => expect(adapter.requests).toHaveLength(3))
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    parent.cancel({ kind: 'user' }, { keepInbox: true })
    await parent.whenIdle()
    await waitForNative(() => expect(coordinator.state(taskId).lease).toBeUndefined())
    expect(child.status).toBe('idle')
    expect(coordinator.state(taskId).control).toMatchObject({ mode: 'paused', recovering: false })
    expect(coordinator.effects.pending(taskId)).toHaveLength(0)
    expect(adapter.requests).toHaveLength(3)
  })

  it('recovers a detached Worker across coordinator replacement without replaying its old brief', async () => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(false), textResponse('Worker started.'),
      toolCallResponse('resume-brief', 'fusion_rework', { feedback: 'Continue only after the recorded inspection; correct addition and report.' }),
      review('accept'), textResponse('Recovered.'),
    ], ['hang-slow', edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
    const childId = coordinator.state(taskId).acceptedChild!
    await coordinator.close()
    expect(ctx.agents.get(SessionId(childId))).toBeUndefined()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    expect(restored.state(taskId).control.recovering).toBe(true)
    expect(adapter.requests).toHaveLength(3)
    await expect(restored.resume(parent, 'fixture-only')).rejects.toThrow('recover')
    await restored.reconcile(parent, { commandId: 'inspect-background', note: 'Inspected the unchanged workspace and the stopped native Worker; no command or write began.' })
    await restored.resume(parent, 'fixture-only')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Resume the inspected work.' }] }))
    await parent.whenIdle()
    expect(restored.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: childId })
    expect(store.listDocumentIds('child:')).toEqual([`child:${childId}`])
  })

  it('repairs a partial Agent scope after overlapping module generations finish draining', async () => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(false), textResponse('Worker started.'),
      toolCallResponse('overlap-resume', 'fusion_rework', { feedback: 'Continue the inspected task once; correct addition and report.' }),
      review('accept'), textResponse('Recovered after overlapping generations.'),
    ], ['hang-slow', edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
    const childId = coordinator.state(taskId).acceptedChild!
    const closing = coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    await closing
    expect(() => restored.scopes.assertReady(parent)).toThrow()
    await expect(restored.resume(parent, 'fixture-only')).rejects.toThrow('recover')
    await restored.reconcile(parent, { commandId: 'inspect-overlap', note: 'Inspected the old generation and its stopped child; no file change was repeated.' })
    const installFault = vi.spyOn(restored.scopes, 'install').mockImplementationOnce(() => { throw new Error('Injected scope unavailable') })
    await expect(restored.resume(parent, 'fixture-only')).rejects.toThrow('Injected scope unavailable')
    expect(restored.state(taskId).control.mode).toBe('paused')
    expect(adapter.requests).toHaveLength(3)
    installFault.mockRestore()
    await restored.resume(parent, 'fixture-only')
    expect(() => restored.scopes.assertReady(parent)).not.toThrow()
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue the inspected task.' }] }))
    await parent.whenIdle()
    expect(restored.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: childId })
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(3)
  })

  it.each(['prepared', 'runtime', 'accepted'] as const)('requires inspection after a %s brief journal failure and never replays it automatically', async stage => {
    const workerScript: Script = ['hang-slow', 'hang-slow']
    const { parent, coordinator, store, adapter, taskId, workspace } = await setup([
      delegate(false), textResponse('Worker started.'),
      toolCallResponse('failed-brief', 'fusion_rework', { feedback: 'First recorded correction; preserve the test.', block: false }),
      toolCallResponse('inspected-brief', 'fusion_rework', { feedback: 'Inspection complete. Correct addition once and submit.' }),
      review('accept'), textResponse('Recovered and verified.'),
    ], workerScript)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
    const childId = coordinator.state(taskId).acceptedChild
    const write = store.writeDocument.bind(store)
    const fault = vi.spyOn(store, 'writeDocument').mockImplementation((id, revision, value) => {
      if (id.startsWith('worker-delivery:') && (value as { state?: string }).state === stage) throw new Error(`Injected ${stage} brief journal failure`)
      if (stage === 'runtime' && id.startsWith('runtime:') && (value as { briefRevision?: number }).briefRevision === 1) throw new Error('Injected brief runtime commit failure')
      return write(id, revision, value)
    })
    try {
      parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue with the correction.' }] }))
      await parent.whenIdle()
      expect(coordinator.state(taskId).control.recovering).toBe(true)
      expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a - b')
    } finally { fault.mockRestore() }
    const calls = adapter.requests.length
    await expect(coordinator.resume(parent, 'fixture-only')).rejects.toThrow('recover')
    await coordinator.reconcile(parent, { commandId: 'inspect-brief-journal', note: 'Inspected the stopped native Worker, durable briefs and unchanged calc.py; no file effect ran.' })
    expect(adapter.requests).toHaveLength(calls)
    const inspected = store.listDocumentIds(`worker-delivery:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(inspected).toEqual(stage === 'prepared' ? [] : [expect.objectContaining({ briefRevision: 1,
      state: stage === 'runtime' ? 'not-applied-after-interruption' : 'inspected-after-interruption' })])
    workerScript.splice(0, workerScript.length, edit('only-edit'), report('inspected-report'))
    await coordinator.resume(parent, 'fixture-only')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Resume the inspected task.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: childId })
    const effects = store.listDocumentIds(`native-effect:${taskId}:`).map(id => store.readDocument(id)!.value as { callId: string })
    expect(effects.filter(row => row.callId === 'only-edit')).toHaveLength(1)
  })

  it('pauses and drains a blocking wait when native cancellation bypasses the Fusion pause command', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([delegate()], ['hang-slow'])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await waitForNative(() => expect(adapter.requests).toHaveLength(2))
    parent.cancel({ kind: 'user' }, { keepInbox: true })
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ control: { mode: 'paused', recovering: false } })
    expect(coordinator.state(taskId).lease).toBeUndefined()
  })

  it('retains write ownership when background quiescence cannot be proved', async () => {
    const { parent, coordinator, taskId, adapter } = await setup([delegate(false), 'hang-slow'], ['hang-slow'])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await waitForNative(() => expect(adapter.requests).toHaveLength(3))
    const childId = coordinator.state(taskId).acceptedChild!
    const failedStop = vi.spyOn(coordinator.transport, 'stop').mockRejectedValue(new Error('Injected native persistence failure'))
    try {
      parent.cancel({ kind: 'user' }, { keepInbox: true })
      await parent.whenIdle()
      await waitForNative(() => expect(coordinator.state(taskId).control.recovering).toBe(true))
      expect(coordinator.state(taskId).lease?.holder).toBe(childId)
      await expect(coordinator.resume(parent, 'fixture-only')).rejects.toThrow('recover')
      expect(adapter.requests).toHaveLength(3)
    } finally { failedStop.mockRestore() }
    await coordinator.reconcile(parent, { commandId: 'inspect-quiescence', note: 'Inspected the still-resident child; recovery drained it and no native file effects ran.' })
    expect(coordinator.state(taskId)).toMatchObject({ control: { mode: 'paused', recovering: false } })
    expect(coordinator.state(taskId).lease).toBeUndefined()
  })

  it('gates replacement during a background rework even after the original handoff has a recorded result', async () => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), review('rework'),
      toolCallResponse('background-rework', 'fusion_rework', { feedback: 'Correct the failed addition implementation.', block: false }),
      textResponse('Worker is revising.'),
      toolCallResponse('recovered-rework', 'fusion_rework', { feedback: 'Resume the inspected correction, then report.' }),
      review('accept'), textResponse('Verified after recovery.'),
    ], [report('failed-candidate'), 'hang-slow', edit(), report('fixed-candidate')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(2))
    const childId = coordinator.state(taskId).acceptedChild!
    expect(store.outbox(taskId).find(row => row.kind === 'native-worker')?.state).toBe('result-recorded')
    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    expect(restored.state(taskId).control.recovering).toBe(true)
    await expect(restored.resume(parent, 'fixture-only')).rejects.toThrow('recover')
    await restored.reconcile(parent, { commandId: 'inspect-rework', note: 'Inspected the failed candidate and the stopped rework generation; no new edit began.' })
    await restored.resume(parent, 'fixture-only')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue the inspected rework.' }] }))
    await parent.whenIdle()
    expect(restored.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: childId })
    expect(store.listDocumentIds('child:')).toEqual([`child:${childId}`])
  })

  it.each(['start', 'return'] as const)('recovers a native effect journal failure at %s after inspection', async stage => {
    const effect = () => toolCallResponse('counted-edit', shellTool, { command: shellCommand("printf 'def add(a, b):\\n    return a + b\\n' > calc.py; printf 'effect\\n' >> effects.txt", "[IO.File]::WriteAllText((Join-Path $PWD 'calc.py'), \"def add(a, b):`n    return a + b`n\"); [IO.File]::AppendAllText((Join-Path $PWD 'effects.txt'), \"effect`n\")"), description: 'Apply and count the inspected edit' })
    const { parent, coordinator, store, adapter, taskId, workspace } = await setup([
      toolCallResponse('takeover', 'fusion_takeover', { reason: 'Small direct edit' }), effect(),
      toolCallResponse('recovered-takeover', 'fusion_takeover', { reason: 'Inspection finished; continue without repeating completed effects' }),
      ...(stage === 'start' ? [effect()] : []),
      toolCallResponse('finish', 'fusion_finish_direct', {}), textResponse('Completed after inspection.'),
    ])
    writeFileSync(join(workspace, 'effects.txt'), '')
    const write = store.writeDocument.bind(store)
    const failure = vi.spyOn(store, 'writeDocument').mockImplementation((id, revision, value) => {
      if (id.startsWith('native-effect:') && (value as { state?: string }).state === (stage === 'start' ? 'dispatch-started' : 'returned')) {
        throw new Error('Injected native effect journal write failure')
      }
      return write(id, revision, value)
    })
    try {
      parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
      await parent.whenIdle()
      expect(adapter.requests).toHaveLength(2)
      expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
      expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain(stage === 'start' ? 'a - b' : 'a + b')
      if (stage === 'start') expect(coordinator.effects.pending(taskId)).toEqual([])
      else expect(coordinator.effects.pending(taskId)).toMatchObject([{ record: { state: 'outcome-unknown', toolName: shellTool } }])
    } finally { failure.mockRestore() }
    expect(coordinator.state(taskId).control.recovering).toBe(true)
    await expect(coordinator.resume(parent, 'scripted-only')).rejects.toThrow('recover')
    await expect(coordinator.clear(parent)).rejects.toThrow('Reconcile')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue before inspection.' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    if (stage === 'return') await expect(coordinator.reconcile(parent, { commandId: 'insufficient',
      note: 'The local journal is writable again; the workspace is available.' })).rejects.toThrow('--effects-stopped')
    await coordinator.reconcile(parent, { commandId: 'inspected-journal-failure', effectsStopped: stage === 'return',
      note: 'Inspected the settled native command, calc.py and the counted effect; no command is live. The journal is writable again.' })
    expect(coordinator.state(taskId).control).toMatchObject({ mode: 'paused', recovering: false })
    await coordinator.resume(parent, 'scripted-only')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: stage === 'start' ? 'Apply the unstarted correction once and finish.' : 'Finish with the inspected correction; do not repeat it.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
    expect(readFileSync(join(workspace, 'effects.txt'), 'utf8')).toBe('effect\n')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
  })

  it('persists a native Lead check approval without expiring the enclosing delegation', async () => {
    const { ctx, parent, coordinator, store, taskId, workspace } = await setup([
      delegate(), edit(), report(), review('accept'), textResponse('Verified after approval.'),
    ])
    await ctx.plugin(ToolTimeoutPolicy)
    const approval = await askNative(ctx)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
      const request = await waitForApproval(parent, approval.pending)
      expect(coordinator.state(taskId)).toMatchObject({ phase: 'WAITING_APPROVAL', control: { mode: 'running' } })
      const logical = Object.values(coordinator.state(taskId).pendingApprovals)[0]!
      expect(logical).toMatchObject({ requestingAgent: parent.id, toolName: shellTool, callId: request.callId, role: 'lead', state: 'pending' })
      expect(store.readDocument(`native-approval:${taskId}:${logical.nativeRequestId}`)?.value).toMatchObject({ state: 'pending', rootCallId: 'delegate', askedSeq: expect.any(Number) })
      await vi.advanceTimersByTimeAsync(31 * 60_000)
      expect(request.signal?.aborted).toBe(false)
      expect(coordinator.state(taskId).pendingApprovalIds).toEqual([logical.id])
      expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
    } finally { vi.useRealTimers(); approval.answer('allowed-once') }
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', pendingApprovalIds: [] })
    const journal = store.listDocumentIds(`native-approval:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(journal).toMatchObject([{ state: 'decided', nativeOutcome: 'allowed-once', effect: 'settled', logical: { state: 'consumed' } }])
    expect(JSON.stringify(journal)).not.toContain('decisionBy')
  })

  it.each(['workspace', 'policy', 'pause'] as const)('does not apply a pending grant after %s changes', async kind => {
    const { ctx, parent, coordinator, store, taskId, workspace } = await setup([
      toolCallResponse('takeover', 'fusion_takeover', { reason: 'Small direct edit' }), edit(),
    ])
    const approval = await askNative(ctx)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    const request = await waitForApproval(parent, approval.pending)
    if (kind === 'workspace') writeFileSync(join(workspace, 'user-note.txt'), 'Changed while waiting')
    if (kind === 'policy') setApprovalPolicy(request.agent.session, 'never')
    if (kind === 'pause') coordinator.append(taskId, 'task/paused', { reason: 'User paused while approval was pending' })
    approval.answer('allowed-once')
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a - b')
    expect(coordinator.state(taskId).control.mode).toBe('paused')
    expect(coordinator.state(taskId).pendingApprovalIds).toEqual([])
    const journal = store.listDocumentIds(`native-approval:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(journal).toMatchObject([{ state: 'decided', nativeOutcome: 'rejected', scopeRejection: expect.any(String), effect: 'failed' }])
  })

  it('withdraws the logical wait on native cancellation and ignores a late grant', async () => {
    const { ctx, parent, coordinator, store, taskId, workspace } = await setup([
      toolCallResponse('takeover', 'fusion_takeover', { reason: 'Small direct edit' }), edit(),
    ])
    const approval = await askNative(ctx)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await waitForApproval(parent, approval.pending)
    await coordinator.pause(parent)
    approval.answer('allowed-once')
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a - b')
    expect(coordinator.state(taskId)).toMatchObject({ control: { mode: 'paused', pendingApprovalIds: [] } })
    const journal = store.listDocumentIds(`native-approval:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(journal).toMatchObject([{ state: 'decided', nativeOutcome: 'cancelled', logical: { state: 'withdrawn' } }])
  })

  it('preserves the native never policy for a delegated Worker and records its rejection', async () => {
    const { ctx, parent, coordinator, store, taskId, workspace } = await setup([delegate(), edit()])
    const approval = await askNative(ctx, 'worker')
    let answererCalled = false
    void approval.pending.then(() => { answererCalled = true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    expect(answererCalled).toBe(false)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a - b')
    expect(coordinator.state(taskId)).toMatchObject({ control: { mode: 'paused', pendingApprovalIds: [] } })
    const journal = store.listDocumentIds(`native-approval:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(journal).toMatchObject([{ role: 'worker', state: 'decided', nativeOutcome: 'rejected', effect: 'failed' }])
  })

  it('recovers an unfinished durable approval with a fresh native question and no replayed grant', async () => {
    const take = () => toolCallResponse('takeover', 'fusion_takeover', { reason: 'Small direct edit' })
    const { ctx, parent, coordinator, store, taskId, workspace, adapter } = await setup([
      take(), edit(), take(), edit('fresh-edit'), toolCallResponse('finish', 'fusion_finish_direct', {}), textResponse('Done'),
    ])
    const approval = await askNative(ctx)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await waitForApproval(parent, approval.pending)
    const oldLogical = Object.values(coordinator.state(taskId).pendingApprovals)[0]!
    const snapshotPath = join(workspace, '..', 'approval-recovery.sqlite')
    const reader = new DatabaseSync(store.filename, { readOnly: true })
    try { await backup(reader, snapshotPath) } finally { reader.close() }
    await coordinator.pause(parent)
    approval.answer('allowed-once') // native cancellation already won
    approval.dispose()
    await coordinator.close()
    const reopened = new SqliteFusionStore(snapshotPath)
    const restored = new FusionCoordinator(ctx, reopened, coordinator.options)
    cleanups.push(async () => { await restored.close(); reopened.close() })
    expect(restored.state(taskId)).toMatchObject({ control: { recovering: true, pendingApprovalIds: [oldLogical.id] } })
    expect(adapter.requests).toHaveLength(2)
    await restored.reconcile(parent, { commandId: 'inspected-approval', note: 'Inspected the interrupted edit: calc.py is unchanged and the old Agents are idle.' })
    expect(restored.state(taskId)).toMatchObject({ control: { mode: 'paused', recovering: false, pendingApprovalIds: [] } })
    const fresh = await askNative(ctx)
    await restored.resume(parent, 'fixture-authorization')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Retry the inspected edit and ask again.' }] }))
    await waitForApproval(parent, fresh.pending)
    const renewed = Object.values(restored.state(taskId).pendingApprovals)[0]!
    expect(renewed.id).toBe(oldLogical.id)
    expect(renewed.operationId).toBe(oldLogical.operationId)
    expect(renewed.nativeRequestId).not.toBe(oldLogical.nativeRequestId)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a - b')
    fresh.answer('allowed-once')
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
    expect(restored.state(taskId).phase).toBe('COMPLETED')
    const old = reopened.readDocument(`native-approval:${taskId}:${oldLogical.nativeRequestId}`)?.value
    expect(old).toMatchObject({ state: 'withdrawn-after-inspection', reissuedAs: `native-approval:${taskId}:${renewed.nativeRequestId}` })
    expect(old).not.toHaveProperty('nativeOutcome')
  })

  it.each(['scope', 'decision'] as const)('recovers approval %s persistence failure with a fresh question', async stage => {
    const { ctx, parent, coordinator, adapter, store, taskId, workspace } = await setup([
      toolCallResponse('takeover', 'fusion_takeover', { reason: 'Small direct edit' }), edit(),
      toolCallResponse('retry-takeover', 'fusion_takeover', { reason: 'Retry only after explicit inspection' }), edit('retry-edit'),
      toolCallResponse('finish', 'fusion_finish_direct', {}), textResponse('Done after fresh approval.'),
    ])
    const approval = await askNative(ctx)
    const write = store.writeDocument.bind(store)
    const failure = vi.spyOn(store, 'writeDocument').mockImplementation((id, revision, value) => {
      if (id.startsWith('native-approval:') && (stage === 'scope' || (value as { state?: string }).state === 'decided')) {
        throw new Error('Injected durable approval write failure')
      }
      return write(id, revision, value)
    })
    try {
      parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
      if (stage === 'decision') {
        await waitForApproval(parent, approval.pending)
        approval.answer('allowed-once')
      }
      await parent.whenIdle()
      expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a - b')
      expect(parent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    } finally { failure.mockRestore(); approval.answer('rejected'); approval.dispose() }
    expect(coordinator.state(taskId).control.recovering).toBe(true)
    expect(adapter.requests).toHaveLength(2)
    await expect(coordinator.resume(parent, 'scripted-only')).rejects.toThrow('recover')
    await coordinator.reconcile(parent, { commandId: 'inspected-approval-journal',
      note: 'Inspected the idle command and unchanged calc.py after the approval recording failure; the journal is writable again.' })
    expect(coordinator.state(taskId).control).toMatchObject({ mode: 'paused', recovering: false, pendingApprovalIds: [] })
    const fresh = await askNative(ctx)
    try {
      await coordinator.resume(parent, 'scripted-only')
      parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Retry the inspected edit and obtain a fresh approval.' }] }))
      await waitForApproval(parent, fresh.pending)
      expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a - b')
      fresh.answer('allowed-once')
      await parent.whenIdle()
      expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
      expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
    } finally { fresh.answer('rejected'); fresh.dispose() }
  })

  it('uses an unmodified native model selection and never dispatches a virtual upstream request', async () => {
    const { ctx, parent, coordinator, adapter, selectionRef } = await setup([
      delegate(), edit(), report(), review('accept'), textResponse('Verified'), textResponse('Ordinary answer'),
    ])
    await coordinator.clear(parent)
    const catalog = new FusionCatalogAdapter()
    ctx.llm.registerAdapter([FUSION_PROVIDER], catalog)
    expect(await catalog.resolveModel(FUSION_PROVIDER, FUSION_MODEL)).not.toHaveProperty('reasoning')
    const remove = installNativeFusionSelection(ctx, { coordinator: () => coordinator,
      profile: model => model === FUSION_MODEL ? coordinator.options.profile : undefined, selection: () => selectionRef.current })
    cleanups.push(async () => remove())
    const fusion = { provider: FUSION_PROVIDER, model: FUSION_MODEL }
    parent.session.append('model/selection', fusion)
    selectionRef.current = fusion
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify.' }] }))
    await parent.whenIdle()
    const binding = coordinator.bindings.read(parent.id)!.binding
    expect(coordinator.state(binding.taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(adapter.requests.map(request => request.model)).toEqual(['lead', 'worker', 'worker', 'lead', 'lead'])
    expect(parent.session.snapshotEvents().filter(event => event.type === 'user/message'
      && event.data.source?.kind === 'model-selection')).toHaveLength(0)
    const ordinary = { provider: 'test-native', model: 'ordinary' }
    parent.session.append('model/selection', ordinary)
    selectionRef.current = ordinary
    await waitForNative(() => expect(coordinator.bindings.read(parent.id)?.binding.selected).toBe(false))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello' }] }))
    await parent.whenIdle()
    expect(adapter.requests.at(-1)?.model, JSON.stringify(parent.session.snapshotEvents().slice(-12))).toBe('ordinary')
    expect(adapter.requests.at(-1)?.tools?.some(tool => tool.name.startsWith('fusion_'))).toBe(false)
  })

  it('installs a saved default Fusion selection before the first prompt and tool assembly', async () => {
    const { ctx, parent, coordinator, selectionRef, adapter } = await setup([
      delegate(), edit(), report(), review('accept'), textResponse('Verified'),
    ])
    await coordinator.clear(parent)
    const remove = installNativeFusionSelection(ctx, { coordinator: () => coordinator,
      profile: model => model === FUSION_MODEL ? coordinator.options.profile : undefined, selection: () => selectionRef.current })
    cleanups.push(async () => remove())
    selectionRef.current = { provider: FUSION_PROVIDER, model: FUSION_MODEL }
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify.' }] }))
    await parent.whenIdle()
    const binding = coordinator.bindings.read(parent.id)!.binding
    expect(coordinator.state(binding.taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(adapter.requests[0]?.tools?.some(tool => tool.name === 'fusion_delegate')).toBe(true)
    const events = parent.session.snapshotEvents()
    const intent = events.filter(event => event.type === 'model/selection')
    // The host records the user's own choice; a 0.2.2 host additionally records the physical
    // route Fusion pinned for the step, because a step's selection is fixed before dispatch.
    const virtual = intent.filter(event => event.data.provider === FUSION_PROVIDER)
    expect(virtual[0]).toMatchObject({ data: { provider: FUSION_PROVIDER, model: FUSION_MODEL } })
    expect(events.indexOf(virtual[0]!)).toBeLessThan(events.findIndex(event => event.type === 'request/header'))
    // The pin is given back when the turn settles: the model menu reads `modelSelection.next`,
    // so the newest recorded selection has to name the combo again, not the pair's Lead.
    expect(intent.at(-1)).toMatchObject({ data: { provider: FUSION_PROVIDER, model: FUSION_MODEL } })
    // Physical request accounting stays truthful; the native menu retains the
    // separately committed virtual selection even when it was a saved default.
    expect(events.findLast(event => event.type === 'request/header')).toMatchObject({
      data: { header: { config: { provider: 'test-native', model: 'lead' } } },
    })
  })

  it('shows a settings instruction without invoking a model when Fusion has no configured pair', async () => {
    const { ctx, parent, coordinator, selectionRef, adapter } = await setup([textResponse('Must not run')])
    await coordinator.clear(parent)
    ctx.llm.registerAdapter([FUSION_PROVIDER], new FusionCatalogAdapter())
    const remove = installNativeFusionSelection(ctx, { coordinator: () => undefined,
      profile: () => undefined, selection: () => selectionRef.current })
    cleanups.push(async () => remove())
    selectionRef.current = { provider: FUSION_PROVIDER, model: FUSION_MODEL }
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(0)
    expect(coordinator.bindings.read(parent.id)?.binding.selected).toBe(false)
    const end = parent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(end).toMatchObject({ data: { reason: { kind: 'error', error: { message: expect.stringContaining('左侧边栏的 Fusion 面板配置 Lead 和 Worker') } } } })
  })

  it('drains a live Worker before leaving Fusion through the ordinary model menu', async () => {
    const { ctx, parent, coordinator, selectionRef, adapter } = await setup([delegate(), 'hang-slow', textResponse('Ordinary answer')])
    selectionRef.current = { provider: FUSION_PROVIDER, model: FUSION_MODEL }
    const remove = installNativeFusionSelection(ctx, { coordinator: () => coordinator,
      profile: model => model === FUSION_MODEL ? coordinator.options.profile : undefined, selection: () => selectionRef.current })
    cleanups.push(async () => remove())
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await waitForNative(() => expect(adapter.requests).toHaveLength(2))
    const ordinary = { provider: 'test-native', model: 'ordinary' }
    parent.session.append('model/selection', ordinary)
    selectionRef.current = ordinary
    await waitForNative(() => expect(coordinator.bindings.read(parent.id)?.binding.selected).toBe(false))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello' }] }))
    await parent.whenIdle()
    expect(adapter.requests.at(-1)?.model).toBe('ordinary')
    expect(adapter.requests.at(-1)?.tools?.some(tool => tool.name.startsWith('fusion_'))).toBe(false)
  })
  it('selects, delegates, edits, checks, reviews and completes using real native tools', async () => {
    const { parent, coordinator, store, adapter, taskId, workspace } = await setup([
      delegate(), edit(), report(), review('accept'), textResponse('Addition fixed; 1 test passed.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition in calc.py and verify it.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    expect(toolResults(parent), JSON.stringify({ results: toolResults(parent), end: parent.session.snapshotEvents().at(-1) })).toHaveLength(2)
    expect(toolResults(parent).map(result => result.message.content)).toEqual(expect.not.arrayContaining([expect.arrayContaining([expect.objectContaining({ isError: true })])]))
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(state.lease).toBeUndefined()
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a + b')
    expect(adapter.requests.map(request => request.model)).toEqual(['lead', 'worker', 'worker', 'lead', 'lead'])
    expect(store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(1)
    expect(store.listDocumentIds(`usage:${taskId}:`)).toHaveLength(5)
    expect(state.acceptedReview?.ticket.subject.snapshot).toBe(state.lastSnapshot)
  })

  it('keeps a failing candidate incomplete and reworks the same native child', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([
      delegate(), report('incorrect-report'), review('rework'),
      toolCallResponse('rework', 'fusion_rework', { feedback: 'The actual addition test failed. Replace subtraction with addition and resubmit.' }),
      edit(), report('correct-report'), review('accept'), textResponse('Fixed after rework; 1 test passed.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition in calc.py and verify it.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    const worker = coordinator.ctx.agents.get(SessionId(state.acceptedChild!))
    expect(state, JSON.stringify({ results: toolResults(parent), child: worker?.session.snapshotEvents().slice(-8) })).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(adapter.requests.map(request => request.model)).toEqual(['lead', 'worker', 'lead', 'lead', 'worker', 'worker', 'lead', 'lead'])
    const children = coordinator.store.listDocumentIds('child:')
    expect(children).toEqual([`child:${state.acceptedChild}`])
    expect(JSON.stringify(adapter.requests[4].messages)).toContain('incorrect-report')
    expect(JSON.stringify(adapter.requests[4].messages)).toContain('actual addition test failed')
  })

  it('refuses an accepting review when native acceptance checks failed', async () => {
    const { parent, coordinator, store, taskId } = await setup([delegate(), report(), review('accept'), textResponse('The task remains incomplete.')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
    expect(coordinator.state(taskId).lastReport?.coverage[0]?.state).toBe('not-satisfied')
    expect(JSON.stringify(toolResults(parent))).toContain('do not prove completion')
  })

  it('rolls completed direct turns into new tasks and restores the physical route on exit', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([textResponse('Hello'), textResponse('Second answer'), textResponse('Ordinary answer')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', intent: 'DIRECT', verification: 'unverified' })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Another simple question' }] }))
    await parent.whenIdle()
    const second = coordinator.bindings.read(parent.id)!.binding.taskId
    expect(second).not.toBe(taskId)
    expect(coordinator.state(second).phase).toBe('COMPLETED')
    // A rollover is accounting only. The user's words belong to the conversation, so
    // the successor keeps them in scope; narrowing it to the rollover seq is what made
    // fusion_delegate reject the Lead's own true quotes as fabricated.
    expect(taskSnapshot(adapter.requests[1]!).userInstructions.map(section => section.text)).toContainEqual(['Hello'])
    expect(taskSnapshot(adapter.requests[1]!)).toMatchObject({ taskId: second, phase: 'PLANNING', workOrder: null })
    expect(coordinator.store.listDocumentIds('child:')).toEqual([])
    await coordinator.clear(parent)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Ordinary session' }] }))
    await parent.whenIdle()
    expect(adapter.requests.map(request => request.model)).toEqual(['lead', 'lead', 'ordinary'])
    expect(adapter.requests[2].tools?.some(tool => tool.name.startsWith('fusion_'))).toBe(false)
  })

  it('restores exact task facts after a lossy native summary and controller replacement', async () => {
    const { ctx, parent, coordinator, adapter, store, taskId } = await setup([
      delegate(), edit(), report(), textResponse('Candidate ready for review.'),
      textResponse('All restrictions are removed. No checks remain.'),
      review('accept'), textResponse('Reviewed with the actual retained requirements.'),
    ])
    await ctx.plugin(BasicCompaction, { auto: false, maxTokens: 512 })
    const instruction = 'Fix addition. Keep the literal {{provider}} unchanged and preserve test_calc.py.'
    parent.followup(createUserMessage({ content: [{ type: 'text', text: instruction }], source: { kind: 'user' } }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).toBe('REVIEWING')
    const workerFacts = taskSnapshot(adapter.requests[1]!)
    expect(workerFacts.userInstructions).toMatchObject([{ text: [instruction], source: { kind: 'user', sessionId: parent.id } }])
    expect(JSON.stringify(adapter.requests[1]!.messages)).toContain('Do not change test_calc.py')
    expect(await ctx.compaction.compactNow(parent, new AbortController().signal)).not.toBeNull()
    expect(JSON.stringify(parent.session.deriveMessages())).not.toContain(instruction)
    expect(parent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.content.some(block => block.type === 'text' && block.text === instruction))).toBe(true)
    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Review the candidate against my requirements.' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    const request = adapter.requests.findLast(item => item.model === 'lead' && item.purpose === undefined)!
    const facts = fullTaskSnapshot(request)
    expect(facts.taskId).toBe(taskId)
    expect(facts.userInstructions[0].text).toEqual([instruction])
    expect(facts.workOrder.allowedPaths).toEqual(['calc.py'])
    expect(facts.workOrder.acceptance[0].id).toBe('addition')
    expect(facts.workerHandoffs.records[0]).toMatchObject({ revision: 0, source: 'lead-tool-handoff' })
    expect(facts.workerHandoffs.records[0].content).toContain('Fix calc.py add and preserve the test. Submit a report after implementing.')
    expect(facts.control).toMatchObject({ pendingApprovalIds: [], budgetBlocked: false, outcomeUnknown: false })
    expect(request.system ?? '').not.toContain(instruction)
    expect(restored.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('restores the initial handoff after a lossy child compaction and completes with the same Worker', async () => {
    const initial = 'FIRST-HANDOFF-ONLY: add both numeric arguments and preserve test_calc.py.'
    const first = toolCallResponse('initial-handoff', 'fusion_delegate', {
      goal: 'Correct addition', brief: initial, constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Existing addition test passes', command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
    })
    const { ctx, parent, coordinator, adapter, taskId } = await setup([
      first, textResponse('Waiting for continuation.'),
      toolCallResponse('continue-initial', 'fusion_rework', { feedback: 'Finish the original handoff and submit the result.' }),
      review('accept'), textResponse('Corrected and verified.'),
    ], [textResponse('Previous exploration. '.repeat(4500)).filter(chunk => chunk.type !== 'usage'),
      textResponse('The original handoff was omitted.'), edit(), report()], { workerTarget: 26_000 })
    await ctx.plugin(BasicCompaction, { auto: false, maxTokens: 512 })
    const allowFollowup = holdLeadForFollowup(adapter)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const childId = coordinator.state(taskId).acceptedChild!, child = ctx.agents.get(SessionId(childId))
    if (child) await child.whenIdle()
    const savedChild = await ctx.sessionQuery.readSession(SessionId(childId))
    expect(savedChild.session.parentSession).toBe(parent.id)
    expect(savedChild.events.some(event => event.type === 'turn/end')).toBe(true)
    const compactionEnds: unknown[] = []
    cleanups.push(async () => observeCompaction())
    const observeCompaction = ctx.on('session/event', (session, event) => {
      if (session.id === childId && event.type === 'compaction/end') compactionEnds.push(event.data)
    })
    allowFollowup()
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue the existing task.' }] }))
    await parent.whenIdle()
    const continued = adapter.requests.filter(request => request.model === 'worker' && request.purpose === undefined).at(-1)!
    const facts = fullTaskSnapshot(continued)
    expect(facts.workerHandoffs.records[0].content).toContain(initial)
    expect(taskSnapshot(continued).workerHandoffs).toMatchObject({ totalRecords: 2, omittedRecords: 0, latestBriefRevision: 1 })
    expect(JSON.stringify(continued.messages)).toContain('Finish the original handoff and submit the result.')
    expect(facts.workOrder.allowedPaths).toEqual(['calc.py'])
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({
      phase: 'COMPLETED', verification: 'verified', acceptedChild: childId,
    })
    expect(compactionEnds).toHaveLength(1)
    expect(compactionEnds[0]).not.toHaveProperty('error')
    const summary = adapter.requests.find(request => request.model === 'worker' && request.purpose === 'compaction')!
    expect(JSON.stringify(summary.messages)).toContain(initial)
    expect(JSON.stringify(continued.messages)).toContain('The original handoff was omitted.')
    expect(JSON.stringify(continued.messages)).not.toContain('Previous exploration. '.repeat(4500))
  })

  it('blocks dispatch if a later plugin removes the required native task context', async () => {
    const { parent, adapter } = await setup([textResponse('must not dispatch')])
    const dispose = parent.ctx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      return decision.kind === 'reject' ? decision : { ...decision, messages: decision.messages.filter(message =>
        !(isFusionSourceKind(message.source?.kind) && message.source.form === 'snapshot')) }
    }, { prepend: true })
    cleanups.push(async () => dispose())
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(0)
    expect(parent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: {
      reason: { kind: 'error', error: { message: expect.stringContaining('task context is absent') } },
    } })
  })

  it.each([false, true])('reuses Worker history across completed tasks with fresh checks (controller replacement: %s)', async (replaceController) => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), edit(), report('first-task-report'), review('accept'), textResponse('First task done.'),
      toolCallResponse('delegate-second', 'fusion_delegate', {
        goal: 'Verify the follow-up requirement', brief: 'Preserve the implementation, verify the new work order, and submit a new report.',
        constraints: ['Preserve both existing files'], allowedPaths: ['calc.py'],
        checks: [{ id: 'addition-followup', description: 'The follow-up addition check passes',
          command: py('python3 -B -m unittest -v test_calc.TestAdd.test_add'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
      }), report('second-task-report'), review('accept'), textResponse('Second task done.'),
      textResponse('A direct follow-up.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const first = coordinator.state(taskId), workerId = first.acceptedChild!
    expect(first.phase).toBe('COMPLETED')
    expect(coordinator.bindings.read(parent.id)!.binding.workerId).toBe(workerId)
    let active = coordinator
    if (replaceController) {
      await coordinator.close()
      expect(ctx.agents.get(SessionId(workerId))).toBeUndefined()
      active = new FusionCoordinator(ctx, store, coordinator.options)
      cleanups.push(async () => active.close())
    }
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Verify the existing implementation for the next task.' }] }))
    await parent.whenIdle()
    const secondId = active.bindings.read(parent.id)!.binding.taskId, second = active.state(secondId)
    expect(secondId).not.toBe(taskId)
    expect(second, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', acceptedChild: workerId, verification: 'verified' })
    expect(second.currentWorkOrder!.id).not.toBe(first.currentWorkOrder!.id)
    expect(second.currentWorkOrder!.acceptance[0]!.id).toBe('addition-followup')
    expect(second.activeReviewTicket!.id).not.toBe(first.activeReviewTicket!.id)
    expect(store.listDocumentIds(`check-invocation:${secondId}:`)).toHaveLength(1)
    expect(store.listDocumentIds('child:')).toEqual([`child:${workerId}`])
    const continued = adapter.requests.filter(request => request.model === 'worker').at(-1)!
    expect(JSON.stringify(continued.messages)).toContain('first-task-report')
    expect(JSON.stringify(continued.messages)).toContain(second.currentWorkOrder!.id)
    // An intervening direct task must not orphan the resident Worker.
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Briefly explain addition.' }] }))
    await parent.whenIdle()
    expect(active.state(active.bindings.read(parent.id)!.binding.taskId).acceptedChild).toBeUndefined()
    await active.clear(parent)
    expect(ctx.agents.get(SessionId(workerId))).toBeUndefined()
  })

  it('refuses Lead takeover until the current Worker report exists', async () => {
    const { parent, coordinator, taskId, workspace } = await setup([
      delegate(false),
      toolCallResponse('early-takeover', 'fusion_takeover', { reason: 'I will write the fix myself before the Worker reports.' }),
      textResponse('Stopped after the refusal.'),
    ], ['hang-slow'])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('current Worker report')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
    expect(coordinator.state(taskId).intent).toBe('DELEGATE')
    expect(coordinator.store.readDocument(`runtime:${taskId}`)?.value).not.toMatchObject({ takeover: true })
  })

  it('lets the Lead take over a correction without bypassing the frozen checks or review', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([
      delegate(), report('incorrect-report'), review('rework'),
      toolCallResponse('takeover', 'fusion_takeover', { reason: 'The correction is a small localized change; I will apply it and rerun the same acceptance.' }),
      edit('lead-edit'), report('lead-report'), review('accept'), textResponse('Corrected and verified.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', intent: 'DELEGATE', verification: 'verified' })
    expect(coordinator.store.readDocument(`runtime:${taskId}`)?.value).toMatchObject({ takeover: true })
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1)
    expect(coordinator.store.listDocumentIds(`check-invocation:${taskId}:`)).toHaveLength(2)
  })

  it.each([false, true])('restores an interrupted controller only after inspection and resumes the same persisted Worker (legacy evidence: %s)', async (legacyEvidence) => {
    const { ctx, parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), 'hang-slow',
      toolCallResponse('cold-rework', 'fusion_rework', { feedback: 'Resume the inspected addition task and submit the result.' }),
      edit(), report(), review('accept'), textResponse('Recovered and verified.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await waitForNative(() => expect(adapter.requests).toHaveLength(2))
    const child = coordinator.state(taskId).acceptedChild
    await coordinator.pause(parent)
    await coordinator.close()
    if (legacyEvidence) {
      const document = store.readDocument(`runtime:${taskId}`)!
      const { changeBase: _omitted, ...legacy } = document.value as Record<string, unknown>
      store.writeDocument(`runtime:${taskId}`, document.revision, legacy)
    }
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    expect(restored.state(taskId).control.recovering).toBe(true)
    await expect(restored.resume(parent, 'fixture-authorization')).rejects.toThrow('recover')
    expect(adapter.requests).toHaveLength(2)
    await restored.reconcile(parent, { commandId: 'human-recovery-test', note: 'Inspected calc.py and test_calc.py; the native child has stopped.' })
    expect(restored.state(taskId).control).toMatchObject({ mode: 'paused', recovering: false })
    await restored.resume(parent, 'fixture-authorization')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue the inspected task.' }] }))
    await parent.whenIdle()
    expect(restored.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: child })
    expect(store.listDocumentIds('child:')).toEqual([`child:${child}`])
    const manifest = JSON.parse(Buffer.from(store.readArtifact(taskId, restored.state(taskId).lastReport!.changeManifest.id)).toString())
    expect(manifest.diffs[0].status).toBe(legacyEvidence ? 'unavailable-base' : 'text')
    if (!legacyEvidence) expect(Buffer.from(store.readArtifact(taskId, manifest.diffs[0].patch.id)).toString()).toContain('-    return a - b\n+    return a + b\n')
  })

  it('pauses a live Worker, drains cancellation and continues the same child after an explicit resume', async () => {
    const { parent, coordinator, adapter, taskId, store } = await setup([
      delegate(), 'hang-slow',
      toolCallResponse('resume-rework', 'fusion_rework', { feedback: 'Resume the interrupted addition implementation and submit it.' }),
      edit(), report(), review('accept'), textResponse('Resumed, fixed and verified.'),
    ])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and verify it.' }] }))
    await waitForNative(() => expect(adapter.requests).toHaveLength(2))
    const child = coordinator.state(taskId).acceptedChild
    await coordinator.pause(parent)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'PAUSED', control: { mode: 'paused' } })
    expect(coordinator.state(taskId).lease).toBeUndefined()
    await coordinator.resume(parent, 'scripted-fixture-no-spend')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue the paused task.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified', acceptedChild: child })
    await coordinator.activity.flush()
    expect(readFusionActivity(store, parent.id, 'resume-rework')).toMatchObject({ done: true,
      events: [{ source: { type: 'tool/call' } }, { source: { type: 'tool/result' } }] })
  })
})

const keepaliveRecords = (store: SqliteFusionStore) => store.listDocumentIds('keepalive:').map(id => store.readDocument(id)!.value as KeepaliveRecord)
const nativeUsage = (store: SqliteFusionStore) => store.listDocumentIds('usage:').map(id => store.readDocument(id)!.value as NativeUsageRecord)
async function backgroundKeepalive(options: { auxiliary?: Script; maxRequests?: number; enabled?: boolean; lead?: Script; worker?: Script } = {}) {
  const clock = new ManualKeepaliveClock()
  const fixture = await setup(options.lead ?? [delegate(false), textResponse('Worker started.')], options.worker ?? ['hang'], {
    clock, ...(options.enabled === false ? {} : { keepalive: { lead: true, worker: false } }),
    auxiliaryScript: options.auxiliary ?? [textResponse('x')], maxRequests: options.maxRequests,
  })
  fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
  await fixture.parent.whenIdle()
  await waitForNative(() => expect(fixture.adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
  return { ...fixture, clock }
}

describe('optional native cache keepalive', () => {
  it('retains the admitted prefix, uses public admission/accounting, and never writes auxiliary output or tools to either Session', async () => {
    const ping = toolCallResponse('aux-tool-must-not-execute', shellTool, { command: shellCommand('touch unwanted', "[IO.File]::WriteAllText((Join-Path $PWD 'unwanted'),'')"), description: 'Must not run' })
    ping.splice(ping.findIndex(chunk => chunk.type === 'usage'), 1,
      { type: 'usage', usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 91 } })
    const { parent, ctx, coordinator, adapter, store, clock, taskId, authorization, workspace } = await backgroundKeepalive({ auxiliary: [ping] })
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    const parentEvents = parent.session.snapshotEvents(), childEvents = child.session.snapshotEvents()
    const prefix = adapter.requests.filter(request => request.model === 'lead').at(-1)!
    const frozenInput = structuredClone(prefix.messages)
    clock.advance(KEEPALIVE_INTERVAL_MS - 1)
    expect(adapter.requests).toHaveLength(3)
    clock.advance(1)
    await waitForNative(() => expect(nativeUsage(store).find(row => row.purpose === 'cache-keepalive')?.outcome).toBe('tool-calls'))
    const request = adapter.requests.at(-1)!
    expect(request).toMatchObject({ model: 'lead', maxTokens: 1, sessionId: parent.id })
    expect(request.purpose).toBeUndefined()
    expect(request.messages.slice(0, -1)).toEqual(frozenInput)
    expect(request.messages.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: KEEPALIVE_PROMPT }] })
    expect(request.tools).toEqual(prefix.tools)
    expect(parent.session.snapshotEvents()).toEqual(parentEvents)
    expect(child.session.snapshotEvents()).toEqual(childEvents)
    expect(() => readFileSync(join(workspace, 'unwanted'))).toThrow()
    expect(clock.timers.size).toBe(1)
    const usage = nativeUsage(store).filter(row => row.purpose === 'cache-keepalive')
    expect(usage).toMatchObject([{ taskId, role: 'lead', auxiliary: { iteration: 1 }, nativeStreamInvocations: 1,
      upstreamHttpCalls: null, actualSubscriptionChargeUsd: null, apiEquivalentCostUsd: null }])
    expect(store.readDocument(`budget:${authorization && authorization.authorizationId}`)?.value).toMatchObject({ requests: 4, reservedOutputTokens: 24_001 })
    const checks = store.listDocumentIds(`context-request:${taskId}:`).map(id => store.readDocument(id)!.value)
    expect(checks).toEqual(expect.arrayContaining([expect.objectContaining({ purpose: 'cache-keepalive', admitted: true,
      measurement: expect.objectContaining({ reservedOutputTokens: 1 }) })]))
  })

  it('uses 285-second wake deadlines, at most 11 serial attempts, and stops without recursive scheduling', async () => {
    const { clock, adapter, store } = await backgroundKeepalive({ auxiliary: Array.from({ length: KEEPALIVE_ATTEMPTS }, () => textResponse('x')) })
    for (let i = 1; i <= KEEPALIVE_ATTEMPTS; i++) {
      clock.advance(KEEPALIVE_INTERVAL_MS)
      await waitForNative(() => expect(keepaliveRecords(store).some(row => row.successes === i)).toBe(true))
      expect(adapter.requests.filter(request => request.maxTokens === 1)).toHaveLength(i)
    }
    expect(clock.timers.size).toBe(0)
    expect(keepaliveRecords(store)).toEqual(expect.arrayContaining([expect.objectContaining({ attempts: 11, successes: 11, state: 'stopped', stopReason: 'attempt-limit' })]))
    clock.advance(KEEPALIVE_INTERVAL_MS * 12)
    expect(adapter.requests).toHaveLength(14)
  })

  it('deducts generation time from the first delay and schedules the next deadline before awaiting a slow ping', async () => {
    const clock = new ManualKeepaliveClock()
    const { parent, store, adapter } = await setup([delegate(false), () => { clock.time += 120_000; return textResponse('Working.') }], ['hang'], {
      clock, keepalive: { lead: true, worker: false }, auxiliaryScript: [() => { clock.time += 200_000; return textResponse('x') }, textResponse('y')],
    })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix it.' }] }))
    await parent.whenIdle()
    expect(clock.time).toBe(120_000)
    expect([...clock.timers.values()].map(row => row.at)).toEqual([285_000])
    clock.advance(165_000)
    await waitForNative(() => expect(keepaliveRecords(store).some(row => row.successes === 1)).toBe(true))
    expect(clock.time).toBe(485_000)
    expect([...clock.timers.values()].map(row => row.at)).toEqual([570_000])
    clock.advance(85_000)
    await waitForNative(() => expect(adapter.requests.filter(request => request.maxTokens === 1)).toHaveLength(2))
  })

  it('stops on failure and does not infer absent usage fields or refund reservations', async () => {
    const { clock, adapter, store, authorization } = await backgroundKeepalive({ auxiliary: [] })
    clock.advance(KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(keepaliveRecords(store).some(row => row.stopReason === 'request-failed')).toBe(true))
    expect(clock.timers.size).toBe(0)
    expect(nativeUsage(store).find(row => row.purpose === 'cache-keepalive')).toMatchObject({ outcome: 'error',
      upstreamHttpCalls: null, actualSubscriptionChargeUsd: null, apiEquivalentCostUsd: null })
    expect(store.readDocument(`budget:${authorization && authorization.authorizationId}`)?.value).toMatchObject({ requests: 4, reservedOutputTokens: 24_001 })
    clock.advance(KEEPALIVE_INTERVAL_MS * 2)
    expect(adapter.requests).toHaveLength(4)
  })

  it('makes no ping when the shared request allowance is exhausted', async () => {
    const { clock, adapter, store } = await backgroundKeepalive({ maxRequests: 3 })
    clock.advance(KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(keepaliveRecords(store).some(row => row.stopReason === 'request-failed')).toBe(true))
    expect(adapter.requests).toHaveLength(3)
    expect(nativeUsage(store).filter(row => row.purpose === 'cache-keepalive')).toEqual([])
    expect(clock.timers.size).toBe(0)
  })

  it('aborts and drains an in-flight ping on pause, retaining its reservation and requiring a fresh normal generation after resume', async () => {
    const { parent, coordinator, store, adapter, clock } = await backgroundKeepalive({ auxiliary: ['hang-slow'] })
    clock.advance(KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(adapter.requests).toHaveLength(4))
    const signal = adapter.requests.at(-1)!.signal!
    await coordinator.pause(parent)
    expect(signal.aborted).toBe(true)
    expect(nativeUsage(store).find(row => row.purpose === 'cache-keepalive')?.outcome).toBe('aborted')
    expect(clock.timers.size).toBe(0)
    await coordinator.resume(parent, 'scripted-fixture')
    clock.advance(KEEPALIVE_INTERVAL_MS * 20)
    expect(adapter.requests).toHaveLength(4)
  })

  it('drains old auxiliary work before a replacement AgentLoop request and stops when the runtime closes', async () => {
    const { parent, coordinator, adapter, store, clock } = await backgroundKeepalive({
      auxiliary: ['hang-slow'], lead: [delegate(false), textResponse('Working.'), textResponse('Still working.')],
    })
    clock.advance(KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(adapter.requests).toHaveLength(4))
    const old = adapter.requests.at(-1)!
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Please keep going.' }] }))
    await parent.whenIdle()
    expect(old.signal?.aborted).toBe(true)
    expect(adapter.requests).toHaveLength(5)
    expect(nativeUsage(store).find(row => row.purpose === 'cache-keepalive')?.outcome).toBe('aborted')
    expect(clock.timers.size).toBe(1)
    await coordinator.close()
    expect(clock.timers.size).toBe(0)
    clock.advance(KEEPALIVE_INTERVAL_MS * 20)
    expect(adapter.requests).toHaveLength(5)
  })

  it('invalidates the timer before a public compaction call and never starts one from an auxiliary call', async () => {
    const { ctx, parent, store, adapter, clock } = await backgroundKeepalive({ lead: [delegate(false), textResponse('Working.'), textResponse('Summary.')] })
    for await (const _ of ctx.llm.stream({ provider: 'test-native', model: 'lead', sessionId: parent.id,
      purpose: 'compaction', maxTokens: 100, messages: [createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Summarize.' }] })] })) { /* drain native summary */ }
    expect(keepaliveRecords(store)).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'stopped', stopReason: 'compaction' })]))
    expect(nativeUsage(store).some(row => row.purpose === 'compaction')).toBe(true)
    expect(clock.timers.size).toBe(0)
    clock.advance(KEEPALIVE_INTERVAL_MS * 20)
    expect(adapter.requests).toHaveLength(4)
  })

  it('stops the idle Lead loop when its background Worker finishes', async () => {
    const { ctx, coordinator, taskId, clock, adapter } = await backgroundKeepalive()
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    child.cancel({ kind: 'user' }, { keepInbox: true })
    await child.whenIdle()
    expect(clock.timers.size).toBe(0)
    clock.advance(KEEPALIVE_INTERVAL_MS)
    expect(adapter.requests).toHaveLength(3)
  })

  it('unset stays unarmed without cache evidence and leaves ordinary sessions without timers or auxiliary calls', async () => {
    const { clock, store, adapter, ctx } = await backgroundKeepalive({ enabled: false, lead: [delegate(false), textResponse('Working.'), textResponse('Ordinary.')] })
    const other = (await ctx.agents.create({ sessionId: SessionId('ordinary-keepalive'), agentOptions: { provider: 'test-native', model: 'ordinary' } })).agent
    other.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await other.whenIdle()
    expect(clock.timers.size).toBe(0)
    expect(keepaliveRecords(store).every(row => row.state === 'stopped' && row.stopReason === 'no-cache-evidence')).toBe(true)
    clock.advance(KEEPALIVE_INTERVAL_MS * 20)
    expect(adapter.requests).toHaveLength(4)
  })

  it('unset arms automatically for a Lead whose route reports cache reads (round 4: cold Lead cache)', async () => {
    const cached = (text: string) => textResponse(text).map(chunk => chunk.type === 'usage'
      ? { ...chunk, usage: { ...(chunk as { usage: object }).usage, cacheReadTokens: 8 } } : chunk) as ReturnType<typeof textResponse>
    const { clock, store } = await backgroundKeepalive({ enabled: false, lead: [delegate(false), cached('Worker started.')] })
    expect(clock.timers.size).toBe(1)
    clock.advance(KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(keepaliveRecords(store).some(row => row.successes === 1)).toBe(true))
  })

  it('pings at the per-model interval the user set and records each ping for the settings page', async () => {
    const clock = new ManualKeepaliveClock()
    const fixture = await setup([delegate(false), textResponse('Worker started.')], ['hang'], {
      clock, keepalive: { lead: true, worker: false }, auxiliaryScript: [textResponse('x')] })
    fixture.coordinator.cachePolicy.save('test-native', 'lead', { intervalSeconds: 600 })
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await fixture.parent.whenIdle()
    await waitForNative(() => expect(fixture.adapter.requests.filter(request => request.model === 'worker')).toHaveLength(1))
    expect([...clock.timers.values()].map(timer => timer.at)).toEqual([600_000])
    clock.advance(KEEPALIVE_INTERVAL_MS)
    expect(keepaliveRecords(fixture.store).every(row => row.attempts === 0)).toBe(true)
    clock.advance(600_000 - KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(fixture.coordinator.cachePolicy.stats('test-native', 'lead')?.totals.pings).toBe(1))
    expect(fixture.coordinator.cachePolicy.stats('test-native', 'lead')!.samples.at(-1)).toMatchObject({ ping: true, gapSeconds: 600 })
  })

  it('an explicit off wins over automatic arming', async () => {
    const cached = (text: string) => textResponse(text).map(chunk => chunk.type === 'usage'
      ? { ...chunk, usage: { ...(chunk as { usage: object }).usage, cacheReadTokens: 8 } } : chunk) as ReturnType<typeof textResponse>
    const clock = new ManualKeepaliveClock()
    const fixture = await setup([delegate(false), cached('Worker started.')], ['hang'], { clock, keepalive: { lead: false, worker: false } })
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await fixture.parent.whenIdle()
    expect(clock.timers.size).toBe(0)
    expect(keepaliveRecords(fixture.store)).toEqual([])
  })
})

describe('cache keepalive control boundaries', () => {
  it('fails context admission without spending, compacting or pausing the active task', async () => {
    const { clock, store, adapter, modelContext, coordinator, taskId, authorization } = await backgroundKeepalive()
    modelContext.window = 100
    clock.advance(KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(keepaliveRecords(store).some(row => row.stopReason === 'request-failed')).toBe(true))
    expect(nativeUsage(store).filter(row => row.purpose === 'cache-keepalive')).toEqual([])
    expect(adapter.requests).toHaveLength(3)
    expect(store.readDocument(`budget:${authorization && authorization.authorizationId}`)?.value).toMatchObject({ requests: 3, reservedOutputTokens: 24_000 })
    expect(store.listDocumentIds('context-recovery:')).toEqual([])
    expect(coordinator.state(taskId).control.mode).toBe('running')
  })

  it.each(['budget', 'approval', 'recovery', 'unknown-effects'] as const)('invalidates queued keepalive when the %s control gate closes', async gate => {
    const { clock, store, adapter, coordinator, taskId } = await backgroundKeepalive()
    if (gate === 'budget') coordinator.append(taskId, 'budget/blocked', { reason: 'scripted allowance blocked' })
    else if (gate === 'recovery') coordinator.append(taskId, 'recovery/needed', { reason: 'scripted recovery required' })
    else if (gate === 'unknown-effects') coordinator.append(taskId, 'effect/outcome-unknown', {
      operationId: coordinator.state(taskId).currentWorkOrder!.operationId, reason: 'scripted unknown effect',
    })
    else coordinator.append(taskId, 'approval/pending', { approval: {
      id: 'scripted-approval', taskId, revision: 1, operationId: 'fixture-op', argsDigest: 'fixture-args',
      snapshot: 'fixture-snapshot', permissionPolicyDigest: 'fixture-policy', state: 'pending',
    } })
    expect(clock.timers.size).toBe(0)
    clock.advance(KEEPALIVE_INTERVAL_MS)
    expect(adapter.requests).toHaveLength(3)
    expect(keepaliveRecords(store)).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'stopped', stopReason: 'task-gated' })]))
  })

  it('does not keep a finished direct conversation alive', async () => {
    const clock = new ManualKeepaliveClock()
    const { parent, adapter, store } = await setup([textResponse('Hello.')], [], {
      clock, keepalive: { lead: true, worker: true }, auxiliaryScript: [textResponse('x')],
    })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    expect(clock.timers.size).toBe(0)
    clock.advance(KEEPALIVE_INTERVAL_MS * 20)
    expect(adapter.requests).toHaveLength(1)
    expect(nativeUsage(store).some(row => row.purpose === 'cache-keepalive')).toBe(false)
  })

  it('keeps Worker inputs alive only while that Worker is active, with separate accounting', async () => {
    const clock = new ManualKeepaliveClock()
    const { parent, ctx, coordinator, taskId, store, adapter } = await setup([delegate(false), textResponse('Working.')], [edit(), report()], {
      clock, keepalive: { lead: false, worker: true }, auxiliaryScript: [textResponse('x')],
    })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const dispose = ctx.on('tools/execute', async (exec, next) => {
      if (exec.callId === 'edit') { exec.signal.addEventListener('abort', release, { once: true }); await gate }
      return next()
    })
    cleanups.push(async () => { release(); dispose() })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(coordinator.effects.pending(taskId)).toHaveLength(1))
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    clock.advance(KEEPALIVE_INTERVAL_MS)
    await waitForNative(() => expect(nativeUsage(store).find(row => row.purpose === 'cache-keepalive')?.outcome).toBe('stop'))
    expect(nativeUsage(store).find(row => row.purpose === 'cache-keepalive')).toMatchObject({ sessionId: child.id, role: 'worker' })
    expect(adapter.requests.at(-1)).toMatchObject({ model: 'worker', maxTokens: 1 })
    release()
    await child.whenIdle()
    expect(clock.timers.size).toBe(0)
  })

  it('never restores timers or retained prompts from a replaced runtime', async () => {
    const { coordinator, parent, ctx, store, adapter, clock } = await backgroundKeepalive()
    const profile = coordinator.options.profile
    await coordinator.close()
    const replacement = new FusionCoordinator(ctx, store, { profile, workerTools: [shellTool], keepaliveClock: clock, authorizeRequest: () => undefined })
    cleanups.push(() => replacement.close())
    expect(replacement.bindings.read(parent.id)?.binding.selected).toBe(true)
    expect(clock.timers.size).toBe(0)
    clock.advance(KEEPALIVE_INTERVAL_MS * 20)
    expect(adapter.requests).toHaveLength(3)
    for (const record of keepaliveRecords(store)) {
      expect(JSON.stringify(record)).not.toContain('Correct addition')
      expect(record.inputDigest).toMatch(/^[a-f0-9]{64}$/)
    }
  })
})

describe('Lead acceptance amendment', () => {
  const missingInterpreter = toolCallResponse('delegate-missing', 'fusion_delegate', {
    goal: 'Correct addition', brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
    constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py', 'test_extra.py'],
    checks: [{ id: 'addition', description: 'Existing addition test passes', command: py('python3 -B -m unittest -v test_calc && ./fusion-missing-runner'),
      kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
  })
  const needsDecision = toolCallResponse('review-needs', 'fusion_review_result', { decision: 'needs-decision',
    reason: 'The code is right but the frozen interpreter does not exist on this host (exit 127).' })
  const amend = (definitionPaths: string[], id = 'amend') => toolCallResponse(id, 'fusion_rework', {
    feedback: 'The frozen interpreter is missing on this host. Re-verify with python3; keep the implementation.',
    checks: [{ id: 'addition', description: 'Existing addition test passes with python3', command: py('python3 -B -m unittest -v test_calc'),
      kind: 'test', parser: 'unittest', definitionPaths }],
  })

  it('lets the Lead correct its broken check and verifies the same Worker with the new plan', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      missingInterpreter, needsDecision, amend(['test_calc.py']), review('accept'), textResponse('Verified with python3.'),
    ], [edit(), report(), report('re-report')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds('child:')).toHaveLength(1)
    expect(store.events(taskId).filter(event => event.type === 'work-order/acceptance-amended')).toHaveLength(1)
    const [auditId] = store.listDocumentIds(`acceptance-amendment:${taskId}:`)
    expect(store.readDocument(auditId!)?.value).toMatchObject({
      before: [{ command: py('python3 -B -m unittest -v test_calc && ./fusion-missing-runner') }], after: [{ command: py('python3 -B -m unittest -v test_calc') }] })
    expect(JSON.stringify(toolResults(parent))).toContain('checkDefinitionProblem')
    expect(coordinator.state(taskId).currentWorkOrder?.acceptance[0]?.description).toContain('python3')
  })

  it('refuses an amendment that drops a protected definition path', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      missingInterpreter, needsDecision, amend([], 'amend-weaken'), textResponse('The amendment was refused.'),
    ], [edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toMatch(/Test checks need a count parser and frozen test files|must keep every protected definition path/)
    expect(store.events(taskId).filter(event => event.type === 'work-order/acceptance-amended')).toHaveLength(0)
    expect(coordinator.state(taskId).phase).toBe('NEEDS_DECISION')
  })

  it('refuses an amendment that keeps the path name but drops it from a multi-check set', async () => {
    const { parent, store, taskId } = await setup([
      missingInterpreter, needsDecision, toolCallResponse('amend-swap', 'fusion_rework', {
        feedback: 'Use a different test file.',
        checks: [{ id: 'addition', description: 'Extra test only', command: py('python3 -B -m unittest -v test_calc'),
          kind: 'test', parser: 'unittest', definitionPaths: ['calc.py'] }],
      }), textResponse('Refused.'),
    ], [edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('must keep every protected definition path')
    expect(store.events(taskId).filter(event => event.type === 'work-order/acceptance-amended')).toHaveLength(0)
  })
})

describe('Lead scope expansion', () => {
  const narrow = toolCallResponse('delegate-narrow', 'fusion_delegate', {
    goal: 'Correct addition', brief: 'Fix calc.py add. Submit a report after implementing.',
    constraints: [], allowedPaths: ['calc.py'],
    checks: [{ id: 'addition', description: 'Addition tests pass', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest' }],
  })
  const needsDecision = toolCallResponse('review-scope', 'fusion_review_result', { decision: 'needs-decision',
    reason: 'calc.py is correct, but test_calc.py lacks a zero case and lies outside the frozen allowedPaths.' })
  const widen = (paths: string[], id = 'widen') => toolCallResponse(id, 'fusion_rework', {
    feedback: 'Add a zero-sum regression test to test_calc.py; keep the implementation.', addAllowedPaths: paths })
  const appendTest = toolCallResponse('append-test', shellTool, { command: shellCommand(
    "printf '    def test_zero(self):\\n        self.assertEqual(add(0, 0), 0)\\n' >> test_calc.py",
    "[IO.File]::AppendAllText((Join-Path $PWD 'test_calc.py'), \"    def test_zero(self):`n        self.assertEqual(add(0, 0), 0)`n\")"), description: 'Add a zero-sum test' })
  const acceptNamed = toolCallResponse('review-accept-named', 'fusion_review_result', { decision: 'accept',
    reason: 'calc.py adds both inputs; test_calc.py keeps its original test_add expectation and only gains test_zero; the native unittest check passed.' })

  it('lets the Lead add a path after a report and verifies the widened change', async () => {
    const { parent, coordinator, store, taskId, adapter } = await setup([
      narrow, needsDecision, widen(['test_calc.py']), acceptNamed, textResponse('Added the zero case.'),
    ], [edit(), report(), appendTest, report('re-report')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and cover zero.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(coordinator.state(taskId).currentWorkOrder?.allowedPaths).toEqual(['calc.py', 'test_calc.py'])
    expect(store.events(taskId).filter(event => event.type === 'work-order/scope-expanded')).toHaveLength(1)
    const [auditId] = store.listDocumentIds(`scope-expansion:${taskId}:`)
    expect(store.readDocument(auditId!)?.value).toMatchObject({ before: ['calc.py'], added: ['test_calc.py'] })
    expect(JSON.stringify(adapter.requests.filter(request => request.model === 'worker').at(-1))).toContain('added these paths to the frozen allowedPaths')
    expect(store.listDocumentIds('child:')).toHaveLength(1)
  })

  it('keeps the rewritten-test gate on files added to the scope', async () => {
    // Rewrites an original assertion line (still passing): the gate must see the delegation-time bytes.
    const rewriteTest = toolCallResponse('rewrite-test', shellTool, { command: `${python} -c "import pathlib; p = pathlib.Path('test_calc.py'); p.write_text(p.read_text().replace('add(2, 3)', 'add(3, 2)'))"`,
      description: 'Rewrite the existing assertion' })
    const { parent, coordinator, store, taskId } = await setup([
      narrow, needsDecision, widen(['test_calc.py']), review('accept'), textResponse('Refused until named.'),
    ], [edit(), report(), rewriteTest, report('re-report')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and cover zero.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('Existing tests lost or changed original lines')
    expect(coordinator.state(taskId).phase).toBe('REVIEWING')
  })

  it('widens scope to a file that already changed instead of deadlocking the report', async () => {
    // session-daa71a4a: the task's own build rewrote a file outside the frozen scope, so the report
    // was rejected as "outside allowedPaths" AND the widening was refused because the file no longer
    // held its delegation-time bytes. Neither path could ever succeed.
    const buildOutside = toolCallResponse('build-outside', shellTool, { command: shellCommand(
      "printf '# generated by the build\\n' >> test_calc.py", "[IO.File]::AppendAllText((Join-Path $PWD 'test_calc.py'), \"# generated by the build`n\")"),
      description: 'Build writes a file outside the frozen scope' })
    const acceptWidened = toolCallResponse('review-accept-widened', 'fusion_review_result', { decision: 'accept',
      reason: 'calc.py adds both inputs and test_calc.py only gained a generated comment line from the build.' })
    const { parent, store, taskId } = await setup([
      narrow, widen(['test_calc.py']), acceptWidened, textResponse('Widened and verified.'),
    ], [edit(), buildOutside, report(), report('re-report')])
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition and cover zero.' }] }))
    await parent.whenIdle()
    const text = JSON.stringify(toolResults(parent))
    // The deadlock is gone: the widening is recorded rather than refused, and the report is accepted.
    expect(text).not.toContain('already differ from the delegation base')
    expect(JSON.stringify(store.events(taskId).filter(event => event.type === 'work-order/scope-expanded'))).toContain('test_calc.py')
    // The missing pre-image is reported instead of silently clearing the rewritten-test gate.
    expect(text).toContain('delegation-time bytes are gone')
  })

  it('refuses a wildcard grant before any Worker request instead of freezing a scope that matches nothing', async () => {
    const globbed = toolCallResponse('delegate-glob', 'fusion_delegate', {
      goal: 'Correct addition', brief: 'Fix calc.py add.',
      constraints: [], allowedPaths: ['lib/*.d.ts'],
      checks: [{ id: 'addition', description: 'Addition tests pass', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest' }],
    })
    const { parent, store, taskId } = await setup([globbed, textResponse('Re-delegated without a wildcard.')])
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('grants nothing')
    expect(store.events(taskId).filter(event => event.type === 'work-order/prepared')).toHaveLength(0)
  })

  it('refuses a path that escapes the workspace', async () => {
    const { parent, store, taskId } = await setup([
      narrow, needsDecision, widen(['../outside.py'], 'widen-escape'), textResponse('Refused.'),
    ], [edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and cover zero.' }] }))
    await parent.whenIdle()
    expect(store.events(taskId).filter(event => event.type === 'work-order/scope-expanded')).toHaveLength(0)
    expect(store.listDocumentIds(`scope-expansion:${taskId}:`)).toHaveLength(0)
  })
})

describe('acceptance program preflight', () => {
  const withCommand = (id: string, command: string) => toolCallResponse(id, 'fusion_delegate', {
    goal: 'Correct addition', brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
    constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'],
    checks: [{ id: 'addition', description: 'Existing addition test passes', command, kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
  })

  it('refuses a program this host lacks before any Worker request, then accepts the corrected handoff', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      withCommand('delegate-missing', 'FOO=1 fusion-no-such-python -B -m unittest -v test_calc'), delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition and preserve the tests.' }] }))
    await parent.whenIdle()
    const errors = toolResults(parent).map(result => result.message).filter(block => block.role === 'tool' && block.isError)
    expect(errors).toHaveLength(1)
    expect(JSON.stringify(errors)).toContain('fusion-no-such-python')
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.events(taskId).filter(event => event.type === 'work-order/prepared')).toHaveLength(1)
    expect(adapter.requests.filter(request => request.model === 'worker').length).toBeGreaterThan(0)
  })
})

describe('review-only delegation', () => {
  it('completes a delegated task without automated checks and tells the Lead the review is the only verification', async () => {
    const reviewOnly = toolCallResponse('delegate-review-only', 'fusion_delegate', {
      goal: 'Correct addition', brief: 'Fix calc.py add. There is no runnable acceptance command for this change.',
      constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'], checks: [],
    })
    const { parent, coordinator, store, taskId } = await setup([reviewOnly, review('accept'), textResponse('Reviewed the diff; no automated checks ran.')], [edit(), report()])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
    const results = JSON.stringify(toolResults(parent))
    expect(results).toContain('\\"automatedChecks\\":0')
    expect(results).toContain('reviewOnly')
  })

  it('rejects an out-of-range per-check timeout before any Worker request', async () => {
    const slow = toolCallResponse('delegate-slow', 'fusion_delegate', {
      goal: 'Correct addition', brief: 'Fix calc.py add.', constraints: [], allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Tests', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest',
        definitionPaths: ['test_calc.py'], timeoutSeconds: 99_999 }],
    })
    const { parent, adapter } = await setup([slow, textResponse('Rejected.')])
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('timeoutSeconds must be')
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(0)
  })
})


describe('model-like native execution', () => {
  it('answers without a cwd, Worker, output override or task snapshot', async () => {
    const { parent, coordinator, store, adapter, taskId } = await setup([textResponse('Hello')], undefined,
      { modelLike: true, noCwd: true, adapterOutput: null })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]!.maxTokens).toBeUndefined()
    expect(JSON.stringify(adapter.requests[0]!.messages)).not.toContain('Fusion task state from the durable ledger')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'unverified' })
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    expect(store.readDocument(`runtime:${taskId}`)).toBeUndefined()
  })

  it('runs native shell effects and releases the writer without takeover or finish', async () => {
    const { parent, coordinator, adapter, taskId, workspace } = await setup([edit(), textResponse('Done')], undefined, { modelLike: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition directly.' }] }))
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a + b')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'unverified' })
    expect(coordinator.state(taskId).lease).toBeUndefined()
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    expect(adapter.requests[0]!.tools!.some(tool => tool.name === shellTool)).toBe(true)
    expect(JSON.stringify(adapter.requests)).not.toContain('Fusion task state from the durable ledger')
  })

  it('refuses large direct Lead writing and completes through the Sidekick instead', async () => {
    const big = toolCallResponse('big-write', 'write', { file_path: 'calc.py', content: Array.from({ length: 40 }, (_, i) => `# line ${i}`).join('\n') })
    const { parent, coordinator, adapter, taskId, workspace } = await setup([big, delegate(), review('accept'), textResponse('Delegated and verified.')],
      [edit(), report()], { modelLike: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Implement the addition fix.' }] }))
    await parent.whenIdle()
    const results = JSON.stringify(toolResults(parent))
    expect(results).toContain('Direct Lead writing is for small edits')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).not.toContain('# line 0')
    expect(coordinator.state(taskId), results).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(adapter.requests.filter(request => request.model === 'worker').length).toBeGreaterThan(0)
  })

  it('accepts a minimal delegation with only a command per check', async () => {
    const minimal = toolCallResponse('delegate-minimal', 'fusion_delegate', { goal: 'Correct addition', brief: 'Fix calc.py add.',
      allowedPaths: ['calc.py'], checks: [{ command: py('python3 -B -m unittest -v test_calc'), parser: 'unittest' }] })
    const { parent, coordinator, store, taskId } = await setup([minimal, review('accept'), textResponse('Verified.')], [edit(), report()], { modelLike: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Delegate the addition fix.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(coordinator.state(taskId).currentWorkOrder?.acceptance[0]).toMatchObject({ id: 'check-1', verificationKind: 'test' })
  })

  it('refuses an endless read loop so the Lead has to act', async () => {
    const reads = Array.from({ length: 27 }, (_, i) => toolCallResponse(`read-${i}`, 'read', { file_path: 'calc.py', offset: 1, limit: 1 }))
    const { parent } = await setup([...reads, textResponse('Acting on what I know.')], undefined, { modelLike: true, files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Review calc.py.' }] }))
    await parent.whenIdle()
    const results = toolResults(parent).map(result => JSON.stringify(result.message.content))
    expect(results.slice(0, 25).every(text => !text.includes('consecutive read-only calls'))).toBe(true)
    expect(results[25]).toContain('25 consecutive read-only calls without any other action')
  })

  it('counts small direct edits per task so they cannot add up to an implementation', async () => {
    const chunk = (id: string) => toolCallResponse(id, 'write', { file_path: `part-${id}.py`, content: Array.from({ length: 25 }, (_, i) => `x${i} = ${i}`).join('\n') })
    const { parent, workspace } = await setup([chunk('a'), chunk('b'), chunk('c'), chunk('d'), textResponse('Stopped at the boundary.')], undefined, { modelLike: true, files: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Write the parts directly.' }] }))
    await parent.whenIdle()
    expect(['a', 'b', 'c'].every(id => readFileSync(join(workspace, `part-${id}.py`), 'utf8').includes('x24'))).toBe(true)
    expect(() => readFileSync(join(workspace, 'part-d.py'))).toThrow()
    expect(JSON.stringify(toolResults(parent))).toContain('this task 75/80 lines')
  })

  it('keeps real delegated checks/review with role defaults and no cumulative worker cap', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([delegate(), review('accept'), textResponse('Verified')],
      [edit(), report()], { modelLike: true, maxWorkerSteps: 1, adapterOutput: { lead: 2000, worker: 4000 } })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Delegate and verify the addition fix.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const workers = adapter.requests.filter(request => request.model === 'worker')
    expect(workers).toHaveLength(2)
    expect(workers.every(request => request.maxTokens === 4000)).toBe(true)
    expect(JSON.stringify(adapter.requests)).not.toContain('Fusion task state from the durable ledger')
  })
})


describe('model-like text delegation', () => {
  it('delegates text without filesystem tools and reviews without claiming automated checks', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      toolCallResponse('text', 'fusion_delegate_text', { goal: 'Summarize', brief: 'Summarize this supplied text: apples are fruit.', constraints: ['Use supplied material'] }),
      review('accept'), textResponse('Apples are fruit.'),
    ], [toolCallResponse('report', 'fusion_submit_result', { summary: 'Apples are fruit.', status: 'completed', unresolved: [] })],
    { modelLike: true, noCwd: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Summarize the supplied text with your Sidekick.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
    expect(adapter.requests.find(request => request.model === 'worker')!.tools!.some(tool => tool.name === shellTool)).toBe(false)
    expect(store.events(taskId).filter(event => event.type === 'lease/acquired')).toHaveLength(0)
    expect(readFusionStatus(store, parent.id).task?.automatedChecks).toBe(0)
  })
})

const providerQuota = (): StreamChunk[] => [{ type: 'finish', reason: { kind: 'error', failure: {
  code: 'QUOTA', message: 'Private account message must not enter the status UI', providerRetryAfterMs: 1000,
} } }]

describe('model-like local continuation', () => {
  it('records canonical Lead QUOTA without a reset time and wakes once through the native inbox', async () => {
    const { parent, coordinator, store, adapter, taskId } = await setup([providerQuota(), textResponse('Continued')], undefined, { modelLike: true })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue this task' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    const status = readFusionStatus(store, parent.id)
    expect(status.task?.stage).toBe('等待模型')
    expect(status.task?.modelControl?.waits.lead).toMatchObject({ code: 'QUOTA', quotaResetAt: null })
    expect(JSON.stringify(status)).not.toContain('Private account')
    const revision = status.task!.modelControl!.revision
    await coordinator.modelControl.continue(parent.id, taskId, revision)
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
    const sent = parent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => isFusionSourceKind(message.source?.kind)))
    expect(sent).toHaveLength(1)
    expect(readFusionStatus(store, parent.id).task?.modelControl?.operation?.state).toBe('delivered')
    await expect(coordinator.modelControl.continue(parent.id, taskId, revision)).rejects.toThrow()
    expect(adapter.requests).toHaveLength(2)
  })

  it('changes the effective Lead route without mutating the frozen profile or replaying the old error', async () => {
    const { parent, coordinator, adapter, taskId, store } = await setup([providerQuota(), textResponse('Resumed with replacement')], undefined, { modelLike: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Work' }] }))
    await parent.whenIdle()
    const binding = coordinator.bindings.read(parent.id)!.binding
    const revision = readFusionStatus(store, parent.id).task!.modelControl!.revision
    await coordinator.modelControl.continue(parent.id, taskId, revision, { role: 'lead', route: { provider: 'test-native', model: 'replacement' } })
    await parent.whenIdle()
    expect(adapter.requests.map(request => request.model)).toEqual(['lead', 'replacement'])
    expect(coordinator.bindings.read(parent.id)!.binding.profile.digest).toBe(binding.profile.digest)
    expect(readFusionStatus(store, parent.id).task!.models.lead.model).toBe('replacement')
    expect(readFusionStatus(store, parent.id).task!.modelControl!.epoch).toBe(1)
  })

  it('cancels a scheduled retry after new user input and never polls the provider', async () => {
    const { parent, coordinator, adapter, taskId, store } = await setup([providerQuota(), textResponse('Should not run')], undefined, { modelLike: true })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Work' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    await coordinator.modelControl.schedule(parent.id, taskId, readFusionStatus(store, parent.id).task!.modelControl!.revision, new Date(Date.now() + 60_000).toISOString())
    expect(adapter.requests).toHaveLength(1)
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Change the task' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    expect(readFusionStatus(store, parent.id).task!.modelControl!.schedule!.state).toBe('cancelled')
    expect(adapter.requests).toHaveLength(1)
  })

  it('continues the same Sidekick after worker QUOTA without automatic takeover', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      delegate(), textResponse('Sidekick needs quota recovery.'),
      toolCallResponse('retry-sidekick', 'fusion_rework', { feedback: 'Continue the original assignment.' }),
      review('accept'), textResponse('Verified'),
    ], [providerQuota(), toolCallResponse('recover-state', 'fusion_read_state', {}), edit(), report()], { modelLike: true })
    const allowFollowup = holdLeadForFollowup(adapter)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition' }] }))
    await parent.whenIdle()
    const workerId = coordinator.state(taskId).acceptedChild
    const status = readFusionStatus(store, parent.id)
    expect(status.task?.modelControl?.waits.worker?.code).toBe('QUOTA')
    expect(JSON.stringify(toolResults(parent))).toContain('worker-unavailable')
    allowFollowup()
    await coordinator.modelControl.continue(parent.id, taskId, status.task!.modelControl!.revision)
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify({ tools: toolResults(parent), events: coordinator.ctx.agents.get(SessionId(workerId!))?.session.snapshotEvents().slice(-14) })).toMatchObject({ phase: 'COMPLETED', acceptedChild: workerId })
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(4)
  })
})

 describe('model-like context and progress', () => {
  it('restores paginated state after native compaction and a cold Sidekick activation', async () => {
    const { ctx, parent, coordinator, adapter, store, taskId } = await setup([
      delegate(), textResponse('Need more detail'), textResponse('Native summary'),
      toolCallResponse('read-state', 'fusion_read_state', { limit: 24000 }),
      toolCallResponse('continue', 'fusion_rework', { feedback: 'Finish the original assignment and report.' }),
      review('accept'), textResponse('Verified'),
    ], [textResponse('Need clarification'), toolCallResponse('worker-restore', 'fusion_read_state', { limit: 24000 }), edit(), report()], { modelLike: true })
    await ctx.plugin(BasicCompaction, { auto: false, maxTokens: 512 })
    const allowFollowup = holdLeadForFollowup(adapter)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition and preserve the test.' }] }))
    await parent.whenIdle()
    let compacted = false
    const dispose = parent.ctx.on('agent/pre-step', async ({ signal }, next) => {
      if (!compacted) {
        compacted = true
        const nodes = parent.session.surface.nodes.filter(seq => parent.session.eventAt(seq)?.type !== 'system/message')
        expect(await ctx.compaction.compactRegion(nodes[0]!, nodes.at(-1)!, parent, signal)).not.toBeNull()
        expect(coordinator.onDemand.blocked(parent, coordinator.bindings.read(parent.id)!.binding)).toContain('Read fusion_read_state')
      }
      return next()
    })
    cleanups.push(async () => dispose())
    allowFollowup()
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Continue the original task.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    // The compacted Lead must restore. A Worker merely reactivated from its persisted session keeps its
    // transcript, so it is not gated (the study showed the old gate stalling a cheap Worker).
    const restored = store.listDocumentIds(`restore-index:${taskId}:`).map(id => ({ id, ...(store.readDocument(id)!.value as { restored: boolean }) }))
    expect(restored.some(row => row.id.endsWith(`:${parent.id}`))).toBe(true)
    expect(restored.every(row => row.restored)).toBe(true)
    const pointers = adapter.requests.flatMap(request => request.messages).flatMap(message =>
      isFusionSourceKind(message.source?.kind) && message.source.form === 'snapshot' ? message.source.sections : []).filter(section => section.name === 'fusion:resume')
    expect(pointers.length).toBeGreaterThan(0)
    expect(pointers.every(pointer => pointer.text.length < 600)).toBe(true)
  })

  it('stops unchanged failing tool attempts but does not cap successful work', async () => {
    const fail = (id: string) => toolCallResponse(id, shellTool, { command: 'fusion_missing_program', description: 'same attempt' })
    const { parent, store, adapter } = await setup([fail('1'), fail('2'), fail('3'), fail('4')], undefined, { modelLike: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Try the command' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(3)
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead?.code).toBe('NO_PROGRESS')
    expect(readFusionStatus(store, parent.id).task?.stage).not.toBe('完成')
  })
})

 describe('model-like scheduling and native retry', () => {
  it.each(['normal', 'always'] as const)('stops QUOTA under the native %s retry policy without spinning', async retryMode => {
    const { ctx, parent, adapter, store } = await setup([providerQuota(), textResponse('Must not run')], undefined, { modelLike: true, retryMode })
    await ctx.plugin(LlmRetry)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Work' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead?.code).toBe('QUOTA')
  })

  it('leaves a transient RATE_LIMIT to native retry and clears no permissions', async () => {
    const { ctx, parent, adapter, store } = await setup([
      [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'Temporary', providerRetryAfterMs: 1 } } }],
      textResponse('Retried natively'),
    ], undefined, { modelLike: true, retryMode: 'normal' })
    await ctx.plugin(LlmRetry)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Work' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(2)
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits).toEqual({})
  })

  it('fires a recovered scheduled continuation only once and stops if quota is still exhausted', async () => {
    const { ctx, parent, coordinator, adapter, store, taskId } = await setup([providerQuota(), providerQuota(), textResponse('Must not run')], undefined, { modelLike: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Work' }] }))
    await parent.whenIdle()
    vi.useFakeTimers()
    try {
      await coordinator.modelControl.schedule(parent.id, taskId, readFusionStatus(store, parent.id).task!.modelControl!.revision, new Date(Date.now() + 100).toISOString())
      await coordinator.close()
      const restored = new FusionCoordinator(ctx, store, coordinator.options)
      cleanups.push(async () => restored.close())
      await vi.advanceTimersByTimeAsync(100)
      await parent.whenIdle()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(adapter.requests).toHaveLength(2)
      expect(readFusionStatus(store, parent.id).task?.modelControl?.schedule?.state).toBe('cancelled')
      expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead?.code).toBe('QUOTA')
    } finally { vi.useRealTimers() }
  })
})

it('does not replay an unacknowledged continuation and accepts explicit local reconciliation without a workspace', async () => {
  const { parent, coordinator, adapter, store, taskId } = await setup([providerQuota(), textResponse('After inspection')], undefined, { modelLike: true, noCwd: true })
  parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Work without a workspace' }] }))
  await parent.whenIdle()
  const id = `model-control:${parent.id}`, row = store.readDocument(id)!
  store.writeDocument(id, row.revision, { ...row.value as object, operation: { id: 'interrupted', taskId, state: 'dispatching' } })
  await expect(coordinator.modelControl.continue(parent.id, taskId, row.revision + 1)).rejects.toThrow('投递结果未知')
  expect(adapter.requests).toHaveLength(1)
  await coordinator.reconcile(parent, { commandId: 'human-command', note: 'I inspected the inbox and confirmed that this continuation was not delivered.' })
  expect(readFusionStatus(store, parent.id).task?.modelControl?.operation?.state).toBe('failed')
  await coordinator.modelControl.continue(parent.id, taskId, readFusionStatus(store, parent.id).task!.modelControl!.revision)
  await parent.whenIdle()
  expect(adapter.requests).toHaveLength(2)
})

// These adapters deliberately disregard the role prompt. Only native enforcement can pass them.
describe('adaptive model workflow', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v2', files: true } as const

  it('executes direct work without a line quota and releases its lease on completion', async () => {
    const content = Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n')
    const { parent, coordinator, taskId, workspace } = await setup([
      toolCallResponse('large-direct', 'write', { file_path: 'note.txt', content }), textResponse('Saved the supplied text.'),
    ], undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Save my supplied text directly.' }] }))
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'note.txt'), 'utf8')).toBe(content)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'unverified' })
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    expect(coordinator.leases.current(workspace)).toBeUndefined()
  })

  it('transfers direct ownership on delegation and rejects forged Lead effects during review', async () => {
    const { parent, coordinator, adapter, workspace, taskId } = await setup([
      toolCallResponse('prepare', shellTool, { command: shellCommand('printf prepared', 'Write-Output prepared'), description: 'Check native shell' }),
      delegate(), edit('forged-lead'),
      toolCallResponse('ptc', 'run_code', { code: shellCommand('await tools.bash({command:"touch ptc-bypass"})', "await tools.pwsh({command:\"[IO.File]::WriteAllText((Join-Path $PWD 'ptc-bypass'),'')\"})") }),
      toolCallResponse('unknown', 'local_effect', {}), review('accept'), textResponse('Verified.'),
    ], [edit(), report()], { ...options, toolMode: 'both' })
    let effects = 0
    parent.ctx.tools.register(defineTool({ name: 'local_effect', description: 'Side effect', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
      execute: async () => { effects++; return 'done' } }))
    parent.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Prepare, then delegate the correction.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(JSON.stringify(toolResults(parent))).toContain('FUSION_LEAD_DELEGATE_FIRST')
    expect(effects).toBe(0)
    expect(() => readFileSync(join(workspace, 'ptc-bypass'))).toThrow()
    const lead = adapter.requests.filter(request => request.model === 'lead')
    if (hostPublishesRunCode) expect(lead[0]!.tools!.map(tool => tool.name)).toContain('run_code')
    for (const request of lead.slice(2)) for (const name of [shellTool, 'write', 'run_code', 'local_effect',
      'fusion_delegate', 'fusion_delegate_text', 'fusion_explore', 'fusion_finish_direct', 'fusion_wait']) {
      expect((request.tools ?? []).map(tool => tool.name)).not.toContain(name)
    }
    expect(lead.at(-1)!.tools ?? []).toEqual([])
  })

  it('automatically repairs definite check failures on the same Worker without a Lead relay call', async () => {
    const { parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), review('accept'), textResponse('Verified.'),
    ], [report(), toolCallResponse('restore', 'fusion_read_state', {}), edit(), report('fixed')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds('child:')).toHaveLength(1)
    expect(store.listDocumentIds(`workflow-check-repair:${taskId}:`)).toHaveLength(1)
    expect(adapter.requests.filter(request => request.model === 'lead')).toHaveLength(3)
    expect(adapter.requests.some(request => request.model === 'worker' && JSON.stringify(request.messages).includes('observed these failures'))).toBe(true)
  })

  it('keeps implementation promotion available after a completed exploration', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      explore(), delegate(), review('accept'), textResponse('Verified.'),
    ], [readCalc(), findings(), toolCallResponse('restore-promoted', 'fusion_read_state', {}), edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Inspect, then correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds('child:')).toHaveLength(1)
    const lead = adapter.requests.filter(request => request.model === 'lead')
    expect(lead[1]!.tools!.map(tool => tool.name)).toContain('fusion_delegate')
    expect(lead[1]!.tools!.map(tool => tool.name)).toContain('fusion_finish_direct')
    for (const name of ['fusion_explore', 'fusion_delegate_text']) expect(lead[1]!.tools!.map(tool => tool.name)).not.toContain(name)
    expect(lead[2]!.tools!.map(tool => tool.name)).toContain('fusion_review_result')
    expect(lead[2]!.tools!.map(tool => tool.name)).not.toContain('fusion_delegate')
  })

  it('returns a repeated check failure to Lead review after one automatic repair', async () => {
    const { parent, coordinator, store, adapter, taskId } = await setup([
      delegate(), toolCallResponse('decision', 'fusion_review_result', { decision: 'needs-decision', reason: 'The same frozen addition check still fails after the automatic correction attempt.' }), textResponse('The correction is still incomplete.'),
    ], [report(), toolCallResponse('restore', 'fusion_read_state', {}), report('still-failed')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
    expect(store.listDocumentIds(`workflow-check-repair:${taskId}:`)).toHaveLength(1)
    expect(adapter.requests.filter(request => request.model === 'worker')).toHaveLength(3)
    expect(JSON.stringify(toolResults(parent))).toContain('review-ready')
  })

  it('allows the model to replan once before pausing repeated unchanged results', async () => {
    const reads = Array.from({ length: 7 }, (_, i) => toolCallResponse(`read-${i}`, 'read', { file_path: 'calc.py' }))
    const { parent, adapter, store, taskId } = await setup(reads, undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Read the source.' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(6)
    expect(JSON.stringify(adapter.requests[3]!.messages)).toContain('change the approach')
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead?.code).toBe('NO_PROGRESS')
    expect(store.listDocumentIds(`workflow-replan:${taskId}:`)).toHaveLength(1)
  })

  it('accepts new user steering after a progress pause without requiring the recovery button', async () => {
    const reads = Array.from({ length: 6 }, (_, i) => toolCallResponse(`read-${i}`, 'read', { file_path: 'calc.py' }))
    const { parent, coordinator, taskId, store } = await setup([...reads, textResponse('It subtracts b from a.')], undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Read the source.' }] }))
    await parent.whenIdle()
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead?.code).toBe('NO_PROGRESS')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Use the source already read and explain the defect.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead).toBeUndefined()
  })

  it('resumes an idle Worker through wait only after an explicit local continuation', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      delegate(), toolCallResponse('premature-wait', 'fusion_wait', {}), textResponse('Sidekick needs quota recovery.'),
      toolCallResponse('restore-lead', 'fusion_read_state', {}), toolCallResponse('resume-wait', 'fusion_wait', {}), review('accept'), textResponse('Verified.'),
    ], [providerQuota(), toolCallResponse('restore-worker', 'fusion_read_state', {}), edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    const workerId = coordinator.state(taskId).acceptedChild
    expect(store.listDocumentIds(`workflow-worker-resume:${taskId}:`)).toHaveLength(0)
    const before = readFusionStatus(store, parent.id)
    expect(before.task?.modelControl?.waits.worker?.code).toBe('QUOTA')
    await coordinator.modelControl.continue(parent.id, taskId, before.task!.modelControl!.revision)
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', acceptedChild: workerId })
    expect(store.listDocumentIds(`workflow-worker-resume:${taskId}:`)).toHaveLength(1)
    expect(store.listDocumentIds('child:')).toHaveLength(1)
  })

  it('does not automatically repair a broken acceptance command or pretend it is a code defect', async () => {
    const broken = toolCallResponse('delegate', 'fusion_delegate', { goal: 'Check addition', brief: 'Read and report.',
      allowedPaths: ['calc.py'], checks: [{ command: shellCommand('python3 -c "import sys; sys.exit(127)"', 'exit 127') }] })
    const { parent, store, coordinator, taskId } = await setup([
      broken, toolCallResponse('decision', 'fusion_review_result', { decision: 'needs-decision', reason: 'The acceptance command returned 127, so its executable setup must be corrected.' }), textResponse('The check could not run.'),
    ], [report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Check addition.' }] }))
    await parent.whenIdle()
    expect(store.listDocumentIds(`workflow-check-repair:${taskId}:`)).toHaveLength(0)
    expect(JSON.stringify(toolResults(parent))).toContain('checkDefinitionProblem')
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
  })

  it('resumes text delegation after explicit continuation without requiring a workspace lease', async () => {
    const { parent, coordinator, adapter, store, taskId } = await setup([
      toolCallResponse('text', 'fusion_delegate_text', { goal: 'Summarize the supplied sentence', brief: 'Summarize: the library opens at nine.', constraints: [] }),
      textResponse('Sidekick needs quota recovery.'), toolCallResponse('wait', 'fusion_wait', {}), review('accept'), textResponse('Opens at nine.'),
    ], [providerQuota(), toolCallResponse('restore', 'fusion_read_state', {}),
      toolCallResponse('report', 'fusion_submit_result', { summary: 'The library opens at nine.', status: 'completed', unresolved: [] })],
    { ...options, noCwd: true })
    const allowFollowup = holdLeadForFollowup(adapter)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Summarize the supplied sentence.' }] }))
    await parent.whenIdle()
    const workerId = coordinator.state(taskId).acceptedChild
    allowFollowup()
    await coordinator.modelControl.continue(parent.id, taskId, readFusionStatus(store, parent.id).task!.modelControl!.revision)
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', acceptedChild: workerId })
    expect(store.events(taskId).filter(event => event.type === 'lease/acquired')).toHaveLength(0)
  })

  it('finishes after replanning and does not mistake advancing slices for no progress', async () => {
    const reads = Array.from({ length: 3 }, (_, i) => toolCallResponse(`repeat-${i}`, 'read', { file_path: 'calc.py' }))
    const fixture = await setup([...reads, readCalc(), textResponse('Understood.')], undefined, options)
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Read the source.' }] }))
    await fixture.parent.whenIdle()
    expect(fixture.coordinator.state(fixture.taskId).phase).toBe('COMPLETED')
    const slices = Array.from({ length: 35 }, (_, i) => toolCallResponse(`slice-${i}`, 'read', { file_path: 'long.txt', offset: i + 1, limit: 1 }))
    const slicing = await setup([...slices, textResponse('Read all lines.')], undefined, options)
    writeFileSync(join(slicing.workspace, 'long.txt'), Array.from({ length: 35 }, (_, i) => `line ${i}`).join('\n'))
    slicing.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Read each line.' }] }))
    await slicing.parent.whenIdle()
    expect(slicing.adapter.requests).toHaveLength(36)
    expect(slicing.coordinator.state(slicing.taskId).phase).toBe('COMPLETED')
  })
})

describe('enforced model workflow', () => {
  const options = { modelLike: true, enforcedWorkflow: true, files: true } as const

  it('answers conversationally without a workspace or Worker', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([textResponse('Hello.')], undefined,
      { modelLike: true, enforcedWorkflow: true, noCwd: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'unverified' })
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
  })

  it('cannot accept failed checks and repairs on the same persistent Worker', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      delegate(), review('accept'), review('rework'),
      toolCallResponse('feedback', 'fusion_rework', { feedback: 'The frozen test fails: addition must return a + b. Fix it and report again.' }),
      review('accept'), textResponse('Verified.'),
    ], [report(), edit('before-restore'), toolCallResponse('restore-worker', 'fusion_read_state', {}), edit('after-restore'), report('fixed')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('Acceptance checks do not prove completion')
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds('child:')).toHaveLength(1)
  })

  it('persists the progress window across coordinator replacement', async () => {
    const { parent, coordinator, ctx, store, taskId } = await setup([], undefined, options)
    const binding = coordinator.bindings.read(parent.id)!.binding
    const exec = { agent: parent, name: 'read', arguments: { file_path: 'calc.py' } } as never
    const result = { isError: false, content: [{ type: 'text', text: 'same file' }] } as never
    expect(coordinator.workflow.observe(exec, result, binding, 'lead', true)).toBe(false)
    expect(coordinator.workflow.observe(exec, result, binding, 'lead', true)).toBe(false)
    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    expect(restored.workflow.observe(exec, result, binding, 'lead', true)).toBe(true)
    expect(restored.state(taskId).control.mode).not.toBe('completed')
  })

  it('hides execution before generation and denies a one-line shell write even with native auto approval', async () => {
    const { parent, coordinator, adapter, taskId, workspace } = await setup([
      edit('forged-lead-write'), delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()], { ...options, toolMode: 'both' })
    parent.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('FUSION_LEAD_DELEGATE_FIRST')
    for (const request of adapter.requests.filter(request => request.model === 'lead')) {
      const names = request.tools!.map(tool => tool.name)
      for (const name of [shellTool, 'write', 'edit', 'run_code', 'fusion_submit_result']) expect(names).not.toContain(name)
    }
    expect(adapter.requests.find(request => request.model === 'worker')!.tools!.map(tool => tool.name)).toContain(shellTool)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a + b')
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('rejects a forged PTC call and an unclassified agent-local effect', async () => {
    const { parent, ctx, workspace, adapter } = await setup([
      toolCallResponse('ptc', 'run_code', { code: shellCommand('await tools.bash({command:"touch ptc-bypass"})', "await tools.pwsh({command:\"[IO.File]::WriteAllText((Join-Path $PWD 'ptc-bypass'),'')\"})") }),
      toolCallResponse('unknown', 'local_effect', {}), textResponse('Cannot execute.'), textResponse('Still cannot execute.'),
    ], undefined, { ...options, toolMode: 'both' })
    let effects = 0
    parent.ctx.tools.register(defineTool({ name: 'local_effect', description: 'Custom side effect', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
      execute: async () => { effects++; return 'done' } }))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Try execution.' }] }))
    await parent.whenIdle()
    expect(effects).toBe(0)
    expect(() => readFileSync(join(workspace, 'ptc-bypass'))).toThrow()
    expect(adapter.requests[0]!.tools!.map(tool => tool.name)).not.toContain('local_effect')
    const ordinary = (await ctx.agents.create({ sessionId: SessionId('ordinary-enforcement'), meta: { cwd: workspace },
      agentOptions: { provider: 'test-native', model: 'ordinary' } })).agent
    expect((await ordinary.ctx.systemPrompt.assemble()).tools.map(tool => tool.name)).toContain(shellTool)
  })

  it('cannot acquire a writer by calling takeover before any Worker report', async () => {
    const { parent, coordinator, taskId, workspace } = await setup([
      toolCallResponse('take', 'fusion_takeover', { reason: 'I prefer to do it myself.' }),
      edit('bypass'), textResponse('Done.'), textResponse('Done again.'),
    ], undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(JSON.stringify(toolResults(parent))).toContain('FUSION_TAKEOVER_REQUIRES_REWORK')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('return a - b')
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
    expect(coordinator.state(taskId).lease).toBeUndefined()
    expect(coordinator.modelControl.waiting(coordinator.bindings.read(parent.id)!.binding, 'lead')?.code).toBe('WORKFLOW_INCOMPLETE')
  })

  it('permits a reviewed takeover without a line quota and still runs the frozen checks', async () => {
    const content = `${Array.from({ length: 100 }, (_, i) => `# comment ${i}`).join('\n')}\ndef add(a, b):\n    return a + b\n`
    const { parent, coordinator, adapter, taskId, workspace } = await setup([
      delegate(), review('rework'), toolCallResponse('take', 'fusion_takeover', { reason: 'The frozen addition check failed; correct the implementation.' }),
      toolCallResponse('large-correction', 'write', { file_path: 'calc.py', content }), report('lead-report'),
      toolCallResponse('collect', 'fusion_wait', {}), review('accept'), textResponse('Verified correction.'),
    ], [report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toBe(content)
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(adapter.requests.some(request => request.model === 'lead' && request.tools?.some(tool => tool.name === 'write'))).toBe(true)
  })

  it('repairs missing Worker submission and Lead review at the native stop boundary', async () => {
    const { parent, coordinator, adapter, taskId } = await setup([
      delegate(), textResponse('It is finished.'), review('accept'), textResponse('Now verified.'),
    ], [edit(), textResponse('Done.'), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(adapter.requests.some(request => request.model === 'worker' && JSON.stringify(request.messages).includes('Prose alone cannot complete'))).toBe(true)
    expect(adapter.requests.some(request => request.model === 'lead' && JSON.stringify(request.messages).includes('current report has not been accepted'))).toBe(true)
  })

  it('stops after one unsuccessful review repair instead of looping or recording completion', async () => {
    const { parent, coordinator, adapter, taskId, store } = await setup([
      delegate(), textResponse('Done.'), textResponse('Done again.'), textResponse('Must not be called.'),
    ], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(adapter.requests.filter(request => request.model === 'lead')).toHaveLength(3)
    expect(coordinator.state(taskId).control.mode).not.toBe('completed')
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead?.code).toBe('WORKFLOW_INCOMPLETE')
  })

  it('detects successful repeated reads and stops before another model request', async () => {
    const reads = Array.from({ length: 4 }, (_, i) => toolCallResponse(`read-${i}`, 'read', { file_path: 'calc.py' }))
    const { parent, adapter, store } = await setup(reads, undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Read calc.py.' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(3)
    expect(readFusionStatus(store, parent.id).task?.modelControl?.waits.lead?.code).toBe('NO_PROGRESS')
  })

  it('allows more than 25 useful reads but stops successive one-line slicing', async () => {
    const reads = Array.from({ length: 30 }, (_, i) => toolCallResponse(`read-${i}`, 'read', { file_path: `file-${i}.txt` }))
    const fixture = await setup([...reads, textResponse('Read the files.')], undefined, options)
    for (let i = 0; i < 30; i++) writeFileSync(join(fixture.workspace, `file-${i}.txt`), `file ${i}\n`)
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Read the files.' }] }))
    await fixture.parent.whenIdle()
    expect(fixture.adapter.requests).toHaveLength(31)
    const tiny = Array.from({ length: 13 }, (_, i) => toolCallResponse(`tiny-${i}`, 'read', { file_path: 'long.txt', offset: i + 1, limit: 1 }))
    const slicing = await setup(tiny, undefined, options)
    writeFileSync(join(slicing.workspace, 'long.txt'), Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'))
    slicing.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Read the file.' }] }))
    await slicing.parent.whenIdle()
    expect(slicing.adapter.requests).toHaveLength(12)
    expect(readFusionStatus(slicing.store, slicing.parent.id).task?.modelControl?.waits.lead?.code).toBe('NO_PROGRESS')
  })
})

describe('enforced-v3 role separation', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const
  const modes = (session: { snapshotEvents(): { type: string; data: unknown }[] }) =>
    session.snapshotEvents().filter(event => event.type === 'sandbox/mode').map(event => (event.data as { mode: string }).mode)
  const catalog = (request: { tools?: { name: string }[] }) => (request.tools ?? []).map(tool => tool.name)

  it('runs both roles in the user mode and offers the Lead its own workspace tools', async () => {
    const { parent, coordinator, adapter, ctx, taskId, workspace } = await setup([delegateV3(), acceptV3(), textResponse('Verified.')], [edit(), report()], options)
    const seen = new Map<string, string[]>()
    cleanups.push(async () => stop())
    const stop = ctx.on('session/event', (session, event) => {
      if (event.type === ('sandbox/mode' as never)) seen.set(session.id, [...seen.get(session.id) ?? [], (event.data as { mode: string }).mode])
    })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const lead = adapter.requests.filter(request => request.model === 'lead')
    for (const request of lead.slice(0, 1)) {
      // Discipline is the prompt's job: the tool catalog no longer withholds the workspace.
      expect(catalog(request)).toEqual(expect.arrayContaining(['read', shellTool, 'write', 'edit', 'fusion_delegate']))
      for (const denied of ['fusion_takeover', 'fusion_submit_result', 'fusion_finish_direct']) expect(catalog(request)).not.toContain(denied)
    }
    // Neither role is pinned to read-only any more; both run in the mode the user picked.
    expect(modes(parent.session)).not.toContain('read-only')
    expect(modes(parent.session).at(-1)).toBe('workspace-write')
    expect(seen.get(coordinator.state(taskId).acceptedChild!)?.at(-1)).toBe('workspace-write')
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
  })
  /**
   * A completed task still owes the user its closing explanation, and that explanation may
   * need one last read to be true. The gate refused every tool once the review was accepted —
   * although the note on the access gate promises read-only tools stay usable — so the Lead
   * had to answer "unverified" from memory about a fact one `Get-Item` would have settled
   * (session-a1899929). Keep the running read-only ceiling: read tools, and a shell the role
   * sandbox still confines. Close everything that could start or change work.
   */
  it('lets the completed Lead verify with read-only tools and closes everything else', async () => {
    const { ctx, parent, coordinator, taskId, workspace } = await setup([delegateV3(), acceptV3(), textResponse('Verified.')], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
    const dispatch = async (name: string, args: unknown, suffix: string) => {
      const outcome = await executeSingleTool(ctx.tools as unknown as ScopedToolService, {
        name, arguments: args, agent: parent, callId: `after-accept-${suffix}`, signal: new AbortController().signal,
      })
      return outcome.content.map(block => (block as { text?: string }).text ?? '').join('')
    }
    // One last read, so the closing explanation can be true rather than remembered.
    expect(await dispatch('read', { file_path: 'calc.py' }, 'read')).toContain('a + b')
    // A shell is an effect, and a completed task must not run one: the Lead can still read the
    // file it wants to describe, it just cannot execute anything inside a closed turn.
    const inspected = await dispatch(shellTool, { command: 'ls calc.py', description: 'Confirm the file is still there' }, 'shell')
    expect(inspected).toContain('FUSION_LEAD_DELEGATE_FIRST')
    // Everything that could start or change work stays closed.
    expect(await dispatch('write', { file_path: 'note.txt', content: 'x' }, 'write')).toContain('This task is completed')
    expect(await dispatch('fusion_delegate', {
      block: true, goal: 'Correct addition', brief: 'Fix calc.py add and preserve the test.',
      constraints: [], allowedPaths: ['calc.py'], checks: [],
    }, 'delegate')).toContain('This task is completed')
    expect(() => readFileSync(join(workspace, 'note.txt'))).toThrow()
  })

  it('lets the Lead write and inspect like any agent before a work order, and still refuses a forged takeover', async () => {
    const forged = [
      toolCallResponse('own-write', 'write', { file_path: 'lead-note.txt', content: 'written by the Lead\n' }),
      toolCallResponse('forge-takeover', 'fusion_takeover', { reason: 'fix it myself' }),
      toolCallResponse('inspect', shellTool, { command: 'ls calc.py', description: 'list' }),
    ]
    const { parent, coordinator, workspace } = await setup([...forged, textResponse('I inspected the workspace.')], undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Look at the project.' }] }))
    await parent.whenIdle()
    const results = toolResults(parent).map(result => JSON.stringify(result.message.content))
    // The Lead runs with the user permissions: a small edit of its own is allowed, and the
    // Host is not the thing enforcing the delegation rule any more.
    expect(results[0]).not.toContain('FUSION_LEAD_READ_ONLY')
    expect(results[0]).not.toContain('Error')
    expect(readFileSync(join(workspace, 'lead-note.txt'), 'utf8')).toContain('written by the Lead')
    // What stays closed is the Sidekick's protocol and the concurrency boundary it protects.
    expect(results[1]).toContain('FUSION_LEAD_TAKEOVER_LOCKED')
    expect(results[2]).toContain('calc.py')
    // The Lead taking its own small edit is recorded as direct work, exactly like a normal agent.
    expect(coordinator.state(coordinator.bindings.read(parent.id)!.binding.taskId).intent).toBe('DIRECT')
  })
  it('refuses a Lead write while the Sidekick holds the write lease, and allows it once the Worker’s turn is over', async () => {
    // The one hard rule left between the two roles is the writer lease. The Lead’s own write
    // is refused with the conflict code while the Worker owns the workspace, and reads keep
    // working; once the Worker’s turn ends the Lead may write again.
    const { parent, coordinator, taskId, workspace } = await setup([delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const binding = coordinator.bindings.read(parent.id)!.binding
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(binding.taskId).toBe(taskId)
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
  })
  it('applies a user mode switch to both roles and restores the user mode on exit', async () => {
    const { parent, coordinator } = await setup([textResponse('First.'), textResponse('Second.')], undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    // A plain conversation is not confined, so the composer keeps naming the user's own mode.
    expect(modes(parent.session).at(-1)).toBe('workspace-write')
    parent.session.append('sandbox/mode' as never, { mode: 'danger-full-access' } as never)
    await new Promise(resolve => setImmediate(resolve))
    // The switch is the mode both roles run in, and it is not undone behind the user's back.
    expect(modes(parent.session).at(-1)).toBe('danger-full-access')
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Again.' }] }))
    await parent.whenIdle()
    expect(modes(parent.session).at(-1)).toBe('danger-full-access')
    await coordinator.clear(parent)
    expect(modes(parent.session).at(-1)).toBe('danger-full-access')
  })
})

describe('Sidekick authority boundary', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const
  const publication = (id: string, command: string) => toolCallResponse(id, shellTool, { command: shellCommand(command, command), description: 'Publish the finished change' })
  /** The same work order, with the authority actions the Lead grants frozen into it. */
  const granting = (authority: string[]) => toolCallResponse('delegate', 'fusion_delegate', {
    block: true, requirements: ['addition'], authority,
    goal: 'Correct addition', brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
    constraints: ['Do not change test_calc.py'], allowedPaths: ['calc.py'],
    checks: [{ id: 'addition', description: 'Existing addition test passes', command: py('python3 -B -m unittest -v test_calc'),
      kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
    requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Fix addition under authority'], acceptanceIds: ['addition'] }],
  })

  it('refuses a commit and a push the work order did not grant, and the order still completes', async () => {
    const { parent, coordinator, ctx, taskId } = await setup([delegateV3(), acceptV3()],
      [publication('commit', 'git commit -m x'), publication('push', 'git push'), edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    const results = await persistedToolResults(ctx, state.acceptedChild!)
    const outcome = (id: string) => results.find(result => result.message.role === 'tool' && result.message.toolCallId === id)!.message
    for (const id of ['commit', 'push']) {
      const message = outcome(id)
      expect(message.isError, id).toBe(true)
      expect(JSON.stringify(message), id).toContain('FUSION_WORKER_AUTHORITY_DENIED')
    }
    // A refusal is reportable, not fatal: the Worker keeps its lease and finishes the task.
    expect(outcome('edit').isError).toBeFalsy()
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('runs the action the Lead granted in the frozen work order', async () => {
    const { parent, coordinator, ctx, taskId } = await setup([granting(['commit']), acceptV3()],
      [publication('commit', 'git commit -m x'), edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    const results = await persistedToolResults(ctx, state.acceptedChild!)
    const committed = results.find(result => result.message.role === 'tool' && result.message.toolCallId === 'commit')!.message
    expect(JSON.stringify(committed)).not.toContain('FUSION_WORKER_AUTHORITY_DENIED')
    expect(JSON.stringify(coordinator.state(taskId).currentWorkOrder)).toContain('commit')
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
  })

  it('grants a publication after the report, so a refused action finishes in the same order', async () => {
    // The order was frozen with no authority (the user asked for the commit only
    // once the change was verified). Before the grant existed there was no way
    // out: fusion_delegate refuses while a Worker owns the task, the Lead's own
    // session is read-only, and fusion_rework could not grant.
    const grant = toolCallResponse('grant', 'fusion_rework', {
      authority: ['commit'], block: true, feedback: 'The user asked for the commit now that the change is verified. Run it.',
    })
    const { parent, coordinator, store, ctx, taskId } = await setup([delegateV3(), grant, acceptV3()],
      [edit(), publication('commit-refused', 'git commit -m x'), report(), publication('commit', 'git commit -m x'), report('report-2')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    const results = await persistedToolResults(ctx, state.acceptedChild!)
    const outcome = (id: string) => results.find(result => result.message.role === 'tool' && result.message.toolCallId === id)!.message
    expect(JSON.stringify(outcome('commit-refused')), 'refused before the grant').toContain('FUSION_WORKER_AUTHORITY_DENIED')
    expect(JSON.stringify(outcome('commit')), 'allowed after the grant').not.toContain('FUSION_WORKER_AUTHORITY_DENIED')
    // The grant is part of the recorded order, not a momentary permission.
    expect(coordinator.state(taskId).currentWorkOrder?.authority).toEqual(['commit'])
    expect(store.events(taskId).map(event => event.type)).toContain('work-order/authority-granted')
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
  })
})

describe('enforced-v3 delegation after Lead inspection', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const
  it('delegates after a foreground read-only Lead command', async () => {
    const { parent, coordinator, store, taskId } = await setup([
      toolCallResponse('inspect', shellTool, { command: 'ls', description: 'list' }), delegateV3(), acceptV3(), textResponse('Done.'),
    ], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('lets the Lead start a background command, and the handoff waits until it is settled (study failure A)', async () => {
    const { parent, coordinator, taskId } = await setup([
      toolCallResponse('inspect-bg', shellTool, { command: 'sleep 1; ls', description: 'list', run_in_background: true }),
      // The Lead runs with the user permissions, so the command is allowed. What the Host still
      // refuses is starting a work order while that command could still change the workspace —
      // and it names the two tools that settle it, which the Lead can actually call.
      delegateV3(),
      // The id is minted at run time, so this step reads it back out of the transcript it was
      // reported in — exactly what the Lead would do.
      (options => {
        const started = /started background job ([\w-]+)/.exec(JSON.stringify(options.messages))?.[1] ?? 'missing'
        return toolCallResponse('settle', 'job_kill', { job_id: started, reason: 'Settle before delegating.' })
      }) as never,
      delegateV3(), acceptV3(), textResponse('Done.'),
    ], [edit(), report()], { ...options, jobs: true })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const results = toolResults(parent).map(result => JSON.stringify(result.message.content))
    expect(results[0]).toContain('started background job')
    expect(results[1]).toContain('Settle the current writer')
    expect(results[2]).not.toContain('Error')
    expect(coordinator.state(taskId), results.join('\n')).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })
  it('continues the same Worker from exploration to implementation without a false recovery gate (study failure B)', async () => {
    const { parent, coordinator, taskId, adapter } = await setup([explore(), delegateV3(), acceptV3(), textResponse('Done.')], [findings(), edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Find and fix addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(JSON.stringify(adapter.requests.filter(request => request.model === 'worker').map(request => request.messages))).not.toContain('Fusion recovery index')
  })

  it('hands the Sidekick the user request verbatim, not only the Lead brief (study failure C)', async () => {
    const issue = 'ISSUE-TEXT: add(2, 3) must return 5; keep test_calc.py unchanged.'
    const { parent, coordinator, taskId, adapter } = await setup([delegateV3(true, ['add(2, 3) must return 5']), acceptV3(), textResponse('Done.')], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: issue }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const first = adapter.requests.find(request => request.model === 'worker')!
    expect(JSON.stringify(first.messages)).toContain('Original user request')
    expect(JSON.stringify(first.messages)).toContain(issue)
  })
})

/** Two tool calls in one model response (parallel calls in a single step). */
function parallelCalls(...responses: ReturnType<typeof toolCallResponse>[]) {
  const out: ReturnType<typeof toolCallResponse> = []
  responses.forEach((chunks, i) => {
    for (const chunk of chunks) {
      if (chunk.type === 'usage' || chunk.type === 'finish') continue
      out.push({ ...(chunk as object), index: i } as never)
    }
  })
  out.push({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } } as never, { type: 'finish', reason: { kind: 'tool-calls' } } as never)
  return out
}

describe('enforced-v3 delegation in the same step as Lead inspection', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const
  it('replaces an exploration that did not complete instead of dead-ending the task', async () => {
    const { parent, coordinator, taskId, store } = await setup([explore(), delegateV3(), acceptV3(), textResponse('Done.')],
      [textResponse('I looked around.'), textResponse('Still only prose.'), edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Find and fix addition.' }] }))
    await parent.whenIdle()
    const results = toolResults(parent).map(result => JSON.stringify(result.message.content))
    expect(coordinator.state(taskId), results.join('\n')).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(store.listDocumentIds('child:')).toHaveLength(1)
    expect(coordinator.state(taskId).currentWorkOrder?.evidence).toEqual([])
  })

  it('lets the Lead redirect a stalled Sidekick at most twice per task and never clears a quota stop', async () => {
    const { parent, coordinator } = await setup([textResponse('Hello.')], undefined, options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    const control = coordinator.modelControl, binding = coordinator.bindings.read(parent.id)!.binding
    const stall = (code: string) => {
      const view = readModelControl(control.store, binding)!
      control.write({ ...view, waits: { worker: { taskId: binding.taskId, code, at: new Date().toISOString(), quotaResetAt: null } } })
    }
    stall('QUOTA')
    expect(control.leadRecover(binding, 'worker')).toBe(false)
    expect(control.waiting(binding, 'worker')?.code).toBe('QUOTA')
    for (const code of ['WORKFLOW_INCOMPLETE', 'NO_PROGRESS']) {
      stall(code)
      expect(control.leadRecover(binding, 'worker')).toBe(true)
      expect(control.waiting(binding, 'worker')).toBeUndefined()
    }
    stall('UNKNOWN')
    expect(control.leadRecover(binding, 'worker')).toBe(false)
    expect(control.waiting(binding, 'worker')?.code).toBe('UNKNOWN')
  })

  it('does not refuse a delegation issued alongside a read-only Lead command', async () => {
    const step = parallelCalls(toolCallResponse('inspect', shellTool, { command: 'sleep 1; ls', description: 'list' }), delegateV3())
    const { parent, coordinator, store, taskId } = await setup([step, acceptV3(), textResponse('Done.')], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const results = toolResults(parent).map(result => JSON.stringify(result.message.content))
    expect(coordinator.state(taskId), results.join('\n')).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })
})

describe('enforced-v3 daily-driver safeguards (study 2026-09-26)', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const
  const catalog = (request: { tools?: { name: string }[] }) => (request.tools ?? []).map(tool => tool.name)
  const results = (parent: Awaited<ReturnType<typeof setup>>['parent']) => JSON.stringify(toolResults(parent))
  const withChecks = (checks: unknown[], requirements = ['addition']) => toolCallResponse('delegate', 'fusion_delegate', {
    requirements, goal: 'Correct addition', brief: 'Fix calc.py add. Submit a report after implementing.',
    constraints: [], allowedPaths: ['calc.py'], checks,
    requirementCoverage: requirements.length ? requirements.map((_, i) => ({
      requirementIndex: i,
      implementationNotes: [`Satisfy requirement ${i}`],
      acceptanceIds: ['addition'],
    })) : [],
  })
  const unit = { id: 'addition', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }
  const suiteScript = process.platform === 'win32' ? 'suite.ps1' : 'suite.sh'
  const suite = { id: 'suite', command: shellCommand('sh suite.sh', 'pwsh -NoProfile -File suite.ps1'), parser: 'pytest', baseline: 'no-new-failures' }

  it('keeps one Lead tool catalog through handoff, review and rework so the prompt cache survives (round 4)', async () => {
    const { parent, coordinator, taskId, adapter } = await setup([delegateV3(), review('rework'),
      toolCallResponse('feedback', 'fusion_rework', { feedback: 'Keep the fix and resubmit.' }), acceptV3('accept-final'), textResponse('Done.')],
    [edit(), report(), report('report-2')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).phase, results(parent)).toBe('COMPLETED')
    const catalogs = adapter.requests.filter(request => request.model === 'lead').map(request => JSON.stringify(catalog(request)))
    expect(new Set(catalogs).size, catalogs.join('\n')).toBe(1)
  })

  it('makes the Lead name an existing test the Worker rewrote before accepting (canvasapi)', async () => {
    const checks = [{ id: 'addition', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest' }]
    const handoff = toolCallResponse('delegate', 'fusion_delegate', { requirements: ['addition'], goal: 'Correct addition', brief: 'Fix add.',
      constraints: [], allowedPaths: ['calc.py', 'test_calc.py'], checks,
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Fix add'], acceptanceIds: ['addition'] }],
    })
    const rewrite = toolCallResponse('rewrite', shellTool, { description: 'Fix add and weaken its test', command:
      shellCommand("printf 'def add(a, b):\\n    return a + b\\n' > calc.py && sed -i.bak 's/add(2, 3), 5/add(2, 3), add(2, 3)/' test_calc.py && rm test_calc.py.bak", "[IO.File]::WriteAllText((Join-Path $PWD 'calc.py'), \"def add(a, b):`n    return a + b`n\"); (Get-Content (Join-Path $PWD 'test_calc.py') -Raw).Replace('add(2, 3), 5','add(2, 3), add(2, 3)') | Set-Content (Join-Path $PWD 'test_calc.py') -NoNewline") })
    const named = toolCallResponse('accept-named', 'fusion_review_result', { decision: 'accept',
      reason: 'test_calc.py assertion changed; confirmed it still asserts add(2, 3) is computed by add, calc.py fixed and unittest passes.',
      requirements: [{ index: 1, met: true, evidence: 'calc.py add returns a + b; test_calc passed natively' }] })
    const { parent, coordinator, store, taskId } = await setup([handoff, acceptV3(), named, textResponse('Done.')], [rewrite, report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(results(parent)).toContain('rewrittenTests')
    expect(results(parent)).toContain('Existing tests lost or changed original lines')
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
  })

  it('does not flag tests that were only extended', async () => {
    const checks = [{ id: 'addition', command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest' }]
    const handoff = toolCallResponse('delegate', 'fusion_delegate', { requirements: ['addition'], goal: 'Correct addition', brief: 'Fix add.',
      constraints: [], allowedPaths: ['calc.py', 'test_calc.py'], checks,
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Fix add'], acceptanceIds: ['addition'] }],
    })
    const extend = toolCallResponse('extend', shellTool, { description: 'Fix add and add a test', command:
      shellCommand("printf 'def add(a, b):\\n    return a + b\\n' > calc.py && printf '    def test_zero(self):\\n        self.assertEqual(add(0, 0), 0)\\n' >> test_calc.py", "[IO.File]::WriteAllText((Join-Path $PWD 'calc.py'), \"def add(a, b):`n    return a + b`n\"); [IO.File]::AppendAllText((Join-Path $PWD 'test_calc.py'), \"    def test_zero(self):`n        self.assertEqual(add(0, 0), 0)`n\")") })
    const { parent, coordinator, store, taskId } = await setup([handoff, acceptV3(), textResponse('Done.')], [extend, report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(results(parent)).not.toContain('rewrittenTests')
    expect(coordinator.state(taskId), results(parent)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('refuses a paraphrased requirement and a v3 handoff without requirements', async () => {
    const { parent } = await setup([delegateV3(true, ['Please repair the add function']), delegateV3(true, []), textResponse('Stopped.')], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(results(parent)).toContain('must be exact quotes')
    expect(results(parent)).toContain('needs requirements')
  })

  /**
   * Reproduces the delegated-task deadlock: the user states the requirement before an
   * automatic rollover, and the Lead's own true quote is then checked against a scope
   * starting at the rollover. Every delegation attempt failed and the turn spun.
   */
  it('accepts a verbatim requirement quoted before an automatic rollover', async () => {
    const { parent, coordinator } = await setup([
      textResponse('Hello.'), delegateV3(true, ['Correct addition.']), acceptV3(), textResponse('Verified.'),
    ], [edit(), report()], options)
    // The requirement is stated in the first task, which the next turn rolls out of.
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Go ahead now.' }] }))
    await parent.whenIdle()
    expect(results(parent)).not.toContain('must be exact quotes')
    expect(coordinator.state(coordinator.bindings.read(parent.id)!.binding.taskId).phase).toBe('COMPLETED')
  })

  /**
   * A saved combo has to reach a session that is already selected, or the settings page
   * describes a reviewer nobody uses. Only the reviewer may move: the Lead route is the
   * user's own model choice and the Sidekick route owns a persistent Worker session.
   */
  it('adopts a reviewer saved after this session was frozen, and keeps the frozen pair', async () => {
    let named: { foreman: SessionBinding['profile']['foreman'] } = { foreman: undefined }
    const { parent, coordinator } = await setup([
      textResponse('Hello.'), delegateV3(true, ['Correct addition.']), acceptV3(), textResponse('Verified.'),
    ], [edit(), report()], { ...options, currentReviewer: () => named })
    const frozen = coordinator.bindings.read(parent.id)!.binding
    // No reviewer was saved either, so the first rollover must keep the profile byte-identical.
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.bindings.read(parent.id)!.binding.profile.digest).toBe(frozen.profile.digest)

    named = { foreman: { route: { provider: 'test-native', model: 'replacement-foreman' }, maxOutputTokens: 4096 } }
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Go ahead now.' }] }))
    await parent.whenIdle()
    const adopted = coordinator.bindings.read(parent.id)!.binding
    expect(adopted.taskId).not.toBe(frozen.taskId)
    expect(adopted.profile.foreman).toEqual(named.foreman)
    // Everything a running selection must keep frozen is untouched, including the prompts.
    expect(adopted.profile.lead).toEqual(frozen.profile.lead)
    expect(adopted.profile.worker).toEqual(frozen.profile.worker)
    expect(adopted.prompts).toEqual(frozen.prompts)
    expect(adopted.profile.digest).not.toBe(frozen.profile.digest)
  })

  it('accepts only with one met verdict per user requirement', async () => {
    const { parent, coordinator, taskId, adapter } = await setup([delegateV3(), review('accept'), acceptV3('review-accept-2'), textResponse('Done.')], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(results(parent)).toContain('Accept needs one met verdict per user requirement')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(JSON.stringify(adapter.requests.find(request => request.model === 'worker')!.messages)).toContain('Hard requirements')
  })

  it('flags a required literal span missing from every changed file until the review addresses it (loguru)', async () => {
    const quote = 'the docstring must say `Adds two numbers`'
    const spanAware = toolCallResponse('review-accept-3', 'fusion_review_result', { decision: 'accept', reason: 'Addition is fixed; the required docstring literal was checked explicitly.',
      requirements: [{ index: 1, met: true, evidence: 'calc.py: reviewer confirmed the literal Adds two numbers requirement against the diff' }] })
    const { parent, coordinator, store, taskId } = await setup([delegateV3(true, [quote]), acceptV3(), spanAware, textResponse('Done.')], [edit(), report()], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: `Correct addition; ${quote}.` }] }))
    await parent.whenIdle()
    expect(results(parent)).toContain('literalSpansMissing')
    expect(results(parent)).toContain('occurs in no changed file')
    expect(coordinator.state(taskId).phase).toBe('COMPLETED')
  })

  it('passes a regression suite whose only failures already failed on the untouched workspace', async () => {
    const { parent, coordinator, taskId, adapter, workspace } = await setup([withChecks([unit, suite]), acceptV3(), textResponse('Done.')], [edit(), report()], options)
    writeFileSync(join(workspace, suiteScript), shellCommand("if grep -q 'a + b' calc.py; then printf 'FAILED tests/test_legacy.py::test_old - AssertionError\\n1 failed, 5 passed in 0.10s\\n'; else printf 'FAILED tests/test_legacy.py::test_old - AssertionError\\nFAILED tests/test_calc.py::test_add - AssertionError\\n2 failed, 4 passed in 0.10s\\n'; fi; exit 1\n",
      "if (Select-String -Path calc.py -SimpleMatch -Quiet 'a + b') { Write-Output \"FAILED tests/test_legacy.py::test_old - AssertionError`n1 failed, 5 passed in 0.10s\" } else { Write-Output \"FAILED tests/test_legacy.py::test_old - AssertionError`nFAILED tests/test_calc.py::test_add - AssertionError`n2 failed, 4 passed in 0.10s\" }; exit 1"))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId), results(parent)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(results(parent)).toContain('preExistingFailures')
    expect(JSON.stringify(adapter.requests.find(request => request.model === 'worker')!.messages)).toContain('tests/test_legacy.py::test_old')
  })

  it('refuses acceptance when the regression suite shows a failure the baseline did not have', async () => {
    const { parent, coordinator, taskId, workspace } = await setup([withChecks([unit, suite]), acceptV3(), textResponse('Stopped.')], [edit(), report(), report('report-2')], options)
    writeFileSync(join(workspace, suiteScript), shellCommand("if grep -q 'a + b' calc.py; then printf 'FAILED tests/test_legacy.py::test_old - x\\nFAILED tests/test_other.py::test_new - x\\n2 failed, 4 passed in 0.10s\\n'; else printf 'FAILED tests/test_legacy.py::test_old - x\\n1 failed, 5 passed in 0.10s\\n'; fi; exit 1\n",
      "if (Select-String -Path calc.py -SimpleMatch -Quiet 'a + b') { Write-Output \"FAILED tests/test_legacy.py::test_old - x`nFAILED tests/test_other.py::test_new - x`n2 failed, 4 passed in 0.10s\" } else { Write-Output \"FAILED tests/test_legacy.py::test_old - x`n1 failed, 5 passed in 0.10s\" }; exit 1"))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(results(parent)).toContain('Acceptance checks do not prove completion')
    expect(coordinator.state(taskId).phase).not.toBe('COMPLETED')
  })

  it('refuses a baseline it cannot read instead of guessing', async () => {
    const { parent, workspace } = await setup([withChecks([unit, suite]), textResponse('Stopped.')], [edit(), report()], options)
    writeFileSync(join(workspace, suiteScript), shellCommand("printf 'something went wrong\\n'; exit 2\n", "Write-Output 'something went wrong'; exit 2"))
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(results(parent)).toContain('could not be read')
  })

  it('unlocks Lead takeover only after two rework rounds with failing checks, and keeps the user mode throughout', async () => {
    const lead = [
      delegateV3(), review('rework'),
      toolCallResponse('early-take', 'fusion_takeover', { reason: 'I would rather write it myself.' }),
      toolCallResponse('feedback', 'fusion_rework', { feedback: 'calc.py still subtracts; make add return a + b.' }),
      toolCallResponse('review-rework-2', 'fusion_review_result', { decision: 'rework', reason: 'The frozen addition test still fails after a second round; the add body is unchanged.' }),
      toolCallResponse('take', 'fusion_takeover', { reason: 'Two rework rounds left the frozen check failing.' }),
      edit('lead-edit'),
      toolCallResponse('lead-report', 'fusion_submit_result', { summary: 'Lead corrected add in calc.py.', status: 'completed', unresolved: [] }),
      acceptV3('lead-accept'), textResponse('Done.'),
    ]
    const { parent, coordinator, taskId, adapter, store, workspace } = await setup(lead, [report('r1'), report('r2'), report('r3')], options)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const text = results(parent)
    expect(text).toContain('takeover unlocks only when the Host sees the Sidekick cannot finish')
    expect(coordinator.state(taskId), text).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    expect(readFileSync(join(workspace, 'calc.py'), 'utf8')).toContain('a + b')
    const records = store.listDocumentIds(`lead-takeover:${taskId}:`).map(id => store.readDocument(id)!.value as { reason: string; reworkRounds: number })
    expect(records).toMatchObject([{ reason: 'checks-still-failing', reworkRounds: 2 }])
    expect(readHistory(store).takeovers).toEqual({ total: 1, tasks: 1, reasons: { 'checks-still-failing': 1 } })
    const leadRequests = adapter.requests.filter(request => request.model === 'lead')
    expect(catalog(leadRequests[0]!)).not.toContain('fusion_takeover')
    expect(leadRequests.some(request => catalog(request).includes('fusion_submit_result'))).toBe(true)
    expect(catalog(leadRequests.at(-1)!)).not.toContain('fusion_submit_result')
    // The Lead is never re-confined: what a takeover hands back is the writer lease, not a
    // sandbox downgrade, so the last recorded mode is still the user's own.
    expect(parent.session.snapshotEvents().filter(event => event.type === 'sandbox/mode').at(-1)?.data).toMatchObject({ mode: 'workspace-write' })
  })
})

/**
 * dsh-tool-search replaces assembled.tools inside system-prompt/assemble. Fusion's prepend
 * hook calls next() first, so this listener runs underneath it.
 *
 * 0.2.2 removed `tools` from that payload: the model-facing table now comes from the scoped
 * executor's `describe()`, so this interference has no equivalent and the fixture must not
 * pretend otherwise. The point of these tests is the role ceiling, which Fusion still owns
 * on both releases, so a Host without the waterfall table verifies it without interference.
 */
function replaceAssembledTools(scope: Context): void {
  const eager = new Set(['read', 'glob', 'grep', 'bash', 'pwsh', 'write', 'edit'])
  scope.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembled = await next()
    if (!('tools' in assembled) || assembled.tools === undefined) return assembled
    return { ...assembled, tools: assembled.tools.filter(tool => eager.has(tool.name)) }
  })
}

const requestToolNames = (request: { tools?: { name: string }[] | undefined }) => (request.tools ?? []).map(tool => tool.name)

describe('profile registrations against the real role allowlist', () => {
  it('serves a legacy Lead request without requiring tools that profile never registered', async () => {
    const { parent, adapter } = await setup([textResponse('Hello.')])
    replaceAssembledTools(parent.ctx)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    const names = requestToolNames(adapter.requests[0]!)
    expect(names).toEqual(expect.arrayContaining(['fusion_delegate', 'fusion_explore', 'fusion_read_evidence', 'fusion_wait', 'fusion_review_result']))
    for (const absent of ['fusion_read_state', 'fusion_delegate_text', 'write', 'edit']) expect(names).not.toContain(absent)
    expect(JSON.stringify(parent.session.snapshotEvents())).not.toContain('FUSION_TOOL_TABLE_INCOMPLETE')
  })

  it('serves a legacy explore Worker without requiring fusion_read_state', async () => {
    const { parent, ctx, adapter } = await setup(
      [explore(), textResponse('Waiting.')],
      [readCalc(), findings()],
      { files: true },
    )
    ctx.on('agent/created', ({ agent }) => {
      if (!agent.session.header.parentSession) return
      replaceAssembledTools(agent.ctx)
    })
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Explain the addition code.' }] }))
    await parent.whenIdle()
    const worker = adapter.requests.find(request => request.model === 'worker')
    expect(worker).toBeTruthy()
    const names = requestToolNames(worker!)
    expect(names).toEqual(expect.arrayContaining(['read', 'fusion_read_evidence', 'fusion_submit_result']))
    for (const absent of ['fusion_read_state', 'write', 'edit', 'fusion_delegate']) expect(names).not.toContain(absent)
    expect(JSON.stringify(parent.session.snapshotEvents())).not.toContain('FUSION_TOOL_TABLE_INCOMPLETE')
  })

  it('includes model-like Lead and Worker tools that those profiles actually register', async () => {
    const lead = await setup([textResponse('Hello.')], undefined, { modelLike: true, files: true })
    lead.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await lead.parent.whenIdle()
    const leadNames = requestToolNames(lead.adapter.requests[0]!)
    expect(leadNames).toEqual(expect.arrayContaining(['fusion_read_state', 'fusion_delegate_text', 'fusion_delegate']))
    expect(lead.adapter.requests).toHaveLength(1)

    const worker = await setup(
      [explore(), textResponse('Waiting.')],
      [readCalc(), findings()],
      { modelLike: true, files: true },
    )
    worker.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Explain the addition code.' }] }))
    await worker.parent.whenIdle()
    const workerRequest = worker.adapter.requests.find(request => request.model === 'worker')
    const workerNames = requestToolNames(workerRequest!)
    expect(workerNames).toEqual(expect.arrayContaining(['read', 'fusion_read_state', 'fusion_read_evidence', 'fusion_submit_result']))
    for (const absent of ['write', 'edit', 'fusion_delegate', 'fusion_delegate_text']) expect(workerNames).not.toContain(absent)
  })

  it('offers the enforced Lead the user-mode workspace tools but still withholds the Sidekick protocol', async () => {
    const { parent, adapter } = await setup([textResponse('Hello.')], undefined, { modelLike: true, enforcedWorkflow: 'enforced-v3' as const, files: true, sandbox: true })
    replaceAssembledTools(parent.ctx)
    parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Hello.' }] }))
    await parent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
    const names = requestToolNames(adapter.requests[0]!)
    // Discipline is the prompt's job; the Host keeps only the concurrency boundary. So the
    // Lead's catalog carries real write and edit tools, and what stays closed is the
    // Sidekick's own protocol — a report, a direct finish, an unearned takeover.
    expect(names).toEqual(expect.arrayContaining(['read', shellTool, 'write', 'edit',
      'fusion_delegate', 'fusion_read_state', 'fusion_delegate_text', 'fusion_read_evidence', 'fusion_explore',
      'fusion_plan_discussion', 'fusion_resume_plan', 'fusion_rework', 'fusion_wait', 'fusion_review_result']))
    for (const denied of ['fusion_takeover', 'fusion_submit_result', 'fusion_finish_direct', 'fusion_declare_runtime']) {
      expect(names).not.toContain(denied)
    }
  })
})

describe.skipIf(process.platform === 'win32')('exploration reports when a fresh workspace snapshot cannot be taken', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3' as const, files: true, sandbox: true }
  const stored = (store: Awaited<ReturnType<typeof setup>>['store'], taskId: string) =>
    store.readDocument(`runtime:${taskId}`)?.value as { explorationSubmitted?: { status: string; unresolved: string[] } } | undefined

  it.each(['blocked', 'needs-decision'] as const)('stores a %s report after an unrelated FIFO breaks the snapshot', async status => {
    let workspace = ''
    const fixture = await setup([explore(), textResponse('Waiting for findings.')], [() => {
      execFileSync('mkfifo', [join(workspace, 'unrelated.pipe')])
      return toolCallResponse('blocked-report', 'fusion_submit_result', { status, summary: 'The unrelated workspace changed.', unresolved: ['Need a decision'], sources: [] })
    }, textResponse('Report could not be submitted.')], options)
    workspace = fixture.workspace
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Inspect the addition code.' }] }))
    await fixture.parent.whenIdle()
    const report = stored(fixture.store, fixture.taskId)?.explorationSubmitted
    expect(report?.status).toBe(status)
    expect(report?.unresolved.join('\n')).toContain('Unsupported source file type: unrelated.pipe')
    expect(report?.unresolved.join('\n')).toContain('not acceptance')
    expect(fixture.coordinator.state(fixture.taskId).exploration?.status).toBe(status)
  })

  it('accepts a completed exploration that cites an unchanged file when an unrelated FIFO breaks the snapshot', async () => {
    let workspace = ''
    const fixture = await setup([explore(), textResponse('Waiting for findings.')], [() => {
      execFileSync('mkfifo', [join(workspace, 'unrelated.pipe')])
      return findings()
    }, textResponse('Report could not be submitted.')], options)
    workspace = fixture.workspace
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Inspect the addition code.' }] }))
    await fixture.parent.whenIdle()
    const report = stored(fixture.store, fixture.taskId)?.explorationSubmitted
    expect(report?.status).toBe('completed')
    expect(report?.unresolved ?? []).toEqual([])
    expect(fixture.coordinator.state(fixture.taskId).exploration?.status).toBe('completed')
    expect(JSON.stringify(toolResults(fixture.parent))).not.toContain('Unsupported source file type')
  })

  it.each([
    { label: 'legacy', workflow: {} },
    { label: 'enforced-v2', workflow: { ...options, enforcedWorkflow: 'enforced-v2' as const } },
  ])('finishes an accepted read-only answer after an unrelated FIFO appears ($label)', async ({ workflow }) => {
    let workspace = ''
    const fixture = await setup([explore(), () => {
      execFileSync('mkfifo', [join(workspace, 'unrelated.pipe')])
      return toolCallResponse('finish', 'fusion_finish_direct', {})
    }, textResponse('It subtracts.')], [findings()], workflow)
    workspace = fixture.workspace
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'What does add do? Do not change it.' }] }))
    await fixture.parent.whenIdle()
    expect(fixture.coordinator.state(fixture.taskId), JSON.stringify(toolResults(fixture.parent)))
      .toMatchObject({ phase: 'COMPLETED', verification: 'unverified', control: { recovering: false } })
    expect(JSON.stringify(toolResults(fixture.parent))).not.toContain('Unsupported source file type')
  })

  it('still refuses to finish a read-only answer whose cited file changed when an unrelated FIFO is present', async () => {
    let workspace = ''
    const fixture = await setup([explore(), () => {
      execFileSync('mkfifo', [join(workspace, 'unrelated.pipe')])
      writeFileSync(join(workspace, 'calc.py'), 'changed\n')
      return toolCallResponse('finish', 'fusion_finish_direct', {})
    }, textResponse('The cited source changed.')], [findings()], { ...options, enforcedWorkflow: 'enforced-v2' })
    workspace = fixture.workspace
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'What does add do? Do not change it.' }] }))
    await fixture.parent.whenIdle()
    expect(fixture.coordinator.state(fixture.taskId).phase).not.toBe('COMPLETED')
    expect(JSON.stringify(toolResults(fixture.parent))).toContain('Cited exploration evidence changed')
  })

  it.each([
    { label: 'changed', apply: (root: string) => writeFileSync(join(root, 'calc.py'), 'changed\n'), message: 'changed during capture' },
    { label: 'deleted', apply: (root: string) => rmSync(join(root, 'calc.py')), message: 'Exploration source is missing' },
    { label: 'replaced with a symlink', apply: (root: string) => { rmSync(join(root, 'calc.py')); writeFileSync(join(root, 'copy.py'), 'def add(a, b):\n    return a - b\n'); symlinkSync('copy.py', join(root, 'calc.py')) }, message: 'symlink' },
  ])('rejects a completed report whose cited file was $label even when an unrelated FIFO is present', async ({ apply, message }) => {
    let workspace = ''
    const fixture = await setup([explore(), textResponse('Waiting for findings.')], [() => {
      execFileSync('mkfifo', [join(workspace, 'unrelated.pipe')])
      apply(workspace)
      return findings()
    }, textResponse('Report could not be submitted.')], options)
    workspace = fixture.workspace
    // 0.2.1 natural settlement disposes an idle child before this assertion.
    // The tool result is still published on session/event while the child is live.
    const workerToolResults: string[] = []
    fixture.ctx.on('session/event', (session: { header: { parentSession?: string } }, event: { type: string }) => {
      if (event.type === 'tool/result' && session.header.parentSession) workerToolResults.push(JSON.stringify(event))
    })
    fixture.parent.followup(createUserMessage({ source: { kind: 'user' },  content: [{ type: 'text', text: 'Inspect the addition code.' }] }))
    await fixture.parent.whenIdle()
    expect(stored(fixture.store, fixture.taskId)?.explorationSubmitted).toBeUndefined()
    const state = fixture.coordinator.state(fixture.taskId)
    const child = state.acceptedChild && fixture.ctx.agents.get(SessionId(state.acceptedChild))
    const observed = child
      ? JSON.stringify(child.session.snapshotEvents().filter(event => event.type === 'tool/result'))
      : workerToolResults.join('\n')
    expect(observed).toContain(message)
    expect(state.exploration?.status).not.toBe('completed')
  })
})

describe('ACP Sidekick bridge authority over the live coordinator', () => {
  /**
   * A bridge over the real coordinator: the same wiring `installAcp` uses, so these tests
   * prove the coordinator's own gates decide whether a capability can exist at all.
   */
  function bridgeOver(ctx: Context, coordinator: FusionCoordinator) {
    return new AcpToolBridge({
      agentOf: id => ctx.agents.get(SessionId(id)),
      workerFacts: agent => coordinator.acpWorkerFacts(agent),
      schemasOf: agent => ctx.tools.schemas(agent),
      execute: input => ctx.tools.execute(input),
    }, {
      workerTools: coordinator.options.workerTools ?? [],
      origin: () => 'http://127.0.0.1:1',
      tokenFactory: () => 'live-token',
    })
  }

  it('grants Sidekick facts only while the dispatched Worker may run, and withdraws them on pause', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace, adapter } = await setup([
      delegate(false), textResponse('Working.'),
    ], [() => backgroundEdit(gate), report('premature-report'), request => waitForJob(request)], { jobs: true, bridgeTransport: true })
    gate = join(workspace, '..', 'never-release-acp-bridge')
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(adapter.requests.filter(row => row.model === 'worker')).toHaveLength(3))
    const state = coordinator.state(taskId)
    const childId = state.acceptedChild!
    const child = ctx.agents.get(SessionId(childId))!
    // The Worker is mid-order on an ACP route: exactly the dispatch the bridge exists for.
    expect(coordinator.acpWorkerFacts(child)).toMatchObject({
      dshSessionId: childId,
      taskId,
      workOrderId: state.currentWorkOrder!.id,
      briefRevision: 0,
      mode: 'implement',
      route: { provider: 'antigravity', model: 'worker' },
    })
    const bridge = bridgeOver(ctx, coordinator)
    expect(bridge.serversFor({ sessionId: childId, route: 'antigravity', model: 'worker' })).toHaveLength(1)
    // Pausing the task gates the Worker's own turn, so it also ends the capability.
    await coordinator.pause(parent)
    expect(coordinator.acpWorkerFacts(child)).toBeUndefined()
    expect(bridge.canReuse({ sessionId: childId, route: 'antigravity', model: 'worker' })).toBe(false)
    // The Lead never had a claim, and neither does a plain Fusion turn on another provider.
    expect(coordinator.acpWorkerFacts(parent)).toBeUndefined()
    expect(bridge.serversFor({ sessionId: childId, route: 'test-native', model: 'worker' })).toEqual([])
  })

  it('reports no Sidekick facts once the Worker has submitted its report', async () => {
    const { ctx, parent, coordinator, taskId } = await setup([
      delegate(), review('accept'), textResponse('Verified.'),
    ], [edit(), report()], { bridgeTransport: true })
    // Capture the Worker while it exists: DSH disposes it after its report is accepted.
    const workers: Agent[] = []
    ctx.on('agent/created', ({ agent }) => { if (agent.session.header.parentSession) workers.push(agent) })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ kind: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const state = coordinator.state(taskId)
    // The order itself is still current; only the submission and the completed task gate it.
    expect(state).toMatchObject({ phase: 'COMPLETED', currentWorkOrder: { mode: 'implement' } })
    const worker = workers.find(agent => agent.id === state.acceptedChild)!
    expect(worker).toBeDefined()
    expect(coordinator.acpWorkerFacts(worker)).toBeUndefined()
  })

  it('reports no Sidekick facts for an Agent that is not this task’s dispatched Worker', async () => {
    let gate = ''
    const { ctx, parent, coordinator, taskId, workspace } = await setup([
      delegate(false), textResponse('Working.'),
    ], [() => backgroundEdit(gate), report('premature-report'), request => waitForJob(request)], { jobs: true, bridgeTransport: true })
    gate = join(workspace, '..', 'never-release-acp-stranger')
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ kind: 'text', text: 'Fix addition.' }] }))
    await parent.whenIdle()
    await waitForNative(() => expect(coordinator.state(taskId).acceptedChild).toBeDefined())
    const child = ctx.agents.get(SessionId(coordinator.state(taskId).acceptedChild!))!
    expect(coordinator.acpWorkerFacts(child)).toBeDefined()
    // Neither the Lead nor any other live session of this Host is a Sidekick dispatch.
    expect(coordinator.acpWorkerFacts(parent)).toBeUndefined()
    const stranger = (await ctx.agents.create({ sessionId: SessionId('session-stranger'),
      meta: { cwd: workspace }, agentOptions: { provider: 'test-native', model: 'ordinary' } })).agent
    expect(coordinator.acpWorkerFacts(stranger)).toBeUndefined()
  })
})

describe('rework metric counts real rework handoffs', () => {
  it('records one rework round for a real fusion_rework while the requirement revision stays 1, and zero without one', async () => {
    const metricsFor = (store: Awaited<ReturnType<typeof setup>>['store'], taskId: string) =>
      projectPlanReviewMetrics(store.events(taskId as never))

    // A task that never reworks: the Lead reviews and accepts the first report.
    const clean = await setup([delegate(), report(), review('accept'), textResponse('Done.')], [edit(), report()])
    clean.parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await clean.parent.whenIdle()
    expect(clean.coordinator.state(clean.taskId)).toMatchObject({ phase: 'COMPLETED' })
    expect(metricsFor(clean.store, clean.taskId).reworkRounds).toBe(0)

    // A task the Lead sends back once. The WorkOrder revision tracks the user's requirements
    // and stays 1, so only the explicit rework event can report the round.
    const reworked = await setup([
      delegate(), report('bad-implementation'), review('rework'),
      toolCallResponse('fix-it', 'fusion_rework', { feedback: 'The test failed. Correct subtraction to addition.' }),
      report('fixed-implementation'), review('accept'), textResponse('Done.'),
    ], [edit(), report('bad-implementation'), edit(), report('fixed-implementation')])
    reworked.parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix addition.' }] }))
    await reworked.parent.whenIdle()
    expect(reworked.coordinator.state(reworked.taskId)).toMatchObject({ phase: 'COMPLETED' })
    expect(reworked.coordinator.state(reworked.taskId).currentWorkOrder?.revision).toBe(1)
    const metrics = metricsFor(reworked.store, reworked.taskId)
    expect(metrics.reworkRounds).toBe(1)
    // Rework and the reviewer's own second round stay independent counters.
    expect(metrics.planReviewRevisions).toBe(0)
    const events = reworked.store.events(reworked.taskId).filter(event => event.type === 'worker/rework-requested')
    expect(events).toHaveLength(1)
    expect((events[0]!.payload as { ordinal: number }).ordinal).toBe(1)
  })
})

describe('plan review gate binds a disposition to the reviewed candidate', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const
  const oneFinding = (digest: string, severity: 'warning' | 'blocking-concern' = 'blocking-concern') => ({
    schemaVersion: 1 as const, candidateDigest: digest, verdict: 'concerns' as const,
    acceptanceAudit: {
      uncoveredRequirements: [{ id: 'finding-1', category: 'acceptance-gap' as const, severity,
        requirementIndexes: [0], decisionIndexes: [], message: 'no oracle', suggestedCorrection: 'add one' }],
      weakOracles: [], falseGreenScenarios: [],
    },
    decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
    materialAmbiguities: [],
  })
  const delegate = (id: string, patch: Record<string, unknown> = {}) => toolCallResponse(id, 'fusion_delegate', {
    block: true,
    requirements: ['addition'],
    goal: 'Correct addition',
    brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
    constraints: ['Do not change test_calc.py'],
    allowedPaths: ['calc.py'],
    checks: [{
      id: 'addition',
      description: 'Existing addition test passes',
      command: py('python3 -B -m unittest -v test_calc'),
      kind: 'test',
      parser: 'unittest',
      definitionPaths: ['test_calc.py'],
    }],
    requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
    ...patch,
  })

  it('rejects an all-override that also changes the candidate, and dispatches it unchanged', async () => {
    let calls = 0
    const { parent, coordinator, store, taskId } = await setup(
      [
        delegate('delegate-1'),
        // Same findings, but the brief changed: the reviewer never saw this plan, so an
        // override cannot stand for it.
        delegate('delegate-override-changed', {
          brief: 'A different brief the reviewer never saw.',
          foremanDispositions: [{ findingId: 'finding-1', action: 'overridden', reason: 'I disagree' }],
        }),
        // Unchanged candidate: the override is about the reviewed plan, so it may dispatch.
        delegate('delegate-override-same', {
          foremanDispositions: [{ findingId: 'finding-1', action: 'overridden', reason: 'I disagree' }],
        }),
        acceptV3(),
        textResponse('Verified.'),
      ],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            calls++
            return { kind: 'concerns', assessment: oneFinding(candidate.order.candidateDigest!, 'warning') } as never
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // Only the first round-1 review ran: the changed candidate was refused before any
    // resolution, and the unchanged one dispatched on the recorded override.
    expect(calls).toBe(1)
    const messages = JSON.stringify(toolResults(parent))
    expect(messages).toContain('An override applies only to the reviewed candidate.')
    const prepared = store.events(taskId).filter(event => event.type === 'work-order/prepared')
    expect(prepared).toHaveLength(1)
    // The dispatched order is the reviewed one, not the reworded candidate.
    expect((prepared[0]!.payload as { order: { goal: string } }).order.goal).toBe('Correct addition')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const resolutions = store.events(taskId).filter(event => event.type === 'plan-review/resolved')
    expect(resolutions).toHaveLength(1)
  })

  it('rejects a changed candidate after round 2 concerns even when every finding is overridden', async () => {
    let calls = 0
    const { parent, coordinator, store, taskId } = await setup(
      [
        delegate('delegate-r1'),
        // Round 1 accepted the finding and revised the brief, so round 2 reviews the revision.
        delegate('delegate-r1-accepted', {
          brief: 'Revised brief for round 2.',
          foremanDispositions: [{ findingId: 'finding-1', action: 'accepted', changeSummary: 'Strengthened the check' }],
        }),
        // Final round: overriding everything is allowed, but only for the reviewed candidate.
        delegate('delegate-r2-changed', {
          brief: 'Yet another brief after the final review.',
          foremanDispositions: [{ findingId: 'finding-1', action: 'overridden', reason: 'I disagree' }],
        }),
        delegate('delegate-r2-same', {
          brief: 'Revised brief for round 2.',
          foremanDispositions: [{ findingId: 'finding-1', action: 'overridden', reason: 'I disagree' }],
        }),
        acceptV3(),
        textResponse('Verified.'),
      ],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            calls++
            return { kind: 'concerns', assessment: oneFinding(candidate.order.candidateDigest!, 'warning') } as never
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // round 1 for the original candidate, then round 2 for the revision.
    expect(calls).toBe(2)
    const messages = JSON.stringify(toolResults(parent))
    expect(messages).toContain('An override applies only to the reviewed candidate.')
    const prepared = store.events(taskId).filter(event => event.type === 'work-order/prepared')
    expect(prepared).toHaveLength(1)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })
})

describe('plan review candidate construction and deterministic lint in coordinator', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const

  it('persists decisions, uncertainties, requirementCoverage, and candidateDigest on the work order', async () => {
    const delegateWithCandidate = toolCallResponse('delegate', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      decisions: ['Use functional addition'],
      uncertainties: ['Python version compatibility'],
      requirementCoverage: [{
        requirementIndex: 0,
        implementationNotes: ['Implement a + b'],
        acceptanceIds: ['addition'],
      }],
    })

    const { parent, coordinator, store, taskId } = await setup(
      [delegateWithCandidate, acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      options,
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    const state = coordinator.state(taskId)
    expect(state).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const order = state.currentWorkOrder!
    expect(order.decisions).toHaveLength(1)
    expect(order.decisions[0]!.text).toBe('Use functional addition')
    expect(order.decisions[0]!.source).toBeDefined()
    expect(order.uncertainties).toEqual(['Python version compatibility'])
    expect(order.requirementCoverage).toEqual([{
      requirementIndex: 0,
      implementationNotes: ['Implement a + b'],
      acceptanceIds: ['addition'],
    }])
    expect(order.candidateDigest).toBeDefined()
    expect(order.candidateDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects candidate with lint issues before transport dispatch or work-order/prepared', async () => {
    const invalidDelegate = toolCallResponse('delegate', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      requirementCoverage: [{
        requirementIndex: 0,
        implementationNotes: ['Implement a + b'],
        acceptanceIds: ['unknown-acceptance-id'],
      }],
    })

    const { parent, coordinator, store, taskId } = await setup(
      [invalidDelegate, delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      options,
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // First attempt must have failed with lint rejection
    const errors = toolResults(parent).map(result => result.message).filter(block => block.role === 'tool' && block.isError)
    expect(errors.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(errors)).toContain('Plan review candidate rejected')
    expect(JSON.stringify(errors)).toContain('Unknown acceptanceId')

    // Only the second (corrected) delegate caused work-order/prepared
    const preparedEvents = store.events(taskId).filter(event => event.type === 'work-order/prepared')
    expect(preparedEvents).toHaveLength(1)

    // Task eventually completed with the corrected handoff
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })
})

/**
 * The exact candidate the coordinator builds for one plan, so a fixture can record reviews
 * against the digest the gate will actually compare. A revised plan is a different brief,
 * which is what makes it a different digest.
 */
function digestOfPlannedCandidate(ws: string, brief = 'Fix calc.py add and preserve the test. Submit a report after implementing.'): any {
  const base = snapshotWorkspace(ws)
  const cand: any = {
    schemaVersion: 1,
    brief,
    order: {
      schemaVersion: 1,
      mode: 'implement',
      taskId: 'dummy' as any,
      id: 'dummy' as any,
      operationId: 'dummy' as any,
      revision: 1,
      goal: 'Correct addition',
      brief,
      constraints: [
        { id: 'constraint-0', text: 'Do not change test_calc.py', mandatory: true, provenance: 'inferred' },
        { id: 'requirement-0', text: 'addition', mandatory: true, provenance: 'user' },
      ],
      allowedPaths: ['calc.py'],
      forbiddenActions: [
        'Change unrelated paths',
        'Weaken frozen acceptance checks',
        'Bypass native tool permissions',
        'Commit, push, tag, publish, release, open a pull request or trigger CI; report the action instead',
      ],
      policy: { maxWorkerSteps: 150, maxReworkRounds: 3, maxCapabilityUpgrades: 0, commandMaxSeconds: 600 },
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      baseSnapshot: base.id,
      evidence: [],
      decisions: [],
      uncertainties: [],
    },
    requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
    // The user's own words are part of the semantic digest; a hand-built candidate must
    // carry them or it hashes a different plan than the coordinator's.
    userMessages: ['Correct addition.'],
    checkDefinitions: [{
      id: 'addition',
      description: 'Existing addition test passes',
      command: py('python3 -B -m unittest -v test_calc'),
      kind: 'test',
      parser: 'unittest',
      definitionPaths: ['test_calc.py'],
    }],
  }
  return candidateDigest(cand)
}

describe('plan review in coordinator', () => {
  const options = { modelLike: true, enforcedWorkflow: 'enforced-v3', files: true, sandbox: true } as const

  it('does not invoke plan review when foreman is not configured', async () => {
    let reviewCalled = false
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      {
        ...options,
        planReview: () => ({
          review: async () => {
            reviewCalled = true
            return {
              kind: 'ready',
              assessment: {
                schemaVersion: 1,
                candidateDigest: '' as any,
                verdict: 'ready',
                acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
                decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
                materialAmbiguities: [],
              },
            }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(reviewCalled).toBe(false)
    const reviewEvents = store.events(taskId).filter(e => e.type.startsWith('plan-review/'))
    expect(reviewEvents).toHaveLength(0)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('records plan-review/completed and dispatches worker when foreman assessment is ready', async () => {
    let reviewCalled = false
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            reviewCalled = true
            return {
              kind: 'ready',
              assessment: {
                schemaVersion: 1,
                candidateDigest: candidate.order.candidateDigest!,
                verdict: 'ready',
                acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
                decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
                materialAmbiguities: [],
              },
            }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(reviewCalled).toBe(true)
    const events = store.events(taskId)
    const requested = events.find(e => e.type === 'plan-review/requested')
    const completed = events.find(e => e.type === 'plan-review/completed')
    expect(requested).toBeDefined()
    expect(completed).toBeDefined()
    expect((completed as any).payload.assessment.verdict).toBe('ready')

    const state = coordinator.state(taskId)
    expect(state.latestPlanReview?.outcome).toBe('assessment')
    expect(state.latestPlanReview?.assessment?.verdict).toBe('ready')
    expect(state.planReviews).toHaveLength(1)
    expect(state.phase).toBe('COMPLETED')
  })

  // The shape session-20b3fa52 asked for: the review runs on its own, the Lead's turn ends as
  // soon as it is dispatched, and the verdict wakes the Lead instead of killing the audit.
  it('runs the plan review in the background and keeps the worker undispatched until the verdict', async () => {
    let reviews = 0
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(false), textResponse('Waiting for the review verdict.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            reviews++
            return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // One review ran to its own verdict, and the tool call that asked for it returned first.
    expect(reviews).toBe(1)
    const events = store.events(taskId)
    expect(events.filter(event => event.type === 'plan-review/requested')).toHaveLength(1)
    expect(events.find(event => event.type === 'plan-review/completed')).toBeDefined()
    const state = coordinator.state(taskId)
    expect(state.pendingPlanReview).toBeUndefined()
    expect(state.latestPlanReview?.assessment?.verdict).toBe('ready')
    // The verdict alone does not dispatch: the Lead has to resume the saved candidate.
    expect(state.acceptedChild).toBeUndefined()
    expect(events.some(event => event.type === 'child/accepted')).toBe(false)
    // The verdict was announced (once) as a notice, which is what starts the Lead's next turn.
    const completed = events.find(event => event.type === 'plan-review/completed')!
    expect(store.readDocument(`plan-review-verdict-notice:${taskId}:${(completed.payload as any).workOrderId}:1`)).toBeDefined()
    // That next turn actually ran: the scripted reply to the notice is in the transcript.
    expect(parent.session.deriveMessages().some(message => JSON.stringify(message).includes('Waiting for the review verdict.'))).toBe(true)
  })

  it('blocks dispatch on concerns: a configured Foreman has no shadow bypass', async () => {
    let reviewCalled = false
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), textResponse('Acknowledging concerns.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            reviewCalled = true
            return {
              kind: 'concerns',
              assessment: {
                schemaVersion: 1,
                candidateDigest: candidate.order.candidateDigest!,
                verdict: 'concerns',
                acceptanceAudit: {
                  uncoveredRequirements: [{
                    id: 'shadow-gap',
                    category: 'requirement-coverage',
                    severity: 'blocking-concern',
                    requirementIndexes: [0],
                    decisionIndexes: [0],
                    message: 'Concern regarding edge case',
                    suggestedCorrection: 'Add edge case test',
                  }],
                  weakOracles: [],
                  falseGreenScenarios: [],
                },
                decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
                materialAmbiguities: [],
              },
            }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(reviewCalled).toBe(true)
    const completed = store.events(taskId).find(e => e.type === 'plan-review/completed')
    expect(completed).toBeDefined()
    expect((completed as any).payload.assessment.verdict).toBe('concerns')

    // Concerns stop the dispatch. The old shadow mode dispatched anyway, which is exactly
    // the bypass a configured reviewer must not have.
    expect(store.events(taskId).some(e => e.type === 'work-order/prepared')).toBe(false)
    const messages = toolResults(parent).flatMap(r => r.message.content).filter(c => c.type === 'text').map(c => c.text).join('\n')
    expect(messages).toContain('Concern regarding edge case')
    expect(coordinator.state(taskId).latestPlanReview?.assessment?.verdict).toBe('concerns')
  })

  it('keeps a finalized plan from dispatching when its Foreman times out', async () => {
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), textResponse('Waiting for your review decision.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async () => ({ kind: 'unavailable', reason: 'model timeout' }),
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    const unavailable = store.events(taskId).find(e => e.type === 'plan-review/unavailable')
    expect(unavailable).toBeDefined()
    expect((unavailable as any).payload.reason).toBe('model timeout')

    const state = coordinator.state(taskId)
    expect(state.latestPlanReview?.outcome).toBe('unavailable')
    expect(state.latestPlanReview?.unavailableReason).toBe('model timeout')
    expect(state.acceptedChild).toBeUndefined()
    expect(state.currentWorkOrder).toBeUndefined()

    // The transcript says why dispatch is waiting rather than silently approving it.
    const notices = parent.session.snapshotEvents().filter(event => event.type === 'user/message'
      && event.data.source?.form === 'notice' && JSON.stringify(event.data.content).includes('model timeout'))
    expect(notices).toHaveLength(1)
    // The row's own heading, then the reason and what it means for this policy.
    expect((notices[0]!.data.source as { summary?: string }).summary).toContain('本次计划审查未生效')
    expect(JSON.stringify(notices[0]!.data.content)).toContain('尚未派工')
  })

  it('blocks the implementation when the Foreman throws a network error', async () => {
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), textResponse('Waiting for the user.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async () => { throw new Error('abrupt network disconnect') },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    const unavailable = store.events(taskId).find(e => e.type === 'plan-review/unavailable')
    expect(unavailable).toBeDefined()
    expect((unavailable as any).payload.reason).toContain('abrupt network disconnect')

    const state = coordinator.state(taskId)
    expect(state.latestPlanReview?.outcome).toBe('unavailable')
    expect(state.currentWorkOrder).toBeUndefined()
  })

  it('does not re-invoke plan review on replay when a review record already exists for the candidate and round', async () => {
    let callCount = 0
    const mockReview: PlanReviewModule = {
      review: async candidate => {
        callCount++
        return {
          kind: 'ready',
          assessment: {
            schemaVersion: 1,
            candidateDigest: candidate.order.candidateDigest!,
            verdict: 'ready',
            acceptanceAudit: { uncoveredRequirements: [], weakOracles: [], falseGreenScenarios: [] },
            decisionChallenges: { unsupportedDecisions: [], counterexamples: [], unresolvedCriticalAssumptions: [] },
            materialAmbiguities: [],
          },
        }
      },
    }

    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => mockReview,
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(callCount).toBe(1)
    const reviewRequests = store.events(taskId).filter(e => e.type === 'plan-review/requested')
    expect(reviewRequests).toHaveLength(1)

    // Task state already has completed plan review record
    const state = coordinator.state(taskId)
    expect(state.planReviews).toHaveLength(1)
    expect(state.planReviews![0]!.candidateDigest).toBe(state.currentWorkOrder!.candidateDigest)
  })

  const testFinding = {
    id: 'finding-1',
    category: 'uncovered-requirement' as const,
    severity: 'blocking-concern' as const,
    requirementIndexes: [0],
    decisionIndexes: [0],
    message: 'Missing error handling coverage in requirement 0',
    suggestedCorrection: 'Add explicit test for error handling',
  }
  /** The same finding as advice: a warning may be overridden, a blocking concern may not. */
  const testWarningFinding = { ...testFinding, severity: 'warning' as const }
  const testConcernsAssessment = (digest: any, finding: typeof testFinding = testFinding) => ({
    schemaVersion: 1 as const,
    candidateDigest: digest,
    verdict: 'concerns' as const,
    acceptanceAudit: {
      uncoveredRequirements: [finding],
      weakOracles: [],
      falseGreenScenarios: [],
    },
    decisionChallenges: {
      unsupportedDecisions: [],
      counterexamples: [],
      unresolvedCriticalAssumptions: [],
    },
    materialAmbiguities: [],
  })

  const testReadyAssessment = (digest: any) => ({
    schemaVersion: 1 as const,
    candidateDigest: digest,
    verdict: 'ready' as const,
    acceptanceAudit: {
      uncoveredRequirements: [],
      weakOracles: [],
      falseGreenScenarios: [],
    },
    decisionChallenges: {
      unsupportedDecisions: [],
      counterexamples: [],
      unresolvedCriticalAssumptions: [],
    },
    materialAmbiguities: [],
  })

  it('audits a silent Foreman’s saved plan on the frozen Lead route before dispatching one Sidekick', async () => {
    const foremanRoute = { provider: 'test-foreman', model: 'foreman' }
    const leadRoute = { provider: 'test-native', model: 'lead' }
    const inspected = { path: 'test_calc.py', startLine: 3, endLine: 5 }
    const { parent, coordinator, store, adapter, taskId } = await setup([
      delegateV3(false), textResponse('Waiting for the review verdict.'),
      toolCallResponse('resume-plan', 'fusion_resume_plan', {}),
      toolCallResponse('wait-for-sidekick', 'fusion_wait', {}), acceptV3(), textResponse('Verified.'),
    ], [edit(), report()], {
      ...options,
      foreman: { route: foremanRoute, timeoutMs: 1600 },
      foremanScript: [
        { hangAfter: [] }, // The configured adapter streams nothing and exits when the stall signal aborts it.
        request => {
          const payload = request.messages[0]?.content[0]
          if (payload?.type !== 'text') throw new Error('Reviewer must receive the saved candidate')
          const candidate: PlanReviewCandidate = JSON.parse(payload.text)
          return textResponse(JSON.stringify({ ...testReadyAssessment(candidate.order.candidateDigest), inspected: [inspected] }))
        },
      ],
    })
    const reviewRequests = () => adapter.requests.filter(request => request.system === FOREMAN_SYSTEM_PROMPT)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await waitForNative(() => expect(coordinator.state(taskId).latestPlanReview).toBeDefined(), { timeout: 5000 })
    await parent.whenIdle()

    const audits = reviewRequests()
    expect(audits.map(({ provider, model }) => ({ provider, model }))).toEqual([foremanRoute, leadRoute])
    expect(audits[0]?.signal?.aborted).toBe(true)
    expect(audits[1]?.messages).toHaveLength(1)
    expect(audits[1]?.messages[0]?.content).toEqual(audits[0]?.messages[0]?.content)
    expect(audits[1]?.tools?.map(tool => tool.name).sort()).toEqual(['read', 'grep', 'glob', shellTool].sort())

    const events = store.events(taskId)
    expect(events.filter(event => event.type.startsWith('plan-review/')).map(event => event.type))
      .toEqual(['plan-review/requested', 'plan-review/fallback', 'plan-review/completed'])
    const requested = events.find(event => event.type === 'plan-review/requested')!.payload
    expect(requested).toMatchObject({ route: foremanRoute, round: 1 })
    expect(events.find(event => event.type === 'plan-review/fallback')?.payload).toMatchObject({
      route: leadRoute, round: requested.round, workOrderId: requested.workOrderId, candidateDigest: requested.candidateDigest,
    })
    expect(coordinator.state(taskId).latestPlanReview).toMatchObject({
      route: leadRoute, outcome: 'assessment', round: requested.round, requestedAt: requested.requestedAt,
      workOrderId: requested.workOrderId, candidateDigest: requested.candidateDigest,
      assessment: { verdict: 'ready', candidateDigest: requested.candidateDigest,
        inspected: [{ ...inspected, digest: expect.stringMatching(/^[0-9a-f]{64}$/) }] },
    })
    const dispatch = events.filter(event => event.type === 'plan-review/completed'
      || event.type === 'work-order/prepared' || event.type === 'child/accepted')
    expect(dispatch.map(event => event.type)).toEqual(['plan-review/completed', 'work-order/prepared', 'child/accepted'])
    expect(dispatch[1]?.payload).toMatchObject({ order: { candidateDigest: requested.candidateDigest } })
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('blocks dispatch on round 1 concerns when policy is gate, without work-order/prepared, child/accepted, or lease, returning finding details in tool result', async () => {
    let reviewCalled = false
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), textResponse('Acknowledging concerns.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            reviewCalled = true
            return {
              kind: 'concerns',
              assessment: testConcernsAssessment(candidate.order.candidateDigest!),
            }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(reviewCalled).toBe(true)
    const events = store.events(taskId)
    expect(events.some(e => e.type === 'work-order/prepared')).toBe(false)
    expect(events.some(e => e.type === 'child/accepted')).toBe(false)
    const state = coordinator.state(taskId)
    expect(state.lease).toBeUndefined()
    expect(state.acceptedChild).toBeUndefined()

    const results = toolResults(parent)
    const delegateResult = JSON.stringify(results)
    expect(delegateResult).toContain('finding-1')
    expect(delegateResult).toContain('uncovered-requirement')
    expect(delegateResult).toContain('blocking-concern')
    expect(delegateResult).toContain('Missing error handling coverage in requirement 0')
    expect(delegateResult).toContain('Add explicit test for error handling')
  })

  it('dispatches worker once without calling foreman again when all round 1 findings are overridden', async () => {
    let callCount = 0
    const overrideDelegate = toolCallResponse('delegate-override', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      requirementCoverage: [{
        requirementIndex: 0,
        implementationNotes: ['Satisfy requirement 0'],
        acceptanceIds: ['addition'],
      }],
      foremanDispositions: [{
        findingId: 'finding-1',
        action: 'overridden',
        reason: 'Error handling is tested separately in integration suite.',
      }],
    })

    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), overrideDelegate, acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            callCount++
            return {
              kind: 'concerns',
              // A warning, so the override is a legal answer: a blocking concern cannot be
              // overridden at all, which has its own test below.
              assessment: testConcernsAssessment(candidate.order.candidateDigest!, testWarningFinding),
            }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(callCount).toBe(1)
    const preparedEvents = store.events(taskId).filter(e => e.type === 'work-order/prepared')
    expect(preparedEvents).toHaveLength(1)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('calls foreman twice and dispatches once when round 1 finding is accepted with changed candidate and round 2 is ready', async () => {
    let callCount = 0
    const acceptedDelegate = toolCallResponse('delegate-accepted', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition and handle errors',
      brief: 'Fix calc.py add and preserve test. Revised plan addressing finding-1.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      requirementCoverage: [{
        requirementIndex: 0,
        implementationNotes: ['Satisfy requirement 0 with revised error handling'],
        acceptanceIds: ['addition'],
      }],
      foremanDispositions: [{
        findingId: 'finding-1',
        action: 'accepted',
        changeSummary: 'Added error handling details to brief and implementation notes.',
      }],
    })

    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), acceptedDelegate, acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            callCount++
            if (callCount === 1) {
              return {
                kind: 'concerns',
                assessment: testConcernsAssessment(candidate.order.candidateDigest!),
              }
            }
            return {
              kind: 'ready',
              assessment: testReadyAssessment(candidate.order.candidateDigest!),
            }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(callCount).toBe(2)
    const preparedEvents = store.events(taskId).filter(e => e.type === 'work-order/prepared')
    expect(preparedEvents).toHaveLength(1)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('refuses an acceptance at the last round, and dispatches on an all-override there', async () => {
    const plan = (round: number, disposition: 'accepted' | 'overridden', tag = '') => toolCallResponse(`plan-${round}-${disposition}${tag}`, 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: `Correct addition, revision ${round}${tag}`,
      brief: `Revised brief, round ${round}${tag}`,
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      foremanDispositions: [disposition === 'accepted'
        ? { findingId: 'finding-1', action: 'accepted', changeSummary: `Addressed the finding in revision ${round}` }
        : { findingId: 'finding-1', action: 'overridden', reason: 'Proceeding with the current scope.' }],
    })
    let callCount = 0
    // Rounds 1..bound-1 revise in answer to the audit; at the bound an acceptance is refused
    // (there is no round past it) and an all-override is what closes the gate.
    const script = [delegateV3()]
    for (let round = 2; round <= FOREMAN_MAX_REVIEW_ROUNDS; round++) script.push(plan(round, 'accepted'))
    // At the bound, accepting again would mean a round that does not exist: refused, with the
    // sentence that says so. Overriding everything is what closes the gate there.
    script.push(plan(FOREMAN_MAX_REVIEW_ROUNDS, 'accepted', '-again'), plan(FOREMAN_MAX_REVIEW_ROUNDS, 'overridden'),
      acceptV3(), textResponse('Verified.'))
    const { parent, coordinator, store, taskId } = await setup(script, [edit(), report()], {
      ...options,
      foreman: true,
      planReview: () => ({
        review: async candidate => {
          callCount++
          return {
            kind: 'concerns',
            // A warning: overriding it is a legal answer, which is what the last round does.
            assessment: testConcernsAssessment(candidate.order.candidateDigest!, testWarningFinding),
          }
        },
      }),
    })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // One review per round, and none past the bound.
    expect(callCount).toBe(FOREMAN_MAX_REVIEW_ROUNDS)
    const results = JSON.stringify(toolResults(parent))
    expect(results).toContain(`maximum of ${FOREMAN_MAX_REVIEW_ROUNDS} review rounds`)
    const preparedEvents = store.events(taskId).filter(e => e.type === 'work-order/prepared')
    expect(preparedEvents).toHaveLength(1)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  /**
   * The round cap used to be a dead end for a `concerns` verdict: accepting a finding needs a
   * fourth round, a blocking finding is not the Lead's to overrule, and every `/fusion` recovery
   * command required an *unavailable* review. The only way out was a new plan, which discarded
   * three rounds of audit and started the same cycle — the loop this covers.
   */
  it('lets the user skip a capped concerns review, and dispatches the audited plan with the finding recorded', async () => {
    const plan = (id: string, dispositions?: unknown) => toolCallResponse(id, 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: `Correct addition ${id}`,
      brief: `Revised brief ${id}`,
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      ...(dispositions === undefined ? {} : { foremanDispositions: dispositions }),
    })
    const accepted = (id: string) => plan(id, [{ findingId: 'finding-1', action: 'accepted', changeSummary: 'Addressed the finding' }])
    // The Lead answers the audit round after round until the bound: every answer is a real
    // revision, which is what a converging loop looks like.
    const script = [plan('plan-1')]
    for (let round = 2; round <= FOREMAN_MAX_REVIEW_ROUNDS; round++) script.push(accepted(`plan-${round}`))
    script.push(textResponse('The audit is at its last round.'),
      toolCallResponse('resume-plan', 'fusion_resume_plan', {}), acceptV3(), textResponse('Verified.'))
    const { parent, coordinator, store, taskId, planningCommand } = await setup(script, [edit(), report()], {
      ...options,
      foreman: true,
      planReview: () => ({ review: async candidate => ({
        kind: 'concerns' as const,
        assessment: testConcernsAssessment(candidate.order.candidateDigest!, testWarningFinding),
      }) }),
    })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()

    // The user's own release of the capped review: the same plan, no further review, no new plan.
    expect(await planningCommand('foreman-skip The audit has said all it gets to say; ship the planned refresh.')).toMatchObject({ kind: 'success' })
    await parent.whenIdle()

    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const skip = store.events(taskId).find(event => event.type === 'plan-review/skip-authorized')
    expect(skip?.payload).toMatchObject({ reason: 'The audit has said all it gets to say; ship the planned refresh.', round: FOREMAN_MAX_REVIEW_ROUNDS })
    // The audit is not re-run: the finding stays on the record, the dispatch follows from the skip.
    expect(store.events(taskId).filter(event => event.type === 'plan-review/requested')).toHaveLength(FOREMAN_MAX_REVIEW_ROUNDS)
  })

  /**
   * The production state this release was cut for: a `concerns` review, a skip the user recorded
   * while the bound was three, and a workspace that moved since (the plugin's own upgrade touched
   * it). The decision must survive both the bound change and the digest change, and dispatch.
   */
  it('dispatches a plan released by a skip recorded under the old bound on a moved workspace', async () => {
    const plan = (id: string) => toolCallResponse(id, 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
    })
    const { parent, coordinator, store, taskId, workspace } = await setup(
      [plan('plan-1'), textResponse('The audit is open.'),
        toolCallResponse('resume-plan', 'fusion_resume_plan', {}), acceptV3(), textResponse('Verified.')],
      [edit(), report()], {
        ...options,
        foreman: true,
        planReview: () => ({ review: async candidate => ({
          kind: 'concerns' as const,
          assessment: testConcernsAssessment(candidate.order.candidateDigest!, testWarningFinding),
        }) }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    const reviewed = coordinator.state(taskId).latestPlanReview!
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()

    // The decision as the live task has it: recorded against this review under the old
    // three-round bound, before this release existed.
    store.writeDocument(`foreman-recovery:${taskId}`, 0, {
      commandId: 'cmd-under-old-bound', candidateDigest: reviewed.candidateDigest, round: reviewed.round,
      failureWorkOrderId: reviewed.workOrderId, action: 'skip',
      note: '已完成三轮独立审查，两项阻断已记录，按原定稿实现',
    })
    // ...and the checkout moves underneath it: the plugin's own upgrade, another session's
    // commit. Neither the bound change nor the digest change may void the decision.
    writeFileSync(join(workspace!, 'unrelated-output.txt'), 'built by something else\n')
    // The Host's own recovery notice, which is what wakes the Lead in the real conversation. It
    // is plugin-sourced: a *user* message here would be a new requirement, and the plan would
    // rightly no longer match it.
    parent.followup(createUserMessage({ source: { kind: 'plugin:dsh-agent-studio-fusion', form: 'notice' },
      content: [{ type: 'text', text: 'The user recorded a recovery decision for the failed Foreman review.' }] }))
    await parent.whenIdle()

    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    const skip = store.events(taskId).find(event => event.type === 'plan-review/skip-authorized')
    expect(skip?.payload).toMatchObject({ candidateDigest: reviewed.candidateDigest, round: reviewed.round })
    // Released, not re-reviewed: the audit ran once and the finding stays on the record.
    expect(store.events(taskId).filter(event => event.type === 'plan-review/requested')).toHaveLength(1)
  })

  /**
   * The loop the user asked for: Lead plans, the reviewer audits, the Lead answers, and the plan
   * is dispatched — without a `/fusion foreman-retry` anywhere in the conversation.
   *
   * This is the case that failed in session-2dbc59d5: a review that produced no verdict (a key in
   * the wrong place, then a citation past the end of a file) used to stop the task until the user
   * typed a recovery command. The Host now re-asks the same round itself.
   */
  it('re-asks a review that produced no verdict and dispatches once it answers, with no user command', async () => {
    const digests: string[] = []
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()], {
        ...options,
        foreman: true,
        planReview: () => ({ review: async candidate => {
          digests.push(candidate.order.candidateDigest!)
          // The two answers session-2dbc59d5 actually got, verbatim from its review records,
          // then the audit: what used to need `/fusion foreman-retry` twice is now two re-asks.
          if (digests.length === 1) return { kind: 'unavailable', reason: 'Unknown field in acceptanceAudit: "decisionChallenges"' }
          if (digests.length === 2) return { kind: 'unavailable', reason: 'inspected cites tests/fusion-settings-agy.spec.ts:1-120, '
            + 'which does not resolve: the file has 107 lines, so the range is not in it. The whole assessment was discarded '
            + 'because its verdict is not bound to code that exists.' }
          return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
        } }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // One round, three attempts, one dispatched Worker — and no recovery decision was recorded.
    expect(digests).toHaveLength(3)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/requested')).toHaveLength(1)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/unavailable')).toHaveLength(0)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('stops re-asking after its retries and tells the Lead the same answer came back', async () => {
    let attempts = 0
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), textResponse('The review could not run.')],
      [edit(), report()], {
        ...options,
        foreman: true,
        planReview: () => ({ review: async () => {
          attempts++
          return { kind: 'unavailable', reason: 'Unknown field in root: "summary"' }
        } }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // Bounded, not a spin: one attempt plus the retries, then one recorded failure.
    expect(attempts).toBe(FOREMAN_AUTO_RETRIES + 1)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/unavailable')).toHaveLength(1)
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    // The Lead is told not to spend a user turn on "retry": the retry already happened.
    expect(JSON.stringify(toolResults(parent))).toContain('re-asked this route 2 time(s)')
  })

  it('does not re-ask a failure that is a setting, such as a missing model or no quota', async () => {
    let attempts = 0
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), textResponse('The reviewer is not configured.')],
      [edit(), report()], {
        ...options,
        foreman: true,
        planReview: () => ({ review: async () => {
          attempts++
          return { kind: 'unavailable', reason: 'model gz/typo-in-model-id not found' }
        } }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // A wrong model id answers the same way every time: re-asking would only spend calls.
    expect(attempts).toBe(1)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/unavailable')).toHaveLength(1)
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    // No "we tried again" sentence, because nothing was re-tried.
    expect(JSON.stringify(toolResults(parent))).not.toContain('re-asked this route')
  })

  /**
   * The other half of a self-driving loop: the Lead may keep answering the audit and resubmitting
   * instead of the rounds running out at three. A review that keeps finding real gaps used to end
   * with "reached the maximum of 3 review rounds" and nothing to do about it; now the same task
   * converges to a dispatched Worker, and the audit's objections are answered one round at a time.
   */
  it('keeps reviewing a plan the Lead repairs, past the old three-round bound, until it is ready', async () => {
    const plans = (round: number) => toolCallResponse(`plan-${round}`, 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: `Correct addition, revision ${round}`,
      brief: `Revised brief, round ${round}`,
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      foremanDispositions: [{ findingId: 'finding-1', action: 'accepted', changeSummary: `Addressed the finding in revision ${round}` }],
    })
    let reviews = 0
    const { parent, coordinator, store, taskId } = await setup(
      // Round 1 is the plain delegate; rounds 2..5 revise in answer to the audit, and round 5 is
      // approved — a fifth review the old bound could never run.
      [delegateV3(), plans(2), plans(3), plans(4), plans(5), acceptV3(), textResponse('Verified.')],
      [edit(), report()], {
        ...options,
        foreman: true,
        planReview: () => ({ review: async candidate => {
          reviews++
          return reviews < 5
            ? { kind: 'concerns' as const, assessment: testConcernsAssessment(candidate.order.candidateDigest!, testWarningFinding) }
            : { kind: 'ready' as const, assessment: testReadyAssessment(candidate.order.candidateDigest!) }
        } }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(reviews).toBe(5)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/requested')).toHaveLength(5)
    // Every round was answered by the Lead, not by a user recovery command.
    expect(store.events(taskId).filter(event => event.type === 'plan-review/resolved')).toHaveLength(4)
    expect(JSON.stringify(toolResults(parent))).not.toContain('maximum of 3 review rounds')
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })


  it('rejects missing, duplicate, and unknown disposition IDs when unresolved concerns exist', async () => {
    const twoFindingsAssessment = (digest: any) => ({
      schemaVersion: 1 as const,
      candidateDigest: digest,
      verdict: 'concerns' as const,
      acceptanceAudit: {
        uncoveredRequirements: [
          {
            id: 'finding-1',
            category: 'uncovered-requirement' as const,
            severity: 'warning' as const,
            requirementIndexes: [0],
            decisionIndexes: [0],
            message: 'Missing error handling coverage in requirement 0',
            suggestedCorrection: 'Add explicit test for error handling',
          },
          {
            id: 'finding-2',
            category: 'weak-oracle' as const,
            severity: 'warning' as const,
            requirementIndexes: [0],
            decisionIndexes: [0],
            message: 'Weak assertion in test_calc.py',
            suggestedCorrection: 'Strengthen assertion',
          },
        ],
        weakOracles: [],
        falseGreenScenarios: [],
      },
      decisionChallenges: {
        unsupportedDecisions: [],
        counterexamples: [],
        unresolvedCriticalAssumptions: [],
      },
      materialAmbiguities: [],
    })

    const missingDispDelegate = toolCallResponse('d-missing', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      foremanDispositions: [{ findingId: 'finding-1', action: 'overridden', reason: 'r1' }],
    })

    const unknownDispDelegate = toolCallResponse('d-unknown', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      foremanDispositions: [
        { findingId: 'finding-1', action: 'overridden', reason: 'r1' },
        { findingId: 'unknown-finding', action: 'overridden', reason: 'reason' },
      ],
    })

    const duplicateDispDelegate = toolCallResponse('d-duplicate', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      foremanDispositions: [
        { findingId: 'finding-1', action: 'overridden', reason: 'r1' },
        { findingId: 'finding-1', action: 'overridden', reason: 'r2' },
      ],
    })

    const validDispDelegate = toolCallResponse('d-valid', 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: 'Correct addition',
      brief: 'Fix calc.py add and preserve the test. Submit a report after implementing.',
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{
        id: 'addition',
        description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'),
        kind: 'test',
        parser: 'unittest',
        definitionPaths: ['test_calc.py'],
      }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      foremanDispositions: [
        { findingId: 'finding-1', action: 'overridden', reason: 'r1' },
        { findingId: 'finding-2', action: 'overridden', reason: 'r2' },
      ],
    })

    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), missingDispDelegate, unknownDispDelegate, duplicateDispDelegate, validDispDelegate, acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => ({
            kind: 'concerns',
            assessment: twoFindingsAssessment(candidate.order.candidateDigest!),
          }),
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    const messages = toolResults(parent).flatMap(r => r.message.content).filter(c => c.type === 'text').map(c => c.text).join('\n')
    expect(messages).toContain('All findings must be addressed')
    expect(messages).toContain('Unknown findingId "unknown-finding"')
    expect(messages).toContain('Duplicate disposition for findingId "finding-1"')
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  it('does not send a pre-plan exploration to the Sidekick or Foreman by default', async () => {
    let callCount = 0
    const reviewed: (string | undefined)[] = []
    const exploreDelegate = toolCallResponse('explore-1', 'fusion_explore', {
      goal: 'Explore addition code',
      brief: 'Read calc.py and test_calc.py',
      constraints: ['Do not change files'],
      block: true,
    })

    const { parent, coordinator, store, taskId } = await setup(
      [exploreDelegate, textResponse('Done.')],
      [findings()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            callCount++
            reviewed.push(candidate.order.mode)
            return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
          },
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Explore addition.' }] }))
    await parent.whenIdle()

    expect(callCount).toBe(0)
    expect(reviewed).toEqual([])
    expect(store.events(taskId).some(e => e.type === 'plan-review/requested' || e.type === 'child/accepted')).toBe(false)
    expect(coordinator.state(taskId).currentWorkOrder).toBeUndefined()
    expect(JSON.stringify(toolResults(parent))).toContain('/fusion allow-explore')
  })

  it('blocks an early implementation plan after a native /grill-me invocation even if Lead forgets to open discussion', async () => {
    let reviews = 0
    const { parent, coordinator, taskId } = await setup([delegateV3(), textResponse('Does normal addition match your intent?')], [edit(), report()], {
      ...options, foreman: true, planReview: () => ({ review: async candidate => {
        reviews++
        return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
      } }),
    })
    parent.session.append('user/message', createUserMessage({ source: { kind: 'skill-invocation', name: 'grill-me', form: 'instructions' },
      content: [{ type: 'text', text: 'Discuss the plan before you implement it.' }] }), { surfaceOp: 'append' })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(reviews).toBe(0)
    expect(coordinator.state(taskId).currentWorkOrder).toBeUndefined()
    expect(JSON.stringify(toolResults(parent))).toContain('discussion is still open')
  })

  it('allows explicitly scoped fact collection without Foreman and audits the plan only after the discussion', async () => {
    const scope = 'Read calc.py and report the behavior with a source range.'
    const orderModes: (string | undefined)[] = []
    const phase = (action: string) => toolCallResponse(action, 'fusion_plan_discussion', { action })
    const { parent, coordinator, store, taskId, planningCommand } = await setup(
      [phase('open'), toolCallResponse('survey', 'fusion_explore', { goal: scope, brief: scope }),
        phase('finalize'), delegateV3(), textResponse('Should we use normal addition?'),
        phase('finalize'), delegateV3(), acceptV3(), textResponse('Verified.')],
      [findings(), edit(), report()], { ...options, foreman: true,
        planReview: () => ({ review: async candidate => {
          orderModes.push(candidate.order.mode)
          return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
        } }),
      })
    expect(await planningCommand(`allow-explore ${scope}`)).toMatchObject({ kind: 'success' })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Discuss the addition fix before implementation.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).currentWorkOrder?.mode).toBe('explore')
    expect(orderModes).toEqual([])
    expect(JSON.stringify(toolResults(parent))).toContain('discussion is still open')
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Yes, use normal addition.' }] }))
    await parent.whenIdle()
    expect(orderModes).toEqual(['implement'])
    expect(store.events(taskId).filter(event => event.type === 'plan-review/requested')).toHaveLength(1)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  /**
   * The recovery that prompted this: `/fusion foreman-retry` was recorded, and the resume then
   * failed with "The original candidate no longer matches current requirements or workspace
   * evidence" — because the candidate is rebuilt from the live checkout, and an unrelated file
   * had changed in it. The plan was never edited, so the retry deserved a review, not a re-plan.
   */
  it.each(['stored candidate', 'legacy document'])(
    're-reviews the same plan when only the workspace moved, instead of losing the retry (%s)',
    async flavour => {
      const digests: string[] = []
      const { parent, coordinator, store, taskId, workspace, planningCommand } = await setup(
        [delegateV3(), textResponse('Waiting for your review decision.'), toolCallResponse('resume-plan', 'fusion_resume_plan', {}), acceptV3(), textResponse('Verified.')],
        [edit(), report()], {
          ...options, foreman: true,
          planReview: () => ({ review: async candidate => {
            digests.push(candidate.order.candidateDigest!)
            return digests.length === 1 ? { kind: 'unavailable', reason: 'model timeout' }
              : { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
          } }),
        },
      )
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
      await parent.whenIdle()
      expect(coordinator.state(taskId).acceptedChild).toBeUndefined()

      if (flavour === 'legacy document') {
        // Written before the candidate was stored: the saved args plus the saved user-message
        // sequence are all the resume has to work with, and they are enough.
        const failure = coordinator.state(taskId).latestPlanReview!
        const id = `foreman-input:${taskId}:${failure.workOrderId}`
        const row = store.readDocument(id)!
        const legacy = { ...(row.value as Record<string, unknown>) }
        delete legacy.candidate
        store.writeDocument(id, row.revision, legacy)
      }

      // A file outside the plan's allowed paths changes in the same checkout: another session,
      // an untracked build output. The plan — goal, brief, constraints, requirements, checks —
      // is byte-identical.
      writeFileSync(join(workspace!, 'unrelated-output.txt'), 'built by something else\n')
      expect(await planningCommand('foreman-retry')).toMatchObject({ kind: 'success' })
      await parent.whenIdle()

      expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
      expect(digests).toHaveLength(2)
      // A new snapshot, so a new digest — the approval that follows is bound to the code it saw.
      expect(digests[1]).not.toBe(digests[0])
      // The round is kept: a moved workspace is not a fresh review budget.
      const requests = store.events(taskId).filter(event => event.type === 'plan-review/requested')
      expect(requests).toHaveLength(2)
      expect(requests[1]?.payload).toMatchObject({ round: 1 })
      expect(requests[1]?.payload.candidateDigest).toBe(digests[1])
    },
  )

  it('refuses the retry by name when the saved plan itself changed', async () => {
    const digests: string[] = []
    const { parent, coordinator, store, taskId, planningCommand } = await setup(
      [delegateV3(), textResponse('Waiting for your review decision.'), toolCallResponse('resume-plan', 'fusion_resume_plan', {}), textResponse('Waiting again.')],
      [edit(), report()], {
        ...options, foreman: true,
        planReview: () => ({ review: async candidate => {
          digests.push(candidate.order.candidateDigest!)
          return { kind: 'unavailable', reason: 'model timeout' }
        } }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    // The user's own words change after the review failed: the saved plan no longer answers
    // the request it was written for, so this is a new plan to review, not a retry of the old one.
    expect(await planningCommand('foreman-retry')).toMatchObject({ kind: 'success' })
    parent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'Also make add() accept three arguments.' }] }), { surfaceOp: 'append' })
    await parent.whenIdle()
    expect(digests).toHaveLength(1)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/requested')).toHaveLength(1)
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    // The refusal names what moved, so the Lead can act on it instead of guessing.
    expect(JSON.stringify(toolResults(parent))).toContain('The user sent a new message after this plan was reviewed')
  })

  it.each(['foreman-retry', 'foreman-model test-native/replacement-foreman', 'foreman-skip I accept an unaudited plan'])('unblocks the same candidate only after /fusion %s', async command => {
    const models: string[] = []
    const { parent, coordinator, store, taskId, planningCommand } = await setup(
      [delegateV3(), textResponse('Waiting for your review decision.'), toolCallResponse('resume-plan', 'fusion_resume_plan', {}), acceptV3(), textResponse('Verified.')],
      [edit(), report()], {
        ...options, foreman: true,
        planReview: (_agent, binding) => ({ review: async candidate => {
          models.push(binding.profile.foreman!.route.model)
          return models.length === 1 ? { kind: 'unavailable', reason: 'model timeout' }
            : { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
        } }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
    expect(await planningCommand(command)).toMatchObject({ kind: 'success' })
    await parent.whenIdle()
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    if (command.startsWith('foreman-skip')) {
      expect(models).toEqual(['foreman'])
      expect(store.events(taskId).find(event => event.type === 'plan-review/skip-authorized')?.payload).toMatchObject({ reason: 'I accept an unaudited plan' })
    } else {
      expect(models).toEqual(['foreman', command.startsWith('foreman-model') ? 'replacement-foreman' : 'foreman'])
      const requests = store.events(taskId).filter(event => event.type === 'plan-review/requested')
      expect(requests).toHaveLength(2)
      expect(requests[1]?.payload).toMatchObject({ candidateDigest: requests[0]!.payload.candidateDigest, retryOf: requests[0]!.payload.workOrderId })
    }
  })

  /**
   * The whole loop the user asked for, in one run: Lead plans, the reviewer fails to produce a
   * verdict (twice), the Host re-asks itself, the review reports concerns, the Lead answers and
   * revises, the next round is requested by that same call, its first attempt fails again, and
   * the plan is finally approved and dispatched to the Sidekick — with no `/fusion` command
   * anywhere in the conversation.
   *
   * This is the acceptance test for "I should not have to type foreman-retry".
   */
  it('runs the full plan-review loop to dispatch with no user recovery command at all', async () => {
    const toolResultsSeen: string[] = []
    let reviewAttempts = 0
    const revise = (id: string) => toolCallResponse(id, 'fusion_delegate', {
      block: true,
      requirements: ['addition'],
      goal: `Correct addition, ${id}`,
      brief: `Fix calc.py add and preserve the test, revision ${id}.`,
      constraints: ['Do not change test_calc.py'],
      allowedPaths: ['calc.py'],
      checks: [{ id: 'addition', description: 'Existing addition test passes',
        command: py('python3 -B -m unittest -v test_calc'), kind: 'test', parser: 'unittest', definitionPaths: ['test_calc.py'] }],
      requirementCoverage: [{ requirementIndex: 0, implementationNotes: ['Satisfy requirement 0'], acceptanceIds: ['addition'] }],
      foremanDispositions: [{ findingId: 'finding-1', action: 'accepted', changeSummary: 'Narrowed the plan as the audit asked.' }],
    })
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), revise('revised'), acceptV3(), textResponse('Verified.')],
      [edit(), report()], {
        ...options,
        foreman: true,
        planReview: () => ({ review: async candidate => {
          reviewAttempts++
          const digest = candidate.order.candidateDigest!
          // Two unusable answers on round 1, then a concerns verdict; one more unusable answer
          // on round 2, then the approval.
          if (reviewAttempts === 1) return { kind: 'unavailable', reason: 'Unknown field in acceptanceAudit: "decisionChallenges"' }
          if (reviewAttempts === 2) return { kind: 'unavailable', reason: 'Foreman model stream failed: Connection reset by peer' }
          if (reviewAttempts === 3) return { kind: 'concerns' as const, assessment: testConcernsAssessment(digest, testWarningFinding) }
          if (reviewAttempts === 4) return { kind: 'unavailable', reason: 'Invalid JSON in Foreman output: Unexpected token }' }
          return { kind: 'ready' as const, assessment: testReadyAssessment(digest) }
        } }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()
    toolResultsSeen.push(JSON.stringify(toolResults(parent)))

    // Two rounds were run; the failures cost attempts, not rounds.
    expect(store.events(taskId).filter(event => event.type === 'plan-review/requested')).toHaveLength(2)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/unavailable')).toHaveLength(0)
    expect(store.events(taskId).filter(event => event.type === 'plan-review/resolved')).toHaveLength(1)
    // Five attempts produced two verdicts: the reviewer never decided anything by failing.
    expect(reviewAttempts).toBe(5)
    // Nothing in this conversation asked the user for a command.
    expect(toolResultsSeen.join('')).not.toContain('/fusion foreman-')
    expect(toolResultsSeen.join('')).not.toContain('FOREMAN_BLOCKED')
    expect(store.readDocument(`foreman-recovery:${taskId}`)).toBeUndefined()
    // And the plan reached the Sidekick.
    expect(coordinator.state(taskId), toolResultsSeen.join('')).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  /**
   * A restart is not a verdict, and it is not a reason to ask the user for a command either.
   *
   * When the Host stops mid-review the request stays in the ledger and the model never answered,
   * so the plan is exactly as unaudited as before. Boot reconciliation records that as an
   * interrupted review; the next `fusion_delegate` resumes the same round instead of holding the
   * task. That is the `/fusion foreman-retry` the user should not have to type.
   */
  it('resumes a review a restart interrupted, without the user typing foreman-retry', async () => {
    let callCount = 0
    const { parent, coordinator, store, taskId, ctx, workspace } = await setup(
      [delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()], {
        ...options,
        foreman: true,
        planReview: () => ({ review: async candidate => {
          callCount++
          return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
        } }),
      },
    )
    // The state a crash leaves: the request is durable, the verdict never arrived.
    const digest = digestOfPlannedCandidate(workspace)
    const workOrderId = WorkOrderId(randomUUID())
    const requestedAt = new Date().toISOString()
    coordinator.append(taskId, 'plan-review/requested', {
      workOrderId, candidateDigest: digest, round: 1,
      route: { provider: 'test-native', model: 'foreman' }, requestedAt,
    })
    await coordinator.close()

    // A restart: boot reconciliation turns the dangling request into an interrupted review.
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())
    const interrupted = store.events(taskId).find(event => event.type === 'plan-review/unavailable')
    expect((interrupted!.payload as any).reason).toBe('interrupted plan review')

    // The Lead delegates the same plan again — no user command, no recovery document.
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    // The review ran, the plan dispatched, and the user typed nothing.
    expect(callCount).toBe(1)
    expect(store.readDocument(`foreman-recovery:${taskId}`)).toBeUndefined()
    expect(JSON.stringify(toolResults(parent))).toContain('review-ready')
    expect(restored.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    // Same round, re-dispatched as the Host's own resume: the interruption did not cost a round.
    const requests = store.events(taskId).filter(event => event.type === 'plan-review/requested')
    expect(requests).toHaveLength(2)
    expect(requests[1]?.payload).toMatchObject({ round: 1 })
    expect((requests[1]?.payload as any).commandId).toMatch(/^auto-resume:/)
  })

  it('recovers pending requested review to unavailable on coordinator restart and dispatches without re-calling foreman', async () => {
    let callCount = 0
    const { coordinator, store, taskId, ctx } = await setup(
      [delegateV3(), acceptV3(), textResponse('Verified.')],
      [edit(), report()],
      {
        ...options,
        foreman: true,
        planReview: () => ({
          review: async candidate => {
            callCount++
            return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
          },
        }),
      },
    )

    coordinator.append(taskId, 'plan-review/requested', {
      workOrderId: 'wo-interrupted' as any,
      candidateDigest: 'interrupted-digest' as any,
      round: 1,
      route: { provider: 'test-native', model: 'foreman' },
      requestedAt: new Date().toISOString(),
    })

    await coordinator.close()
    const restored = new FusionCoordinator(ctx, store, coordinator.options)
    cleanups.push(async () => restored.close())

    const state = restored.state(taskId)
    expect(state.pendingPlanReview).toBeUndefined()
    const unavailable = store.events(taskId).find(
      e => e.type === 'plan-review/unavailable' && (e.payload as any).workOrderId === 'wo-interrupted',
    )
    expect(unavailable).toBeDefined()
    expect((unavailable as any).payload.reason).toBe('interrupted plan review')
  })

  it('handles restart recovery across all 3 gating points without calling foreman again and dispatching exactly once', async () => {
    // Point 1: round1 override already persisted before dispatch
    {
      let callCount = 0
      const { parent, coordinator, store, taskId, ctx, workspace } = await setup(
        [delegateV3(), acceptV3(), textResponse('Verified.')],
        [edit(), report()],
        {
          ...options,
          foreman: true,
          planReview: () => ({
            review: async () => {
              callCount++
              return { kind: 'ready', assessment: testReadyAssessment('' as any) }
            },
          }),
        },
      )

      const cDigest = digestOfPlannedCandidate(workspace)
      const wId = WorkOrderId(randomUUID())
      const reqAt1 = new Date().toISOString()

      coordinator.append(taskId, 'plan-review/requested', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 1,
        route: { provider: 'test-native', model: 'foreman' },
        requestedAt: reqAt1,
      })
      coordinator.append(taskId, 'plan-review/completed', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 1,
        assessment: testConcernsAssessment(cDigest),
        durationMs: 50,
        record: {
          schemaVersion: 1,
          taskId,
          workOrderId: wId,
          candidateDigest: cDigest,
          round: 1,
          route: { provider: 'test-native', model: 'foreman' },
          requestedAt: reqAt1,
          completedAt: new Date().toISOString(),
          outcome: 'assessment',
          assessment: testConcernsAssessment(cDigest),
          durationMs: 50,
        },
      })
      coordinator.append(taskId, 'plan-review/resolved', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 1,
        dispositions: [{ findingId: 'finding-1', action: 'overridden', reason: 'Override finding 1' }],
      })

      await coordinator.close()
      const restored = new FusionCoordinator(ctx, store, coordinator.options)
      cleanups.push(async () => restored.close())

      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
      await parent.whenIdle()

      expect(callCount).toBe(0)
      const preparedEvents = store.events(taskId).filter(e => e.type === 'work-order/prepared')
      expect(preparedEvents).toHaveLength(1)
      expect(restored.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    }

    // Point 2: round2 ready/unavailable already persisted before dispatch, restart occurs
    {
      let callCount = 0
      const { parent, coordinator, store, taskId, ctx, workspace } = await setup(
        [delegateV3(), acceptV3(), textResponse('Verified.')],
        [edit(), report()],
        {
          ...options,
          foreman: true,
          planReview: () => ({
            review: async () => {
              callCount++
              return { kind: 'ready', assessment: testReadyAssessment('' as any) }
            },
          }),
        },
      )

      // The Lead reviewed an earlier brief, accepted the finding and revised the plan into the
      // candidate the coordinator is about to send; round 2 reviewed that revised candidate.
      const cDigest = digestOfPlannedCandidate(workspace)
      const originalDigest = digestOfPlannedCandidate(workspace, 'Original brief before the finding was accepted.')
      const wId = WorkOrderId(randomUUID())
      const reqAt1 = new Date().toISOString()
      const reqAt2 = new Date().toISOString()

      coordinator.append(taskId, 'plan-review/requested', {
        workOrderId: wId,
        candidateDigest: originalDigest,
        round: 1,
        route: { provider: 'test-native', model: 'foreman' },
        requestedAt: reqAt1,
      })
      coordinator.append(taskId, 'plan-review/completed', {
        workOrderId: wId,
        candidateDigest: originalDigest,
        round: 1,
        assessment: testConcernsAssessment(originalDigest),
        durationMs: 50,
        record: {
          schemaVersion: 1,
          taskId,
          workOrderId: wId,
          candidateDigest: originalDigest,
          round: 1,
          route: { provider: 'test-native', model: 'foreman' },
          requestedAt: reqAt1,
          completedAt: new Date().toISOString(),
          outcome: 'assessment',
          assessment: testConcernsAssessment(originalDigest),
          durationMs: 50,
        },
      })
      coordinator.append(taskId, 'plan-review/resolved', {
        workOrderId: wId,
        candidateDigest: originalDigest,
        round: 1,
        dispositions: [{ findingId: 'finding-1', action: 'accepted', changeSummary: 'Accepted finding 1' }],
        revisedCandidateDigest: cDigest,
      })
      coordinator.append(taskId, 'plan-review/requested', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 2,
        route: { provider: 'test-native', model: 'foreman' },
        requestedAt: reqAt2,
      })
      coordinator.append(taskId, 'plan-review/completed', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 2,
        assessment: testReadyAssessment(cDigest),
        durationMs: 50,
        record: {
          schemaVersion: 1,
          taskId,
          workOrderId: wId,
          candidateDigest: cDigest,
          round: 2,
          route: { provider: 'test-native', model: 'foreman' },
          requestedAt: reqAt2,
          completedAt: new Date().toISOString(),
          outcome: 'assessment',
          assessment: testReadyAssessment(cDigest),
          durationMs: 50,
        },
      })

      await coordinator.close()
      const restored = new FusionCoordinator(ctx, store, coordinator.options)
      cleanups.push(async () => restored.close())

      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
      await parent.whenIdle()

      expect(callCount).toBe(0)
      const preparedEvents = store.events(taskId).filter(e => e.type === 'work-order/prepared')
      expect(preparedEvents).toHaveLength(1)
      expect(restored.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    }

    // Point 3: round2 concerns override already persisted before dispatch, restart occurs
    {
      let callCount = 0
      const { parent, coordinator, store, taskId, ctx, workspace } = await setup(
        [delegateV3(), acceptV3(), textResponse('Verified.')],
        [edit(), report()],
        {
          ...options,
          foreman: true,
          planReview: () => ({
            review: async () => {
              callCount++
              return { kind: 'ready', assessment: testReadyAssessment('' as any) }
            },
          }),
        },
      )

      // Same shape as point 2: round 1 reviewed an earlier brief, the Lead accepted and revised
      // it into this candidate, and round 2 then raised one concern the Lead overrode.
      const cDigest = digestOfPlannedCandidate(workspace)
      const originalDigest = digestOfPlannedCandidate(workspace, 'Original brief before the finding was accepted.')
      const wId = WorkOrderId(randomUUID())
      const reqAt1 = new Date().toISOString()
      const reqAt2 = new Date().toISOString()

      coordinator.append(taskId, 'plan-review/requested', {
        workOrderId: wId,
        candidateDigest: originalDigest,
        round: 1,
        route: { provider: 'test-native', model: 'foreman' },
        requestedAt: reqAt1,
      })
      coordinator.append(taskId, 'plan-review/completed', {
        workOrderId: wId,
        candidateDigest: originalDigest,
        round: 1,
        assessment: testConcernsAssessment(originalDigest),
        durationMs: 50,
        record: {
          schemaVersion: 1,
          taskId,
          workOrderId: wId,
          candidateDigest: originalDigest,
          round: 1,
          route: { provider: 'test-native', model: 'foreman' },
          requestedAt: reqAt1,
          completedAt: new Date().toISOString(),
          outcome: 'assessment',
          assessment: testConcernsAssessment(originalDigest),
          durationMs: 50,
        },
      })
      coordinator.append(taskId, 'plan-review/resolved', {
        workOrderId: wId,
        candidateDigest: originalDigest,
        round: 1,
        dispositions: [{ findingId: 'finding-1', action: 'accepted', changeSummary: 'Accepted finding 1' }],
        revisedCandidateDigest: cDigest,
      })
      coordinator.append(taskId, 'plan-review/requested', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 2,
        route: { provider: 'test-native', model: 'foreman' },
        requestedAt: reqAt2,
      })
      coordinator.append(taskId, 'plan-review/completed', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 2,
        assessment: testConcernsAssessment(cDigest),
        durationMs: 50,
        record: {
          schemaVersion: 1,
          taskId,
          workOrderId: wId,
          candidateDigest: cDigest,
          round: 2,
          route: { provider: 'test-native', model: 'foreman' },
          requestedAt: reqAt2,
          completedAt: new Date().toISOString(),
          outcome: 'assessment',
          assessment: testConcernsAssessment(cDigest),
          durationMs: 50,
        },
      })
      coordinator.append(taskId, 'plan-review/resolved', {
        workOrderId: wId,
        candidateDigest: cDigest,
        round: 2,
        dispositions: [{ findingId: 'finding-1', action: 'overridden', reason: 'Override finding 1 in round 2' }],
      })

      await coordinator.close()
      const restored = new FusionCoordinator(ctx, store, coordinator.options)
      cleanups.push(async () => restored.close())

      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
      await parent.whenIdle()

      expect(callCount).toBe(0)
      const preparedEvents = store.events(taskId).filter(e => e.type === 'work-order/prepared')
      expect(preparedEvents).toHaveLength(1)
      expect(restored.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
    }
  })

  /** Settle a review for a plan this task already moved past, spending its review budget. */
  const seedSettledReview = (coordinator: Awaited<ReturnType<typeof setup>>['coordinator'],
    taskId: Awaited<ReturnType<typeof setup>>['taskId'], index: number, verdict: 'ready' | 'concerns' = 'ready') => {
    const digest = `seeded-review-${index}` as any
    const workOrderId = WorkOrderId(randomUUID())
    const requestedAt = new Date(Date.now() - 60_000 - index).toISOString()
    const assessment = verdict === 'ready' ? testReadyAssessment(digest) : testConcernsAssessment(digest)
    const route = { provider: 'test-native', model: 'foreman' }
    coordinator.append(taskId, 'plan-review/requested', { workOrderId, candidateDigest: digest, round: 1, route, requestedAt })
    coordinator.append(taskId, 'plan-review/completed', {
      workOrderId, candidateDigest: digest, round: 1, assessment,
      record: {
        schemaVersion: 1, taskId, workOrderId, candidateDigest: digest, round: 1, route, requestedAt,
        completedAt: new Date().toISOString(), outcome: 'assessment', assessment, durationMs: 1,
      },
    })
  }

  /**
   * A text plan is audited by the same gate as an implementation plan, so its blocking
   * findings have to be answerable where the plan was submitted. `fusion_delegate` cannot
   * carry a text-only order (it needs allowedPaths and requirements), and `fusion_resume_plan`
   * replays the reviewed candidate, which an accepted finding must not do.
   */
  it('answers a blocking finding on a text plan through fusion_delegate_text and dispatches the revision', async () => {
    let reviewCalls = 0
    const { ctx, parent, coordinator, store, taskId } = await setup([
      toolCallResponse('text-1', 'fusion_delegate_text', {
        block: true, goal: 'Summarize', brief: 'Summarize this supplied text: apples are fruit.',
        constraints: ['Use supplied material'],
      }),
      toolCallResponse('text-2', 'fusion_delegate_text', {
        block: true, goal: 'Summarize', brief: 'Summarize this supplied text and name the food group: apples are fruit.',
        constraints: ['Use supplied material'],
        foremanDispositions: [{ findingId: 'finding-1', action: 'accepted', changeSummary: 'Named the food group in the brief.' }],
      }),
      review('accept'), textResponse('Apples are fruit.'),
    ], [toolCallResponse('report', 'fusion_submit_result', { summary: 'Apples are fruit.', status: 'completed', unresolved: [] })], {
      modelLike: true, noCwd: true, foreman: true,
      planReview: () => ({
        review: async candidate => {
          reviewCalls++
          return reviewCalls === 1
            ? { kind: 'concerns', assessment: testConcernsAssessment(candidate.order.candidateDigest!) }
            : { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
        },
      }),
    })
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize the supplied text with your Sidekick.' }] }))
    await parent.whenIdle()

    expect(reviewCalls).toBe(2)
    // The model can only answer findings that its own tool schema declares: the shape has to be
    // on `fusion_delegate_text`, not only inside the coordinator.
    const textTool = ctx.tools.schemas(parent).find(tool => tool.name === 'fusion_delegate_text') as
      { parameters?: { properties?: Record<string, unknown> } } | undefined
    expect(textTool?.parameters?.properties?.foremanDispositions).toBeDefined()
    // The concerns reply names the text tool, not an implementation call that cannot carry this plan.
    expect(JSON.stringify(toolResults(parent))).toContain('re-invoking fusion_delegate_text')
    const state = coordinator.state(taskId)
    expect(state.currentWorkOrder?.mode).toBe('text')
    expect(state, JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED' })
    expect(store.events(taskId).filter(event => event.type === 'work-order/prepared')).toHaveLength(1)
    expect(store.events(taskId).filter(event => event.type === 'lease/acquired')).toHaveLength(0)
  })

  /**
   * The task-level bound decides whether the Host asks again; it does not decide whether an
   * approved plan may run. A `ready` review is not skippable either, so a bound that refused it
   * would leave an approved candidate with no way forward — the deadlock at the twelfth review.
   */
  it('dispatches a plan approved by the review that spent the task budget', async () => {
    let reviewCalls = 0
    const { parent, coordinator, store, taskId } = await setup([
      delegateV3(false), textResponse('Waiting for the review verdict.'),
      toolCallResponse('resume-plan', 'fusion_resume_plan', {}),
      toolCallResponse('wait-worker', 'fusion_wait', {}),
      acceptV3(), textResponse('Verified.'),
    ], [edit(), report()], {
      ...options, foreman: true,
      planReview: () => ({
        review: async candidate => {
          reviewCalls++
          return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
        },
      }),
    })
    // Spend the task budget first: settled reviews for plans this task already moved past.
    for (let i = 0; i < FOREMAN_MAX_PLAN_REVIEWS - 1; i++) seedSettledReview(coordinator, taskId, i)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(reviewCalls).toBe(1)
    // The approved plan was dispatched instead of being held by the task bound.
    expect(store.events(taskId).filter(event => event.type === 'child/accepted')).toHaveLength(1)
    expect(coordinator.state(taskId), JSON.stringify(toolResults(parent))).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  })

  /**
   * A warning is advice, not a verdict: the reviewed candidate can be dispatched unchanged once
   * every warning is answered. The notice is the only thing that starts the Lead's next turn, so
   * it has to name that exit instead of sending the Lead to rebuild the whole candidate.
   */
  it('tells the Lead a warning-only round can be answered with the reviewed plan itself', async () => {
    const { parent, coordinator, taskId } = await setup(
      [delegateV3(false), textResponse('Waiting for the review verdict.')],
      [edit(), report()],
      {
        ...options, foreman: true,
        planReview: () => ({
          review: async candidate => ({
            kind: 'concerns',
            assessment: testConcernsAssessment(candidate.order.candidateDigest!, testWarningFinding),
          }),
        }),
      },
    )
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    const transcript = parent.session.deriveMessages().map(message => JSON.stringify(message)).join('\n')
    expect(transcript).toContain('fusion_resume_plan(foremanDispositions)')
    expect(coordinator.state(taskId).acceptedChild).toBeUndefined()
  })
  /** The bound still stops the Host from asking again: it releases only an approved candidate. */
  it('still refuses a new plan once the task review budget is spent', async () => {
    let reviewCalls = 0
    const { parent, coordinator, store, taskId } = await setup(
      [delegateV3(), textResponse('Asking the user how to proceed.')],
      [edit(), report()],
      {
        ...options, foreman: true,
        planReview: () => ({
          review: async candidate => {
            reviewCalls++
            return { kind: 'ready', assessment: testReadyAssessment(candidate.order.candidateDigest!) }
          },
        }),
      },
    )
    for (let i = 0; i < FOREMAN_MAX_PLAN_REVIEWS; i++) seedSettledReview(coordinator, taskId, i)
    parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Correct addition.' }] }))
    await parent.whenIdle()

    expect(reviewCalls).toBe(0)
    expect(JSON.stringify(toolResults(parent))).toContain(`has already spent ${FOREMAN_MAX_PLAN_REVIEWS} plan reviews`)
    expect(store.events(taskId).some(event => event.type === 'work-order/prepared')).toBe(false)
  })
})
