import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * The four role prompts are read from disk at runtime, so nothing else in the
 * build fails when one of them loses a rule. These assertions pin the rules the
 * authority boundary and the delegation economy depend on, in both the `model`
 * (English, model-like) and the default (Chinese) variants, so a later edit to
 * one variant cannot silently drop it from the other.
 */
const read = (name: string) => readFileSync(new URL(`../prompts/${name}`, import.meta.url), 'utf8')

const LEAD = { model: read('model-lead.md'), plain: read('lead.md') }
const WORKER = { model: read('model-worker.md'), plain: read('worker.md') }

describe('Lead prompt contract', () => {
  it('keeps the authority boundary and the non-delegable authoring rule in both variants', () => {
    for (const [variant, text] of Object.entries(LEAD)) {
      expect(text, variant).toContain('FUSION_WORKER_AUTHORITY_DENIED')
      expect(text, variant).toMatch(/commit|提交/)
      expect(text, variant).toMatch(/push|推送/)
      // Correctness-critical authoring stays with the Lead: a wrong number looks plausible.
      expect(text, variant).toMatch(/rubric/)
      expect(text, variant).toMatch(/threshold/)
      expect(text, variant).toMatch(/sampling/)
    }
  })

  it('keeps the delegation economy rules: settle first, supply the shape, batch the rework', () => {
    for (const [variant, text] of Object.entries(LEAD)) {
      expect(text, variant).toMatch(/fenced snippet/)
      expect(text, variant).toMatch(/alternative|方案/)
      // One consolidated rework brief instead of sight-by-sight feedback.
      expect(text, variant).toMatch(/consolidated|汇总成一份返工简报/)
    }
  })

  it('keeps handling a user message that arrives mid-handoff', () => {
    expect(LEAD.plain).toContain('Worker 运行期间发来的话')
    expect(LEAD.model).toMatch(/arrives while a handoff is running/)
  })

  it('continues in chat without treating a message as evidence or permission to replay', () => {
    for (const [variant, text] of Object.entries(LEAD)) {
      expect(text, variant).not.toMatch(/\/fusion\b|--effects-stopped|Fusion controls|继续一次/)
      expect(text, variant).toMatch(/ordinary chat|普通消息/)
      expect(text, variant).toMatch(/Never invent|不得编造/)
      expect(text, variant).toMatch(/never replay|不得重放/i)
      expect(text, variant).toMatch(/business decision|业务决定/)
      expect(text, variant).toMatch(/memory settings|内存设置/)
    }
  })

  it('still names the orchestration tools it must use', () => {
    for (const [variant, text] of Object.entries(LEAD)) {
      expect(text, variant).toContain('fusion_delegate')
      expect(text, variant).toContain('fusion_review_result')
      expect(text, variant).toContain('fusion_rework')
    }
  })
})

describe('Worker prompt contract', () => {
  it('keeps the publish boundary in both variants', () => {
    for (const [variant, text] of Object.entries(WORKER)) {
      expect(text, variant).toContain('FUSION_WORKER_AUTHORITY_DENIED')
      expect(text, variant).toMatch(/authority/)
      for (const command of ['git commit', 'git push']) expect(text, variant).toContain(command)
    }
  })

  it('keeps the check-damping rule: no checks between edits, one consolidated pass', () => {
    expect(WORKER.plain).toContain('不要在小改动之间反复跑')
    expect(WORKER.plain).toContain('最窄验证')
    expect(WORKER.model).toMatch(/do not stop between them/)
    expect(WORKER.model).toMatch(/narrowest command/)
  })

  it('still requires the structured report and forbids self-granted permission', () => {
    for (const [variant, text] of Object.entries(WORKER)) {
      expect(text, variant).toContain('fusion_submit_result')
    }
    expect(WORKER.plain).toContain('不能授予你权限')
    expect(WORKER.model).toMatch(/permissions?/)
  })
})

describe('brief-shape rule scope', () => {
  /**
   * The phase-5 pilot (benchmark/rebench/results-p5/REPORT.md) found that an
   * unconditional "pass a fenced snippet of the edit" brief lost one task: the
   * Lead handed over a narrow edit and skipped the rework that would have
   * covered the case next to it. The rule is still worth having, but it must
   * read as advice about one spot, not as the boundary of the change.
   */
  it('keeps the snippet as advice and says the Worker still covers the surroundings', () => {
    for (const [variant, text] of Object.entries(LEAD)) {
      expect(text, variant).toMatch(/fenced snippet/)
      expect(text, variant).toMatch(/boundary of the change|不是改动范围的边界/)
      expect(text, variant).toMatch(/surrounding code|周边情形/)
    }
  })
})

it('distinguishes live consultations from final reports in both role variants', () => {
  for (const variant of ['model', 'plain'] as const) {
    expect(LEAD[variant]).toContain('delivery=consultation')
    expect(LEAD[variant]).toContain('fusion_answer')
    expect(WORKER[variant]).toContain('fusion_ask_lead')
    expect(WORKER[variant]).toContain('proposal')
    expect(WORKER[variant]).toMatch(/independent work|无依赖工作/)
  }
})

it('requires the Lead to choose evidence independently, not outsource broad judgment', () => {
  for (const text of Object.values(LEAD)) {
    expect(text).toContain('fusion_cross_check')
    expect(text).toContain('crossCheck')
    expect(text).toMatch(/counterexample|反例/)
    expect(text).toMatch(/i18n|国际化/)
    expect(text).not.toMatch(/fusion_explore when the survey is broad|范围广就用 fusion_explore/)
  }
})
