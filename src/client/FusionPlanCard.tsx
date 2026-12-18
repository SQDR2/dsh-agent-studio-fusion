import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { useEffect, useRef, useState } from 'react'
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

function Plan({ plan }: { plan: ImplementationPlan }) {
  const lang = useLang()
  const [open, setOpen] = useState(true)
  const [feedback, setFeedback] = useState('')
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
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
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{tr(lang, 'Lead 实施计划', 'Lead implementation plan')}
      {reviewable && <span role="status" style={{ marginInlineStart: 8, fontWeight: 400 }}>v{revision} · {label}</span>}
    </summary>
    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '40vh', overflow: 'auto', marginTop: 8 }} tabIndex={0}>{plan.text}</div>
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
