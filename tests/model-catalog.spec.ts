import { describe, expect, it, vi } from 'vitest'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { LlmModelInfo, LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { readModelCatalog, readPhysicalModelCatalog, type CatalogContext } from '../src/host/model-catalog.js'
import { validatePairChoice } from '../src/host/settings.js'
import { FUSION_PROVIDER } from '../src/identity.js'

const sampleCatalog: ModelCatalog = {
  default: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
  routableProviders: ['deepseek', 'antigravity', FUSION_PROVIDER],
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'deepseek-v4.1-flash',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'high',
          },
        },
      ],
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      models: [{ id: 'gemini-hydrogen-xhigh', name: 'Gemini Hydrogen (XHigh)' }],
    },
    {
      id: FUSION_PROVIDER,
      name: 'Fusion',
      models: [{ id: 'auto', name: 'Fusion · Auto' }],
    },
  ],
  failures: [],
}

describe('model catalog seam across DSH 0.2.x and 0.3.0+', () => {
  it('reads modelController.catalog() on 0.3.0+ and excludes Fusion groups in physical catalog', async () => {
    const catalogFn = vi.fn(async () => sampleCatalog)
    const legacyFn = vi.fn(async () => sampleCatalog)
    const ctx: CatalogContext = {
      get: (name: string) => name === 'modelController' ? { catalog: catalogFn }
        : name === 'sessionController' ? { modelCatalog: legacyFn } : undefined,
    }

    const full = await readModelCatalog(ctx)
    expect(full.groups.map(g => g.id)).toEqual(['deepseek', 'antigravity', FUSION_PROVIDER])

    const physical = await readPhysicalModelCatalog(ctx)
    expect(physical.groups.map(g => g.id)).toEqual(['deepseek', 'antigravity'])
    expect(physical.groups[0]?.models[0]?.reasoning?.efforts.map(e => e.id)).toEqual(['low', 'high'])
    expect(catalogFn).toHaveBeenCalledTimes(2)
    expect(legacyFn).not.toHaveBeenCalled()
  })

  it('falls back to sessionController.modelCatalog() on 0.2.x so reasoning efforts stay selectable', async () => {
    const legacyFn = vi.fn(async () => sampleCatalog)
    const listModels = vi.fn(async (): Promise<readonly LlmModelInfo[]> => [])
    const ctx: CatalogContext = {
      get: (name: string) => name === 'sessionController' ? { modelCatalog: legacyFn } : undefined,
      llm: { listProviders: () => [], listModels },
    }

    const full = await readModelCatalog(ctx)
    expect(full.groups.map(g => g.id)).toEqual(['deepseek', 'antigravity', FUSION_PROVIDER])

    const physical = await readPhysicalModelCatalog(ctx)
    expect(physical.groups.map(g => g.id)).toEqual(['deepseek', 'antigravity'])
    expect(physical.groups[0]?.models[0]?.reasoning).toEqual({
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      defaultEffort: 'high',
    })
    expect(legacyFn).toHaveBeenCalledTimes(2)
    expect(listModels).not.toHaveBeenCalled()

    expect(validatePairChoice({
      lead: { provider: 'antigravity', model: 'gemini-hydrogen-xhigh' },
      worker: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    }, physical)).toEqual({
      lead: { provider: 'antigravity', model: 'gemini-hydrogen-xhigh' },
      worker: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    })
  })

  it('enriches the ctx.llm fallback with resolveModelInfo() reasoning when neither controller exposes a catalog', async () => {
    const listModels = vi.fn(async (provider: string): Promise<readonly LlmModelInfo[]> => {
      if (provider === 'deepseek') return [{ provider, id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' }]
      if (provider === 'antigravity') return [{ provider, id: 'gemini-hydrogen-xhigh', name: 'Gemini Hydrogen (XHigh)' }]
      if (provider === FUSION_PROVIDER) return [{ provider, id: 'auto', name: 'Fusion · Auto' }]
      return []
    })
    const resolveModelInfo = vi.fn(async (provider: string, model: string): Promise<LlmResolvedModelInfo> => {
      if (provider === 'deepseek' && model === 'deepseek-v4.1-flash') {
        return {
          provider,
          id: model,
          name: model,
          reasoning: {
            efforts: [
              { id: 'low' as ReasoningEffortId, name: 'Low' },
              { id: 'high' as ReasoningEffortId, name: 'High', description: 'Deep thinking' },
            ],
            defaultEffort: 'high' as ReasoningEffortId,
          },
        }
      }
      throw new Error('temporary resolve error')
    })
    // 0.3.0 sessionController exists without modelCatalog; modelController is absent.
    const ctx: CatalogContext = {
      get: (name: string) => name === 'sessionController' ? { selectModel: vi.fn() } : undefined,
      llm: {
        listProviders: () => [
          { id: 'deepseek', name: 'DeepSeek' },
          { id: 'antigravity', name: 'Antigravity' },
          { id: FUSION_PROVIDER, name: 'Fusion' },
        ],
        listModels,
        resolveModelInfo,
      },
    }

    const physical = await readPhysicalModelCatalog(ctx)
    expect(physical.groups.map(g => g.id)).toEqual(['deepseek', 'antigravity'])
    expect(listModels).not.toHaveBeenCalledWith(FUSION_PROVIDER)
    expect(physical.groups[0]?.models[0]?.reasoning).toEqual({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High', description: 'Deep thinking' },
      ],
      defaultEffort: 'high',
    })
    // A single model failing resolveModelInfo still appears without reasoning metadata.
    expect(physical.groups[1]?.models[0]).toEqual({ id: 'gemini-hydrogen-xhigh', name: 'Gemini Hydrogen (XHigh)' })

    expect(validatePairChoice({
      lead: { provider: 'antigravity', model: 'gemini-hydrogen-xhigh' },
      worker: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    }, physical)).toEqual({
      lead: { provider: 'antigravity', model: 'gemini-hydrogen-xhigh' },
      worker: { provider: 'deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    })

    const full = await readModelCatalog(ctx)
    expect(full.groups.map(g => g.id)).toEqual(['deepseek', 'antigravity', FUSION_PROVIDER])
  })
})
