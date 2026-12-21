/**
 * Read the deployment model catalog across DeepSeek Harness 0.2.x and 0.3.0+.
 *
 * 0.3.0 moved the catalog off `sessionController.modelCatalog()` to
 * `modelController.catalog()` (`@deepseek-ai/dsh-api-settings-controller`).
 * Both return the same `ModelCatalog` shape including per-model selectable
 * reasoning efforts; probing both keeps one build working on both lines.
 *
 * When neither controller is mounted (for example in headless compositions or
 * tests), fall back to `ctx.llm` and enrich each model through
 * `resolveModelInfo()` so selectable reasoning efforts are preserved instead
 * of being silently stripped.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types';
interface LlmRegistryLike {
    listProviders(): readonly {
        id: string;
        name: string;
    }[];
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModelInfo?: (provider: string, model: string) => Promise<LlmResolvedModelInfo>;
}
export interface CatalogContext {
    get(name: string): unknown;
    llm?: LlmRegistryLike;
}
/**
 * Read the full model catalog from whichever Host controller is mounted
 * (`modelController.catalog()` on 0.3.0+, `sessionController.modelCatalog()` on
 * 0.2.x), falling back to `ctx.llm` with `resolveModelInfo()` enrichment.
 */
export declare function readModelCatalog(ctx: Context | CatalogContext): Promise<ModelCatalog>;
/**
 * Read the model catalog with Fusion's own virtual provider groups excluded.
 */
export declare function readPhysicalModelCatalog(ctx: Context | CatalogContext): Promise<ModelCatalog>;
export {};
