import { lstatSync, realpathSync } from 'node:fs'
import { grantOf, pathAllowed, workspacePath } from './workspace.js'

/** Identities and grants come from the Host, not the assistant's prompt. */
export interface TeamAssignment {
  taskId: string
  parent: 'lead' | 'worker'
  root: string
  authorized: readonly string[]
  writes: readonly string[]
}

export interface TeamPermit {
  readonly assignment: Readonly<TeamAssignment>
  assertWrite(path: string): void
  /** Release only after the native activation and its effects have settled. */
  release(): void
}

function checkedPath(root: string, path: string) {
  if (realpathSync.native(root) !== root) throw new Error('Team workspace identity changed')
  const absolute = workspacePath(root, path)
  try {
    const stat = lstatSync(absolute)
    if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Team writes require an unaliased regular file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Conservative conflict comparison; it must never broaden a grant. */
function overlaps(a: string, b: string) {
  const left = a.normalize('NFC').toLowerCase(), right = b.normalize('NFC').toLowerCase()
  return pathAllowed(left, [right]) || pathAllowed(right, [left])
}

interface Ticket {
  assignment: TeamAssignment
  signal: AbortSignal
  admit(permit: TeamPermit): void
  reject(reason: unknown): void
  cancel(): void
}

/** One pool per Fusion coordinator. Queued work owns no path or slot. No
 * automatic release on cancellation: an interrupted tool may still be writing. */
export class TeamPool {
  readonly #queue: Ticket[] = []
  readonly #active = new Set<Ticket>()
  constructor(readonly limit = 4) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid helper concurrency limit')
  }

  get active() { return this.#active.size }
  get queued() { return this.#queue.length }

  async acquire(input: TeamAssignment, signal: AbortSignal): Promise<TeamPermit> {
    signal.throwIfAborted()
    if (input.parent !== 'worker' && input.writes.length) throw new Error('Lead helpers are read-only')
    const writes = Object.freeze([...new Set(input.writes.map(grantOf))])
    const authorized = Object.freeze(input.authorized.map(grantOf))
    for (const path of writes) {
      if (!pathAllowed(path, authorized)) throw new Error('Helper write grant outside the work order')
      checkedPath(input.root, path)
    }
    const assignment = Object.freeze({ ...input, authorized, writes })
    return new Promise((admit, reject) => {
      const ticket: Ticket = { assignment, signal, admit, reject, cancel: () => {
        const i = this.#queue.indexOf(ticket)
        if (i < 0) return
        this.#queue.splice(i, 1)
        reject(signal.reason)
      } }
      this.#queue.push(ticket)
      signal.addEventListener('abort', ticket.cancel, { once: true })
      this.#drain()
    })
  }

  /** Unknown-scope commands, including formatters, conflict with every writer. */
  busy(root: string, path?: string) {
    return [...this.#active].some(({ assignment }) => assignment.root === root
      && assignment.writes.some(grant => path === undefined || overlaps(grant, path)))
  }

  #drain() {
    for (const ticket of [...this.#queue]) {
      if (this.active >= this.limit) break
      const { assignment, signal } = ticket
      const { root, writes } = assignment
      if (writes.some(path => this.busy(root, path))) continue
      this.#queue.splice(this.#queue.indexOf(ticket), 1)
      signal.removeEventListener('abort', ticket.cancel)
      try {
        signal.throwIfAborted()
        for (const path of writes) checkedPath(root, path)
      } catch (error) { ticket.reject(error); continue }
      this.#active.add(ticket)
      ticket.admit({ assignment, assertWrite: raw => {
        signal.throwIfAborted()
        if (!this.#active.has(ticket)) throw new Error('Helper write lease expired')
        const path = grantOf(raw)
        if (path !== raw || !pathAllowed(path, writes)) throw new Error('Write outside the assigned helper paths')
        checkedPath(root, path)
      }, release: () => {
        if (this.#active.delete(ticket)) this.#drain()
      } })
    }
  }
}
