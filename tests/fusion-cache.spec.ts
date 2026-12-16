import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FusionCache } from '../src/client/FusionCache.js'
import { pinLanguage } from './client-locale.js'

const roots: ReactTestRenderer[] = []
afterEach(async () => {
  await act(async () => { roots.splice(0).forEach(root => root.unmount()) })
  vi.unstubAllGlobals()
})

const row = (over: Record<string, unknown> = {}) => ({
  provider: 'pi-openai-codex', model: 'gpt-6-astra', role: 'lead' as const, shared: false,
  mode: 'off' as const, intervalSeconds: 480, modeSource: 'role' as const, intervalSource: 'route' as const, resetMode: 'off' as const,
  setting: {} as { mode?: 'auto' | 'on' | 'off'; intervalSeconds?: number },
  defaults: { mode: 'auto' as const, intervalSeconds: 480, source: 'route' },
  totals: null, learnedIntervalSeconds: null, suggestion: null, recent: [], ...over,
})

async function render(models: ReturnType<typeof row>[]) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ checked: '2026-12-01', models }) })))
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionCache, { refresh: 0 })) })
  roots.push(root)
  return { root, text: JSON.stringify(root.toJSON()) }
}

describe('Fusion cache page', () => {
  it('stays collapsed and states the default, the billing risk and how shared settings resolve', async () => {
    pinLanguage('en-US')
    const { root, text } = await render([row()])
    expect(root.root.findByProps({ className: 'fusion-cache' }).props.open).toBeUndefined()
    expect(text).toContain('off by default while the Lead and Sidekick work in roles')
    expect(text).toContain('may be billed, and does not guarantee a hit')
    expect(text).toContain('Settings are shared per provider and model')
    expect(text).toContain('shows the first combo that has it as its Lead')
    expect(text).not.toContain('undefined')
  })

  it('labels a route several combos share once, by the first combo that runs it', async () => {
    pinLanguage('en-US')
    const { text } = await render([row({ shared: true })])
    expect(text).toContain('shared across combos, settings are per model')
  })

  it('hides the interval and the suggestion while keepalive is off, and keeps them when it runs', async () => {
    pinLanguage('en-US')
    const { root, text } = await render([row(), row({ model: 'glm-5.3-flash', role: 'worker', mode: 'on', modeSource: 'user',
      resetMode: 'off', setting: { mode: 'on' }, suggestion: 900 })])
    const cards = root.root.findAllByProps({ className: 'fusion-cache-model' })
    expect(cards).toHaveLength(2)
    expect(cards[0]!.findAllByType('input')).toHaveLength(0)
    expect(cards[1]!.findAllByType('input')).toHaveLength(1)
    expect(text).toContain('you can lengthen the interval to 15 min')
    expect(text).toContain('Reset returns to Off')
  })

  it('shows the reset fallback under a user override and separates waits from pings', async () => {
    pinLanguage('en-US')
    const { text } = await render([row({ mode: 'on', modeSource: 'user', resetMode: 'off', setting: { mode: 'on', intervalSeconds: 600 },
      totals: { waits: 4, waitHits: 3, pings: 0, pingHits: 0, pingTokens: 0, keptWarmTokens: 12_000, resentTokens: 4_000 } })])
    expect(text).toContain('Reset returns to Off')
    expect(text).toContain('3/4 found the prefix cached')
    expect(text).toContain('0 sent')
    expect(text).not.toContain('saved')
  })
})