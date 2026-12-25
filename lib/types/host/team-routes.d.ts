import type { Agent } from '@deepseek-ai/dsh-agent';
import type { PhysicalRoute } from '../contracts.js';
type Route = Pick<PhysicalRoute, 'provider' | 'model'>;
/** Mirror DSH's first-policy-wins rule. A malformed policy is not absence. */
export declare function helperRoutes(events: readonly {
    type: string;
    data: unknown;
}[], parent: Route, acp?: ReadonlySet<string>): Route[];
export declare function availableHelperRoutes(agent: Agent, parent: PhysicalRoute, acp?: ReadonlySet<string>): Route[];
export declare function selectHelperRoute(routes: readonly Route[], parent: PhysicalRoute, request: Partial<PhysicalRoute>, inherit?: boolean): PhysicalRoute;
export {};
