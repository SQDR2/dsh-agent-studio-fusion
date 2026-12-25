import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FusionSettings } from '../src/client/FusionSettings.js'
import { FusionStatus } from '../src/client/FusionStatus.js'
import { FusionCollaboration } from '../src/client/FusionCollaboration.js'
import { validatePairChoice } from '../src/host/settings.js'
import { completeProfile } from '../src/profile/resolve.js'
import { readBinding, BindingRepository } from '../src/host/bindings.js'
import { loadPromptBundle } from '../src/prompts.js'
import { readPairs, PAIRS_DOCUMENT } from '../src/host/pairs.js'
import { readFusionStatus } from '../src/host/status.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { created, envelope, TASK, PARENT } from './helpers.js'
import { pinLanguage } from './client-locale.js'

const roots: ReactTestRenderer[] = []
afterEach(async () => {
  await act(async () => { roots.splice(0).forEach(root => root.unmount()) })
  vi.unstubAllGlobals()
})

const catalog = { groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }] }
const pair = { lead: { provider: 'p', model: 'm' }, worker: { provider: 'p', model: 'm' } }

function legacyProfile() {
  const prompts = loadPromptBundle()
  const base = completeProfile({ id: 'fusion-auto', version: '0.2.0-enforced-v3', enabled: true,
    interactionMode: 'model-like', workflowPolicy: 'enforced-v3', lead: pair.lead, worker: pair.worker,
    dataPolicyId: 'local' }, prompts)
  const legacy = completeProfile({ ...base, cacheKeepalive: { lead: true, worker: false } }, prompts)
  return { prompts, base, legacy }
}

describe('Fusion simplification', () => {
  it('mounts neither settings card and sends no cache/history request', async () => {
    pinLanguage('zh-CN')
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url)
      return { ok: true, json: async () => ({ revision: 1, catalog: { groups: [] }, pairs: [], maxPairs: 6, authorized: true }) }
    }))
    let root!: ReactTestRenderer
    await act(async () => { root = create(React.createElement(FusionSettings)) })
    roots.push(root)
    await act(async () => {})
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.some(url => /view=(cache|history|prices)/.test(url))).toBe(false)
    expect(root.root.findAllByProps({ className: 'fusion-cache' })).toHaveLength(0)
    expect(root.root.findAllByProps({ className: 'fusion-history' })).toHaveLength(0)
    const text = JSON.stringify(root.toJSON())
    expect(text).not.toContain('缓存保活')
    expect(text).not.toContain('历史与统计')
  })

  it('drops legacy keepalive choices from saved pairs while frozen profiles stay readable', () => {
    expect(validatePairChoice({ ...pair, cacheKeepalive: { lead: true, worker: false } }, catalog))
      .not.toHaveProperty('cacheKeepalive')

    const store = new SqliteFusionStore(':memory:')
    try {
      store.writeDocument(PAIRS_DOCUMENT, 0, { schemaVersion: 1, pairs: [{ id: 'auto', name: 'legacy',
        pair: { ...pair, cacheKeepalive: { lead: true, worker: false } } }] })
      expect(readPairs(store).pairs[0]!.pair).not.toHaveProperty('cacheKeepalive')
    } finally { store.close() }

    const { prompts, base, legacy } = legacyProfile()
    // A frozen profile keeps its field and digest, so an old task still restores.
    expect(legacy.cacheKeepalive).toEqual({ lead: true, worker: false })
    expect(legacy.digest).not.toBe(base.digest)
    expect(readBinding({ schemaVersion: 1, sessionId: 'frozen', taskId: TASK, selected: true, profile: legacy, prompts }, 'frozen').profile)
      .toEqual(legacy)
  })

  it('restores a task whose frozen profile still carries the old keepalive choice', () => {
    const store = new SqliteFusionStore(':memory:')
    try {
      const { prompts, legacy } = legacyProfile()
      store.create(created())
      store.append(TASK, 1, [envelope('profile/frozen', 2, { digest: legacy.digest, profileId: legacy.id, version: legacy.version })])
      new BindingRepository(store).select(PARENT, TASK, { profile: legacy, prompts })
      const status = readFusionStatus(store, PARENT)
      expect(status.selected).toBe(true)
      expect(status.task?.id).toBe(TASK)
    } finally { store.close() }
  })

  it('shows no token or request usage in Fusion status', async () => {
    pinLanguage('en-US')
    const doc = new EventTarget()
    Object.assign(doc, { visibilityState: 'visible', addEventListener: doc.addEventListener.bind(doc), removeEventListener: doc.removeEventListener.bind(doc) })
    vi.stubGlobal('document', doc)
    const subtotal = { knownTokens: 0, reportedRequests: 0, totalRequests: 0 }
    const role = { calls: 0, input: subtotal, cacheRead: subtotal, output: subtotal }
    const status = { schemaVersion: 1, sessionId: 's', selected: true, task: {
      id: 't', revision: 1, stage: '执行', detail: null, attention: false, verification: 'unverified',
      usage: { calls: 18, finalCalls: 0, provisionalCalls: 0, unreportedCalls: 0, compactionCalls: 0,
        input: { knownTokens: 987654, reportedRequests: 1, totalRequests: 18 }, cacheRead: subtotal, output: subtotal,
        actualBilledUsd: null, upstreamHttpCalls: null, byRole: { lead: role, worker: role } },
      models: { lead: { provider: 'p', model: 'lead' }, worker: { provider: 'p', model: 'worker' }, compactor: null },
      requests: [], tools: [], contexts: [], pendingApprovals: 0, unsettledTools: 0, automatedChecks: null, workerId: null,
    } }
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => status })))
    let root!: ReactTestRenderer
    await act(async () => { root = create(React.createElement(FusionStatus, { sessionId: 's' })) })
    roots.push(root)
    await act(async () => {})
    const text = JSON.stringify(root.toJSON())
    expect(text).toContain('Fusion')
    expect(text).not.toContain('Usage this task')
    expect(text).not.toContain('By role')
    expect(text).not.toContain('Cost estimate')
    expect(text).not.toContain('Usage reports')
    expect(text).not.toContain('987,654')
    expect(text).not.toContain('18 requests')
  })

  it('shows helper details without repeating token usage', async () => {
    pinLanguage('en-US')
    const at = '2026-12-22T10:00:00Z'
    let root!: ReactTestRenderer
    await act(async () => { root = create(React.createElement(FusionCollaboration, {
      lang: 'en',
      view: { helperCount: 1, helpers: [{ childId: 'helper-123456', role: 'worker',
        route: { provider: 'test', model: 'analyst' }, status: 'running', startedAt: at }],
        nextBefore: null, events: [] },
    })) })
    roots.push(root)
    const text = JSON.stringify(root.toJSON())
    expect(text).toContain('analyst')
    expect(text).not.toContain('Usage not reported')
    expect(text).not.toContain('requests')
  })
})
