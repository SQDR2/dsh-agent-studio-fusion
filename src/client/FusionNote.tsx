import { useRef, useState } from 'react'
import { FUSION_API_PATH } from '../identity.js'
import type { FusionStatus } from '../status.js'
import { tr, type Lang } from './i18n.js'

export function FusionNote({ sessionId, task, lang }: { sessionId: string; task: NonNullable<FusionStatus['task']>; lang: Lang }) {
  const [target, setTarget] = useState('worker')
  const [text, setText] = useState('')
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle')
  const request = useRef<string | undefined>(undefined)
  const control = task.supervision
  if (!control) return null
  const t = (zh: string, en: string) => tr(lang, zh, en)
  const helpers = task.collaboration?.helpers.filter(h => h.status === 'running') ?? []
  const expired = target !== 'worker' && !helpers.some(h => h.childId === target)
  const busy = status === 'sending'
  const reset = () => { request.current = undefined; setStatus('idle') }
  const send = async () => {
    if (busy || expired || !text.trim()) return
    setStatus('sending')
    try {
      request.current ??= crypto.randomUUID()
      const response = await fetch(FUSION_API_PATH, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'direct-note', sessionId, taskId: task.id, orderId: control.orderId,
          briefRevision: control.briefRevision, requestId: request.current, text, target }) })
      if (!response.ok || (await response.json()).status !== 'queued') throw new Error('Unconfirmed')
      request.current = undefined
      setText(''); setStatus('sent')
    } catch { setStatus('error') }
  }
  return <details className="fusion-recovery">
    <summary>{t('发送定向意见', 'Send directed feedback')}</summary>
    <fieldset disabled={busy}>
      <select aria-label={t('目标成员', 'Team member')} value={target} onChange={e => { reset(); setTarget(e.target.value) }}>
        <option value="worker">Sidekick</option>
        {expired && <option disabled value={target}>{t('助手已结束', 'Helper ended')}</option>}
        {helpers.map(h => <option key={h.childId} value={h.childId}>{h.role === 'lead' ? 'Lead' : 'Sidekick'} / {h.route.model} · {h.childId.slice(-6)}</option>)}
      </select>
      <textarea aria-label={t('意见内容', 'Feedback')} rows={3} maxLength={2000} value={text} onChange={e => { reset(); setText(e.target.value) }}
        style={{ font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', padding: 8, borderRadius: 6, resize: 'vertical' }} />
      <button type="button" disabled={busy || expired || !text.trim()} onClick={() => void send()}>{t('交给 Lead 协调', 'Send via Lead')}</button>
    </fieldset>
    <small role="status">{status === 'sent' ? t('已交给 Lead，等待裁决。', 'Sent to Lead for a decision.')
      : status === 'error' ? t('投递未确认，请核对任务后重试。', 'Delivery not confirmed. Check the task before retrying.')
      : t('意见不改变授权范围。请勿填写凭据。', 'Feedback does not grant permissions. Omit credentials.')}</small>
  </details>
}
