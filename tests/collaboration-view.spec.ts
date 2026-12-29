import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { CollaborationPages, FusionCollaboration } from '../src/client/FusionCollaboration.js'
import { collaborationView } from '../src/host/collaboration-view.js'
import { Collaboration } from '../src/host/collaboration.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { TASK } from './helpers.js'

it('omits raw patches, redacts credentials and pages without changing pending state', () => {
  const store = new SqliteFusionStore(':memory:')
  try {
    const channel = new Collaboration(store)
    const scope = { taskId: TASK, orderId: 'test', orderRevision: 1, briefRevision: 0, lead: 'l', worker: 'w' }
    channel.append(scope, 'a', { kind: 'question', text: 'password=never-show' })
    for (let i = 0; i < 19; i++) channel.append(scope, `${i}`, { kind: 'question', text: 'Bearer never-show' })
    channel.append(scope, 'b', { kind: 'checkpoint.due', text: 'Inspect change', packet: { snapshotId: 's', baseId: 'b', manifestId: 'm', changed: 1,
      attribution: 'workspace-delta-only', evidence: { id: 'e', path: 'file.ts', patch: 'never-show', truncated: false } } })
    const latest = collaborationView(store, TASK)!
    const earlier = collaborationView(store, TASK, latest.nextBefore!)!
    expect(latest.events).toHaveLength(20)
    expect(earlier.events.map(e => e.seq)).toEqual([1])
    expect(JSON.stringify([earlier, latest])).not.toContain('never-show')
    expect(channel.pending(scope)).toHaveLength(21)
  } finally { store.close() }
})

it('switches between latest event, standard and expanded evidence without model calls', async () => {
  let root!: ReactTestRenderer
  const at = '2026-12-22T10:00:00Z'
  await act(async () => { root = create(React.createElement(FusionCollaboration, {
    lang: 'en',
    view: { helperCount: 1, helpers: [{ childId: 'helper-123456', role: 'worker', route: { model: 'analyst', provider: 'test' }, status: 'running', startedAt: at }],
      nextBefore: null, events: [{ seq: 1, at, kind: 'checkpoint.due', text: 'Check filter' }, { seq: 2, at, kind: 'reviewed', verdict: 'redirect', text: 'Use server query', replyTo: 1, snapshot: 'snapshot-id' }] },
  })) })
  try {
    const content = () => JSON.stringify(root.toJSON())
    expect(content()).toContain('Correction required')
    expect(content()).toContain('analyst')
    const select = root.root.findByType('select')
    await act(async () => select.props.onChange({ target: { value: 'compact' } }))
    expect(content()).not.toContain('Check filter')
    await act(async () => select.props.onChange({ target: { value: 'detailed' } }))
    expect(content()).toContain('Check filter')
    expect(content()).not.toContain('snapshot-id')
  } finally { await act(async () => root.unmount()) }
})

it('pages backwards by exclusive event id and returns to the live view without refetching it', async () => {
  let root!: ReactTestRenderer
  const page = (seq: number) => ({ helperCount: 0, helpers: [], nextBefore: seq > 1 ? seq : null,
    events: [{ seq, kind: 'question', text: `entry-${seq}`, at: '2026-12-22T10:00:00Z' }] })
  const fetch = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ taskId: 'task', sessionId: 'session', view: page(1) }) }))
  vi.stubGlobal('fetch', fetch)
  try {
    await act(async () => { root = create(React.createElement(CollaborationPages, {
      lang: 'en', taskId: 'task', sessionId: 'session', live: { view: page(21) },
    })) })
    expect(fetch).not.toHaveBeenCalled()
    await act(async () => root.root.findByType('button').props.onClick())
    expect(fetch.mock.calls[0]![0]).toContain('before=21')
    expect(JSON.stringify(root.toJSON())).toContain('entry-1')
    await act(async () => root.root.findByType('button').props.onClick())
    expect(JSON.stringify(root.toJSON())).toContain('entry-21')
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally { await act(async () => root?.unmount()); vi.unstubAllGlobals() }
})

it('sends the current task and brief identity only after a manual review click', async () => {
  const { CheckpointButton } = await import('../src/client/FusionStatus.js')
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true, json: async () => ({ status: 'merged' }) }))
  vi.stubGlobal('fetch', fetch)
  let root!: ReactTestRenderer
  try {
    await act(async () => { root = create(React.createElement(CheckpointButton, {
      sessionId: 's', lang: 'en', task: { id: 't', supervision: { orderId: 'o', briefRevision: 3, queued: false } } as never,
    })) })
    expect(fetch).not.toHaveBeenCalled()
    await act(async () => { root.root.findByType('button').props.onClick() })
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ action: 'request-checkpoint', sessionId: 's', taskId: 't', orderId: 'o', briefRevision: 3 })
    expect(JSON.stringify(root.toJSON())).toContain('Merged into the current review')
  } finally { await act(async () => root?.unmount()); vi.unstubAllGlobals() }
})

it('keeps the same request identity after ambiguous feedback delivery', async () => {
  const { FusionNote } = await import('../src/client/FusionNote.js')
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true, json: async () => ({ status: 'queued' }) }))
    .mockRejectedValueOnce(new Error('disconnected'))
  vi.stubGlobal('fetch', fetch)
  let root!: ReactTestRenderer
  try {
    await act(async () => { root = create(React.createElement(FusionNote, {
      sessionId: 's', lang: 'en', task: { id: 't', supervision: { orderId: 'o', briefRevision: 3 } } as never,
    })) })
    const field = root.root.findByType('textarea')
    await act(async () => field.props.onChange({ target: { value: 'Use the current API.' } }))
    await act(async () => { root.root.findByType('button').props.onClick() })
    expect(field.props.value).toBe('Use the current API.')
    await act(async () => { root.root.findByType('button').props.onClick() })
    expect(fetch.mock.calls).toHaveLength(2)
    expect(fetch.mock.calls[0]![1].body).toBe(fetch.mock.calls[1]![1].body)
    expect(field.props.value).toBe('')
  } finally { await act(async () => root?.unmount()); vi.unstubAllGlobals() }
})

it('pairs a question and its answer across page boundaries through the real replyTo link', () => {
  const store = new SqliteFusionStore(':memory:')
  try {
    const channel = new Collaboration(store)
    const scope = { taskId: TASK, orderId: 'test', orderRevision: 1, briefRevision: 0, lead: 'l', worker: 'w' }
    const question = channel.append(scope, 'q', { kind: 'question', text: 'Keep the green dot?' })
    for (let i = 0; i < 20; i++) channel.append(scope, `filler-${i}`, { kind: 'question', text: `filler ${i}` })
    const answer = channel.append(scope, 'a', { kind: 'answer', replyTo: question.seq, text: 'Use the offline state.' })
    // The question is on the earlier page; its answer lives only on the later page.
    const latest = collaborationView(store, TASK)!
    const earlier = collaborationView(store, TASK, latest.nextBefore!)!
    expect(latest.events.some(e => e.seq === answer.seq && e.paired?.seq === question.seq)).toBe(true)
    expect(latest.events.some(e => e.seq === question.seq)).toBe(false)
    expect(earlier.events.find(e => e.seq === question.seq)?.paired).toMatchObject({ seq: answer.seq, kind: 'answer', text: 'Use the offline state.' })
  } finally { store.close() }
})

it('never leaks raw prompts, tools, private fields or credentials through paired previews', () => {
  const store = new SqliteFusionStore(':memory:')
  try {
    const channel = new Collaboration(store)
    const scope = { taskId: TASK, orderId: 'test', orderRevision: 1, briefRevision: 0, lead: 'l', worker: 'w' }
    const question = channel.append(scope, 'q', { kind: 'question', text: 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456 and password=never-show' })
    channel.append(scope, 'a', { kind: 'answer', replyTo: question.seq, text: 'Use api_key=never-show too.' })
    const view = collaborationView(store, TASK)!
    const text = JSON.stringify(view)
    expect(text).not.toContain('never-show')
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
    // No internal fields of the raw events (prompt, tools, raw patch) are projected.
    expect(text).not.toMatch(/rawPrompt|toolArgs|patch|evidence:/)
  } finally { store.close() }
})

it('groups consecutive continue reviews and marks modified only from real change evidence', () => {
  const store = new SqliteFusionStore(':memory:')
  try {
    const channel = new Collaboration(store)
    const scope = { taskId: TASK, orderId: 'test', orderRevision: 1, briefRevision: 0, lead: 'l', worker: 'w' }
    const packet = (snapshotId: string, changed = 1) => ({ snapshotId, baseId: 'b', manifestId: 'm', changed,
      attribution: 'workspace-delta-only' as const, evidence: { id: `e-${snapshotId}`, path: 'file.ts', patch: 'never-show', truncated: false } })
    const first = channel.append(scope, 'c1', { kind: 'checkpoint.due', text: 'Check first slice', packet: packet('s1') })
    channel.append(scope, 'r1', { kind: 'reviewed', replyTo: first.seq, verdict: 'continue', evidenceId: 'e-s1', snapshotId: 's1', text: 'Looks fine' })
    const second = channel.append(scope, 'c2', { kind: 'checkpoint.due', text: 'Check second slice', packet: packet('s2') })
    channel.append(scope, 'r2', { kind: 'reviewed', replyTo: second.seq, verdict: 'continue', evidenceId: 'e-s2', snapshotId: 's2', text: 'Still fine' })
    const third = channel.append(scope, 'c3', { kind: 'checkpoint.due', text: 'Check redirect', packet: packet('s3') })
    const redirect = channel.append(scope, 'r3', { kind: 'reviewed', replyTo: third.seq, verdict: 'redirect', evidenceId: 'e-s3', snapshotId: 's3', text: 'Fix the filter' })
    let view = collaborationView(store, TASK)!
    // Consecutive continue reviews collapse into a single pass row with a count.
    expect(view.events.filter(e => e.kind === 'reviewed' && e.verdict === 'continue')).toHaveLength(1)
    expect(view.events.find(e => e.verdict === 'continue')?.passes).toBe(2)
    // A redirect without a later changed checkpoint or review is not "modified".
    expect(view.events.find(e => e.seq === redirect.seq)?.modified).toBeUndefined()
    const fourth = channel.append(scope, 'c4', { kind: 'checkpoint.due', text: 'Check fix', packet: packet('s4', 2) })
    channel.append(scope, 'r4', { kind: 'reviewed', replyTo: fourth.seq, verdict: 'continue', evidenceId: 'e-s4', snapshotId: 's4', text: 'Fixed' })
    view = collaborationView(store, TASK)!
    // Real change evidence (a later checkpoint with changed files) marks it modified.
    expect(view.events.find(e => e.seq === redirect.seq)?.modified).toBe(true)
  } finally { store.close() }
})

it('exposes terminal state and renders paired replies, passes and modified evidence in the UI', async () => {
  let root!: ReactTestRenderer
  const at = '2026-12-22T10:00:00Z'
  await act(async () => { root = create(React.createElement(FusionCollaboration, {
    lang: 'en',
    view: { helperCount: 0, helpers: [], nextBefore: null, terminal: true, verification: 'verified',
      events: [
        { seq: 1, at, kind: 'question', text: 'Keep the dot?', paired: { seq: 2, kind: 'answer', at, text: 'No, use offline.' } },
        { seq: 3, at, kind: 'reviewed', verdict: 'continue', text: 'Looks fine', passes: 2 },
        { seq: 4, at, kind: 'reviewed', verdict: 'redirect', text: 'Fix filter', modified: true },
      ] },
  })) })
  try {
    const content = JSON.stringify(root.toJSON())
    expect(content).toContain('Keep the dot?')
    expect(content).toContain('No, use offline.')
    expect(content).toContain('Passed ×2')
    expect(content).toContain('Modified')
  } finally { await act(async () => root.unmount()) }
})

it('shows a same-page reply once in the history log and avoids repeating a pass verdict', async () => {
  let root!: ReactTestRenderer
  const at = '2026-12-22T10:00:00Z'
  await act(async () => { root = create(React.createElement(FusionCollaboration, {
    lang: 'en',
    view: { helperCount: 0, helpers: [], nextBefore: null,
      events: [
        { seq: 1, at, kind: 'question', text: 'Keep the dot?', paired: { seq: 2, kind: 'answer', at, text: 'No, use offline.' } },
        { seq: 2, at, kind: 'answer', text: 'No, use offline.', replyTo: 1, paired: { seq: 1, kind: 'question', at, text: 'Keep the dot?' } },
        { seq: 3, at, kind: 'reviewed', verdict: 'continue', text: 'Looks fine', passes: 2 },
      ] },
  })) })
  try {
    const content = JSON.stringify(root.toJSON())
    // The answer appears once (its own row), never embedded again on the question.
    expect(content.split('No, use offline.').length - 1).toBe(1)
    expect(content.split('Keep the dot?').length - 1).toBe(1)
    // The pass count replaces the verdict word instead of "Passed · Passed ×2".
    expect(content).toContain('Passed ×2')
    expect(content).not.toContain('Passed · Passed')
  } finally { await act(async () => root.unmount()) }
})

it('orders reports, checks and resumed work around automatic guidance, not a worker question', async () => {
  const store = new SqliteFusionStore(':memory:')
  let root!: ReactTestRenderer
  try {
    const at = (n: number) => new Date(n * 1000).toISOString()
    vi.spyOn(store, 'load').mockReturnValue({ acceptedChild: {}, acceptedReview: { ticket: { id: 'final' } } } as never)
    const report = { status: 'completed', summary: 'password=never-show' }
    vi.spyOn(store, 'events').mockReturnValue([
      { type: 'child/accepted', createdAt: at(1) },
      { type: 'report/submitted', createdAt: at(2), payload: { report } },
      { type: 'report/validated', createdAt: at(3) },
      { type: 'child/accepted', createdAt: at(4) },
      { type: 'report/submitted', createdAt: at(7), payload: { report } },
      { type: 'report/validated', createdAt: at(8) },
      { type: 'review/completed', createdAt: at(9), payload: { decision: 'accept', binding: { protocolValid: true, ticketId: 'final' } } },
    ] as never)
    const prefix = `collaboration:${TASK}:`
    store.writeDocument(prefix + 'head', 0, { seq: 2 })
    store.writeDocument(prefix + 'event:1', 0, { taskId: TASK, seq: 1, createdAt: at(5), kind: 'progress.due', text: 'Check progress' })
    store.writeDocument(prefix + 'event:2', 0, { taskId: TASK, seq: 2, createdAt: at(6), kind: 'answer', replyTo: 1, text: 'Adjust scope' })
    const view = collaborationView(store, TASK)!
    expect(JSON.stringify(view)).not.toContain('never-show')
    expect(view.reportCount).toBe(2)
    await act(async () => { root = create(React.createElement(FusionCollaboration, { lang: 'en', view })) })
    const rows = root.root.findAllByProps({ className: 'fusion-row' })
    expect(rows.map(row => row.findByType('time').props.dateTime)).toEqual(Array.from({ length: 9 }, (_, i) => at(i + 1)))
    expect(rows[3]!.findByType('span').children).toContain('Sidekick · Resumed')
    expect(rows[5]!.findByType('summary').children.join('')).toContain('Lead · Progress guidance')
    expect(rows[8]!.findByType('span').children).toContain('Lead · Accepted')
    expect(root.root.findAllByType('b').map(n => n.children.join(''))).toEqual(['0', '0', '0', '2'])
    for (let seq = 3; seq <= 21; seq++) store.writeDocument(prefix + 'event:' + seq, 0, { taskId: TASK, seq, createdAt: at(seq + 7), kind: 'question', text: 'Later' })
    store.writeDocument(prefix + 'head', 1, { seq: 21 })
    const latest = collaborationView(store, TASK)!
    const earlier = collaborationView(store, TASK, latest.nextBefore!)!
    expect([...(earlier.milestones ?? []), ...(latest.milestones ?? [])]).toEqual(view.milestones)
    expect(latest.milestones?.[0]).toMatchObject({ kind: 'submitted', number: 2 })
  } finally {
    if (root) await act(async () => root.unmount())
    store.close()
  }
})
