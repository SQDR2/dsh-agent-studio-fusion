import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { useEffect, useRef, useState, type ReactNode } from 'react'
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

export function FusionPlanCard({ node }: { node: ChatNode<'fusion-implementation-plan'> }) {
  const plan = node.data
  const key = JSON.stringify([plan.sessionId, plan.taskId, plan.id, plan.revision, plan.digest])
  return <Plan key={key} plan={plan} />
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

function Plan({ plan }: { plan: ImplementationPlan }) {
  const lang = useLang()
  const [open, setOpen] = useState(true)
  const [feedback, setFeedback] = useState('')
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [raw, setRaw] = useState(false)
  const request = useRef<(decision?: Decision, feedback?: string) => void>(() => {})
  const reviewable = canReview(plan)
  const { sessionId, taskId, id, revision, digest } = plan
  useEffect(() => {
    if (!reviewable || !sessionId || !taskId) return
    const query = new URLSearchParams({ view: 'implementation-plan', sessionId, taskId, id })
    let active = true, posting = false, pending = false, terminal = false
    let timer: ReturnType<typeof setTimeout> | undefined, current: AbortController | undefined
    const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
    const run = async (decision?: Decision, feedback?: string) => {
      if (!active || posting || terminal || (decision && !pending)) return
      clearTimeout(timer)
      current?.abort()
      const controller = new AbortController()
      current = controller
      if (decision) { posting = true; setBusy(true) }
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
        if (!active || current !== controller) return
        pending = result.status === 'pending'
        terminal = !pending
        setStatus(result.status)
        setFailed(false)
        if (result.status === 'approved') setOpen(false)
      } catch {
        if (!active || current !== controller) return
        // An interrupted POST may have committed. Only a fresh GET can enable decisions again.
        pending = false
        setFailed(true)
      } finally {
        clearTimeout(timeout)
        if (active && current === controller) {
          current = undefined
          if (posting) { posting = false; setBusy(false) }
          if (!terminal && visible()) timer = setTimeout(() => { void run() }, pending ? 2500 : 5000)
        }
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
      current?.abort()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh)
    }
  }, [reviewable, sessionId, taskId, id, revision, digest])

  const labels = {
    pending: tr(lang, '等待确认', 'Awaiting approval'), approved: tr(lang, '已确认', 'Approved'),
    feedback: tr(lang, '已提交修改意见', 'Feedback sent'), cancelled: tr(lang, '已取消', 'Cancelled'),
    expired: tr(lang, '已失效', 'Expired'),
  }
  const label = failed ? tr(lang, '状态未知', 'Status unknown') : busy ? tr(lang, '提交中…', 'Submitting…')
    : status ? labels[status] : tr(lang, '读取中…', 'Loading…')
  const button = { padding: '7px 12px', font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-button-elevated-fill)',
    border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, cursor: 'pointer' }
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}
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
