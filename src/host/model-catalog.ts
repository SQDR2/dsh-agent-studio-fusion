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

import type { Context } from '@deepseek-ai/cordis'
import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type {
  ModelCatalog,
  ModelCatalogModel,
  ModelProviderGroup,
  ModelReasoning,
} from '@deepseek-ai/dsh-api-settings-controller/types'
import { isFusionProvider } from '../identity.js'

interface ModelControllerLike {
  catalog?: () => Promise<ModelCatalog>
}

interface SessionControllerLike {
  modelCatalog?: () => Promise<ModelCatalog>
}

interface LlmRegistryLike {
  listProviders(): readonly { id: string; name: string }[]
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
  resolveModelInfo?: (provider: string, model: string) => Promise<LlmResolvedModelInfo>
}

export interface CatalogContext {
  get(name: string): unknown
  llm?: LlmRegistryLike
}

function toModelReasoning(resolved: LlmResolvedModelInfo | undefined): ModelReasoning | undefined {
  if (resolved?.reasoning === undefined) return undefined
  return {
    efforts: resolved.reasoning.efforts.map(effort => ({
      id: effort.id,
      name: effort.name,
      ...(effort.description === undefined ? {} : { description: effort.description }),
    })),
    ...(resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort }),
  }
}

async function buildCatalogFromLlm(
  llm: LlmRegistryLike | undefined,
  options: { excludeFusion?: boolean } = {},
): Promise<ModelCatalog> {
  if (!llm) return { groups: [], default: { provider: '', model: '' }, routableProviders: [], failures: [] }
  const groups: ModelProviderGroup[] = []
  for (const provider of llm.listProviders()) {
    if (options.excludeFusion && isFusionProvider(provider.id)) continue
    try {
      const models = await llm.listModels(provider.id)
      const entries: ModelCatalogModel[] = await Promise.all(models.map(async model => {
        let resolved: LlmResolvedModelInfo | undefined
        if (typeof llm.resolveModelInfo === 'function') {
          try { resolved = await llm.resolveModelInfo(provider.id, model.id) } catch { /* leave reasoning absent */ }
        }
        const reasoning = toModelReasoning(resolved)
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      if (entries.length > 0) groups.push({ id: provider.id, name: provider.name, models: entries })
    } catch { /* ignore failing provider */ }
  }
  return {
    groups,
    default: { provider: '', model: '' },
    routableProviders: groups.map(group => group.id),
    failures: [],
  }
}

/**
 * Read the full model catalog from whichever Host controller is mounted
 * (`modelController.catalog()` on 0.3.0+, `sessionController.modelCatalog()` on
 * 0.2.x), falling back to `ctx.llm` with `resolveModelInfo()` enrichment.
 */
export async function readModelCatalog(ctx: Context | CatalogContext): Promise<ModelCatalog> {
  const modelController = ctx.get('modelController' as never) as ModelControllerLike | undefined
  if (typeof modelController?.catalog === 'function') return await modelController.catalog()
  const sessionController = ctx.get('sessionController' as never) as SessionControllerLike | undefined
  if (typeof sessionController?.modelCatalog === 'function') return await sessionController.modelCatalog()
  return await buildCatalogFromLlm((ctx as CatalogContext).llm)
}

/**
 * Read the model catalog with Fusion's own virtual provider groups excluded.
 */
export async function readPhysicalModelCatalog(ctx: Context | CatalogContext): Promise<ModelCatalog> {
  const modelController = ctx.get('modelController' as never) as ModelControllerLike | undefined
  if (typeof modelController?.catalog === 'function') {
    const catalog = await modelController.catalog()
    return { ...catalog, groups: catalog.groups.filter(group => !isFusionProvider(group.id)) }
  }
  const sessionController = ctx.get('sessionController' as never) as SessionControllerLike | undefined
  if (typeof sessionController?.modelCatalog === 'function') {
    const catalog = await sessionController.modelCatalog()
    return { ...catalog, groups: catalog.groups.filter(group => !isFusionProvider(group.id)) }
  }
  return await buildCatalogFromLlm((ctx as CatalogContext).llm, { excludeFusion: true })
}
