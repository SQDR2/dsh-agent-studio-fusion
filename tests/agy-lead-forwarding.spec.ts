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
  } as unknown as GenerateOptions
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
    const options = { ...loopBuilt(LEAD.model), system: 'REVIEW_POLICY: answer with one JSON object' } as GenerateOptions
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
    // The note closes the loop: no reachable tool must be reported, not absorbed.
    expect(prefix).toMatch(/If no `fusion_\*` tool is reachable, say so/)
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
})
