import { useEffect, useId, useRef, useState } from 'react'
import type { CollaborationView, FusionStatus } from '../status.js'
import { tr, useLang } from './i18n.js'
import { useFusionStatus } from './status-polling.js'
import { PendingPlan, usePlanAnchor } from './FusionPlanCard.js'
import { FusionRecovery } from './FusionRecovery.js'

type Task = NonNullable<FusionStatus['task']>
const css = `
.fusion-chip,.fusion-progress button{font:inherit;color:inherit;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-button-elevated-fill);border-radius:8px;cursor:pointer;padding:5px 9px}
.fusion-chip{max-width:min(25vw,180px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;flex-shrink:1}
.fusion-progress{box-sizing:border-box;position:fixed;inset:auto;margin:0;width:min(360px,calc(100vw - 24px));max-height:min(60dvh,480px);overflow:auto;overscroll-behavior:contain;padding:12px 14px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;box-shadow:0 8px 28px color-mix(in srgb,var(--dsw-alias-label-primary) 14%,transparent);font:inherit;font-size:13px;line-height:1.5;overflow-wrap:anywhere;white-space:normal;text-align:start;z-index:40}
.fusion-progress[hidden]{display:none}
.fusion-progress:focus-visible,.fusion-progress :is(button,select,input,textarea,summary):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.fusion-progress summary{cursor:pointer}.fusion-progress article,.fusion-progress>details{padding-block:8px;border-top:1px solid var(--dsw-alias-border-l2)}
.fusion-progress small{color:var(--dsw-alias-label-secondary)}.fusion-progress :is(fieldset,select,input){min-width:0;max-width:100%}
`

export function progressRows(view?: CollaborationView) {
  const events = view?.events ?? []
  // Replies and the questions they answer. Pairing comes from the Host's real
  // replyTo link, including across pages (`paired`); older Hosts without
  // `paired` fall back to pairing replies on the same page by replyTo.
  const isReply = (e: CollaborationView['events'][number]) => e.kind === 'answer' || e.kind === 'reviewed' || e.kind === 'checkpoint.stale'
  const localReply = new Map<number, CollaborationView['events'][number]>()
  for (const e of events) if (isReply(e) && e.replyTo !== undefined && !localReply.has(e.replyTo)) localReply.set(e.replyTo, e)
  const rows: { event: CollaborationView['events'][number]; answer?: CollaborationView['events'][number] }[] = []
  const shown = new Set<number>()
  for (const e of events) {
    if (e.kind === 'answer') continue
    if (!['question', 'proposal', 'blocked', 'reviewed', 'checkpoint.stale'].includes(e.kind)) continue
    if (e.kind === 'reviewed' && e.verdict === 'continue' && events.some(x => x.seq > e.seq && x.verdict === 'continue')) continue
    if (shown.has(e.seq)) continue
    shown.add(e.seq)
    const reply = e.paired ?? localReply.get(e.seq)
    rows.push({ event: e, answer: reply && (reply.kind === 'answer' || reply.kind === 'reviewed') ? reply : undefined })
  }
  // An answer folds into its question row when that question is visible; when
  // the question lives on another page it is shown once here with the answer,
  // and an unlinked answer stays its own row.
  for (const e of events) {
    if (e.kind !== 'answer') continue
    if (e.replyTo !== undefined && shown.has(e.replyTo)) continue
    if (e.paired && shown.has(e.paired.seq)) continue
    if (e.paired && !isReply(e.paired)) {
      shown.add(e.paired.seq)
      rows.push({ event: e.paired, answer: e })
      continue
    }
    rows.push({ event: e, answer: undefined })
  }
  return rows.sort((a, b) => (a.answer?.seq ?? a.event.seq) - (b.answer?.seq ?? b.event.seq)).slice(-6)
}

function Progress({ sessionId, task }: { sessionId: string; task: Task }) {
  const lang = useLang(), id = useId(), panel = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null)
  const pending = task.pendingPlan
  const anchor = usePlanAnchor({ sessionId, taskId: task.id, id: pending?.id ?? '', revision: pending?.revision ?? 0 })
  const [opened, setOpened] = useState(false)
  // Some DSH shells lack the Popover API; the panel is then a plain positioned
  // element toggled by state, never invisible and never a second dialog.
  const [nativePopover, setNativePopover] = useState(false)
  const rows = progressRows(task.collaboration)
  const stage = lang === 'en' ? task.stageEn ?? task.stage : task.stage
  const detail = lang === 'en' ? task.detailEn : task.detail
  const label = pending ? tr(lang, '待确认计划 · 查看', 'Review plan') : `${task.attention ? '!' : '◉'} ${stage}`
  const locate = () => {
    const row = anchor?.current
    if (!row) return
    row.open = true
    row.scrollIntoView({ block: 'center' })
    row.querySelector('summary')?.focus({ preventScroll: true })
  }
  const close = (restoreFocus: boolean) => {
    const element = panel.current
    // Programmatic close must not be mistaken for user dismissal by the native
    // toggle event, which would otherwise move focus back to the trigger.
    closing.current = true
    // The native toggle event may be queued, so remember the decision until it
    // arrives: an outside/Escape close never steals focus from the located row.
    skipReturn.current = !restoreFocus
    if (nativePopover) element?.hidePopover?.()
    closing.current = false
    setOpened(false)
    if (restoreFocus) trigger.current?.focus()
  }
  // Escape/outside close must also work while the native popover is open.
  const closeRef = useRef(close)
  closeRef.current = close
  // True while we close programmatically, so native light-dismiss focus return
  // never overrides a focus target we set on purpose (e.g. the located row).
  const closing = useRef(false)
  const skipReturn = useRef(false)
  useEffect(() => {
    setNativePopover(typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.togglePopover === 'function')
  }, [])
  useEffect(() => {
    if (pending && opened && anchor) { close(false); locate() }
  }, [anchor, opened, pending?.id])
  useEffect(() => {
    const element = panel.current
    if (!element) return
    // Without the Popover API the panel is hidden by the `hidden` attribute,
    // not by :popover-open, so state is the only source of truth.
    const sync = () => {
      if (!nativePopover) return
      const open = element.matches(':popover-open')
      setOpened(open)
      if (open) { skipReturn.current = false; return }
      // Native light dismiss/Escape closes without our handler: return focus
      // only for a genuine user dismissal, never after a programmatic close
      // (which may have located and focused the chat row instead).
      if (closing.current || skipReturn.current) { skipReturn.current = false; return }
      if (trigger.current && !panel.current?.contains(document.activeElement)) trigger.current.focus()
    }
    const position = () => {
      const rect = trigger.current?.getBoundingClientRect()
      if (!rect) return
      const width = element.offsetWidth || Math.min(360, window.innerWidth - 24)
      const top = rect.bottom + 8
      // Keep the panel inside the viewport: clamp horizontally and cap the height
      // to the space below the trigger (or above it when the trigger is low).
      const maxHeight = Math.max(120, Math.min(window.innerHeight - top - 12, 480))
      element.style.top = `${Math.max(8, Math.min(top, window.innerHeight - maxHeight - 8))}px`
      element.style.right = `${Math.max(12, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 12))}px`
      element.style.maxHeight = `${maxHeight}px`
    }
    element.addEventListener('toggle', sync)
    if (opened) {
      position()
      window.addEventListener('resize', position)
      window.addEventListener('scroll', position, true)
    }
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      element.removeEventListener('toggle', sync)
    }
  }, [opened, nativePopover])
  useEffect(() => {
    if (!opened || typeof document === 'undefined') return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      closeRef.current(true)
    }
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && (panel.current?.contains(target) || trigger.current?.contains(target))) return
      closeRef.current(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onPointer, true)
    // Move focus into the panel so keyboard and screen-reader users land in it.
    const first = panel.current?.querySelector<HTMLElement>('button, [href], summary, input, select, textarea, [tabindex]:not([tabindex="-1"])')
    ;(first ?? panel.current)?.focus({ preventScroll: true })
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onPointer, true)
    }
  }, [opened])
  const labels: Record<string, string> = {
    question: tr(lang, 'Sidekick 主动提问', 'Sidekick question'), answer: tr(lang, 'Lead 已答复', 'Lead answer'),
    reviewed: tr(lang, 'Lead 审核', 'Lead review'), blocked: tr(lang, 'Sidekick 请求帮助', 'Sidekick needs help'),
    proposal: tr(lang, 'Sidekick 提出方案', 'Sidekick proposal'), 'checkpoint.stale': tr(lang, '需要重新审核', 'Review required'),
    'checkpoint.due': tr(lang, '发起巡检', 'Review requested'), 'progress.due': tr(lang, '进展复盘', 'Progress check'),
  }
  const verdicts: Record<string, string> = { redirect: tr(lang, '已要求修改', 'Changes requested'), continue: tr(lang, '通过', 'Passed'),
    pause: tr(lang, '已暂停', 'Paused'), escalate: tr(lang, '需要决定', 'Decision needed'), advise: tr(lang, '提出建议', 'Advice') }
  return <>
    <style>{css}</style>
    <button ref={trigger} type="button" className="fusion-chip" title={label} aria-controls={id} aria-expanded={opened}
      aria-haspopup="dialog"
      onClick={() => {
        if (pending && anchor?.current) { locate(); return }
        if (nativePopover) { panel.current?.togglePopover?.(); return }
        setOpened(!opened)
      }}>{label}</button>
    <div ref={panel} id={id} {...(nativePopover ? { popover: 'auto' as const } : { hidden: !opened })} className="fusion-progress"
      aria-label={label} role="dialog" tabIndex={-1}>
      {pending ? opened && !anchor && <PendingPlan sessionId={sessionId} taskId={task.id} {...pending} /> : <>
        <strong>{stage}</strong>{detail && <p>{detail}</p>}
        {!rows.length && (task.collaboration?.helperCount ?? 0) > 0 && <small>
          {tr(lang, `${task.collaboration!.helperCount} 名助手参与，尚无公开协作事件`, `${task.collaboration!.helperCount} helper(s) active; no public collaboration events yet`)}
        </small>}
        {rows.map(({ event, answer }) => <article key={event.seq}>
          <strong>{labels[event.kind] ?? event.kind}</strong>{event.verdict && ` · ${verdicts[event.verdict] ?? ''}`}
          {event.modified && ` · ${tr(lang, '已修改', 'Modified')}`}
          <div>{event.text}</div>
          {answer ? <div><strong>{answer.kind === 'reviewed' ? labels.reviewed : labels.answer}</strong> · {answer.text}</div>
            : ['question', 'proposal', 'blocked'].includes(event.kind) && <small>{tr(lang, '等待 Lead 答复', 'Awaiting Lead response')}</small>}
        </article>)}
        {task.modelControl && task.attention && <details><summary>{tr(lang, '恢复选项', 'Recovery options')}</summary>
          {opened && <FusionRecovery sessionId={sessionId} task={task} />}</details>}
      </>}
    </div>
  </>
}

export function FusionOverlay({ sessionId }: { sessionId: string }) {
  const snapshot = useFusionStatus(sessionId, undefined, false, true)
  const task = snapshot?.sessionId === sessionId && snapshot.status?.selected ? snapshot.status.task : undefined
  if (!task || ['完成', '已取消'].includes(task.stage) || !(task.pendingPlan || task.attention || task.collaboration?.events.length || task.supervision || task.collaboration?.helperCount)) return null
  return <Progress key={JSON.stringify([sessionId, task.id, task.pendingPlan?.id, task.pendingPlan?.revision])} sessionId={sessionId} task={task} />
}
