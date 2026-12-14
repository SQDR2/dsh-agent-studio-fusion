import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { SnapshotId, TaskId, WorkOrderId, type ReviewTicket } from '../src/contracts.js'
import { created } from './helpers.js'
import { digestOf, sha256Hex } from '../src/digest.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { captureNativeReviewRequest, nativeReviewProof, withTrustedBridgeToolCall } from '../src/host/native-review.js'

const TASK = TaskId('review-task')
const SESSION = 'session-lead-review'
const stores: SqliteFusionStore[] = []
const roots: string[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'fusion-native-review-'))
  roots.push(root)
  const store = new SqliteFusionStore(join(root, 'state.sqlite'))
  stores.push(store)
  store.create(created(TASK))
  const agent = {
    id: SESSION,
    session: { snapshotEvents: () => [] },
  } as unknown as Agent
  const ticket: ReviewTicket = {
    id: 'ticket-current', requestId: 'request-current', generation: 2,
    subject: { taskId: TASK, workOrderId: WorkOrderId('work'), revision: 1,
      reportId: 'report-current', reportDigest: sha256Hex('report-current'), snapshot: SnapshotId('snapshot-current') },
    validationDigest: sha256Hex('validation-current'), workOrderDigest: sha256Hex('work-order-current'),
  }
  captureNativeReviewRequest(store, agent, 7, 12, ticket)
  const args = { decision: 'accept', reason: 'Checked the frozen report and passing checks.' }
  const exec = { agent, signal: new AbortController().signal, callId: 'native-bridge-call', name: 'fusion_review_result', arguments: args } as unknown as ToolExecution
  return { store, agent, ticket, args, exec }
}

function bridgeContext(input: { agent: Agent; ticket: ReviewTicket; args: unknown; callId?: string; ticketDigest?: string }) {
  const name = 'fusion_review_result'
  return {
    agent: input.agent, callId: input.callId ?? 'native-bridge-call', turn: 7, step: 12, name,
    argumentsDigest: digestOf({ name, arguments: input.args }),
    ticketDigest: input.ticketDigest ?? digestOf(input.ticket), consumed: false,
  }
}

describe('native review proof through authenticated MCP bridge', () => {
  it('accepts a bridge dispatch only against the ticket captured for that Lead request', async () => {
    const f = fixture()
    const proof = bridgeContext(f)
    const result = await withTrustedBridgeToolCall(proof, async () => nativeReviewProof(f.store, TASK, f.exec))
    expect(result).toMatchObject({ ticket: f.ticket, finishReason: 'tool_calls' })
    expect(JSON.parse(Buffer.from(f.store.readArtifact(TASK, result.terminalEvidenceRef)).toString('utf8'))).toMatchObject({
      source: 'authenticated-mcp-bridge', sessionId: SESSION, nativeCallId: 'native-bridge-call',
      turn: 7, step: 12, ticket: f.ticket,
    })
  })

  it.each([
    ['call identity', (f: ReturnType<typeof fixture>) => bridgeContext({ ...f, callId: 'forged-call' })],
    ['ticket binding', (f: ReturnType<typeof fixture>) => bridgeContext({ ...f, ticketDigest: sha256Hex('stale-ticket') })],
  ])('rejects a bridge proof with mismatched %s', async (_label, make) => {
    const f = fixture()
    await expect(withTrustedBridgeToolCall(make(f), async () => nativeReviewProof(f.store, TASK, f.exec)))
      .rejects.toThrow(/does not match|No captured review ticket/)
  })

  it('rejects a bridge review when no authenticated bridge context exists', () => {
    const f = fixture()
    expect(() => nativeReviewProof(f.store, TASK, f.exec)).toThrow('Review has no complete native assistant message')
  })
})
