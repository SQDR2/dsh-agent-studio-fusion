/**
 * The text protocol a non-tool-calling route uses to run inspections.
 *
 * A direct-inference route (Antigravity) and an ACP agent both answer with plain text, so the
 * Foreman asks for one inspection at a time by returning exactly one JSON object:
 * `{"foremanTool":{"name":…,"arguments":{…}}}`. Reading that object is the whole protocol,
 * and it is shared here because both transports have to agree on what they accept — a shape
 * one route tolerates and the other rejects is a review that works on one model and silently
 * fails on the next.
 */

/** The subset of a tool schema this protocol needs: only the names may be requested. */
interface NamedTool {
  readonly name: string
}

/** A tool request the review loop can dispatch. */
export interface ForemanToolRequest {
  readonly name: string
  readonly arguments: Record<string, unknown>
}

/**
 * Read a model answer as either a tool request or an assessment.
 *
 * `kind: 'not-tool'` means the answer is not this protocol at all — the assessment parser owns
 * it, and its error message is the canonical one. `kind: 'invalid-tool'` means the answer
 * *claims* to be a tool request and is malformed: the caller reports it as a protocol error
 * rather than sending it on to be read as a verdict, because `{"foremanTool":…}` can never be
 * a valid assessment and the reviewer needs to hear what was wrong with the request.
 */
export type ForemanAnswer =
  | { kind: 'tool'; request: ForemanToolRequest }
  | { kind: 'not-tool' }
  | { kind: 'invalid-tool'; reason: string }

/**
 * The JSON object an answer carries, tolerating one fenced block around it.
 *
 * Models wrap JSON in ```json fences constantly, and a direct-inference route has no
 * tool-call channel to bypass that habit. The *assessment* parser stays strict about the
 * whole answer — a verdict surrounded by prose is still refused — but the tool protocol
 * accepts the fence, because rejecting it does not make the reviewer more careful: it silently
 * ends its ability to inspect anything, and the review continues from a transcript with no
 * evidence in it.
 */
export function readAnswerJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed)
  for (const candidate of fenced ? [fenced[1]!.trim(), trimmed] : [trimmed]) {
    try { return JSON.parse(candidate) } catch { /* try the next shape */ }
  }
  return undefined
}

/**
 * Classify one model answer against the inspection protocol.
 *
 * `tools` is the table the request advertised. An empty table is not a licence to invent a
 * call: it means the loop has already stopped inspecting (it is waiting for the verdict, or
 * asking for a repaired one), and the call is reported as a request for a tool that was not
 * offered — which the review loop turns into the non-convergence diagnosis it already has.
 */
export function classifyForemanAnswer(text: string, tools: readonly NamedTool[] | undefined): ForemanAnswer {
  const parsed = readAnswerJson(text)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'not-tool' }
  if (!('foremanTool' in parsed)) return { kind: 'not-tool' }
  const record = parsed as { foremanTool?: unknown }
  const offered = tools ?? []
  if (Object.keys(record).length !== 1) {
    return { kind: 'invalid-tool', reason: 'the answer carried more than the single "foremanTool" key' }
  }
  const call = record.foremanTool as { name?: unknown; arguments?: unknown } | null
  if (!call || typeof call !== 'object' || typeof call.name !== 'string') {
    return { kind: 'invalid-tool', reason: '"foremanTool" must be an object with a string "name"' }
  }
  if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
    return { kind: 'invalid-tool', reason: `"foremanTool.arguments" for "${call.name}" must be a JSON object` }
  }
  if (!offered.some(tool => tool.name === call.name)) {
    // Naming the situation rather than the request: the reviewer is at a point where the table
    // is empty, which is a different problem from a typo in a tool name.
    return offered.length === 0
      ? { kind: 'invalid-tool', reason: `inspection "${call.name}" was requested while the Host asked for the assessment and offered no tools` }
      : { kind: 'invalid-tool', reason: `inspection "${call.name}" is not one of the offered tools (${offered.map(tool => tool.name).join(', ')})` }
  }
  return { kind: 'tool', request: { name: call.name, arguments: call.arguments as Record<string, unknown> } }
}
