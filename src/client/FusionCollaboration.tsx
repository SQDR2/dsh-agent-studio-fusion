import { FUSION_API_PATH } from '../identity.js'
import { useEffect, useState } from 'react'
import type { CollaborationView } from '../status.js'
import { tr, type Lang } from './i18n.js'

const css = `
.fusion-pages>button{cursor:pointer;background:var(--dsw-alias-button-elevated-fill);color:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 9px;margin:4px 8px 6px 0;font:inherit}
.fusion-log{overflow-wrap:anywhere;border-block:1px solid var(--dsw-alias-border-l2);padding-block:10px;margin-block:10px;font-variant-numeric:tabular-nums}
.fusion-log header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}
.fusion-log select{color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:5px;padding:3px 5px;font:inherit}
.fusion-log summary{cursor:pointer;padding-block:5px}
.fusion-log :is(summary,select):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.fusion-log .fusion-branch{margin-inline-start:6px;border-inline-start:1px solid var(--dsw-alias-border-l2);padding-inline-start:14px;position:relative}
.fusion-branch:before{content:'';position:absolute;inset-inline-start:0;top:14px;width:9px;border-top:1px solid var(--dsw-alias-border-l2)}
.fusion-log .fusion-row{display:grid;grid-template-columns:5.6em minmax(0,1fr);align-items:baseline;gap:8px;border-top:1px solid var(--dsw-alias-border-l2);padding-block:4px}
.fusion-log time{font:11px ui-monospace,monospace;color:var(--dsw-alias-label-secondary)}
.fusion-log .fusion-row[data-important=true] summary{font-weight:600;color:var(--dsw-alias-brand-primary)}
.fusion-log p{white-space:pre-wrap;margin:2px 0 6px}.fusion-log small{font-variant-numeric:tabular-nums}
.fusion-log .fusion-paired{margin-block:6px;padding-inline-start:10px;border-inline-start:2px solid var(--dsw-alias-border-l2)}
.fusion-log .fusion-paired strong{font-weight:600}
.fusion-log .fusion-counts{display:flex;flex-wrap:wrap;gap:3px 14px;color:var(--dsw-alias-label-secondary);margin:6px 0 10px;font-size:12px}
.fusion-counts b{color:var(--dsw-alias-label-primary)}
.fusion-log .fusion-step{padding-block:5px}
.fusion-log .fusion-row[data-report=true]{border-inline-start:2px solid var(--dsw-alias-brand-primary);padding-inline-start:6px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 5%,transparent)}
`

interface Page { taskId: string; sessionId: string; view: CollaborationView | null }

/** Read-only paging. Keep a historical cursor fixed while live polling advances. */
export function CollaborationPages({ lang, taskId, sessionId, live }: {
  lang: Lang; taskId: string; sessionId: string; live?: { view: CollaborationView }
}) {
  const [before, setBefore] = useState<number>()
  const [page, setPage] = useState<Page>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const latest = !!live && before === undefined
  useEffect(() => {
    if (latest) return
    const abort = new AbortController()
    setPage(undefined); setFailed(false)
    const query = new URLSearchParams({ view: 'collaboration', taskId, sessionId })
    if (before !== undefined) query.set('before', String(before))
    void fetch(`${FUSION_API_PATH}?${query}`, { signal: abort.signal, credentials: 'same-origin', cache: 'no-store' })
      .then(async res => {
        if (!res.ok) throw new Error('Unavailable')
        const data = await res.json() as Page
        if (data.taskId !== taskId || data.sessionId !== sessionId) throw new Error('Wrong task')
        if (!abort.signal.aborted) setPage(data)
      }).catch(() => { if (!abort.signal.aborted) setFailed(true) })
    return () => abort.abort()
  }, [taskId, sessionId, before, latest, retry])
  const current = latest ? live : page?.taskId === taskId && page.sessionId === sessionId ? page : undefined
  const t = (zh: string, en: string) => tr(lang, zh, en)
  return <div className="fusion-pages">
    {current?.view ? <FusionCollaboration lang={lang} view={current.view} />
      : current ? <small>{t('此任务没有协作记录', 'No recorded collaboration for this task')}</small>
      : failed ? <button type="button" onClick={() => setRetry(n => n + 1)}>{t('读取失败，重试', 'Unable to load. Retry')}</button>
      : <small role="status">{t('正在读取协作记录…', 'Loading collaboration…')}</small>}
    {before !== undefined && <button type="button" onClick={() => setBefore(undefined)}>{t('返回最新', 'Latest')}</button>}
    {current?.view?.nextBefore && <button type="button" onClick={() => setBefore(current.view!.nextBefore!)}>{t('更早的协作记录', 'Earlier collaboration')}</button>}
  </div>
}

export function FusionCollaboration({ lang, view }: { lang: Lang; view: CollaborationView }) {
  const [mode, setMode] = useState('standard')
  const t = (zh: string, en: string) => tr(lang, zh, en)
  const labels: Record<string, string> = {
    requested: t('已请求', 'Requested'), queued: t('排队中', 'Queued'), unauthorized: t('未授权', 'Not authorized'),
    unsupported: t('后端不支持', 'Unsupported backend'), unregistered: t('未注册', 'Not registered'), unverified: t('目录未核实', 'Unverified catalog'),
    limited: t('限流', 'Rate limited'), mismatch: t('模型不匹配', 'Model mismatch'),
    'user.note': t('定向意见', 'Directed feedback'), question: t('主动提问', 'Question'), proposal: t('方案建议', 'Proposal'), blocked: t('阻塞求助', 'Blocked'), answer: t('技术答复', 'Answer'),
    'checkpoint.stale': t('快照已变，重新巡检', 'Snapshot changed; rechecking'),
    'progress.due': t('自动进展复盘', 'Automatic progress check'), 'checkpoint.due': t('自动发起巡检', 'Automatic review request'), reviewed: t('代码巡检', 'Code review'),
    continue: t('继续', 'Continue'), advise: t('建议', 'Advice'), redirect: t('要求修正', 'Correction required'), pause: t('暂停', 'Paused'), escalate: t('需要决策', 'Decision needed'),
    starting: t('启动中', 'Starting'), running: t('执行中', 'Running'), completed: t('完成', 'Completed'), cancelled: t('已取消', 'Cancelled'), failed: t('失败', 'Failed'), interrupted: t('已中断', 'Interrupted'),
  }
  const detailed = mode === 'detailed'
  const steps = {
    start: t('Sidekick · 开始处理', 'Sidekick · Started'),
    resume: t('Sidekick · 继续处理', 'Sidekick · Resumed'),
    stale: t('Host · 校验已过期，未采用', 'Host · Stale validation ignored'),
    validated: t('Host · 已校验报告', 'Host · Report checked'),
    saved: t('Host · 已保存检查点', 'Host · Checkpoint saved'),
    requested: t('Host · 已请求 Lead 验收', 'Host · Requested Lead review'),
    accept: t('Lead · 已接受', 'Lead · Accepted'), rework: t('Lead · 要求返工', 'Lead · Requested rework'),
  }
  const reports = { completed: t('报告状态：完成', 'Reported complete'), blocked: t('遇到阻塞', 'Blocked'), 'needs-decision': t('需要决策', 'Decision needed') }
  const milestones = view.milestones ?? []
  const timeline = [...view.events, ...milestones].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const rows = mode === 'compact' ? timeline.slice(-1) : timeline
  const clock = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'zh-CN', { timeStyle: 'medium', hour12: false })
  const count = (kind: string) => view.events.filter(e => e.kind === kind).length
  const attempts = view.attempts?.length ?? 0
  // A redirect shows "modified" only when the Host recorded real change evidence
  // after it (a later changed checkpoint or review), never by inference. The
  // pass count replaces the verdict word rather than repeating it ("Passed · Passed ×2").
  const status = (e: CollaborationView['events'][number]) => [
    e.passes && e.passes > 1 ? t(`通过 ×${e.passes}`, `Passed ×${e.passes}`) : e.verdict ? labels[e.verdict] ?? e.verdict : '',
    e.modified ? t('已修改', 'Modified') : '',
  ].filter(Boolean).join(' · ')
  return <section className="fusion-log" aria-label={t('协作记录', 'Collaboration')}>
    <style>{css}</style>
    <header><strong>{t('协作记录', 'Collaboration')}</strong>
      <select aria-label={t('展示层级', 'Detail level')} value={mode} onChange={e => setMode(e.target.value)}>
        <option value="compact">{t('简洁', 'Compact')}</option><option value="standard">{t('标准', 'Standard')}</option><option value="detailed">{t('详细', 'Detailed')}</option>
      </select>
    </header>
    <div className="fusion-counts">
      <span>{t('本页 · 主动提问', 'This page · Questions')} <b>{count('question')}</b></span>
      <span>{t('提案', 'Proposals')} <b>{count('proposal')}</b></span>
      <span>{t('求助', 'Help')} <b>{count('blocked')}</b></span>
      {view.reportCount !== undefined && <span>{t('提交报告', 'Reports')} <b>{view.reportCount}</b></span>}
    </div>
    {(view.helperCount > 0 || attempts > 0) && <details>
      <summary>{t('辅助团队', 'Helpers')} · {view.helperCount}{attempts > 0 && t(` · ${attempts} 次未启动`, ` · ${attempts} not started`)}</summary>
      {view.attempts?.map((a, i) => <p key={i}>{a.role === 'lead' ? 'Lead' : 'Sidekick'} · {a.model} · {t('助手未启动', 'Helper not started')} · {labels[a.status]}<br/>{a.title}</p>)}
      {(['lead', 'worker'] as const).map(role => {
        const children = view.helpers.filter(h => h.role === role)
        return children.length > 0 && <div key={role}><strong>{role === 'lead' ? 'Lead' : 'Sidekick'}</strong>
          {children.map(h => (
            <details key={h.childId} className="fusion-branch"><summary>{h.route.model} · {labels[h.status] ?? h.status}</summary>
              <small>{h.route.provider} · {h.activations ?? 1} {t('次激活', 'activations')}{h.endedAt && ` · ${Math.round((Date.parse(h.endedAt) - Date.parse(h.startedAt)) / 1000)}s`}</small>
              {h.title && <p>{h.title}</p>}
              {h.summary && <p>{h.summary}</p>}
            </details>
          ))}</div>
      })}
      {view.helperCount > view.helpers.length && <small>{t('仅显示最近的 32 名助手', 'Showing the latest 32 helpers')}</small>}
    </details>}
    {rows.map((e, i) => {
      const time = <time dateTime={e.at}>{clock.format(new Date(e.at))}</time>
      if (!('seq' in e)) return <div className="fusion-row" key={`${mode}:${e.kind}:${e.at}:${i}`} data-report={e.kind === 'submitted'}>
        {time}
        {e.kind === 'submitted' ? <details open={detailed || (mode === 'standard' && e.status !== 'completed') || undefined}>
          <summary><strong>Sidekick · {t('提交工作报告', 'Submitted report')} #{e.number}</strong> · {reports[e.status]}</summary>
          <p>{e.summary}</p>
        </details> : <span className="fusion-step">{steps[e.kind]}</span>}
      </div>
      const origin = e.paired?.kind ?? view.events.find(other => other.seq === e.replyTo)?.kind
      const label = e.kind === 'answer' && origin === 'progress.due' ? t('复盘指导', 'Progress guidance') : labels[e.kind] ?? e.kind
      const important = ['redirect', 'pause', 'escalate'].includes(e.verdict ?? '') || e.kind === 'blocked'
      const source = e.kind === 'user.note' ? `${t('用户', 'User')} → ${e.target === 'worker' ? 'Sidekick' : t('助手', 'Helper')}` : e.kind.endsWith('.due') || e.kind === 'checkpoint.stale' ? 'Host' : e.kind === 'answer' || e.kind === 'reviewed' ? 'Lead' : 'Sidekick'
      // A paired counterpart on the same page is already its own row: embed it
      // only when it lives on another page (older Hosts omit `paired` entirely,
      // and then the same-page reply row is the only place it appears).
      const paired = e.paired && !view.events.some(other => other.seq === e.paired!.seq) ? e.paired : undefined
      return <div key={`${mode}:${e.seq}`} className="fusion-row" data-important={important}>
        {time}
        <details open={detailed || (mode === 'standard' && (important || e.kind === 'question' || e.kind === 'answer')) || undefined}>
          <summary>{source} · {label}{status(e) && ` · ${status(e)}`} #{e.seq}{e.replyTo && <small> · {t('回应', 'Reply to')} #{e.replyTo}</small>}</summary>
          <p>{e.text}</p>
          {e.path && <small>{e.path} · {e.files} {t('个文件', 'files')}</small>}
          {paired && <div className="fusion-paired">
            <strong>{e.kind === 'progress.due' && paired.kind === 'answer' ? t('Lead · 复盘指导', 'Lead · Progress guidance') : labels[paired.kind] ?? paired.kind}{paired.verdict && ` · ${labels[paired.verdict] ?? paired.verdict}`} #{paired.seq}</strong>
            <p>{paired.text}</p>
          </div>}
          {!e.paired && ['question', 'proposal', 'blocked'].includes(e.kind) && !view.events.some(r => r.replyTo === e.seq) && <small>{t('未答复', 'Unanswered')}</small>}
        </details>
      </div>
    })}
    {view.nextBefore !== null && <small>{t('本页最早序号', 'Earliest on page')} #{view.nextBefore}</small>}
  </section>
}
