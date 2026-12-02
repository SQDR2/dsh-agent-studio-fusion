import { describe, expect, it } from 'vitest'
import { classifyForemanAnswer, readAnswerJson } from '../src/host/foreman-protocol.js'

const tools = [{ name: 'read' }, { name: 'grep' }, { name: 'bash' }]

describe('the Foreman inspection protocol both text routes share', () => {
  it('reads a bare tool request', () => {
    const answer = classifyForemanAnswer('{"foremanTool":{"name":"read","arguments":{"file_path":"src/a.ts"}}}', tools)
    expect(answer).toEqual({ kind: 'tool', request: { name: 'read', arguments: { file_path: 'src/a.ts' } } })
  })

  /**
   * A direct-inference route has no tool-call channel, so the model fenced its JSON and the
   * review lost its ability to inspect anything: the answer was read as prose, the assessment
   * parser rejected it, and the review continued from a transcript with no evidence in it.
   */
  it('reads a tool request the model wrapped in a fenced block', () => {
    const fenced = '```json\n{"foremanTool":{"name":"grep","arguments":{"pattern":"x"}}}\n```'
    expect(classifyForemanAnswer(fenced, tools)).toEqual({
      kind: 'tool', request: { name: 'grep', arguments: { pattern: 'x' } },
    })
  })

  it('reads a fenced block with no language tag', () => {
    const fenced = '```\n{"foremanTool":{"name":"bash","arguments":{"command":"ls"}}}\n```'
    expect(classifyForemanAnswer(fenced, tools)).toMatchObject({ kind: 'tool', request: { name: 'bash' } })
  })

  it('leaves anything that is not this protocol to the assessment parser', () => {
    // The verdict's own error message is the canonical one; this classifier must not invent
    // a second, differently worded complaint about the same answer.
    expect(classifyForemanAnswer('{"verdict":"ready"}', tools)).toEqual({ kind: 'not-tool' })
    expect(classifyForemanAnswer('not json at all', tools)).toEqual({ kind: 'not-tool' })
    expect(classifyForemanAnswer('["foremanTool"]', tools)).toEqual({ kind: 'not-tool' })
  })

  /**
   * The loop stops inspecting at the inspection cap and at the ceiling, and asks for the
   * verdict with no tools offered. A request that arrives then is not a typo in a tool name:
   * it is a reviewer that will not converge, and the loop has its own diagnosis for that.
   * Throwing a protocol error here lost that diagnosis entirely.
   */
  it('names an inspection requested when no tools were offered', () => {
    const answer = classifyForemanAnswer('{"foremanTool":{"name":"read","arguments":{}}}', [])
    expect(answer.kind).toBe('invalid-tool')
    expect(answer).toMatchObject({ reason: expect.stringContaining('offered no tools') })
  })

  it('names an unknown tool against the table that was offered', () => {
    const answer = classifyForemanAnswer('{"foremanTool":{"name":"run_code","arguments":{}}}', tools)
    expect(answer).toMatchObject({ kind: 'invalid-tool', reason: expect.stringContaining('not one of the offered tools (read, grep, bash)') })
  })

  it('refuses a malformed request instead of reading it as a verdict', () => {
    for (const text of [
      '{"foremanTool":{"name":"read","arguments":[]}}',
      '{"foremanTool":{"name":"read"}}',
      '{"foremanTool":null}',
      '{"foremanTool":{"name":"read","arguments":{}},"verdict":"ready"}',
    ]) {
      expect(classifyForemanAnswer(text, tools).kind).toBe('invalid-tool')
    }
  })

  it('returns nothing for an answer that is neither JSON nor a fence', () => {
    expect(readAnswerJson('```json\nnot json\n```')).toBeUndefined()
  })
})