import { describe, expect, it } from 'vitest'
import { foremanModelSlug } from '../src/host/agy/foreman.js'

/**
 * The backend answers for one entity per effort, not for a base id plus a switch.
 *
 * Observed against the account this plugin runs on: `gemini-4-hydrogen-high`,
 * `gemini-3.8-flash-high` and `gemini-4-argon-high` answer 200, while a bare
 * `gemini-4-hydrogen` answers 404/429 — which is exactly what the Foreman review did when it
 * reused the warmup slug mapper (`gemini-4-argon-high` was rewritten to `gemini-4-argon`).
 */
describe('Antigravity Foreman model entity', () => {
  it('re-attaches the configured effort to a folded catalog base id', () => {
    const hydrogen = { id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] }
    expect(foremanModelSlug(hydrogen, 'gemini-4-hydrogen', 'high')).toBe('gemini-4-hydrogen-high')
    expect(foremanModelSlug(hydrogen, 'gemini-4-hydrogen', 'xhigh')).toBe('gemini-4-hydrogen-xhigh')
    // Argon used to be mangled into a bare id by the warmup mapper.
    expect(foremanModelSlug({ id: 'gemini-4-argon', efforts: ['low', 'high'] }, 'gemini-4-argon', 'high'))
      .toBe('gemini-4-argon-high')
    expect(foremanModelSlug({ id: 'gemini-3.8-flash', efforts: ['low', 'medium', 'high'] }, 'gemini-3.8-flash', 'medium'))
      .toBe('gemini-3.8-flash-medium')
  })

  it('falls back to the highest advertised effort when the combo names none or an unknown one', () => {
    const hydrogen = { id: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high'] }
    expect(foremanModelSlug(hydrogen, 'gemini-4-hydrogen', undefined)).toBe('gemini-4-hydrogen-high')
    expect(foremanModelSlug(hydrogen, 'gemini-4-hydrogen', 'max')).toBe('gemini-4-hydrogen-high')
    expect(foremanModelSlug({ id: 'gemini-4-argon', efforts: ['low', 'medium'] }, 'gemini-4-argon', undefined))
      .toBe('gemini-4-argon-medium')
  })

  it('leaves a verbatim slug alone instead of inventing a suffix', () => {
    // claude- and gpt-oss- entries are stored verbatim, already carrying their effort.
    expect(foremanModelSlug({ id: 'claude-opus-5-5-high', efforts: null }, 'claude-opus-5-5-high', 'high'))
      .toBe('claude-opus-5-5-high')
    expect(foremanModelSlug({ id: 'gpt-oss-120b-medium', efforts: null }, 'gpt-oss-120b-medium', 'medium'))
      .toBe('gpt-oss-120b-medium')
  })

  it('derives the suffix from a stale catalog without doubling an existing one', () => {
    expect(foremanModelSlug(undefined, 'gemini-4-hydrogen', 'high')).toBe('gemini-4-hydrogen-high')
    expect(foremanModelSlug(undefined, 'gemini-4-hydrogen-high', 'high')).toBe('gemini-4-hydrogen-high')
    expect(foremanModelSlug(undefined, 'gemini-4-hydrogen', undefined)).toBe('gemini-4-hydrogen')
    expect(foremanModelSlug(undefined, 'claude-opus-5-5-high', 'high')).toBe('claude-opus-5-5-high')
  })
})
