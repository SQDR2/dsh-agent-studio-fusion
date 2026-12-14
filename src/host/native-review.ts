import { AsyncLocalStorage } from 'node:async_hooks'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ReviewTicket, TaskId } from '../contracts.js'
import { digestOf } from '../digest.js'
import { captureTicket } from '../review/ticket.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { rootCallIdOf } from './tool-seam.js'

export interface TrustedBridgeToolCall {
  readonly agent: Agent
  readonly callId: string
  readonly turn: number
  readonly step: number
  readonly name: string
  readonly argumentsDigest: string
  readonly ticketDigest: string
  consumed: boolean
}

const trustedBridgeToolCall = new AsyncLocalStorage<TrustedBridgeToolCall>()

/** Set only by the authenticated Host MCP bridge around one native dispatch. */
export function withTrustedBridgeToolCall<T>(proof: TrustedBridgeToolCall, run: () => Promise<T>): Promise<T> {
  return trustedBridgeToolCall.run(proof, run)
}

/** Capture before the Lead request starts; later tool callbacks cannot bind to a newer report. */
export function captureNativeReviewRequest(store: SqliteFusionStore, agent: Agent, turn: number, step: number, ticket: ReviewTicket): void {
  const id = `review-request:${agent.id}:${turn}:${step}`
  const prior = store.readDocument(id)
  const next = { schemaVersion: 1, sessionId: agent.id, turn, step, ticket: captureTicket(ticket) }
  if (prior) {
    if (digestOf(prior.value) !== digestOf(next)) throw new Error('Native review request was already bound to another ticket')
    return
  }
  store.writeDocument(id, 0, next)
}

export function nativeReviewProof(store: SqliteFusionStore, taskId: TaskId, exec: ToolExecution): {
  ticket: Readonly<ReviewTicket>; terminalEvidenceRef: string; finishReason: 'tool_calls' | 'stop'
} {
  const agent = exec.agent
  if (!agent || exec.signal.aborted) throw new Error('Review requires a live, uncancelled Lead tool execution')
  const bridgeCall = trustedBridgeToolCall.getStore()
  if (bridgeCall) {
    if (bridgeCall.consumed || bridgeCall.agent !== agent || bridgeCall.callId !== exec.callId || bridgeCall.name !== exec.name
      || bridgeCall.argumentsDigest !== digestOf({ name: exec.name, arguments: exec.arguments })
      || exec.name !== 'fusion_review_result') {
      throw new Error('Authenticated bridge review does not match this native call')
    }
    const captured = store.readDocument(`review-request:${agent.id}:${bridgeCall.turn}:${bridgeCall.step}`)
    const row = captured?.value as { schemaVersion?: unknown; sessionId?: unknown; turn?: unknown; step?: unknown; ticket?: ReviewTicket } | undefined
    if (row?.schemaVersion !== 1 || row.sessionId !== agent.id || row.turn !== bridgeCall.turn || row.step !== bridgeCall.step
      || row.ticket?.subject.taskId !== taskId || digestOf(row.ticket) !== bridgeCall.ticketDigest) {
      throw new Error('No captured review ticket for this authenticated bridge call')
    }
    bridgeCall.consumed = true
    const ticket = captureTicket(row.ticket)
    const evidence = store.putArtifact(taskId, Buffer.from(JSON.stringify({
      schemaVersion: 1, source: 'authenticated-mcp-bridge', sessionId: agent.id, eventSeq: null,
      nativeCallId: bridgeCall.callId, nativeTool: bridgeCall.name, argumentsDigest: bridgeCall.argumentsDigest,
      turn: bridgeCall.turn, step: bridgeCall.step, ticket,
    })), 'application/vnd.dsh-fusion.native-review+json')
    return { ticket, terminalEvidenceRef: evidence.id, finishReason: 'tool_calls' }
  }
  const events = agent.session.snapshotEvents()
  const message = events.findLast(event => event.type === 'assistant/message'
    && event.data.message.content.some(block => block.type === 'tool-call' && block.id === rootCallIdOf(exec)))
  if (!message || message.type !== 'assistant/message' || message.data.interrupted) throw new Error('Review has no complete native assistant message')
  const terminals = message.data.stream.filter(record => record.type === 'chunk' && record.chunk.type === 'finish')
  const terminal = terminals.at(-1)
  if (terminals.length !== 1 || terminal?.type !== 'chunk' || terminal.chunk.type !== 'finish'
    || !['stop', 'tool-calls'].includes(terminal.chunk.reason.kind)) throw new Error('Review assistant stream did not terminate successfully')
  const sourceCall = message.data.message.content.find(block => block.type === 'tool-call' && block.id === rootCallIdOf(exec))
  if (!sourceCall || sourceCall.type !== 'tool-call') throw new Error('Native review tool call missing')
  if (!exec.parent && (sourceCall.name !== exec.name || digestOf(JSON.parse(sourceCall.arguments)) !== digestOf(exec.arguments))) {
    throw new Error('Review arguments differ from the native model call')
  }
  if (exec.parent && sourceCall.name !== 'run_code') throw new Error('Unsupported nested review transport')
  const captured = store.readDocument(`review-request:${agent.id}:${message.data.turn}:${message.data.step}`)
  const row = captured?.value as { schemaVersion?: unknown; sessionId?: unknown; turn?: unknown; step?: unknown; ticket?: ReviewTicket } | undefined
  if (row?.schemaVersion !== 1 || row.sessionId !== agent.id || row.turn !== message.data.turn
    || row.step !== message.data.step || row.ticket?.subject.taskId !== taskId) throw new Error('No captured review ticket for this native request')
  const ticket = captureTicket(row.ticket)
  const evidence = store.putArtifact(taskId, Buffer.from(JSON.stringify({
    schemaVersion: 1, sessionId: agent.id, eventSeq: message.seq, nativeRootCallId: rootCallIdOf(exec),
    nativeCallId: exec.callId, arguments: exec.arguments, assistantCall: sourceCall,
    terminal, ticket,
  })), 'application/vnd.dsh-fusion.native-review+json')
  return { ticket, terminalEvidenceRef: evidence.id,
    finishReason: terminal.chunk.reason.kind === 'tool-calls' ? 'tool_calls' : 'stop' }
}
