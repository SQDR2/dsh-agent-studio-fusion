import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DeferredReviews } from '../src/host/deferred-review.js'
import { SqliteFusionStore } from '../src/task/sqlite-store.js'
import { TASK, PARENT } from './helpers.js'

const fence = { taskId: TASK, sessionId: PARENT, profileDigest: 'profile', bindingRevision: 4, taskSeq: 2, userSeq: 389, baseline: '36px' }
const display = { text: 'Adjust to 32px', goals: true, amendment: false }
const payload = { allowedPaths: ['tree.dart'], checks: ['flutter test'], authority: [] }
let dir: string, store: SqliteFusionStore, reviews: DeferredReviews<typeof payload>, now: number
function open() {
  store = new SqliteFusionStore(join(dir, 'test.sqlite'))
  reviews = new DeferredReviews(store, () => now)
}
beforeEach(() => { now = Date.now(); dir = mkdtempSync(join(tmpdir(), 'fusion-deferred-')); open() })
afterEach(() => { store.close(); rmSync(dir, { recursive: true }) })

it('retains approval after 165 seconds and process restart, consuming the exact payload once', () => {
  const card = reviews.issue(fence, display, payload)
  now += 90 * 60_000
  store.close(); open()
  expect(reviews.current(TASK, PARENT)?.record.status).toBe('pending')
  expect(() => reviews.claim(card, fence)).toThrow(/unclaimed/)
  expect(reviews.decide(card, 'approved')).toBe('approved')
  expect(reviews.decide(card, 'approved')).toBe('approved')
  store.close(); open()
  expect(reviews.claim(card, fence)).toEqual(payload)
  store.close(); open()
  expect(() => reviews.claim(card, fence)).toThrow(/unclaimed/)
})

it.each([{ taskSeq: 3 }, { bindingRevision: 5 }, { userSeq: 405 }, { baseline: 'changed' }, { profileDigest: 'other' }])('refuses changed authorization %o', delta => {
  const card = reviews.issue(fence, display, payload)
  reviews.decide(card, 'approved')
  expect(() => reviews.claim(card, { ...fence, ...delta })).toThrow(/changed/)
})

it('does not transfer approval to a replacement plan or a different session', () => {
  const first = reviews.issue(fence, display, payload)
  const second = reviews.issue(fence, { ...display, amendment: true }, payload)
  expect(reviews.decide(first, 'approved')).toBe('expired')
  expect(reviews.decide({ ...second, digest: 'different' }, 'approved')).toBe('expired')
  expect(reviews.decide({ ...second, sessionId: 'other' }, 'approved')).toBe('expired')
  expect(reviews.decide(second, 'cancelled')).toBe('cancelled')
  expect(reviews.decide(second, 'approved')).toBe('cancelled')
  expect(() => reviews.claim(second, fence)).toThrow()
})

it('never treats expiry as approval', () => {
  const card = reviews.issue(fence, display, payload)
  now += 24 * 60 * 60_000
  expect(reviews.decide(card, 'approved')).toBe('expired')
  expect(() => reviews.claim(card, fence)).toThrow()
})

it.each(['pending', 'approved'] as const)('invalidates a %s plan durably when human instructions change', status => {
  const card = reviews.issue(fence, display, payload)
  if (status === 'approved') reviews.decide(card, 'approved')
  reviews.invalidate(TASK, PARENT)
  store.close(); open()
  expect(reviews.current(TASK, PARENT)?.record.status).toBe('expired')
  expect(reviews.decide(card, 'approved')).toBe('expired')
  expect(() => reviews.claim(card, fence)).toThrow(/unclaimed/)
})

it('reads the card after restart without a live coordinator and disallows a foreign session', async () => {
  const { ImplementationReviews } = await import('../src/host/implementation-plan.js')
  const card = reviews.issue(fence, display, payload)
  store.close(); open()
  const reader = new ImplementationReviews(store)
  expect(reader.status(PARENT, TASK, card.id)).toEqual({ status: 'pending' })
  expect(reader.card(PARENT, TASK, card.id)).toEqual(card)
  expect(reader.card('another', TASK, card.id)).toBeUndefined()
  expect(reader.decide({ ...card, decision: 'approve' })).toEqual({ status: 'expired' })
  expect(reviews.current(TASK, PARENT)?.record.status).toBe('pending')
})
