import { FusionNote } from './FusionNote.js'
import { CollaborationPages } from './FusionCollaboration.js'
import { FusionRecovery } from './FusionRecovery.js'
import { FUSION_API_PATH } from '../identity.js'
import { Fragment, useState } from 'react'
import { useFusionStatus } from './status-polling.js'
import type { FusionStatus as Status, TaskCost, UsageSubtotal } from '../status.js'
import { tr, useLang, type Lang } from './i18n.js'

const styles = `
.fusion-status{margin:8px 12px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.fusion-status>summary{cursor:pointer;min-height:44px;display:flex;align-items:center;gap:12px;list-style:none;border-top:1px solid var(--dsw-alias-border-l2);outline-offset:2px}
.fusion-status>summary::before{content:'›';font-size:18px;flex:none}.fusion-status[open]>summary::before{content:'⌄'}
.fusion-status>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary)}
.fusion-status .fusion-status-label{font-weight:600}.fusion-status .fusion-status-count{margin-left:auto;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.fusion-status .fusion-status-detail{max-height:320px;overflow:auto;padding:4px 4px 12px 0;scrollbar-gutter:stable}
.fusion-status .fusion-recovery fieldset{border:0;padding:0;display:flex;flex-direction:column;gap:10px}.fusion-recovery :is(button,select,input){font:inherit;color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:7px;max-width:100%}.fusion-recovery :is(select,input,option,optgroup){background-color:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);color-scheme:inherit}.fusion-recovery button{cursor:pointer;background-color:var(--dsw-alias-button-elevated-fill)}.fusion-recovery :is(button,input,select):focus-visible{outline:2px solid var(--dsw-alias-brand-primary)}.fusion-recovery [role=alert]{color:var(--dsw-alias-state-error-primary)}
.fusion-status:has(.fusion-recovery) .fusion-status-detail{max-height:min(65vh,640px)}.fusion-recovery details>summary{padding:8px 0;cursor:pointer}
.fusion-status p{margin:4px 0 12px}.fusion-status h3{font-size:13px;margin:16px 0 4px;font-weight:600}
.fusion-status dl{margin:0;display:grid;grid-template-columns:minmax(72px,auto) minmax(0,1fr);gap:4px 12px}
.fusion-status dt{color:var(--dsw-alias-label-secondary)}.fusion-status dd{margin:0;min-width:0}
.fusion-status ul{list-style:none;margin:0;padding:0}.fusion-status li{padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.fusion-status small{display:block;color:var(--dsw-alias-label-secondary);font-size:12px}
@media(max-width:400px){.fusion-status>summary{gap:8px}.fusion-status .fusion-status-detail{max-height:280px}}
`

const role = (value: string) => value === 'lead' ? 'Lead' : 'Sidekick'
const purposeOf = (lang: Lang, value: string) => ({ conversation: tr(lang, '任务', 'task'), compaction: tr(lang, '压缩', 'compaction'),
  'cache-keepalive': tr(lang, '保活', 'keepalive'), 'session-title': tr(lang, '标题', 'title') } as Record<string, string>)[value] ?? value
const outcomeOf = (lang: Lang, value: string) => ({ entered: tr(lang, '请求中', 'in progress'), stop: tr(lang, '已返回', 'returned'), 'tool-calls': tr(lang, '调用工具', 'tool calls'),
  'max-tokens': tr(lang, '输出截断', 'output truncated'), aborted: tr(lang, '已中断', 'aborted'), error: tr(lang, '请求失败', 'failed'), unknown: tr(lang, '结束状态未知', 'unknown end') } as Record<string, string>)[value] ?? value
const toolStateOf = (lang: Lang, value: string) => ({ 'dispatch-started': tr(lang, '执行未收尾', 'unfinished'), returned: tr(lang, '已返回', 'returned'),
  'outcome-unknown': tr(lang, '结果未知', 'outcome unknown'), inspected: tr(lang, '已人工检查', 'inspected') } as Record<string, string>)[value] ?? value
const countOf = (lang: Lang, value: UsageSubtotal) => value.totalRequests === 0 ? '—' : value.reportedRequests === 0 ? tr(lang, '未提供', 'not reported')
  : `${value.knownTokens.toLocaleString()}${value.reportedRequests < value.totalRequests ? tr(lang, `（${value.reportedRequests}/${value.totalRequests} 次有报告）`, ` (${value.reportedRequests}/${value.totalRequests} reported)`) : ''}`
const noteStyle = { margin: '8px 12px', color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.5 }

export function CheckpointButton({ sessionId, task, lang }: { sessionId: string; task: NonNullable<Status['task']>; lang: Lang }) {
  const [state, setState] = useState<'idle' | 'sending' | 'queued' | 'merged' | 'error'>('idle')
  const control = task.supervision
  if (!control) return null
  const submit = async () => {
    setState('sending')
    try {
      const response = await fetch(FUSION_API_PATH, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'request-checkpoint', sessionId, taskId: task.id, orderId: control.orderId, briefRevision: control.briefRevision }) })
      if (!response.ok) throw new Error('Unavailable')
      const result = await response.json()
      setState(result.status === 'merged' ? 'merged' : result.status === 'queued' ? 'queued' : 'error')
    } catch { setState('error') }
  }
  return <div className="fusion-recovery">
    <button type="button" disabled={state === 'sending' || control.queued} onClick={() => void submit()}>
      {tr(lang, '请求 Lead 巡检', 'Request Lead review')}
    </button>
    <small role="status">{state === 'error' ? tr(lang, '请求未确认，请刷新任务状态。', 'Request unconfirmed. Refresh task status.')
      : state === 'merged' ? tr(lang, '已合并到当前巡检。', 'Merged into the current review.')
      : state === 'queued' || control.queued ? tr(lang, '已请求，将在安全步骤边界检查。', 'Requested at the next safe step.')
      : tr(lang, '检查当前变更，不中断运行中的工具。', 'Inspect changes without interrupting active tools.')}</small>
  </div>
}

/** Visible-session polling reads the plugin ledger; it never sends a chat message. */
export function FusionStatus({ sessionId, attentionOnly = false }: { sessionId: string; attentionOnly?: boolean }) {
  const lang = useLang()
  const purpose = (value: string) => purposeOf(lang, value), outcome = (value: string) => outcomeOf(lang, value)
  const toolState = (value: string) => toolStateOf(lang, value), count = (value: UsageSubtotal) => countOf(lang, value)
  const [expandedTask, setExpandedTask] = useState<string>()
  const snapshot = useFusionStatus(sessionId, expandedTask, attentionOnly)
  if (!snapshot || snapshot.sessionId !== sessionId) return attentionOnly ? null : <p style={noteStyle} role="status">{tr(lang, '正在读取 Fusion 状态…', 'Loading Fusion status…')}</p>
  if (snapshot.failed) return attentionOnly ? null : <p style={noteStyle} role="status">{tr(lang, 'Fusion 状态暂时无法更新，恢复连接后会重试。可用 /fusion status 查看。', 'Fusion status cannot update right now; it retries when reconnected. Use /fusion status.')}</p>
  const task = snapshot.status?.task
  if (!snapshot.status?.selected || !task) return null
  if (attentionOnly && !task.attention) return null
  const compactAttention = attentionOnly && task.attention
  const { usage } = task
  const verification = task.automatedChecks === 0 && task.verification === 'verified' ? tr(lang, '仅经 Lead 审查（未运行自动检查）', 'Lead review only (no automated checks ran)')
    : ({ verified: tr(lang, '验证通过', 'verified'), partial: tr(lang, '部分验证', 'partly verified'), unverified: tr(lang, '尚未验证', 'unverified') })[task.verification]
  const stage = lang === 'en' ? task.stageEn ?? task.stage : task.stage, detail = lang === 'en' && task.detailEn !== undefined ? task.detailEn : task.detail
  const share = (role: 'lead' | 'worker') => {
    const total = usage.output.knownTokens
    return total ? tr(lang, ` · 输出占 ${Math.round(usage.byRole[role].output.knownTokens / total * 100)}%`, ` · ${Math.round(usage.byRole[role].output.knownTokens / total * 100)}% of output`) : ''
  }
  if (compactAttention) return <details className="fusion-status fusion-status-attention" key={task.id}
    onToggle={event => setExpandedTask(event.currentTarget.open ? task.id : undefined)}>
    <style>{styles}</style>
    <summary aria-label={tr(lang, 'Fusion 需要处理', 'Fusion needs attention')} data-ud-check="fusion-status-summary">
      <span className="fusion-status-label" role="status">{tr(lang, '需要处理', 'Action needed')} · {stage}</span>
      <span className="fusion-status-detail-label">{tr(lang, '查看恢复操作', 'View recovery')}</span>
    </summary>
    <div className="fusion-status-detail" tabIndex={0} aria-label={tr(lang, 'Fusion 恢复详情', 'Fusion recovery details')}>
      <p>{detail ?? tr(lang, '任务需要处理，请查看原因并继续。', 'This task needs attention. Review the reason and continue.')}</p>
      {task.modelControl && task.stage !== '完成' && <FusionRecovery sessionId={sessionId} task={task} />}
    </div>
  </details>
  return <details className="fusion-status" key={task.id} onToggle={event => setExpandedTask(event.currentTarget.open ? task.id : undefined)}>
    <style>{styles}</style>
    <summary aria-label={tr(lang, `Fusion · ${stage}，任务详情`, `Fusion · ${stage}, task details`)} data-ud-check="fusion-status-summary">
      <span className="fusion-status-label" role="status">Fusion · {stage}</span>
      <span className="fusion-status-count">{tr(lang, `${usage.calls} 次请求`, `${usage.calls} requests`)}</span><span>{tr(lang, '详情', 'Details')}</span>
    </summary>
    <div className="fusion-status-detail" tabIndex={0} aria-label={tr(lang, 'Fusion 任务详情', 'Fusion task details')} data-ud-check="fusion-status-detail">
      <p>{detail ?? (task.stage === '完成' ? tr(lang, `本轮任务已结束 · ${verification}`, `This task has finished · ${verification}`) : tr(lang, `本轮任务 · ${verification}`, `This task · ${verification}`))}</p>
      {task.modelControl && task.stage !== '完成' && <FusionRecovery sessionId={sessionId} task={task} />}
      {task.supervision && <CheckpointButton key={`${task.id}:${task.supervision.briefRevision}:${task.collaboration?.events.at(-1)?.seq}`} sessionId={sessionId} task={task} lang={lang} />}
      {task.supervision && <FusionNote key={`${task.id}:${task.supervision.orderId}:${task.supervision.briefRevision}`} sessionId={sessionId} task={task} lang={lang} />}
      {task.collaboration && <CollaborationPages key={task.id} lang={lang} sessionId={sessionId} taskId={task.id} live={{ view: task.collaboration, helpers: usage.helpers }} />}
      <dl>
        <dt>Lead</dt><dd>{task.models.lead.model}<small>{task.models.lead.provider}</small></dd>
        <dt>Sidekick</dt><dd>{task.models.worker.model}<small>{task.models.worker.provider}{task.workerId ? tr(lang, ' · 已建立持续会话', ' · persistent session') : tr(lang, ' · 尚未委派', ' · not delegated yet')}</small></dd>
        {task.models.compactor && <><dt>{tr(lang, '压缩模型', 'Compaction')}</dt><dd>{task.models.compactor.model}<small>{task.models.compactor.provider}</small></dd></>}
        <dt>{tr(lang, '待确认', 'Pending approvals')}</dt><dd>{task.pendingApprovals}</dd>
        <dt>{tr(lang, '未收尾工具', 'Unsettled tools')}</dt><dd>{task.unsettledTools}</dd>
      </dl>
      <h3>{tr(lang, '本轮用量', 'Usage this task')}</h3>
      <dl>
        <dt>{tr(lang, '模型请求', 'Model requests')}</dt><dd>{usage.calls}<small>{tr(lang, `含压缩 ${usage.compactionCalls} 次、保活 ${usage.keepaliveCalls} 次`, `incl. ${usage.compactionCalls} compaction, ${usage.keepaliveCalls} keepalive`)}</small></dd>
        <dt>{tr(lang, '用量报告', 'Usage reports')}</dt><dd>{tr(lang, `${usage.finalCalls} 次已定稿 · ${usage.provisionalCalls} 次暂报 · ${usage.unreportedCalls} 次未提供`, `${usage.finalCalls} final · ${usage.provisionalCalls} provisional · ${usage.unreportedCalls} unreported`)}</dd>
        <dt>{tr(lang, '输入 Token', 'Input tokens')}</dt><dd>{count(usage.input)}<small>{tr(lang, '已报告的未缓存输入', 'reported uncached input')}</small></dd>
        <dt>{tr(lang, '缓存读取', 'Cache read')}</dt><dd>{count(usage.cacheRead)}</dd>
        <dt>{tr(lang, '输出 Token', 'Output tokens')}</dt><dd>{count(usage.output)}</dd>
      </dl>
      {task.cost && <CostBlock lang={lang} cost={task.cost} />}
      <h3>{tr(lang, '按角色', 'By role')}</h3>
      <dl>
        {(['lead', 'worker'] as const).map(role => <Fragment key={role}>
          <dt>{role === 'lead' ? 'Lead' : 'Sidekick'}</dt>
          <dd>{tr(lang, `${usage.byRole[role].calls} 次`, `${usage.byRole[role].calls} requests`)} · {tr(lang, '输出', 'output')} {count(usage.byRole[role].output)}
            <small>{tr(lang, '输入', 'input')} {count(usage.byRole[role].input)} · {tr(lang, '缓存读取', 'cache read')} {count(usage.byRole[role].cacheRead)}{share(role)}</small></dd>
        </Fragment>)}
      </dl>
      <small>{tr(lang, 'Token 数包含暂报数据；缺失字段不计为 0。请求数来自 DSH，供应商内部重试次数未知。', 'Token counts include provisional data; missing fields are not counted as 0. Request counts come from DSH; provider-internal retries are unknown.')}</small>
      <h3>{tr(lang, '最近上下文检查', 'Recent context checks')}</h3>
      {task.contexts.length ? <ul>{task.contexts.map(context => <li key={context.role}>{role(context.role)} · {purpose(context.purpose)} · {context.admitted ? tr(lang, '可发送', 'admitted') : tr(lang, '超出预算', 'over budget')}
        <small>{context.inputTokens.toLocaleString()} / {context.budget.toLocaleString()} Token · {context.quality === 'exact' ? tr(lang, '精确计数', 'exact') : tr(lang, '估算', 'estimated')}</small>
      </li>)}</ul> : <small>{tr(lang, '尚无上下文检查记录。', 'No context checks yet.')}</small>}
      <h3>{tr(lang, '最近模型请求', 'Recent model requests')}</h3>
      {task.requests.length ? <ul>{task.requests.map(request => <li key={request.id}>{role(request.role)}{request.helperId && ` / ${request.helperId.slice(-6)}`} · {purpose(request.purpose)} · {outcome(request.outcome)}
        <small>{request.model} · {request.provider} · {request.authority === 'final' ? tr(lang, '用量已定稿', 'usage final') : request.authority === 'provisional' ? tr(lang, '用量暂报', 'usage provisional') : tr(lang, '用量未提供', 'usage not reported')}</small>
      </li>)}</ul> : <small>{tr(lang, '尚未发出模型请求。', 'No model requests yet.')}</small>}
      <h3>{tr(lang, '最近命令与写入', 'Recent commands and writes')}</h3>
      {task.tools.length ? <ul>{task.tools.map(tool => <li key={tool.id}>{role(tool.role)} · {tool.name} · {tool.failed ? tr(lang, '返回错误', 'error') : toolState(tool.state)}</li>)}</ul>
        : <small>{tr(lang, '尚无工具执行记录。', 'No tool runs yet.')}</small>}
      <small>{tr(lang, '显示最近 12 次请求、8 项命令或写入操作；用量汇总覆盖本轮全部请求。读取操作仍可在会话中查看。', 'Shows the last 12 requests and 8 commands or writes; usage totals cover all requests of this task. Reads remain visible in the conversation.')}</small>
    </div>
  </details>
}

/** Money for the current task, with its coverage and what it is not. */
export function CostBlock({ lang, cost }: { lang: Lang; cost: TaskCost }) {
  const usd = (value: string | null) => value === null ? null : `$${Number(value).toFixed(2)}`
  const saved = cost.savedUsd === null ? null : Number(cost.savedUsd)
  const omitted = cost.unpriced + cost.incomplete + cost.unknown
  const reasons = [
    cost.unpriced ? tr(lang, `${cost.unpriced} 次没有价目`, `${cost.unpriced} with no price`) : '',
    cost.incomplete ? tr(lang, `${cost.incomplete} 次用量不全`, `${cost.incomplete} with incomplete usage`) : '',
    cost.unknown ? tr(lang, `${cost.unknown} 次无法读取`, `${cost.unknown} unreadable`) : '',
  ].filter(Boolean).join(tr(lang, '、', ', '))
  return <>
    <h3>{tr(lang, '费用估算', 'Cost estimate')}</h3>
    <dl>
      <dt>{tr(lang, '按价目表', 'At list prices')}</dt>
      <dd>{usd(cost.apiEquivalentUsd) ?? tr(lang, '无法估算', 'cannot estimate')}
        <small>{tr(lang, `覆盖 ${cost.priced} 次请求；按各模型公开单价换算，不是账单`,
          `${cost.priced} requests priced; converted at published rates, not a bill`)}</small></dd>
      {cost.savedUsd !== null && cost.savedPercent !== null && <Fragment>
        <dt>{tr(lang, '省下', 'Saved')}</dt>
        <dd>{usd(cost.savedUsd)}<small>{tr(lang, `比同样的 token 全交给 Lead 便宜 ${cost.savedPercent}%（覆盖 ${cost.basis} 次请求）`,
          `${cost.savedPercent}% cheaper than sending the same tokens to the Lead (${cost.basis} requests)`)}</small></dd>
      </Fragment>}
      {saved !== null && saved < 0 && <dd role="status">{tr(lang, '这个 Sidekick 比 Lead 更贵，省钱不成立。', 'This Sidekick costs more than the Lead, so there is no saving.')}</dd>}
      <dt>{tr(lang, '实际账单', 'Actual bill')}</dt>
      <dd>{tr(lang, '未知', 'unknown')}<small>{tr(lang, 'DSH 不提供每次请求的计费金额；订阅线路也不按 token 计费',
        'DSH reports no per-request billed amount, and subscription routes are not billed per token')}</small></dd>
    </dl>
    {omitted > 0 && <small role="status">
      {tr(lang, `有 ${omitted} 次请求未计入：${reasons}。`, `${omitted} requests are not included: ${reasons}.`)}
      {cost.unpricedModels.length ? tr(lang, `可在面板补充这些模型的单价：${cost.unpricedModels.join('、')}。`,
        ` Add rates for these models in the panel: ${cost.unpricedModels.join(', ')}.`) : ''}
    </small>}
  </>
}
