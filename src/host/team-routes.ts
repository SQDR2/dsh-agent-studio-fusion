import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PhysicalRoute } from '../contracts.js'
import { routeTransportName } from './route-transport.js'

type Route = Pick<PhysicalRoute, 'provider' | 'model'>

/** Mirror DSH's first-policy-wins rule. A malformed policy is not absence. */
export function helperRoutes(events: readonly { type: string; data: unknown }[], parent: Route, acp?: ReadonlySet<string>): Route[] {
  const policy = events.find(event => event.type === 'subagent/model-selection-policy')
  const routes = policy ? (policy.data as { allowedModels?: unknown } | null)?.allowedModels : [parent]
  if (!Array.isArray(routes) || !routes.length) throw new Error('Invalid helper model authorization')
  const result: Route[] = []
  for (const route of routes) {
    if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string'
      || !route.provider.trim() || !route.model.trim()) throw new Error('Invalid helper model authorization')
    const { provider, model } = route
    // External agent loops cannot be bounded by a local helper's tool guard.
    if (routeTransportName(provider) || acp?.has(provider) || provider === 'dsh-fusion') continue
    if (!result.some(r => r.provider === provider && r.model === model)) result.push({ provider, model })
  }
  return result
}

export function availableHelperRoutes(agent: Agent, parent: PhysicalRoute, acp?: ReadonlySet<string>) {
  return helperRoutes(agent.session.snapshotEvents(), parent, acp)
}

export function selectHelperRoute(routes: readonly Route[], parent: PhysicalRoute, request: Partial<PhysicalRoute>): PhysicalRoute {
  if (!request.provider && !request.model && request.reasoningEffort === undefined) {
    if (routes.some(r => r.provider === parent.provider && r.model === parent.model)) return { ...parent }
    throw new Error('Parent route unavailable for helpers; explicitly select an authorized model')
  }
  const route = routes.find(r => r.provider === request.provider && r.model === request.model)
  if (!route) throw new Error('Choose an authorized helper provider/model pair')
  if (request.reasoningEffort !== undefined && !request.reasoningEffort.trim()) throw new Error('Empty helper reasoning effort')
  return { ...route, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) }
}
