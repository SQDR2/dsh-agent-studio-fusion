import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FusionOverlay } from '../src/client/FusionOverlay.js'
import { FusionStatus } from '../src/client/FusionStatus.js'
import { pinLanguage } from './client-locale.js'

const totals = { totalRequests: 0, reportedRequests: 0, knownTokens: 0 }
const roleUsage = { calls: 0, input: totals, output: totals, cacheRead: totals }

const task = {
  id: 'task-1', revision: 1, stage: '等待检查', stageEn: 'Needs inspection', detail: '结果待核对', detailEn: 'Interrupted work is being checked.', attention: true, verification: 'unverified' as const,
  workerId: 'worker-1', models: { lead: { provider: 'p', model: 'lead' }, worker: { provider: 'p', model: 'sidekick' }, compactor: null },
  usage: { calls: 0, finalCalls: 0, provisionalCalls: 0, unreportedCalls: 0, compactionCalls: 0,
    input: totals, cacheRead: totals, output: totals, actualBilledUsd: null, upstreamHttpCalls: null,
    byRole: { lead: roleUsage, worker: roleUsage } },
  automatedChecks: null, requests: [], tools: [], contexts: [], pendingApprovals: 1, unsettledTools: 0,
  recovering: true, outcomeUnknown: true, modelControl: { waits: {}, revision: 1 },
}
const status = { schemaVersion: 1, sessionId: 's', selected: true, task, records: [] }
const renderedText = (root: ReactTestRenderer) => JSON.stringify(root.toJSON())
const roots: ReactTestRenderer[] = []

afterEach(async () => {
  await act(async () => { roots.splice(0).forEach(root => root.unmount()) })
  vi.unstubAllGlobals()
})

function setupBrowser() {
  const doc = new EventTarget()
  Object.assign(doc, { visibilityState: 'visible' })
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => status })))
}

async function renderStatus() {
  setupBrowser()
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionStatus, { sessionId: 's' })) })
  roots.push(root)
  return root
}

async function renderOverlay() {
  setupBrowser()
  let root!: ReactTestRenderer
  await act(async () => { root = create(React.createElement(FusionOverlay, { sessionId: 's', fallback: true })) })
  roots.push(root)
  return root
}

describe('Fusion client stays conversation-native during recovery', () => {
  it('keeps the status summary informational and preserves approval visibility', async () => {
    pinLanguage('en-US')
    const root = await renderStatus()
    const rendered = renderedText(root)
    expect(rendered).toContain('Needs inspection')
    expect(rendered).toContain('Details')
    expect(rendered).toContain('Pending approvals')
    expect(rendered).not.toContain('Recovery options')
    expect(rendered).not.toContain('Continue once')
    expect(rendered).not.toContain('/fusion recover')
    expect(rendered).not.toContain('/fusion resume')
    root.unmount()
  })

  it('keeps collaboration card focused on status and history, never recovery actions', async () => {
    pinLanguage('en-US')
    const root = await renderOverlay()
    await act(async () => { root.root.findByType('button').props.onClick() })
    const rendered = renderedText(root)
    expect(rendered).toContain('Collaboration · Needs inspection')
    expect(rendered).not.toContain('Needs attention')
    expect(rendered).toContain('Interrupted work is being checked.')
    expect(rendered).not.toContain('Recovery options')
    expect(rendered).not.toContain('Continue once')
    expect(rendered).not.toContain('Switch a role model')
    expect(rendered).not.toContain('Continue once at a time')
    root.unmount()
  })
})
