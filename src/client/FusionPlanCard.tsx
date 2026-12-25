import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { FUSION_API_PATH } from '../identity.js'
import { tr, useLang } from './i18n.js'

interface ReviewIdentity { sessionId: string; taskId: string; revision: number; digest: string }
interface ImplementationPlan extends Partial<ReviewIdentity> { id: string; text: string; goals: boolean }
type Review = ImplementationPlan & ReviewIdentity
type Decision = 'approve' | 'feedback' | 'cancel'
const statuses = ['pending', 'approved', 'feedback', 'cancelled', 'expired'] as const
type Status = typeof statuses[number]

function canReview(plan: ImplementationPlan): plan is Review {
  return [plan.sessionId, plan.taskId, plan.digest].every(value => typeof value === 'string' && value.trim())
    && typeof plan.revision === 'number' && Number.isSafeInteger(plan.revision) && plan.revision > 0
}
declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap { 'fusion-implementation-plan': ImplementationPlan }
}

function planOf(event: { type: string; data?: unknown }): ImplementationPlan | undefined {
  if (event.type !== 'plugin:dsh-agent-studio-fusion/plan') return
  const data = event.data as Partial<ImplementationPlan> | null
  if (typeof data?.id === 'string' && data.id && typeof data.text === 'string' && typeof data.goals === 'boolean') return data as ImplementationPlan
}

export const planDefinition: ConversationNodeDefinition<ImplementationPlan> = {
  kind: 'fusion-implementation-plan', target: 'chat',
  match(event) {
    const plan = planOf(event)
    return plan ? { id: plan.id, role: 'start' } : null
  },
  start: (_, match) => planOf(match.event)!,
  update: context => context.state,
  buildViewNode(context) {
    const start = context.start
    if (!start || !context.state) return null
    return { key: context.key, kind: 'fusion-implementation-plan', target: 'chat', id: context.id,
      anchorSeq: start.event.seq, location: start.location, visibility: 'visible', data: context.state } satisfies ChatNode<'fusion-implementation-plan'>
  },
}

// Elect one mounted chat anchor before paint, including overlapping virtual rows.
// Only the elected row fetches the decision or offers actions. The header uses
// the public identity; the digest stays in the bound card and its decision POST.
const anchors = new Map<string, Set<{ current: HTMLDetailsElement | null }>>()
const observers = new Set<() => void>()
function subscribe(notify: () => void) { observers.add(notify); return () => { observers.delete(notify) } }
function anchorKey(plan: ImplementationPlan | ReviewIdentityWithoutDigest) {
  return JSON.stringify([plan.sessionId, plan.taskId, plan.id, plan.revision])
}
export function usePlanAnchor(identity: ReviewIdentityWithoutDigest) {
  const key = anchorKey(identity)
  return useSyncExternalStore(subscribe, () => anchors.get(key)?.values().next().value, () => undefined)
}
function ChatPlan({ plan }: { plan: Review }) {
  const key = anchorKey(plan), ref = useRef<HTMLDetailsElement>(null)
  const owner = usePlanAnchor(plan)
  useLayoutEffect(() => {
    const rows = anchors.get(key) ?? new Set<typeof ref>()
    anchors.set(key, rows)
    rows.add(ref)
    observers.forEach(notify => notify())
    return () => {
      rows.delete(ref)
      if (!rows.size) anchors.delete(key)
      observers.forEach(notify => notify())
    }
  }, [key])
  return owner === ref ? <Plan plan={plan} anchor={ref} /> : null
}
export function FusionPlanCard({ node }: { node: ChatNode<'fusion-implementation-plan'> }) {
  const plan = node.data
  return canReview(plan) ? <ChatPlan key={`${anchorKey(plan)}:${plan.digest}`} plan={plan} /> : <Plan plan={plan} />
}

/** On-demand fallback independent of chat replay. */
export function PendingPlan({ sessionId, taskId, id, revision }: ReviewIdentityWithoutDigest) {
  const lang = useLang()
  const [card, setCard] = useState<Review>()
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const query = new URLSearchParams({ view: 'implementation-plan', sessionId, taskId, id, card: '1' })
    const timer = setTimeout(() => controller.abort(), 10000)
    let live = true
    setFailed(false)
    void fetch(`${FUSION_API_PATH}?${query}`, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Unavailable')
        const { status, card } = await response.json()
        if (status !== 'pending' || !card || !canReview(card) || card.sessionId !== sessionId || card.taskId !== taskId
          || card.id !== id || card.revision !== revision || typeof card.text !== 'string' || typeof card.goals !== 'boolean') throw new Error('Expired')
        if (live) setCard(card)
      }).catch(() => { if (live) setFailed(true) }).finally(() => clearTimeout(timer))
    return () => { live = false; clearTimeout(timer); controller.abort() }
  }, [sessionId, taskId, id, revision, retry])
  if (card && card.id === id && card.sessionId === sessionId && card.taskId === taskId && card.revision === revision) {
    return <Plan key={id} plan={card} />
  }
  return <div role="status">{tr(lang, 'Fusion · 等待确认', 'Fusion · Awaiting approval')} · v{revision} {failed &&
    <button type="button" onClick={() => setRetry(n => n + 1)}>{tr(lang, '计划已变化或暂时不可用，重试', 'Plan changed or unavailable. Retry')}</button>}</div>
}
type ReviewIdentityWithoutDigest = Omit<ReviewIdentity, 'digest'> & { id: string }

/**
 * One decision per full card identity (session, task, id, revision, digest),
 * shared across every mounted copy of the card (chat row and fallback overlay).
 * A fallback that unmounts mid-POST still reports the outcome, and a surviving
 * card sees the in-flight submission instead of posting the decision twice.
 */
interface SharedDecision { posting: boolean; unknown: boolean; status?: Status }
const decisions = new Map<string, SharedDecision>()
const mounted = new Map<string, number>()
const decisionListeners = new Set<() => void>()
const EMPTY_DECISION: SharedDecision = { posting: false, unknown: false }
const decisionKey = (plan: ImplementationPlan) => JSON.stringify([plan.sessionId, plan.taskId, plan.id, plan.revision, plan.digest])
function subscribeDecision(listener: () => void) { decisionListeners.add(listener); return () => { decisionListeners.delete(listener) } }
function readDecision(key: string): SharedDecision { return decisions.get(key) ?? EMPTY_DECISION }
/**
 * Keep an entry while a copy is mounted, a POST is in flight or its outcome is
 * unknown, and keep durable terminal answers so a remount shows them at once.
 * Only idle pending entries are dropped, and the map is capped oldest-first.
 */
function pruneDecision(key: string) {
  const entry = decisions.get(key)
  if (entry && !mounted.get(key) && !entry.posting && !entry.unknown) decisions.delete(key)
  // Cap the map by dropping idle entries only: an in-flight or uncertain
  // submission must survive until it settles, whatever the map size.
  if (decisions.size <= 64) return
  for (const [candidate, value] of decisions) {
    if (decisions.size <= 64) break
    if (mounted.get(candidate) || value.posting || value.unknown) continue
    decisions.delete(candidate)
  }
}
/** Drop a terminal answer once no copy is mounted, so the next mount re-reads. */
function releaseTerminal(key: string) {
  const entry = decisions.get(key)
  if (!entry || mounted.get(key) || entry.posting || entry.unknown || !entry.status || entry.status === 'pending') return
  decisions.delete(key)
  decisionListeners.forEach(listener => listener())
}
function patchDecision(key: string, patch: Partial<SharedDecision>) {
  const next = { ...readDecision(key), ...patch }
  // A durable terminal answer ends any in-flight or uncertain submission.
  if (next.status && next.status !== 'pending') next.posting = false
  decisions.set(key, next)
  decisionListeners.forEach(listener => listener())
  pruneDecision(key)
}

function PlanPath({ path }: { path: string }) {
  const name = path.split(/[\\/]/).pop() || path
  const [shown, setShown] = useState(false)
  const lang = useLang()
  return <button className="fusion-plan-path" type="button" aria-expanded={shown} title={path}
    aria-label={`${shown ? tr(lang, '收起路径', 'Collapse path') : tr(lang, '展开路径', 'Expand path')}: ${path}`}
    onClick={() => setShown(value => !value)}><code>{shown ? path : `…/${name}`}</code></button>
}

function Inline({ text }: { text: string }) {
  // Inline emphasis excludes underscores to keep identifiers, globs, and commands literal.
  const parts = text.split(/(`[^`]*`|\*\*[^*]+\*\*)/g)
  return <>{parts.map((part, index) => {
    const code = /^`([^`]*)`$/.exec(part)
    if (code) {
      const path = code[1]!
      return path.length > 36 && !/\s|:\/\//.test(path) && /[\\/][^\\/]+$/.test(path) ? <PlanPath key={index} path={path} /> : <code key={index}>{path}</code>
    }
    if (/^\*\*.*\*\*$/.test(part)) return <strong key={index}>{part.slice(2, -2)}</strong>
    return part
  })}</>
}

function PlanText({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  let fenced = false, code: string[] = [], list: string[] = []
  let start: number | undefined
  const flushList = () => {
    if (!list.length) return
    const items = list.map((item, index) => <li key={index}><Inline text={item} /></li>)
    blocks.push(start === undefined ? <ul key={blocks.length}>{items}</ul> : <ol key={blocks.length} start={start}>{items}</ol>)
    list = []
  }
  const flushCode = () => { if (code.length) { blocks.push(<pre key={`code-${blocks.length}`}><code>{code.join('\n')}</code></pre>); code = [] } }
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      flushList()
      if (fenced) flushCode()
      fenced = !fenced
      continue
    }
    if (fenced) { code.push(line); continue }
    const item = /^\s*(?:(\d+)\.|[-*+•])\s+(.+)$/.exec(line)
    if (item) {
      const number = item[1] === undefined ? undefined : Number(item[1])
      if ((start === undefined) !== (number === undefined)) flushList()
      if (!list.length) start = number
      list.push(item[2]!)
      continue
    }
    flushList()
    if (!line.trim()) continue
    const scope = /^(修改范围|Scope)[:：]\s*(.+)$/.exec(line)
    if (scope) {
      const paths = scope[2]!.split(', ')
      blocks.push(<details key={blocks.length}><summary>{scope[1]} · {paths.length}</summary>
        <ul>{paths.map((path, index) => <li key={index}><code>{path}</code></li>)}</ul></details>)
      continue
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line) || /^(验收|Acceptance|Requirements and constraints|要求与约束)[:：]?$/.exec(line)
    if (heading) { blocks.push(<h3 key={`heading-${blocks.length}`}><Inline text={heading[2] ?? heading[1]!} /></h3>); continue }
    blocks.push(<p key={`paragraph-${blocks.length}`}><Inline text={line} /></p>)
  }
  if (fenced) flushCode(); flushList()
  return <div className="fusion-plan-rendered">{blocks}</div>
}

function Plan({ plan, anchor }: { plan: ImplementationPlan; anchor?: { current: HTMLDetailsElement | null } }) {
  const lang = useLang()
  const [open, setOpen] = useState(true)
  const [feedback, setFeedback] = useState('')
  const [readFailed, setReadFailed] = useState(false)
  const [raw, setRaw] = useState(false)
  const request = useRef<(decision?: Decision, feedback?: string) => void>(() => {})
  const reviewable = canReview(plan)
  const { sessionId, taskId, id, revision, digest } = plan
  const key = reviewable ? decisionKey(plan) : ''
  const shared = useSyncExternalStore(subscribeDecision, () => readDecision(key), () => EMPTY_DECISION)
  const status = shared.status
  const busy = shared.posting
  // An interrupted POST leaves the outcome unknown until a fresh GET confirms it.
  const failed = readFailed || shared.unknown
  useEffect(() => {
    if (!key) return
    mounted.set(key, (mounted.get(key) ?? 0) + 1)
    return () => {
      const left = (mounted.get(key) ?? 1) - 1
      if (left > 0) mounted.set(key, left)
      else { mounted.delete(key); pruneDecision(key) }
    }
  }, [key])
  // A durable terminal answer from another tab/revision is shown once, then
  // released when this copy unmounts so a later mount re-reads the Host.
  useEffect(() => () => { if (key) releaseTerminal(key) }, [key])
  useEffect(() => {
    if (!reviewable || !sessionId || !taskId) return
    const query = new URLSearchParams({ view: 'implementation-plan', sessionId, taskId, id })
    const initial = readDecision(key)
    let active = true, pending = initial.status === 'pending', terminal = !!initial.status && initial.status !== 'pending'
    let timer: ReturnType<typeof setTimeout> | undefined, current: AbortController | undefined, currentIsPost = false
    const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
    const run = async (decision?: Decision, feedback?: string) => {
      const known = readDecision(key)
      if (!active || terminal || (decision && !pending)) return
      // Never act on an outcome already known: a terminal answer needs no read,
      // and an unknown POST outcome is only resolved by a GET, never a new POST.
      if (known.status && known.status !== 'pending') return
      if (decision && known.unknown) return
      if (known.posting) {
        // Another mounted copy is submitting: poll so a remount during the POST
        // is never stuck on "submitting" or "unknown" once it settles.
        if (!decision) timer = setTimeout(() => { void run() }, 500)
        return
      }
      clearTimeout(timer)
      current?.abort()
      const controller = new AbortController()
      current = controller
      currentIsPost = Boolean(decision)
      if (decision) patchDecision(key, { posting: true })
      const timeout = setTimeout(() => controller.abort(), 15000)
      try {
        const response = await fetch(decision ? FUSION_API_PATH : `${FUSION_API_PATH}?${query}`, {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
          ...(decision ? { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'implementation-plan', sessionId, taskId, id, revision, digest, decision,
              ...(decision === 'feedback' ? { feedback } : {}) }) } : { method: 'GET' }),
        })
        if (!response.ok) throw new Error('Plan request failed')
        const result = await response.json() as { status?: Status }
        if (!result.status || !statuses.includes(result.status)) throw new Error('Unknown plan status')
        // Record the durable answer before checking mount state: an unmounted
        // copy still tells the surviving card what the Host actually recorded.
        // A GET is only a hint: it neither clears an in-flight POST nor reverts
        // a durable terminal answer another copy already observed.
        if (decision) patchDecision(key, { posting: false, unknown: false, status: result.status })
        else {
          const known = readDecision(key)
          if (!known.posting && (!known.status || known.status === 'pending')) patchDecision(key, { unknown: false, status: result.status })
        }
        if (!active || current !== controller) return
        pending = result.status === 'pending'
        terminal = !pending
        setReadFailed(false)
        if (terminal) setOpen(false)
      } catch {
        if (decision) patchDecision(key, { posting: false, unknown: true })
        if (!active || current !== controller) return
        pending = false
        setReadFailed(true)
      } finally {
        clearTimeout(timeout)
        if (current === controller) current = undefined
        if (active && !terminal && visible()) timer = setTimeout(() => { void run() }, readDecision(key).status === 'pending' ? 2500 : 5000)
      }
    }
    request.current = run
    const refresh = () => {
      if (!visible()) clearTimeout(timer)
      else if (!current) void run()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      active = false
      clearTimeout(timer)
      // Never abort an in-flight POST on unmount: the Host may already have
      // recorded the decision. Its own 15s timeout still bounds it, and any
      // surviving or remounted copy polls/reads the shared outcome.
      if (current && !currentIsPost) current.abort()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh)
    }
  }, [reviewable, sessionId, taskId, id, revision, digest, key])

  const labels = {
    pending: tr(lang, '等待确认', 'Awaiting approval'), approved: tr(lang, '已确认', 'Approved'),
    feedback: tr(lang, '已提交修改意见', 'Feedback sent'), cancelled: tr(lang, '已取消', 'Cancelled'),
    expired: tr(lang, '已失效', 'Expired'),
  }
  const label = failed ? tr(lang, '状态未知', 'Status unknown') : busy ? tr(lang, '提交中…', 'Submitting…')
    : status ? labels[status] : tr(lang, '读取中…', 'Loading…')
  const button = { padding: '7px 12px', font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-button-elevated-fill)',
    border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, cursor: 'pointer' }
  return <details ref={anchor} open={open} onToggle={event => setOpen(event.currentTarget.open)}
    style={{ marginBlock: 12, padding: 12, border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8 }}>
    <style>{`
      .fusion-plan-rendered{overflow-wrap:anywhere;line-height:1.65;font-size:14px}
      .fusion-plan-rendered h3{font-size:1.06em;margin:16px 0 6px;font-weight:600}
      .fusion-plan-rendered p,.fusion-plan-rendered :is(ul,ol){margin:6px 0}
      .fusion-plan-rendered :is(ul,ol){padding-inline-start:24px}
      .fusion-plan-rendered ul{list-style:disc}.fusion-plan-rendered ol{list-style:decimal}
      .fusion-plan-rendered li{margin:4px 0}.fusion-plan-rendered summary{cursor:pointer;font-weight:600}
      .fusion-plan-rendered code,.fusion-plan-rendered pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--dsw-alias-button-elevated-fill);padding:2px 4px;border-radius:4px}
      .fusion-plan-rendered code{font-size:.92em}.fusion-plan-rendered pre{padding:8px}
      .fusion-plan-path{font:inherit;max-width:100%;text-align:start;color:var(--dsw-alias-brand-primary);border:0;background:none;padding:0;cursor:pointer}
    `}</style>
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{tr(lang, 'Lead 实施计划', 'Lead implementation plan')}
      {reviewable && <span role="status" style={{ marginInlineStart: 8, fontWeight: 400 }}>v{revision} · {label}</span>}
    </summary>
    <label style={{ display: 'block', marginTop: 8, fontWeight: 400 }}><input type="checkbox" checked={raw} onChange={event => setRaw(event.currentTarget.checked)} /> {tr(lang, '显示原文', 'Show raw text')}</label>
    <div style={{ overflowWrap: 'anywhere', maxHeight: '40vh', overflow: 'auto', marginTop: 4 }} tabIndex={0}>
      {raw ? <pre style={{ whiteSpace: 'pre-wrap', margin: '8px 0' }}>{plan.text}</pre> : <PlanText text={plan.text} />}
    </div>
    {!plan.goals && <small>{tr(lang, '宿主未提供 Goal 服务，使用普通工单。', 'Host Goal service unavailable. Using a regular work order.')}</small>}
    {failed && <p role="alert">{tr(lang, '无法确认计划状态，将自动重试。', 'Could not confirm plan status. Retrying automatically.')} <button type="button" style={button} onClick={() => request.current()}>{tr(lang, '刷新状态', 'Refresh status')}</button></p>}
    {status === 'pending' && <fieldset disabled={busy || failed} style={{ border: 0, padding: 0, margin: '12px 0 0', minWidth: 0 }}>
      <label>{tr(lang, '修改意见（可选）', 'Feedback (optional)')}
        <textarea rows={2} value={feedback} onChange={event => setFeedback(event.currentTarget.value)}
          style={{ ...button, cursor: 'text', display: 'block', width: '100%', boxSizing: 'border-box', marginBlock: 8, resize: 'vertical' }} />
      </label>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" style={{ ...button, borderColor: 'var(--dsw-alias-brand-primary)', fontWeight: 600 }} onClick={() => request.current('approve')}>{tr(lang, '确认并执行', 'Approve and run')}</button>
        <button type="button" style={button} disabled={!feedback.trim()} onClick={() => request.current('feedback', feedback.trim())}>{tr(lang, '提交修改意见', 'Send feedback')}</button>
        <button type="button" style={button} onClick={() => request.current('cancel')}>{tr(lang, '取消', 'Cancel')}</button>
      </div>
    </fieldset>}
  </details>
}
