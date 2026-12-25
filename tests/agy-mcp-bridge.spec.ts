import { afterEach, describe, expect, it } from 'vitest'
import { startMcpBridge } from '../src/host/agy/mcp-bridge.js'
import type { McpBridge, ToolsServiceLike } from '../src/host/agy/mcp-bridge.js'

const bridges: McpBridge[] = []
afterEach(async () => { for (const bridge of bridges.splice(0)) await bridge.close() })

function setup() {
  const agent = { id: 'lead-session' }
  const contexts: unknown[] = []
  const calls: unknown[] = []
  const tools = {
    schemas: () => [{ name: 'fusion_review_result', description: 'review', parameters: { type: 'object' } }],
    execute: async (call: unknown) => {
      calls.push(call)
      return { isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] }
    },
  } as unknown as ToolsServiceLike
  const invoke = async (): Promise<unknown> => {
    const bridge = await startMcpBridge({ bridgeScript: '/unused', tools: () => tools,
      allowlist: () => '', resolveAgent: id => id === 'lead-session' ? agent : undefined,
      withToolCallContext: async (context, run) => { contexts.push(context); return run() } })
    bridges.push(bridge)
    return { bridge, agent, contexts, calls }
  }
  return invoke
}

describe('authenticated Antigravity MCP tool-call context', () => {
  it('wraps a valid bearer-authenticated native dispatch with its Host call identity', async () => {
    const { bridge, contexts, calls } = await setup()() as { bridge: McpBridge; contexts: unknown[]; calls: unknown[] }
    const response = await fetch(`${bridge.url}/call`, { method: 'POST', headers: {
      authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json', 'x-dsh-session': 'lead-session',
    }, body: JSON.stringify({ dshName: 'fusion_review_result', arguments: { decision: 'accept' } }) })
    expect(response.status).toBe(200)
    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toMatchObject({ agent: { id: 'lead-session' }, callId: expect.stringMatching(/^agy-mcp-[a-f0-9]{24}-1$/), name: 'fusion_review_result', arguments: { decision: 'accept' } })
    expect(calls).toHaveLength(1)
  })

  it('does not establish review proof context for an unauthenticated call', async () => {
    const { bridge, contexts, calls } = await setup()() as { bridge: McpBridge; contexts: unknown[]; calls: unknown[] }
    const response = await fetch(`${bridge.url}/call`, { method: 'POST', headers: {
      authorization: 'Bearer invalid', 'content-type': 'application/json', 'x-dsh-session': 'lead-session',
    }, body: JSON.stringify({ dshName: 'fusion_review_result', arguments: { decision: 'accept' } }) })
    expect(response.status).toBe(401)
    expect(contexts).toEqual([])
    expect(calls).toEqual([])
  })
})

it('keeps concurrent consultation IDs distinct across bridge restarts', async () => {
  const ids = new Set<string>()
  for (let i = 0; i < 2; i++) {
    const { bridge, contexts } = await setup()() as { bridge: McpBridge; contexts: { callId: string }[] }
    await Promise.all(['proposal', 'blocked'].map(kind => fetch(`${bridge.url}/call`, { method: 'POST', headers: {
      authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json', 'x-dsh-session': 'lead-session',
    }, body: JSON.stringify({ dshName: 'fusion_ask_lead', arguments: { kind } }) }).then(r => r.json())))
    for (const ctx of contexts) ids.add(ctx.callId)
  }
  expect(ids.size).toBe(4)
})
