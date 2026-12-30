import React from 'react'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { create, act, type ReactTestRenderer } from 'react-test-renderer'
import { FusionSettings } from '../src/client/FusionSettings.js'
import { FusionStatus } from '../src/client/FusionStatus.js'
import { FusionPlanCard } from '../src/client/FusionPlanCard.js'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { pinLanguage } from './client-locale.js'

const roots: ReactTestRenderer[] = []
afterEach(async () => {
  await act(async () => { roots.splice(0).forEach(root => root.unmount()) })
  vi.unstubAllGlobals()
})

function styleText(root: ReactTestRenderer): string {
  const styles = root.root.findAllByType('style')
  return styles.map(node => String(node.children.join(''))).join('\n')
}

describe('client theme tokens', () => {
  it('paints the model list with host surface and label tokens in both themes', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    })))
    let root!: ReactTestRenderer
    await act(async () => { root = create(React.createElement(FusionSettings)) })
    roots.push(root)
    const css = styleText(root)
    expect(css).not.toContain('--dsw-alias-bg-page-primary')
    expect(css).toContain('.fusion-settings :is(select,option,optgroup){background-color:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)')
    expect(css).not.toMatch(/\.fusion-settings select\{[^}]*color:inherit/)
  })

  it('renders attention as a compact recovery disclosure', async () => {
    pinLanguage('en-US')
    const doc = new EventTarget()
    Object.assign(doc, { visibilityState: 'visible', addEventListener: doc.addEventListener.bind(doc), removeEventListener: doc.removeEventListener.bind(doc) })
    vi.stubGlobal('document', doc)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ schemaVersion: 1, sessionId: 's', selected: true,
      task: { id: 't', revision: 1, attention: true, stage: '等待额度', detail: 'Sidekick paused. See the reason, then continue.', verification: 'unverified',
        usage: { calls: 18, finalCalls: 0, provisionalCalls: 0, unreportedCalls: 0, compactionCalls: 0,
          input: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 }, cacheRead: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 },
          output: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 }, byRole: { lead: { calls: 0, input: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 }, cacheRead: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 }, output: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 } }, worker: { calls: 0, input: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 }, cacheRead: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 }, output: { knownTokens: 0, reportedRequests: 0, totalRequests: 0 } } } },
        models: { lead: { provider: 'p', model: 'lead' }, worker: { provider: 'p', model: 'worker' }, compactor: null }, requests: [], tools: [], contexts: [], pendingApprovals: 0, unsettledTools: 0, automatedChecks: 0, workerId: 'w',
        modelControl: { schemaVersion: 1, revision: 1, sessionId: 's', profileDigest: 'd', epoch: 0, routes: { lead: { provider: 'p', model: 'lead' }, worker: { provider: 'p', model: 'worker' } }, waits: { worker: { taskId: 't', code: 'RATE_LIMIT', at: '2026-10-08T16:47:05.000Z', quotaResetAt: null } } } },
    }) })))
    let root!: ReactTestRenderer
    await act(async () => { root = create(React.createElement(FusionStatus, { sessionId: 's', attentionOnly: true })) })
    roots.push(root)
    const text = JSON.stringify(root.toJSON())
    expect(text).toContain('Action needed')
    expect(text).toContain('Sidekick paused')
    expect(text).toContain('等待额度')
    expect(text).not.toContain('/fusion resume')
    expect(text).not.toContain('RATE_LIMIT')
    expect(text).not.toContain('18 requests')
  })

  it('renders safe plan Markdown and preserves exact raw text', async () => {
    const path = 'flutter_client/nms_client/lib/widgets/base_station_details.dart'
    const text = '# Plan\n1. Inspect `' + path + '`\nScope: path_one/a.dart, path_two/b.dart\n- **Check** `npm test`\nKeep snake_case and `build_output/foo_bar.dart` literal.\n<script>alert(1)</script>\n```ts\nconst x = 1\n```'
    const node = { key: 'k', kind: 'fusion-implementation-plan', target: 'chat', id: 'p', anchorSeq: 1, location: {}, visibility: 'visible',
      data: { id: 'p', text, goals: true } } as unknown as ChatNode<'fusion-implementation-plan'>
    let root!: ReactTestRenderer
    await act(async () => { root = create(React.createElement(FusionPlanCard, { node })) })
    roots.push(root)
    let rendered = JSON.stringify(root.toJSON())
    expect(rendered).toContain('"type":"h3"')
    expect(rendered).toContain('"type":"strong"')
    expect(root.root.findAllByType('summary')[1]!.children.join('')).toBe('Scope · 2')
    const toggle = root.root.findByType('ol').findByType('button')
    expect(toggle.findByType('code').children).toEqual(['…/base_station_details.dart'])
    await act(async () => toggle.props.onClick())
    expect(toggle.findByType('code').children).toEqual([path])
    expect(rendered).toContain('path_one/a.dart')
    expect(rendered).toContain('path_two/b.dart')
    expect(rendered).toContain('snake_case')
    expect(rendered).toContain('build_output/foo_bar.dart')
    expect(rendered).toContain('<script>alert(1)</script>')
    expect(rendered).not.toContain('"type":"script"')
    await act(async () => { root.root.findByType('input').props.onChange({ currentTarget: { checked: true } }) })
    rendered = JSON.stringify(root.toJSON())
    expect(rendered).toContain(text.replaceAll('\n', '\\n'))
  })

  it('keeps the status summary styles theme-aware', async () => {
    const doc = new EventTarget()
    Object.assign(doc, { visibilityState: 'visible', addEventListener: doc.addEventListener.bind(doc), removeEventListener: doc.removeEventListener.bind(doc) })
    vi.stubGlobal('document', doc)
    const subtotal = { totalRequests: 0, reportedRequests: 0, knownTokens: 0 }
    const role = { calls: 0, input: subtotal, output: subtotal, cacheRead: subtotal }
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({
      schemaVersion: 1, sessionId: 's', selected: true, observedAt: '2026-10-26T00:00:00.000Z',
      task: { id: 't', revision: 1, attention: false, stage: '已暂停', detail: null, verification: 'unverified',
        usage: { calls: 0, finalCalls: 0, provisionalCalls: 0, unreportedCalls: 0, compactionCalls: 0,
          actualBilledUsd: null, upstreamHttpCalls: null, byRole: { lead: role, worker: role }, input: subtotal, output: subtotal, cacheRead: subtotal },
        models: { lead: { provider: 'p', model: 'm' }, worker: { provider: 'p', model: 'm' }, compactor: null },
        requests: [], tools: [], contexts: [], unsettledTools: 0, pendingApprovals: 0, automatedChecks: 0, workerId: null },
    }) })))
    let root!: ReactTestRenderer
    await act(async () => { root = create(React.createElement(FusionStatus, { sessionId: 's' })) })
    roots.push(root)
    const css = styleText(root)
    expect(css).not.toContain('--dsw-alias-bg-page-primary')
    expect(css).toContain('.fusion-status{margin:8px 12px;color:var(--dsw-alias-label-primary)')
    expect(css).not.toContain('fusion-recovery')
    expect(css).not.toContain('Recovery options')
  })
})
