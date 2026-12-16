import { afterEach, describe, expect, it } from 'vitest'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { cacheDefaults } from '../src/host/cache-defaults.js'
import { CachePolicy, cacheHit, cacheView } from '../src/host/cache-policy.js'

const stores: SqliteFusionStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
const policy = () => { const store = new SqliteFusionStore(':memory:'); stores.push(store); return new CachePolicy(store) }
const ping = (hit: boolean, gapSeconds = 285) => ({ gapSeconds, ping: true, hit, cacheRead: hit ? 40_000 : 0, input: hit ? 20 : 40_000 })

describe('documented cache defaults', () => {
  it('matches the model id, not the route name, and knows our own routes billing', () => {
    expect(cacheDefaults('any-route', 'gpt-6-astra')).toMatchObject({ keepalive: 'auto', intervalSeconds: 285, source: 'family', family: { id: 'openai' } })
    expect(cacheDefaults('bedrock-eu', 'claude-opus-5-5')).toMatchObject({ keepalive: 'auto', intervalSeconds: 270, family: { id: 'anthropic' } })
    expect(cacheDefaults('ds', 'deepseek-v4-pro')).toMatchObject({ keepalive: 'off', family: { id: 'deepseek' } })
    expect(cacheDefaults('pi-zai-coding-cn', 'glm-5.3')).toMatchObject({ keepalive: 'off', source: 'route', family: { id: 'zhipu' } })
    expect(cacheDefaults('pi-openai-codex', 'gpt-6-astra')).toMatchObject({ keepalive: 'auto', source: 'route', intervalSeconds: 480 })
    expect(cacheDefaults('pi-anthropic', 'claude-opus-5-5')).toMatchObject({ source: 'route', intervalSeconds: 270 })
    expect(cacheDefaults('my-gateway', 'house-model')).toEqual({ keepalive: 'auto', intervalSeconds: 285, source: 'generic' })
  })
})

describe('per-model cache policy', () => {
  it('resolves user > older pair choice > role > documented default, per field', () => {
    const cache = policy()
    expect(cache.resolve('r', 'gpt-6-astra', 'lead')).toMatchObject({ mode: 'auto', intervalSeconds: 285, modeSource: 'family', intervalSource: 'family' })
    expect(cache.resolve('r', 'gpt-6-astra', 'worker')).toMatchObject({ mode: 'off', modeSource: 'role' })
    expect(cache.resolve('r', 'gpt-6-astra', 'lead', false)).toMatchObject({ mode: 'off', modeSource: 'pair' })
    cache.save('r', 'gpt-6-astra', { mode: 'on', intervalSeconds: 600 })
    expect(cache.resolve('r', 'gpt-6-astra', 'worker', false)).toMatchObject({ mode: 'on', intervalSeconds: 600, modeSource: 'user', intervalSource: 'user' })
    cache.save('r', 'gpt-6-astra', null)
    expect(cache.resolve('r', 'gpt-6-astra', 'lead')).toMatchObject({ mode: 'auto', intervalSeconds: 285 })
    expect(() => cache.save('r', 'm', { mode: 'sometimes' as never })).toThrow()
    expect(() => cache.save('r', 'm', { intervalSeconds: 10 })).toThrow()
  })

  it('counts waits and pings, and only records requests that followed a wait', () => {
    const cache = policy()
    cache.observe('r', 'glm-5.3', { gapSeconds: 5, ping: false, hit: true, cacheRead: 9_000, input: 100 }, 285)
    expect(cache.stats('r', 'glm-5.3')).toBeUndefined()
    cache.observe('r', 'glm-5.3', { gapSeconds: 700, ping: false, hit: false, cacheRead: 3_000, input: 17_000 }, 285)
    cache.observe('r', 'glm-5.3', { gapSeconds: 290, ping: false, hit: true, cacheRead: 30_000, input: 900 }, 285)
    cache.observe('r', 'glm-5.3', ping(true), 285)
    expect(cache.stats('r', 'glm-5.3')!.totals).toEqual({ waits: 2, waitHits: 1, pings: 1, pingHits: 1, pingTokens: 40_020, pingOutputTokens: 0, keptWarmTokens: 30_000, resentTokens: 17_000 })
    // A route that ignores the output cap shows up in the ping output total.
    cache.observe('r', 'glm-5.3', { ...ping(true), output: 463 }, 285)
    expect(cache.stats('r', 'glm-5.3')!.totals.pingOutputTokens).toBe(463)
    expect(cacheHit(3_968, 17_156)).toBe(false)
    expect(cacheHit(28_800, 4_192)).toBe(true)
  })

  it('shortens an interval whose pings keep missing, and never lengthens it by itself', () => {
    const cache = policy()
    for (const hit of [true, false, false, false]) cache.observe('r', 'grok-4.6', ping(hit), 285)
    expect(cache.stats('r', 'grok-4.6')!.learnedIntervalSeconds).toBe(214)
    expect(cache.resolve('r', 'grok-4.6', 'lead')).toMatchObject({ intervalSeconds: 214, intervalSource: 'learned' })
    for (let i = 0; i < 5; i++) cache.observe('r', 'grok-4.6', { gapSeconds: 900, ping: false, hit: true, cacheRead: 50_000, input: 500 }, 214)
    expect(cache.resolve('r', 'grok-4.6', 'lead').intervalSeconds).toBe(214)
    expect(cache.suggestion('r', 'grok-4.6', 214)).toBe(900)
    cache.save('r', 'grok-4.6', { intervalSeconds: 900 })
    expect(cache.resolve('r', 'grok-4.6', 'lead')).toMatchObject({ intervalSeconds: 900, intervalSource: 'user' })
  })

  it('ignores scattered misses: providers drop single prefixes at random', () => {
    const cache = policy()
    for (const hit of [true, false, true, true, false, true, true]) cache.observe('r', 'gpt-6-astra', ping(hit), 285)
    expect(cache.stats('r', 'gpt-6-astra')!.learnedIntervalSeconds).toBeUndefined()
    expect(cache.resolve('r', 'gpt-6-astra', 'lead').intervalSeconds).toBe(285)
  })

  it('drops an interval learned by the earlier, noise-prone rule', () => {
    const cache = policy()
    cache.observe('r', 'gpt-6-astra', ping(true), 285)
    const id = 'cache-stats:r\u0001gpt-6-astra', doc = cache.store.readDocument(id)!
    cache.store.writeDocument(id, doc.revision, { ...(doc.value as object), learnedIntervalSeconds: 214 })
    expect(cache.resolve('r', 'gpt-6-astra', 'lead')).toMatchObject({ intervalSeconds: 285, intervalSource: 'family' })
  })

  it('lists the configured pair and every model with evidence or a setting for the settings page', () => {
    const cache = policy()
    cache.observe('pi-openai-codex', 'gpt-6-astra', ping(true), 285)
    cache.save('other', 'kimi-k3', { mode: 'off' })
    const rows = cacheView(cache, { lead: { provider: 'pi-openai-codex', model: 'gpt-6-astra' }, worker: { provider: 'pi-zai-coding-cn', model: 'glm-5.3-flash' } })
    expect(rows.map(row => [row.model, row.role, row.mode])).toEqual([['gpt-6-astra', 'lead', 'auto'], ['glm-5.3-flash', 'worker', 'off'], ['kimi-k3', undefined, 'off']])
    expect(rows[0]).toMatchObject({ defaults: { family: { label: 'OpenAI' }, route: { label: 'ChatGPT (Codex)' } }, totals: { pings: 1 } })
  })

  it('turns a role-separated Lead off by role, and leaves an unpaired route on its documented default', () => {
    const cache = policy()
    const pair = { lead: { provider: 'pi-openai-codex', model: 'gpt-6-astra' }, worker: { provider: 'pi-zai-coding-cn', model: 'glm-5.3-flash' } }
    expect(cache.resolve('pi-openai-codex', 'gpt-6-astra', 'lead', undefined, 'enforced-v3')).toMatchObject({ mode: 'off', modeSource: 'role' })
    // The same model outside a pair keeps the documented default.
    expect(cache.resolve('pi-openai-codex', 'gpt-6-astra', 'lead')).toMatchObject({ mode: 'auto', modeSource: 'route' })
    expect(cache.resolve('pi-openai-codex', 'gpt-6-astra', 'worker', undefined, 'enforced-v3')).toMatchObject({ mode: 'off', modeSource: 'role' })
    // An explicit pair choice still wins over the role default.
    expect(cache.resolve('pi-openai-codex', 'gpt-6-astra', 'lead', true, 'enforced-v3')).toMatchObject({ mode: 'on', modeSource: 'pair' })
    expect(cache.resolve('pi-openai-codex', 'gpt-6-astra', 'lead', 'auto', 'enforced-v3')).toMatchObject({ mode: 'off', modeSource: 'role' })
    const rows = cacheView(cache, [{ ...pair, workflowPolicy: 'enforced-v3' }])
    expect(rows.map(row => [row.model, row.role, row.mode, row.modeSource, row.resetMode]))
      .toEqual([['gpt-6-astra', 'lead', 'off', 'role', 'off'], ['glm-5.3-flash', 'worker', 'off', 'role', 'off']])
  })

  it('keeps the user override on top, and reports the fallback Reset would restore', () => {
    const cache = policy()
    cache.save('pi-openai-codex', 'gpt-6-astra', { mode: 'on', intervalSeconds: 600 })
    const row = cacheView(cache, [{ lead: { provider: 'pi-openai-codex', model: 'gpt-6-astra' },
      worker: { provider: 'pi-zai-coding-cn', model: 'glm-5.3-flash' }, workflowPolicy: 'enforced-v3' }])[0]!
    expect(row).toMatchObject({ mode: 'on', modeSource: 'user', intervalSeconds: 600, resetMode: 'off', setting: { mode: 'on', intervalSeconds: 600 } })
    cache.save('pi-openai-codex', 'gpt-6-astra', null)
    expect(cacheView(cache, [{ lead: { provider: 'pi-openai-codex', model: 'gpt-6-astra' },
      worker: { provider: 'pi-zai-coding-cn', model: 'glm-5.3-flash' }, workflowPolicy: 'enforced-v3' }])[0]).toMatchObject({ mode: 'off', modeSource: 'role', resetMode: 'off' })
  })

  it('does not let another combo answer for a model it does not run', () => {
    const cache = policy()
    const rows = cacheView(cache, [
      { lead: { provider: 'pi-openai-codex', model: 'gpt-6-astra' }, worker: { provider: 'pi-zai-coding-cn', model: 'glm-5.3-flash' },
        cacheKeepalive: { lead: false }, workflowPolicy: 'enforced-v3' },
      { lead: { provider: 'anthropic', model: 'claude-opus-5-5' }, worker: { provider: 'pi-openai-codex', model: 'gpt-6-astra' },
        cacheKeepalive: { lead: true, worker: true }, workflowPolicy: 'enforced-v1' }])
    // Same model id, two roles: the row follows the combo whose route matches exactly.
    expect(rows.map(row => [row.provider, row.model, row.role, row.mode, row.modeSource, row.resetMode])).toEqual([
      ['pi-openai-codex', 'gpt-6-astra', 'lead', 'off', 'pair', 'off'],
      ['pi-zai-coding-cn', 'glm-5.3-flash', 'worker', 'off', 'role', 'off'],
      ['anthropic', 'claude-opus-5-5', 'lead', 'on', 'pair', 'on'],
    ])
  })

  it('keeps the Worker off, and honours an explicit user choice on it', () => {
    const cache = policy()
    const pair = { lead: { provider: 'pi-openai-codex', model: 'gpt-6-astra' }, worker: { provider: 'pi-zai-coding-cn', model: 'glm-5.3-flash' } }
    expect(cache.resolve('pi-zai-coding-cn', 'glm-5.3-flash', 'worker', undefined, 'enforced-v3')).toMatchObject({ mode: 'off', modeSource: 'role' })
    cache.save('pi-zai-coding-cn', 'glm-5.3-flash', { mode: 'auto' })
    expect(cache.resolve('pi-zai-coding-cn', 'glm-5.3-flash', 'worker', undefined, 'enforced-v3')).toMatchObject({ mode: 'auto', modeSource: 'user' })
    expect(cacheView(cache, [{ ...pair, workflowPolicy: 'enforced-v3' }])[1]).toMatchObject({ mode: 'auto', modeSource: 'user', resetMode: 'off' })
  })
})
