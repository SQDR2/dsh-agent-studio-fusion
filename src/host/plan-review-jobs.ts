/**
 * Plan reviews that outlive the Lead's tool call.
 *
 * A review used to run inside `fusion_delegate`, so the Lead's whole turn waited for it and a
 * wall clock had to decide when to give up. That is the wrong shape for a code audit: the
 * reviewer is doing work, and the user can see the session is busy, so the review should end
 * on its own verdict rather than on the Lead's patience.
 *
 * This registry is the missing lifecycle. A dispatched review owns an `AbortController` and
 * a slot keyed by task, so:
 *
 * - the verdict can be recorded after the tool call that asked for it has already returned;
 * - the task knows a review is still running, and a second candidate cannot start a competing
 *   one;
 * - a stop (task stop, reconciliation) has one handle to abort instead of a detached promise
 *   nobody owns;
 * - a repeated `fusion_delegate` for the same candidate is answered with "already running"
 *   instead of starting the audit twice.
 *
 * The registry lives on the plugin's context rather than on one coordinator instance: an HMR
 * replacement constructs a fresh coordinator over the SAME Host, and the review that has to be
 * finished or cancelled is the one the previous instance started. A per-instance map would
 * strand it, which is exactly the failure the receipts map in `native-worker.ts` exists to
 * avoid.
 *
 * It holds nothing durable. A pending review is durable in the ledger (`pendingPlanReview`),
 * and after a Host restart the next `fusion_resume_plan` re-dispatches it from the saved plan
 * input.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { TaskId } from '../contracts.js'

export interface PlanReviewJob {
  readonly taskId: TaskId
  readonly workOrderId: string
  readonly round: number
  readonly controller: AbortController
}const jobsByContext = new WeakMap<Context, PlanReviewJobs>()

/** The registry this Host shares with every coordinator it constructs. */
export function planReviewJobs(ctx: Context): PlanReviewJobs {
  const existing = jobsByContext.get(ctx)
  if (existing) return existing
  const created = new PlanReviewJobs()
  jobsByContext.set(ctx, created)
  return created
}

export class PlanReviewJobs {
  readonly #jobs = new Map<string, PlanReviewJob>()
  /**
   * The detached work of each running job.
   *
   * Aborting a review is a request, not a result: the review still has to finish its stream,
   * write its `plan-review/unavailable` record and wake the Lead. Closing the Host used to
   * only abort, so the store could be shut while that write was still in flight — the settle
   * path then failed against a closed database and the task kept a pending review nobody would
   * ever resume. {@link settled} is what a close awaits.
   */
  readonly #running = new Map<string, Promise<void>>()

  get(taskId: TaskId): PlanReviewJob | undefined {
    return this.#jobs.get(taskId)
  }

  /**
   * Reserve the slot before the review starts.
   *
   * Returns false when this task already has a running review: the caller must not start a
   * second one, because two reviews of two candidates would both record a verdict for the
   * same pending round.
   */
  start(job: PlanReviewJob): boolean {
    if (this.#jobs.has(job.taskId)) return false
    this.#jobs.set(job.taskId, job)
    return true
  }

  /** Record the detached work a started job owns, so a close can wait for it. */
  attach(job: PlanReviewJob, work: Promise<void>): void {
    this.#running.set(job.taskId, work)
    // The cleanup chain must not report a failed review as an unhandled rejection: the failure
    // is already logged where it happened, and this registry only owns the lifetime.
    void work.finally(() => {
      if (this.#running.get(job.taskId) === work) this.#running.delete(job.taskId)
    }).catch(() => undefined)
  }

  /** Resolve when every running review has settled (or been abandoned), never rejecting. */
  async settled(): Promise<void> {
    while (this.#running.size) await Promise.allSettled([...this.#running.values()])
  }

  /** Release only the job that is still recorded; a superseded job must not free its slot. */
  finish(job: PlanReviewJob): void {
    if (this.#jobs.get(job.taskId) === job) this.#jobs.delete(job.taskId)
  }

  /** Abort the running review for one task. Returns false when nothing was running. */
  cancel(taskId: TaskId, reason: string): boolean {
    const job = this.#jobs.get(taskId)
    if (!job || job.controller.signal.aborted) return false
    job.controller.abort(reason)
    return true
  }

  /** Abort every running review; used when the Host is closing. */
  cancelAll(reason: string): void {
    for (const job of this.#jobs.values()) job.controller.abort(reason)
  }
}
