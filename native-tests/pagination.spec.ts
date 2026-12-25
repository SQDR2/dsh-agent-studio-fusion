import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { expect, it } from 'vitest'
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import GoalService from '@deepseek-ai/dsh-goal'
import * as GoalDriver from '@deepseek-ai/dsh-goal-round-driver'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse } from '@fusion-host-test/mock-adapter'
import { TestSessionQuery } from '@fusion-host-test/session-query'
import { hostPlugin, mountWorkingDirectory } from './host-plugin.js'
import { mountNativeShell, shellTool, py } from './shell-fixture.js'
import { FusionCoordinator } from '../src/host/coordinator.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { completeProfile } from '../src/profile/resolve.js'
import { loadPromptBundle } from '../src/prompts.js'

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const broken = 'def logs(rows, page, level=None):\n    return [r for r in rows[page:page+1] if level is None or r == level]\n'
const correct = 'def logs(rows, page, level=None):\n    matches = [r for r in rows if level is None or r == level]\n    return matches[page:page+1]\n'
const tests = `import unittest
from logs import logs
from mobile import mobile
class Pagination(unittest.TestCase):
    def test_filter_before_paging(self):
        for query in [logs, mobile]:
            self.assertEqual(query(['info', 'warning'], 0, 'warning'), ['warning'])
            self.assertEqual(query(['info', 'warning'], 1, 'warning'), [])
    def test_legacy(self):
        for query in [logs, mobile]:
            self.assertEqual(query(['info', 'warning'], 1), ['warning'])
`

it.each(['ask', 'silent', 'correct', 'drift'])('reviews the first filter before propagation: %s', async mode => {
  const root = mkdtempSync(join(tmpdir(), 'fusion-pagination-')), workspace = join(root, 'project')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'test_logs.py'), tests)
  const ctx = new Context(), store = new SqliteFusionStore(join(root, 'state.sqlite'))
  let coordinator: FusionCoordinator | undefined
  try {
    await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'native' } })
    await ctx.plugin(LocalFileSystem, { cwd: workspace })
    await mountWorkingDirectory(ctx, workspace)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(hostPlugin(JsonlSessionPersistence), { root: join(root, 'sessions') })
    await ctx.plugin(GoalService); await ctx.plugin(GoalDriver)
    await ctx.plugin(AgentLoop, { agents: [] }); await ctx.plugin(TestSessionQuery)
    await ctx.plugin(SubagentRuntime); await ctx.plugin(Spawn, { providerName: 'spawn' })
    await mountNativeShell(ctx, { dshHome: join(root, 'home'), timeoutMs: 5000 })
    await ctx.plugin(ToolFs, {})
    const reviewed = new Set<number>(), beforePropagation: boolean[] = []
    class Lead extends MockAdapter {
      override async *stream(req: GenerateOptions) {
        const part = req.messages.at(-1)?.content.find(p => p.type === 'text' && p.text.includes('"delivery":"checkpoint"'))
        if (part?.type === 'text') {
          const { seq, packet } = JSON.parse(part.text)
          if (!reviewed.has(seq)) {
            this.requests.push(req); reviewed.add(seq)
            beforePropagation.push(!existsSync(join(workspace, 'mobile.py')))
            if (mode === 'drift' && reviewed.size === 1) {
              // Concurrent editor modifies the reviewed file while the Lead is deciding.
              writeFileSync(join(workspace, 'logs.py'), '# external change\n' + broken)
            }
            const wrong = packet.evidence.patch.includes('+    return [r for r in rows[page:page+1]')
            yield* toolCallResponse(`direction-${seq}`, 'fusion_checkpoint_review', { seq, snapshotId: packet.snapshotId,
              evidenceId: packet.evidence.id, verdict: wrong ? 'redirect' : 'continue',
              reason: wrong ? 'Filter before slicing the page.' : 'The result is paginated after filtering.' })
            return
          }
        }
        yield* super.stream(req)
      }
    }
    const lead = new Lead([
      toolCallResponse('delegate', 'fusion_delegate', { goal: 'Implement cross-page filtering', brief: 'Implement logs.py and mobile.py without breaking old calls.',
        firstSlice: 'Check filter and page ordering before adding mobile.py', constraints: [], requirements: ['cross-page filtering'],
        allowedPaths: ['logs.py', 'mobile.py'], checks: [{ id: 'pagination', description: 'Cross-page and legacy behavior', kind: 'test', parser: 'unittest',
          command: py('python3 -B -m unittest -v test_logs'), definitionPaths: ['test_logs.py'] }] }),
      ...(mode === 'ask' ? [toolCallResponse('answer', 'fusion_answer', { seq: 1, text: 'Keep the existing optional argument.' }), toolCallResponse('resume', 'fusion_wait', {})] : []),
      ...(mode === 'drift' ? [toolCallResponse('refresh', 'fusion_wait', {})] : []),
      toolCallResponse('collect', 'fusion_wait', {}),
      ...(mode !== 'correct' ? [toolCallResponse('collect-fix', 'fusion_wait', {})] : []),
      toolCallResponse('accept', 'fusion_review_result', { decision: 'accept', reason: 'Both pagination checks passed.',
        requirements: [{ index: 1, met: true, evidence: 'test_logs.py verifies both interfaces and original call form.' }] }), textResponse('Done.'),
    ], undefined, 16000)
    const worker = new MockAdapter([
      ...(mode === 'ask' ? [toolCallResponse('ask', 'fusion_ask_lead', { kind: 'blocked', text: 'Should level remain optional?' })] : []),
      toolCallResponse('first', 'write', { file_path: 'logs.py', content: mode === 'correct' ? correct : broken }),
      ...(mode !== 'correct' ? [toolCallResponse('fix', 'edit', { file_path: 'logs.py', old_string: broken, new_string: correct })] : []),
      toolCallResponse('extend', 'write', { file_path: 'mobile.py', content: 'from logs import logs as mobile\n' }),
      toolCallResponse('report', 'fusion_submit_result', { status: 'completed', summary: 'Implemented filtering before pagination.', unresolved: [] }),
    ], undefined, 16000)
    ctx.llm.registerAdapter(['lead-test'], lead); ctx.llm.registerAdapter(['worker-test'], worker)
    const route = { provider: 'lead-test', model: 'lead' }
    const parent = (await ctx.agents.create({ sessionId: SessionId('lead'), meta: { cwd: workspace }, agentOptions: route })).agent
    installModelSelection(parent.ctx, { current: route, assembled: undefined })
    const prompts = loadPromptBundle()
    const profile = completeProfile({ id: 'fusion-auto', version: 'pagination', enabled: true, interactionMode: 'model-like', workflowPolicy: 'enforced-v3',
      lead: route, worker: { provider: 'worker-test', model: 'worker' }, dataPolicyId: 'fixture-only' }, prompts)
    coordinator = new FusionCoordinator(ctx, store, { profile: { profile, prompts }, leaseRoot: join(root, 'leases'),
      workerTools: [shellTool, 'write', 'edit', 'read'], authorizeRequest: () => {}, reserveRequest: () => {} })
    await coordinator.select(parent)
    ctx.on('session/event', (session, event) => {
      if (session === parent.session && String(event.type) === 'plugin:dsh-agent-studio-fusion/plan') {
        queueMicrotask(() => coordinator!.implementationReviews.decide({ ...event.data, decision: 'approve' }))
      }
    })
    const taskId = coordinator.bindings.read(parent.id)!.binding.taskId
    parent.followup(user('Implement cross-page filtering for logs and mobile.'))
    await parent.whenIdle()
    const history = coordinator.collaboration.history(taskId)
    const decisions = history.flatMap(e => e.kind === 'reviewed' ? [e.verdict] : [])
    expect(decisions).toEqual(mode === 'correct' ? ['continue'] : ['redirect', 'continue'])
    expect(beforePropagation).toEqual(Array(decisions.length + Number(mode === 'drift')).fill(true))
    if (mode === 'drift') {
      expect(history.map(e => e.kind)).toEqual(['checkpoint.due', 'checkpoint.stale', 'checkpoint.due', 'reviewed', 'checkpoint.due', 'reviewed'])
      const refreshed = history[2]!
      expect(refreshed.kind === 'checkpoint.due' && refreshed.packet.evidence?.patch).toContain('+# external change')
    }
    expect(history.filter(e => e.kind === 'answer')).toHaveLength(mode === 'ask' ? 1 : 0)
    if (mode !== 'correct') expect(worker.requests.some(r => JSON.stringify(r.messages).includes('Filter before slicing the page.'))).toBe(true)
    expect(readFileSync(join(workspace, 'logs.py'), 'utf8')).toBe(mode === 'drift' ? '# external change\n' + correct : correct)
    expect(coordinator.state(taskId)).toMatchObject({ phase: 'COMPLETED', verification: 'verified' })
  } finally {
    await coordinator?.close(); await ctx.fiber.dispose(); store.close(); rmSync(root, { recursive: true, force: true })
  }
})
