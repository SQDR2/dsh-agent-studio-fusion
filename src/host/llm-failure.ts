/**
 * Raise an LLM failure whose code this plugin owns.
 *
 * DSH 0.3.0 narrowed `LlmError`'s constructor to `BuiltinLlmFailureCode`, the
 * closed set the runtime itself raises, while `LlmFailure.code` stayed an open
 * string for codes a provider chooses. `LlmError.fromFailure` is the documented
 * way to raise one of those, and it keeps the provider facts the runtime stores
 * beside the live error, so Antigravity, ACP and the Fusion-side codes all go
 * through here instead of the constructor.
 *
 * 0.2.x accepted the code string directly and has no `fromFailure`, so the
 * constructor stays as the fallback for those releases.
 */

import { LlmError } from '@deepseek-ai/dsh-llm'

/** The 0.3.0+ factory, absent on 0.2.x declarations. */
interface FailureFactory {
  fromFailure?: (failure: { message: string; code: string }, options?: ErrorOptions) => LlmError
}

/**
 * @param message - non-empty human-readable failure summary.
 * @param code - this provider's stable machine code, built-in or provider-owned.
 * @param options - optional cause.
 * @returns the error to throw from an adapter or stream.
 */
export function llmFailure(message: string, code: string, options?: ErrorOptions): LlmError {
  const factory = LlmError as unknown as FailureFactory
  if (typeof factory.fromFailure === 'function') return factory.fromFailure({ message, code }, options)
  return new LlmError(message, code as never, options)
}
