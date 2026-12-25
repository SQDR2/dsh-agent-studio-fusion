import { expect, it } from 'vitest'
import { helperRoutes, selectHelperRoute } from '../src/host/team-routes.js'

const parent = { provider: 'local', model: 'lead' }
const helper = { provider: 'local', model: 'small' }
const policy = (allowedModels: unknown) => ({ type: 'subagent/model-selection-policy', data: { allowedModels } })

it('locks new assignments to the exact role model and effort even with other grants', () => {
  const lead = { provider: 'gz', model: 'gz/lead', reasoningEffort: 'medium' }
  const allowed = [lead, helper]
  expect(selectHelperRoute(allowed, lead, {}, true)).toEqual(lead)
  expect(selectHelperRoute(allowed, helper, {}, true)).toEqual(helper)
  expect(() => selectHelperRoute(allowed, lead, helper, true)).toThrow(/inherit/)
  expect(() => selectHelperRoute(allowed, lead, { ...lead, reasoningEffort: 'low' }, true)).toThrow()
  expect(() => selectHelperRoute([{ provider: 'gz', model: 'lead' }], lead, {}, true)).toThrow(/gz\/lead/)
  expect(() => selectHelperRoute([], lead, {}, true)).toThrow()
})

it('accepts only the parent by default, rejecting partial routes', () => {
  const routes = helperRoutes([], parent)
  expect(selectHelperRoute(routes, parent, {})).toEqual(parent)
  expect(() => selectHelperRoute(routes, parent, helper)).toThrow()
  expect(() => selectHelperRoute(routes, parent, { provider: 'local' })).toThrow()
  expect(() => selectHelperRoute(routes, parent, { reasoningEffort: 'high' })).toThrow()
})

it('honors the first recorded policy and never silently changes model', () => {
  const routes = helperRoutes([policy([helper, helper]), policy([parent])], parent)
  expect(routes).toEqual([helper])
  expect(() => selectHelperRoute(routes, parent, {})).toThrow()
  expect(selectHelperRoute(routes, parent, { ...helper, reasoningEffort: 'low' })).toEqual({ ...helper, reasoningEffort: 'low' })
  expect(() => helperRoutes([policy([])], parent)).toThrow()
})

it('excludes recursive Fusion and external agent loops from scoped helpers', () => {
  const routes = ['dsh-fusion', 'antigravity', 'acp'].map(provider => ({ provider, model: 'test' }))
  expect(helperRoutes([policy(routes)], parent, new Set(['acp']))).toEqual([])
})
