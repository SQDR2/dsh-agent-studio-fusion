import { describe, expect, it } from 'vitest'
import { parseAgyUsageOutput, usageGroupsToFamilies } from '../src/host/agy/agy-usage.js'
import { accountHasArgon } from '../src/host/agy/models.js'
import { summaryHasArgonGroup } from '../src/host/agy/quota.js'
import type { ManagedAccount } from '../src/host/agy/pool-types.js'

/**
 * Live `agy -p /usage --output-format stream-json` shape on the Ultra plan
 * (2026-12-02). The dedicated "Gemini 4 Argon" group no longer exists: its
 * models were folded into the shared "Gemini Models" group, whose DESCRIPTION
 * now enumerates them — including "Orchestrator (Argon)".
 */
const ULTRA_GROUPS_NDJSON = JSON.stringify({
  event: 'command_result',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description:
            'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9311, reset_time: '2026-12-08T07:00:27Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8371, reset_time: '2026-12-02T05:43:21Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-03T01:04:21Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
})

describe('usageGroupsToFamilies', () => {
  it('files the merged Gemini pool under google even though its description names Orchestrator (Argon)', () => {
    const groups = parseAgyUsageOutput(ULTRA_GROUPS_NDJSON)!
    const families = usageGroupsToFamilies(groups)

    // The shared Gemini bucket IS the quota the Antigravity app shows and the
    // quota every model drains — it must land on the Gemini row.
    expect(families.google?.remainingFraction).toBeCloseTo(0.8371)
    expect(families.google?.weeklyFraction).toBeCloseTo(0.9311)
    expect(families.google?.resetTime).toBe('2026-12-02T05:43:21Z')
    expect(families.google?.weeklyResetTime).toBe('2026-12-08T07:00:27Z')

    // A model named "(Argon)" in the member list is not a dedicated Argon
    // pool: keeping an `argon` row here froze the Gemini row at its last
    // pre-upgrade value and relabeled all shared-bucket usage as Argon.
    expect(families.argon).toBeUndefined()

    expect(families.anthropic?.weeklyFraction).toBeCloseTo(1)
    expect(families.openai?.weeklyFraction).toBeCloseTo(1)
  })

  it('still recognises a genuinely dedicated Argon pool by group/bucket name', () => {
    const groups = parseAgyUsageOutput(JSON.stringify({
      event: 'command_result',
      command: {
        name: 'usage',
        data: {
          groups: [{
            name: 'Gemini 4 Argon',
            description: 'Models within this group: Gemini 4 Argon',
            buckets: [{ id: 'argon-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.42, reset_time: '2026-12-08T07:00:27Z' }],
          }],
        },
      },
    }))!
    const families = usageGroupsToFamilies(groups)
    expect(families.argon?.weeklyFraction).toBeCloseTo(0.42)
    expect(families.google).toBeUndefined()
  })
})

describe('summaryHasArgonGroup', () => {
  it('does not treat the shared Gemini group as Argon just because its description lists an Argon model', () => {
    expect(summaryHasArgonGroup([{
      displayName: 'Gemini Models',
      description: 'Models within this group: Gemini 4 Neon, Orchestrator (Argon)',
      buckets: [{ bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining' }],
    }])).toBe(false)
  })

  it('detects a dedicated group by its display name or bucket id', () => {
    expect(summaryHasArgonGroup([{ displayName: 'Gemini 4 Argon' }])).toBe(true)
    expect(summaryHasArgonGroup([{
      displayName: 'Gemini Models',
      buckets: [{ bucketId: 'argon-weekly' }],
    }])).toBe(true)
  })
})

describe('accountHasArgon', () => {
  const account = (description?: string): ManagedAccount => ({
    id: 'acc_primary',
    alias: 'Primary account',
    dir: '',
    systemHome: true,
    enabled: true,
    createdAt: 0,
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 0.8,
        weeklyFraction: 0.9,
        ...(description === undefined ? {} : { description }),
      },
    },
  })

  it('keeps Argon models selectable when Ultra lists them inside the shared Gemini group', () => {
    // No dedicated bucket row: the model list in the group description is the
    // only evidence, and on Ultra it is exactly the access list.
    expect(accountHasArgon(account(
      'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Argon)',
    ))).toBe(true)
  })

  it('stays false for an account whose Gemini group never mentions Argon', () => {
    expect(accountHasArgon(account(
      'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon)',
    ))).toBe(false)
  })
})

describe('scheduling family for Argon models', () => {
  it('routes Argon models through the shared Gemini family once no dedicated pool is reported', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { AccountPoolManager } = await import('../src/host/agy/pool.js')

    const dir = mkdtempSync(join(tmpdir(), 'agy-pool-'))
    try {
      const pool = new AccountPoolManager(dir)
      const account = pool.getAccounts()[0]!

      // Fresh pool / Ultra shape: only the shared Google row exists.
      expect(pool.hasDedicatedArgonPool()).toBe(false)
      expect(pool.schedulingFamily('gemini-4-argon-high')).toBe('google')
      expect(pool.schedulingFamily('gemini-3.8-flash')).toBe('google')

      // A Pro plan keeps its dedicated Argon bucket → Argon scheduling.
      pool.updateAccountQuotas(account.id, {
        argon: { remainingFraction: 0.5, weeklyFraction: 0.5, updatedAt: Date.now() },
      })
      expect(pool.hasDedicatedArgonPool()).toBe(true)
      expect(pool.schedulingFamily('gemini-4-argon-high')).toBe('argon')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
