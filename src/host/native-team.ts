import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { PhysicalRoute, Role, TaskId } from '../contracts.js'
import type { SqliteFusionStore } from '../task/sqlite-store.js'
import { toolSchemas, type ScopedToolService } from './tool-seam.js'
import { realpathSync } from 'node:fs'
import { TeamPool, type TeamPermit } from './team.js'
import { availableHelperRoutes, selectHelperRoute } from './team-routes.js'
import { NativeWorkerTransport } from './native-worker.js'
import { routeTransportName } from './route-transport.js'
import { isFusionProvider } from '../identity.js'

const READ_ONLY = ['read', 'glob', 'grep']
export interface HelperRequest extends Partial<PhysicalRoute> { prompt: string; resume?: string; writes?: readonly string[] }
export interface TeamWorkspace { root: string; authorized: readonly string[]; tools: readonly string[] }
interface HelperRecord {
  taskId: TaskId
  childId: string
  parent: string
  role: Role
  route: PhysicalRoute
  status: string
  activations?: number
  summary?: string
}
interface Reservation {
  parent: Agent
  taskId: TaskId
  permit: TeamPermit
  tools: readonly string[]
  child?: Agent
  valid: () => boolean
}

/** Independent helper activations. Their native settlement notice belongs to
 * the immediate caller, never to the Fusion Worker report protocol. */
export class NativeTeam {
  readonly #reserved = new Map<string, Reservation>()
  readonly #guards = new WeakMap<Agent, () => void>()
  // Register before waiting for a slot, so cancellation also covers queued
  // assignments and route validation, not only already-created children.
  readonly #runs = new Map<TaskId, Map<AbortController, Promise<unknown>>>()
  readonly #unsettled = new Map<string, TeamPermit>()
  readonly #pool: TeamPool
  readonly #transport: NativeWorkerTransport
  constructor(private readonly ctx: Context, private readonly store: SqliteFusionStore, limit = 4) {
    this.#pool = new TeamPool(limit)
    this.#transport = new NativeWorkerTransport(ctx)
  }

  /** An interrupted helper is never silently adopted or replayed. */
  unfinished(taskId: TaskId) {
    return this.store.listDocumentIds(`team:${taskId}:`).flatMap(id => {
      const row = this.store.readDocument(id)!
      const record = row.value as HelperRecord & { writes: readonly string[] }
      if (record.taskId !== taskId || id !== `team:${taskId}:${record.childId}`) throw new Error('Invalid team record ownership')
      return record.status === 'starting' || record.status === 'running' ? [{ id, expectedRevision: row.revision, record }] : []
    })
  }

  inspect(taskId: TaskId, effectsStopped: boolean, evidenceId: string) {
    const updates = this.unfinished(taskId).map(({ id, expectedRevision, record }) => {
      const live = this.ctx.agents.get(SessionId(record.childId))
      if (this.#reserved.has(record.childId) || (live && live.status !== 'idle')) throw new Error('Settle active helpers before recovery')
      if (record.writes.length && !effectsStopped) throw new Error('Confirm interrupted helper file effects have stopped')
      return { id, expectedRevision, value: { ...record, status: 'interrupted', inspectionEvidence: evidenceId, endedAt: new Date().toISOString() } }
    })
    if (updates.length) this.store.writeDocuments(updates)
    for (const update of updates) {
      this.#unsettled.get(update.id)?.release()
      this.#unsettled.delete(update.id)
    }
  }

  usageOwner(child: Agent) {
    const entry = this.#reserved.get(child.id)
    if (!entry || entry.child !== child || child.session.header.parentSession !== entry.parent.id) return undefined
    return { taskId: entry.taskId, role: entry.permit.assignment.parent, helperParent: entry.parent.id }
  }

  activeHelper(taskId: TaskId, id: string) {
    const entry = this.#reserved.get(id)
    return entry?.taskId === taskId && entry.valid() && entry.child?.status === 'running' ? entry.child : undefined
  }

  needsInspection(taskId: TaskId) {
    return [...this.#unsettled.values()].some(permit => permit.assignment.taskId === taskId)
  }

  busy(root: string) { return this.#pool.busy(root) }

  attach(child: Agent) {
    if (!child.id.startsWith('fusion-helper-')) return false
    const reservation = this.#reserved.get(child.id)
    const allowed = () => {
      const active = this.#reserved.get(child.id)
      return active?.child === child && active.valid()
    }
    // An orphaned helper (including after reload) may not run unrestricted.
    const tools = reservation?.tools ?? []
    if (!this.#guards.has(child)) {
      child.ctx.on('agent/pre-step', async (payload, next) =>
        payload.agent === child && allowed() ? next() : { kind: 'reject' }, { prepend: true })
      child.ctx.tools.guard(exec => {
        const reservation = this.#reserved.get(child.id)
        if (!reservation || !allowed() || exec.agent !== child || !reservation.tools.includes(exec.name)) return 'Helper tool is not authorized'
        if (READ_ONLY.includes(exec.name)) return undefined
        const args = exec.arguments as { file_path?: unknown; path?: unknown; sandbox_permissions?: unknown }
        if (typeof args.file_path !== 'string' || args.path !== undefined || args.sandbox_permissions !== undefined) return 'A helper edit requires one relative file_path and no permission escalation'
        try {
          const cwd = child.session.header.cwd
          if (!cwd || realpathSync.native(cwd) !== reservation.permit.assignment.root) return 'Helper workspace mismatch'
          reservation.permit.assertWrite(args.file_path)
        } catch (error) { return String(error) }
        return undefined
      })
    }
    this.#guards.get(child)?.()
    const registered = toolSchemas(child.ctx.tools as unknown as ScopedToolService, child)
    this.#guards.set(child, child.ctx.tools.restrict({ allow: tools.filter(name => registered.some(tool => tool.name === name)) }))
    if (!reservation || reservation.child || reservation.parent.id !== child.session.header.parentSession) return true
    reservation.child = child
    return true
  }

  async stopTask(taskId: TaskId) {
    const runs = this.#runs.get(taskId)
    if (!runs) return
    const pending = [...runs.values()]
    for (const controller of runs.keys()) controller.abort()
    await Promise.allSettled(pending)
    if (this.unfinished(taskId).some(item => item.record.writes.length)) {
      throw new Error('Helper writes are not settled; reconcile before releasing the workspace')
    }
  }

  async routes(parent: Agent, taskId: TaskId, route: PhysicalRoute, signal: AbortSignal, acp?: ReadonlySet<string>, request?: Partial<PhysicalRoute>) {
    const origin = this.store.readDocument(`task-origin:${taskId}`)?.value as { helperPolicy?: string } | undefined
    const inherit = origin?.helperPolicy === 'inherit-v1'
    if (inherit && (routeTransportName(route.provider) || acp?.has(route.provider) || isFusionProvider(route.provider))) throw new Error('该后端不支持本地助手')
    const allowed = availableHelperRoutes(parent, route, acp)
    const routes: PhysicalRoute[] = inherit || request ? [selectHelperRoute(allowed, route, request ?? {}, inherit)] : allowed
    const verified: PhysicalRoute[] = []
    for (const candidate of routes) {
      signal.throwIfAborted()
      try {
        const models = await this.ctx.llm.listModels(candidate.provider)
        if (!models.length) throw new Error('DSH 模型目录未核实')
        if (!models.some(m => m.id === candidate.model)) throw new Error(`模型未注册：${candidate.provider} / ${candidate.model}`)
        await this.ctx.llm.resolveCallConfig({ ...candidate, reasoningEffort: candidate.reasoningEffort ? ReasoningEffortId(candidate.reasoningEffort) : undefined }, signal)
        selectHelperRoute(availableHelperRoutes(parent, route, acp), route, candidate, inherit)
        verified.push(candidate)
      } catch (error) {
        signal.throwIfAborted()
        if (inherit || request) throw error
      }
    }
    return verified
  }

  async run(parent: Agent, role: Role, taskId: TaskId, route: PhysicalRoute, request: HelperRequest,
    signal: AbortSignal, valid: () => boolean, acp?: ReadonlySet<string>, workspace?: TeamWorkspace) {
    const controller = new AbortController()
    const runs = this.#runs.get(taskId) ?? new Map<AbortController, Promise<unknown>>()
    this.#runs.set(taskId, runs)
    const activation = this.#activate(parent, role, taskId, route, request, AbortSignal.any([signal, controller.signal]), valid, acp, workspace)
    runs.set(controller, activation)
    try { return await activation }
    finally {
      runs.delete(controller)
      if (!runs.size) this.#runs.delete(taskId)
    }
  }

  async #activate(parent: Agent, role: Role, taskId: TaskId, route: PhysicalRoute, request: HelperRequest,
    signal: AbortSignal, valid: () => boolean, acp?: ReadonlySet<string>, workspace?: TeamWorkspace) {
    if (!request.prompt.trim() || request.prompt.length > 8000) throw new Error('Specify a bounded, independent helper assignment')
    if (request.resume !== undefined && !/^fusion-helper-[a-f0-9-]{36}$/.test(request.resume)) throw new Error('Invalid helper identity')
    const childId = request.resume ?? `fusion-helper-${randomUUID()}`
    const id = `team:${taskId}:${childId}`
    const prior = this.store.readDocument(id)
    const saved = prior?.value as HelperRecord | undefined
    if (request.resume && (!saved || saved.taskId !== taskId || saved.childId !== childId || saved.parent !== parent.id
      || saved.role !== role || saved.status !== 'completed')) throw new Error('Helper is not a completed assignment owned by this parent and task')
    const writes = request.writes ?? []
    const writeTools = writes.length ? ['edit', 'write'].filter(name => workspace?.tools.includes(name)) : []
    if (writes.length && (!workspace || !writeTools.length || role !== 'worker')) throw new Error('This assignment supports read-only helpers only')
    const tools = [...READ_ONLY.filter(name => !workspace || workspace.tools.includes(name)), ...writeTools]
    const attempt = `team-attempt:${taskId}:${randomUUID()}`
    const submitted = { taskId, role, route, requestedAt: new Date().toISOString(), title: request.prompt.split('\n')[0]!.slice(0, 96) }
    let version = this.store.writeDocument(attempt, 0, { ...submitted, status: 'requested' })
    const queued = this.#pool.queued
    const ticket = this.#pool.acquire({ taskId, parent: role, root: workspace?.root ?? parent.session.header.cwd ?? '',
      authorized: workspace?.authorized ?? [], writes }, signal)
    let slot: TeamPermit | undefined
    let launched = false
    try {
    if (this.#pool.queued > queued) version = this.store.writeDocument(attempt, version, { ...submitted, status: 'queued' })
    const permit = slot = await ticket
    const selected = (await this.routes(parent, taskId, route, signal, acp,
      saved && request.provider === undefined && request.model === undefined && request.reasoningEffort === undefined ? saved.route : request))[0]!
    if (saved && (saved.route.model !== selected.model || saved.route.provider !== selected.provider
      || saved.route.reasoningEffort !== selected.reasoningEffort)) throw new Error('Cannot switch route while resuming a helper')
    const reservation: Reservation = { parent, taskId, permit, tools, valid: () => !signal.aborted && valid() }
    const record = { taskId, childId, parent: parent.id, role, route: selected, activations: (saved?.activations ?? 0) + 1, writes: permit.assignment.writes, startedAt: new Date().toISOString() }
    let registered = false
    let summary: string | undefined
    let accepted = false
    let revision = prior?.revision ?? 0
    try {
      signal.throwIfAborted()
      if (!valid()) throw new Error('Helper assignment is no longer active')
      if (this.#reserved.has(childId)) throw new Error('Helper activation already in progress')
      revision = this.store.writeDocument(id, revision, { ...record, status: 'starting' })
      registered = true
      this.#reserved.set(childId, reservation)
      const brief = writes.length ? `Implement only within ${JSON.stringify(permit.assignment.writes)}. Use canonical workspace-relative file_path with edit/write. No shell, delegation, or permission changes. Report files and findings.\n${request.prompt}`
        : `Read-only analysis; report concise findings with source locations. Do not modify files or delegate.\n${request.prompt}`
      if (saved) {
        // sendMessage may reuse an idle resident instead of emitting agent/created.
        const resident = this.ctx.agents.get(SessionId(childId))
        if (resident) {
          if (resident.status !== 'idle' || resident.session.header.parentSession !== parent.id || !this.#guards.has(resident)) {
            throw new Error('Helper residency requires reconciliation')
          }
          this.attach(resident)
        }
        await this.#transport.continue(parent, childId, `New assignment. Prior permissions have expired. ${brief}`, signal)
      } else {
        await this.#transport.start(parent, { childId, label: childId, route: selected, brief,
          persona: 'Scoped Fusion helper', allowedTools: tools }, signal)
        accepted = true
      }
      const child = reservation.child
      if (!child) throw new Error('Helper activation missing its guarded scope')
      launched = true
      version = this.store.writeDocument(attempt, version, { ...submitted, route: selected, status: 'started' })
      revision = this.store.writeDocument(id, revision, { ...record, status: 'running', title: submitted.title })
      const abort = () => this.ctx.subagents.interrupt(child.id, { kind: 'ancestor', agent: parent })
      signal.addEventListener('abort', abort, { once: true })
      try {
        if (signal.aborted) abort()
        await child.whenIdle()
        signal.throwIfAborted()
        const events = child.session.snapshotEvents()
        const end = events.findLast(e => e.type === 'turn/end')
        if (end?.type !== 'turn/end' || end.data.reason.kind !== 'completed') throw new Error(`Helper did not complete its turn: ${end?.data.reason.kind ?? 'missing end'}`)
        const last = events.findLast(e => e.type === 'assistant/message' && e.data.turn === end.data.turn)
        if (last?.type !== 'assistant/message') throw new Error('Helper stopped without an assistant response')
        const text = last.data.message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
        if (!text.trim()) throw new Error('Helper stopped without findings')
        summary = text.slice(0, 2000)
        return { childId, route: selected, findings: text.slice(0, 8000), truncated: text.length > 8000 }
      } finally { signal.removeEventListener('abort', abort) }
    } finally {
      // Losing a concurrent resume must not revoke the winning activation.
      if (this.#reserved.get(childId) === reservation) this.#reserved.delete(childId)
      try {
        const child = reservation.child
        if (child && child.status !== 'idle') {
          this.ctx.subagents.interrupt(child.id, { kind: 'ancestor', agent: parent })
          await child.whenIdle()
        }
        if (accepted) await this.#transport.release(parent, childId)
        if (registered && saved && !launched && !reservation.child) this.store.writeDocument(id, revision, saved)
        else if (registered) this.store.writeDocument(id, revision,
          { ...record, launched, title: submitted.title, ...(summary ? { summary } : {}), status: summary ? 'completed' : signal.aborted ? 'cancelled' : 'failed', endedAt: new Date().toISOString() })
      } catch (error) {
        // Uncertain writer teardown must not admit the next queued writer.
        // Only explicit inspection may release the quarantined permit.
        if (registered && writes.length) {
          this.#unsettled.set(id, permit)
          for (const controller of this.#runs.get(taskId)?.keys() ?? []) controller.abort()
        }
        throw error
      }
    }
    } catch (error) {
      if (!launched) {
        const message = String(error)
        const reason = /未授权|允许列表/.test(message) ? 'unauthorized' : /未注册/.test(message) ? 'unregistered'
          : /未核实/.test(message) ? 'unverified' : /不支持/.test(message) ? 'unsupported' : /inherit|switch route/.test(message) ? 'mismatch'
          : /429|rate.limit/i.test(message) ? 'limited' : 'failed'
        this.store.writeDocument(attempt, version, { ...submitted, status: signal.aborted ? 'cancelled' : reason })
      }
      throw error
    } finally {
      if (slot && this.#unsettled.get(id) !== slot) slot.release()
    }
  }
}
