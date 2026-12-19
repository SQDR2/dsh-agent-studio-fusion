import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  FUSION_LEAD_ROUTE_NOTE,
  isFusionLeadPrompt,
  systemInstructionPrefix,
  systemPromptOf,
} from '../src/host/agy/adapter.js'

/**
 * The Antigravity route runs agy's own agent loop, so it drops the caller's
 * system prompt unless the request is a review. A Fusion Lead request needs it
 * forwarded: the pairing contract ("settle the plan, the Sidekick changes
 * things") only exists in that text, and without it the expensive Lead behaves
 * as an ordinary coding agent and does the Sidekick's work itself — which is
 * what session-9316a1c3 recorded: 58 tool steps by the Lead, zero dispatches.
 *
 * The prompts are read from disk, so an edit that rewrites the Lead prompts would
 * silently disable the detection. These cases read the real files and fail first.
 */
const read = (name: string) => readFileSync(new URL(`../prompts/${name}`, import.meta.url), 'utf8')

const LEAD = { model: read('model-lead.md'), plain: read('lead.md') }
const WORKER = { model: read('model-worker.md'), plain: read('worker.md') }

/** A loop-built request: no `options.system`, the prompt is a leading system message. */
function loopBuilt(system: string): GenerateOptions {
  return {
    provider: 'antigravity',
    model: 'gemini-4-neon',
    messages: [
      { role: 'system', content: [{ type: 'text', text: system }] },
      { role: 'user', content: [{ type: 'text', text: '修一下弹窗的伸缩方向' }] },
    ],
  } as unknown as unknown as GenerateOptions
}

describe('Fusion Lead detection on the Antigravity route', () => {
  it('recognizes both Lead prompt variants', () => {
    for (const [variant, text] of Object.entries(LEAD)) {
      expect(isFusionLeadPrompt(text), variant).toBe(true)
    }
  })

  it('never mistakes a Worker prompt for a Lead one', () => {
    for (const [variant, text] of Object.entries(WORKER)) {
      expect(isFusionLeadPrompt(text), variant).toBe(false)
    }
  })

  it('reads the prompt the agent loop carries as a leading system message', () => {
    // The loop leaves `options.system` undefined; this is the shape of a real
    // Fusion Lead request.
    const options = loopBuilt(LEAD.model)
    expect(options.system).toBeUndefined()
    expect(systemPromptOf(options)).toBe(LEAD.model.trim())
    expect(isFusionLeadPrompt(systemPromptOf(options))).toBe(true)
  })

  it('prefers an explicitly supplied system prompt', () => {
    const options = { ...loopBuilt(LEAD.model), system: 'REVIEW_POLICY: answer with one JSON object' } as unknown as GenerateOptions
    expect(systemPromptOf(options)).toBe('REVIEW_POLICY: answer with one JSON object')
  })
})

describe('system instructions forwarded to agy', () => {
  it('carries the Lead contract and the route note that hands workspace work to the Sidekick', () => {
    const prefix = systemInstructionPrefix(LEAD.model)
    expect(prefix.startsWith('System instructions:\n')).toBe(true)
    expect(prefix).toContain(LEAD.model.trim())
    expect(prefix).toContain(FUSION_LEAD_ROUTE_NOTE)
    // The two facts the Lead could not otherwise know on this route.
    expect(prefix).toContain('fusion_delegate')
    expect(prefix).toMatch(/write lease/)
    // The note closes the loop: an unavailable tool must be reported, not absorbed.
    expect(prefix).toMatch(/If unavailable, keep the agreed scope, explain that handoff is blocked/)
  })

  it('adds no route note to a non-Lead prompt', () => {
    const prefix = systemInstructionPrefix(WORKER.model)
    expect(prefix).toContain(WORKER.model.trim())
    expect(prefix).not.toContain(FUSION_LEAD_ROUTE_NOTE)
    expect(prefix).not.toContain('Route note:')
  })

  it('forwards nothing when the request carries no system prompt', () => {
    expect(systemInstructionPrefix('')).toBe('')
    expect(systemInstructionPrefix('   \n  ')).toBe('')
  })

  it('tells the Lead to discover the live tool and wait for a Host repair', () => {
    const note = FUSION_LEAD_ROUTE_NOTE
    expect(note).toContain('Discover the registered Fusion tool by its exact name or description')
    expect(note).toContain('wait for the Host repair instruction')
    expect(note).not.toContain('try the registered tool once')
    // The discovery rule follows the dispatch sentence it qualifies.
    const dispatch = note.indexOf('dispatch it with `fusion_delegate`')
    expect(dispatch).toBeGreaterThanOrEqual(0)
    expect(note.indexOf('Use the live tool catalog for this run.')).toBeGreaterThan(dispatch)
  })

  it('carries no instruction that contradicts the route note', () => {
    const prefix = systemInstructionPrefix(LEAD.model)
    expect(FUSION_LEAD_ROUTE_NOTE).toContain('Do not ask the user to manage MCP, run commands or switch models.')
    expect(prefix).toContain('Do not silently switch models or retry indefinitely.')
    expect(prefix).not.toContain('If no `fusion_*` tool is reachable')
  })
})

describe('live bridge preflight hint', () => {
  it('names the live server for a Fusion Lead request', () => {
    const prefix = systemInstructionPrefix(LEAD.model, 'dsh-tools-51234')
    expect(prefix).toContain('Host advertises fusion_delegate on dsh-tools-51234. Verify it in the live catalog before dispatch.')
  })

  it('warns when the Host cannot confirm the handoff tool', () => {
    const prefix = systemInstructionPrefix(LEAD.model, null)
    expect(prefix).toContain('Host cannot confirm the handoff tool. Check live availability before lengthy investigation. Do not claim successful dispatch without a receipt.')
  })

  it('omits the hint for non-Lead prompts and when no preflight was supplied', () => {
    const worker = systemInstructionPrefix(WORKER.model, 'dsh-tools-51234')
    expect(worker).not.toContain('Host advertises fusion_delegate')
    expect(systemInstructionPrefix(LEAD.model)).not.toContain('Host advertises fusion_delegate')
    expect(systemInstructionPrefix(LEAD.model)).not.toContain('Host cannot confirm the handoff tool')
  })
})
