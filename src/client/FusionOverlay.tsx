import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { FusionStatus } from '../status.js'
import { tr, useLang } from './i18n.js'
import { useFusionStatus } from './status-polling.js'
import { PendingPlan, usePlanAnchor } from './FusionPlanCard.js'
import { CollaborationPages } from './FusionCollaboration.js'
import { FUSION_API_PATH } from '../identity.js'
import type { CollaborationRecord } from '../status.js'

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

type DisplayTask = Pick<Task, 'id' | 'stage' | 'attention' | 'detail'> & Partial<Task>
function Progress({ sessionId, task, records, historical }: { sessionId: string; task: DisplayTask; records?: CollaborationRecord[]; historical: boolean }) {
  const lang = useLang(), id = useId(), panel = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null)
  const pending = historical ? undefined : task.pendingPlan
  const [previous, setPrevious] = useState<string>()
  const [choices, setChoices] = useState<CollaborationRecord[]>([])
  const anchor = usePlanAnchor({ sessionId, taskId: task.id, id: pending?.id ?? '', revision: pending?.revision ?? 0 })
  const [opened, setOpened] = useState(false)
  useEffect(() => {
    if (!opened || records || pending) return
    const controller = new AbortController()
    void fetch(`${FUSION_API_PATH}?view=collaboration-list&sessionId=${encodeURIComponent(sessionId)}`, { signal: controller.signal, cache: 'no-store' })
      .then(async res => res.ok && await res.json()).then(data => {
        if (!controller.signal.aborted && data?.sessionId === sessionId && Array.isArray(data.records)) setChoices(data.records)
      }).catch(() => {})
    return () => controller.abort()
  }, [sessionId, opened, records, pending])
  const older = (records ?? choices).filter(r => r.id !== task.id)
  // Some DSH shells lack the Popover API; the panel is then a plain positioned
  // element toggled by state, never invisible and never a second dialog.
  const [nativePopover, setNativePopover] = useState(false)
  const stage = lang === 'en' ? task.stageEn ?? task.stage : task.stage
  const detail = lang === 'en' ? task.detailEn : task.detail
  const phase = pending ? tr(lang, '待确认', 'Review plan')
    : task.stage === '完成' ? tr(lang, '已完成', 'Completed') : task.stage === '已取消' ? tr(lang, '已取消', 'Cancelled')
    : task.stage === '历史' ? tr(lang, '历史', 'History') : lang === 'zh' && ['执行', '分析'].includes(stage) ? `${stage}中` : stage
  const label = `${tr(lang, '协作', 'Collaboration')} · ${phase}`
  const locate = () => {
    const row = anchor?.current
    if (!row) return
    close(false)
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
  return <>
    <style>{css}</style>
    <button ref={trigger} type="button" className="fusion-chip" title={label} aria-controls={id} aria-expanded={opened}
      aria-haspopup="dialog"
      onClick={() => {
        if (nativePopover) { panel.current?.togglePopover?.(); return }
        setOpened(!opened)
      }}>{label}</button>
    <div ref={panel} id={id} {...(nativePopover ? { popover: 'auto' as const } : { hidden: !opened })} className="fusion-progress"
      aria-label={label} role="dialog" tabIndex={-1}>
      {older.length > 0 && !pending && <select aria-label={tr(lang, '切换任务', 'Choose task')} value={previous ?? ''} onChange={e => setPrevious(e.target.value || undefined)}>
        <option value="">{tr(lang, '最近任务', 'Latest task')} · {phase}</option>
        {older.map(r => <option key={r.id} value={r.id}>{new Date(r.at).toLocaleString()} · {r.summary || tr(lang, '协作', 'Collaboration')}</option>)}
      </select>}
      {historical || previous ? opened && <CollaborationPages key={previous ?? task.id} lang={lang} sessionId={sessionId} taskId={previous ?? task.id} />
        : pending ? opened && <>
          {pending.chatConfirmation && <p>{tr(lang, '回复“开始执行”或点击计划上的“确认并执行”，任选一种即可。', 'Reply “approve and run” or use the plan button. Only one confirmation is needed.')}</p>}
          {anchor ? <>
            <p>{tr(lang, '实施计划待确认', 'Implementation plan awaiting approval')} · v{pending.revision}</p>
            <button type="button" onClick={locate}>{tr(lang, '查看对话中的计划', 'View plan in chat')}</button>
          </> : <PendingPlan sessionId={sessionId} taskId={task.id} {...pending} />}
          {task.collaboration && <CollaborationPages lang={lang} sessionId={sessionId} taskId={task.id} live={{ view: task.collaboration }} />}
        </> : <>
        <strong>{stage}</strong>{detail && <p>{detail}</p>}
        {task.models && <p>Lead · {task.models.lead.model}{task.workerId && <><br/>Sidekick · {task.models.worker.model}</>}</p>}
        {task.collaboration && <CollaborationPages key={task.id} lang={lang} sessionId={sessionId} taskId={task.id} live={{ view: task.collaboration }} />}
      </>}
    </div>
  </>
}

const headers = new Map<string, number>()
const watchers = new Set<() => void>()
function subscribeHeader(listener: () => void) {
  watchers.add(listener)
  return () => { watchers.delete(listener) }
}

export function FusionOverlay({ sessionId, fallback = false }: { sessionId: string; fallback?: boolean }) {
  const mounted = useSyncExternalStore(subscribeHeader, () => headers.has(sessionId), () => false)
  useEffect(() => {
    if (fallback) return
    const update = (delta: number) => {
      const count = (headers.get(sessionId) ?? 0) + delta
      if (count) headers.set(sessionId, count)
      else headers.delete(sessionId)
      watchers.forEach(notify => notify())
    }
    update(1)
    return () => update(-1)
  }, [sessionId, fallback])
  return fallback && mounted ? null : <SessionProgress sessionId={sessionId} />
}

function SessionProgress({ sessionId }: { sessionId: string }) {
  const snapshot = useFusionStatus(sessionId, undefined, false, true)
  const status = snapshot?.sessionId === sessionId ? snapshot.status : undefined
  const current = status?.selected ? status.task : undefined
  const live = current && !['完成', '已取消'].includes(current.stage) && (current.pendingPlan || current.attention || current.collaboration || current.supervision)
  const latest = status?.records?.[0]
  const task: DisplayTask | undefined = live ? current : latest ? { ...latest, attention: false, detail: null } : current?.collaboration ? current : undefined
  if (!task) return null
  return <Progress key={JSON.stringify([sessionId, task.id, !live, task.pendingPlan?.id, task.pendingPlan?.revision])} sessionId={sessionId} task={task} historical={!live} records={status?.records} />
}
