import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PhysicalRoute } from '../contracts.js'
import { routeTransportName } from './route-transport.js'
import { isFusionProvider } from '../identity.js'

type Route = Pick<PhysicalRoute, 'provider' | 'model'>

/** Mirror DSH's first-policy-wins rule. A malformed policy is not absence. */
export function helperRoutes(events: readonly { type: string; data: unknown }[], parent: Route, acp?: ReadonlySet<string>): Route[] {
  const policy = events.find(event => event.type === 'subagent/model-selection-policy')
  const routes = policy ? (policy.data as { allowedModels?: unknown } | null)?.allowedModels : [parent]
  if (!Array.isArray(routes) || !routes.length) throw new Error('DSH 子代理允许列表为空或无效，请检查设置并在新会话中使用已授权模型')
  const result: Route[] = []
  for (const route of routes) {
    if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string'
      || !route.provider.trim() || !route.model.trim()) throw new Error('Invalid helper model authorization')
    const { provider, model } = route
    // External agent loops cannot be bounded by a local helper's tool guard.
    if (routeTransportName(provider) || acp?.has(provider) || isFusionProvider(provider)) continue
    if (!result.some(r => r.provider === provider && r.model === model)) result.push({ provider, model })
  }
  return result
}

export function availableHelperRoutes(agent: Agent, parent: PhysicalRoute, acp?: ReadonlySet<string>) {
  return helperRoutes(agent.session.snapshotEvents(), parent, acp)
}

export function selectHelperRoute(routes: readonly Route[], parent: PhysicalRoute, request: Partial<PhysicalRoute>, inherit = false): PhysicalRoute {
  if (inherit) {
    if (((request.provider !== undefined || request.model !== undefined) && (request.provider !== parent.provider || request.model !== parent.model))
      || (request.reasoningEffort !== undefined && request.reasoningEffort !== parent.reasoningEffort)) throw new Error('Helpers inherit the calling role model and effort; omit route fields')
    if (!routes.some(r => r.provider === parent.provider && r.model === parent.model)) {
      throw new Error(`DSH 子代理允许列表未授权 provider=${parent.provider}, model=${parent.model}。请检查子代理模型设置，变更适用于新会话；本次请自行分析。`)
    }
    return { ...parent }
  }
  if (!request.provider && !request.model && request.reasoningEffort === undefined) {
    if (routes.some(r => r.provider === parent.provider && r.model === parent.model)) return { ...parent }
    throw new Error('Parent route unavailable for helpers; explicitly select an authorized model')
  }
  const route = routes.find(r => r.provider === request.provider && r.model === request.model)
  if (!route) throw new Error('Choose an authorized helper provider/model pair')
  if (request.reasoningEffort !== undefined && !request.reasoningEffort.trim()) throw new Error('Empty helper reasoning effort')
  return { ...route, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) }
}
