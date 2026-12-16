import { useEffect, useState } from 'react'
import { tr, useLang, type Lang } from './i18n.js'
import { FUSION_API_PATH } from '../identity.js'

type Mode = 'auto' | 'on' | 'off'
interface Totals { waits: number; waitHits: number; pings: number; pingHits: number; pingTokens: number; pingOutputTokens?: number; keptWarmTokens: number; resentTokens: number }
interface CacheModel {
  provider: string; model: string; role?: 'lead' | 'worker'
  /** True when more than one combo runs this exact route; settings are stored per model. */
  shared: boolean
  mode: Mode; intervalSeconds: number
  modeSource: 'user' | 'pair' | 'role' | 'route' | 'family' | 'generic'
  intervalSource: 'user' | 'learned' | 'route' | 'family' | 'generic'
  /** What Reset would restore for this route, so the fallback stays visible under a user override. */
  resetMode: Mode
  setting: { mode?: Mode; intervalSeconds?: number }
  defaults: { mode: Mode; intervalSeconds: number; source: string
    family?: { label: string; lifetime: { zh: string; en: string }; discount: string; docs: string }
    route?: { label: string; reason: { zh: string; en: string } } }
  totals: Totals | null; learnedIntervalSeconds: number | null; suggestion: number | null
  recent: { gapSeconds: number; ping: boolean; hit: boolean }[]
}

const tokens = (value: number) => value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${Math.round(value / 1e3)}k` : String(value)
const minutes = (seconds: number) => seconds % 60 ? `${(seconds / 60).toFixed(1)} min` : `${seconds / 60} min`
const modeName = (lang: Lang, mode: Mode) => ({ auto: tr(lang, '自动', 'Auto'), on: tr(lang, '开启', 'On'), off: tr(lang, '关闭', 'Off') })[mode]

function modeSource(lang: Lang, row: CacheModel): string {
  switch (row.modeSource) {
    case 'user': return tr(lang, '你的设置', 'your setting')
    case 'pair': return tr(lang, '旧版组合设置', 'older pair setting')
    case 'role': return row.role === 'worker'
      ? tr(lang, 'Sidekick 默认关闭（它很少长时间等待）', 'Sidekick default off (it rarely waits long)')
      : tr(lang, '成对交接默认关闭（只有显式开启才发请求）', 'off for a paired handoff (pings only when enabled explicitly)')
    case 'route': return `${row.defaults.route!.label}: ${lang === 'zh' ? row.defaults.route!.reason.zh : row.defaults.route!.reason.en}`
    case 'family': return tr(lang, `${row.defaults.family!.label} 官方默认`, `${row.defaults.family!.label} documented default`)
    default: return tr(lang, '通用默认', 'generic default')
  }
}
function intervalSource(lang: Lang, row: CacheModel): string {
  if (row.intervalSource === 'user') return tr(lang, '你的设置', 'your setting')
  if (row.intervalSource === 'learned') return tr(lang, '自动学习：保活多次未命中，已缩短', 'learned: pings kept missing, shortened')
  return tr(lang, '默认', 'default')
}

function ModelCard({ row, onSaved }: { row: CacheModel; onSaved(): void }) {
  const lang = useLang()
  const [interval, setInterval] = useState(String(row.setting.intervalSeconds ? row.setting.intervalSeconds / 60 : ''))
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>()
  const save = async (body: Record<string, unknown>) => {
    setBusy(true); setError(undefined)
    try {
      const response = await fetch(FUSION_API_PATH, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cache-setting', provider: row.provider, model: row.model, ...body }) })
      const result = await response.json() as { error?: string }
      if (!response.ok) throw new Error(result.error ?? tr(lang, '保存失败', 'Save failed'))
      onSaved()
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  const t = row.totals
  const family = row.defaults.family
  // Off sends no pings at all, so an interval and its suggestion would describe work nobody does.
  const active = row.mode !== 'off'
  return <div className="fusion-cache-model">
    <strong>{row.model}<small>{row.provider}{row.role ? ` · ${row.role === 'lead' ? 'Lead' : 'Sidekick'}` : ''}
      {row.shared && tr(lang, '（多个组合共用，设置按模型共享）', ' (shared across combos, settings are per model)')}</small></strong>
    <p>{tr(lang, '现在', 'Now')}: <b>{modeName(lang, row.mode)}</b>{row.mode !== 'off' && <>{tr(lang, '，每 ', ', every ')}<b>{minutes(row.intervalSeconds)}</b>{tr(lang, ' 续一次', '')}</>}
      <small>{tr(lang, '开关来源', 'Mode')}: {modeSource(lang, row)}{active && <> · {tr(lang, '间隔来源', 'Interval')}: {intervalSource(lang, row)}</>}
        {row.setting.mode && <>{tr(lang, ` · 恢复默认后为${modeName(lang, row.resetMode)}`, ` · Reset returns to ${modeName(lang, row.resetMode)}`)}</>}</small></p>
    {family && <p><small>{tr(lang, '官方文档', 'Documented')}: {lang === 'zh' ? family.lifetime.zh : family.lifetime.en}；{tr(lang, '缓存价约为全价', 'cached price ≈')} {family.discount} · <a href={family.docs} target="_blank" rel="noreferrer">{tr(lang, '来源', 'source')}</a></small></p>}
    <div className="fusion-cache-controls">
      <label>{tr(lang, '保活', 'Keepalive')}<select aria-label={`${row.model} keepalive`} disabled={busy} value={row.setting.mode ?? ''}
        onChange={event => { void save({ mode: event.target.value || null, intervalSeconds: row.setting.intervalSeconds ?? null }) }}>
        <option value="">{tr(lang, `默认（${modeName(lang, row.resetMode)}）`, `Default (${modeName(lang, row.resetMode)})`)}</option>
        <option value="auto">{tr(lang, '自动：该模型返回过缓存命中后才开启', 'Auto: only after this model reports cache hits')}</option>
        <option value="on">{tr(lang, '开启', 'On')}</option>
        <option value="off">{tr(lang, '关闭（按请求次数计费的套餐选这个）', 'Off (choose for plans billed per request)')}</option>
      </select></label>
      {active && <label>{tr(lang, '间隔（分钟）', 'Interval (min)')}<input type="number" min="1" max="59" step="0.5" disabled={busy} value={interval}
        placeholder={String(+(row.intervalSeconds / 60).toFixed(2))} onChange={event => setInterval(event.target.value)}
        onBlur={() => { if (interval !== String(row.setting.intervalSeconds ? row.setting.intervalSeconds / 60 : ''))
          void save({ mode: row.setting.mode ?? null, intervalSeconds: interval ? Math.round(Number(interval) * 60) : null }) }} /></label>}
      <button type="button" disabled={busy || (!row.setting.mode && !row.setting.intervalSeconds)} onClick={() => { setInterval(''); void save({ reset: true }) }}>{tr(lang, '恢复默认', 'Reset')}</button>
    </div>
    {active && row.suggestion && <p role="status">{tr(lang, `观察到等待 ${minutes(row.suggestion)} 以上缓存仍然命中，可以把间隔放宽到 ${minutes(row.suggestion)}（不会自动修改）。`,
      `Cache still hit after waits over ${minutes(row.suggestion)}; you can lengthen the interval to ${minutes(row.suggestion)} (not changed automatically).`)}</p>}
    {t ? <p>{tr(lang, '等待', 'Waits')}: {tr(lang, `等待后仍命中缓存 ${t.waitHits}/${t.waits} 次`, `${t.waitHits}/${t.waits} found the prefix cached`)}{t.waits ? ` (${Math.round(100 * t.waitHits / t.waits)}%)` : ''}，
      {tr(lang, ` 缓存读取 ${tokens(t.keptWarmTokens)} token，输入 ${tokens(t.resentTokens)} token。`, ` ${tokens(t.keptWarmTokens)} tokens read from cache, ${tokens(t.resentTokens)} input tokens.`)}
      <br />{tr(lang, '保活', 'Pings')}: {tr(lang, `已发 ${t.pings} 次（命中 ${t.pingHits} 次），读取 ${tokens(t.pingTokens)} token${t.pingOutputTokens != null ? `，输出 ${tokens(t.pingOutputTokens)} token` : ''}。`,
        `${t.pings} sent (${t.pingHits} hit), ${tokens(t.pingTokens)} tokens read${t.pingOutputTokens != null ? `, ${tokens(t.pingOutputTokens)} output` : ''}.`)}
      {t.pings >= 5 && t.pingHits / t.pings < 0.5 && <b>{tr(lang, ' 保活大多没命中，建议关闭或缩短间隔。', ' Most pings missed: turn it off or shorten the interval.')}</b>}</p>
      : <p>{tr(lang, '还没有数据：模型请求之后才会产生记录。', 'No data yet: records appear once the models have made requests.')}</p>}
    {!!row.recent.length && <p><small>{tr(lang, '最近', 'Recent')}: {row.recent.map((item, i) => <span key={i}>{item.ping ? '↻' : ''}{minutes(item.gapSeconds)}{item.hit ? ' ✓' : ' ✗'}{i < row.recent.length - 1 ? ' · ' : ''}</span>)}</small></p>}
    {error && <p role="alert">{error}</p>}
  </div>
}

/** Per-model cache keepalive: what applies and why, the documented default, and what was observed. */
export function FusionCache({ refresh }: { refresh: number }) {
  const lang = useLang()
  const [rows, setRows] = useState<CacheModel[]>(), [checked, setChecked] = useState<string>(), [error, setError] = useState<string>()
  const [reload, setReload] = useState(0)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const abort = new AbortController()
    void fetch(`${FUSION_API_PATH}?view=cache`, { credentials: 'same-origin', cache: 'no-store', signal: abort.signal })
      .then(async response => { if (!response.ok) throw new Error(tr(lang, '无法读取缓存设置', 'Cannot read cache settings')); return response.json() as Promise<{ checked: string; models: CacheModel[] }> })
      .then(value => { setRows(value.models); setChecked(value.checked) })
      .catch(reason => { if (!abort.signal.aborted) setError(String(reason)) })
    return () => abort.abort()
  }, [refresh, reload, lang])
  return <details
    className="fusion-cache"
    aria-label={tr(lang, '缓存保活', 'Cache keepalive')}
    data-ud-check="fusion-cache"
    {...(open ? { open: true } : {})}
    onToggle={event => {
      if (!event.target || event.target === event.currentTarget) {
        setOpen(event.currentTarget.open)
      }
    }}
  >
    <summary className="fusion-cache-summary">
      <span className="fusion-cache-title">
        <h3>{tr(lang, '缓存保活', 'Cache keepalive')}</h3>
      </span>
      <span className="fusion-cache-indicator">
        <small>{open ? tr(lang, '点击收起', 'Collapse') : tr(lang, '点击展开', 'Expand')}</small>
        <span className="fusion-cache-chevron" aria-hidden="true" />
      </span>
    </summary>
    <div className="fusion-cache-content">
      <p>{tr(lang, 'Lead 和 Sidekick 分工时默认关闭主动保活。关闭后仍可命中缓存。保活会额外发送模型请求，可能计费，也不保证命中。',
        'Active keepalive is off by default while the Lead and Sidekick work in roles. A closed keepalive still hits the cache. Keepalive sends extra model requests, may be billed, and does not guarantee a hit.')}</p>
      <p>{tr(lang, '设置按服务商和模型共享。共用模型优先显示首个 Lead 组合的状态，否则显示首个 Sidekick 组合。',
        'Settings are shared per provider and model. A shared model shows the first combo that has it as its Lead, otherwise the first that has it as its Sidekick.')}</p>
      {checked && <p><small>{tr(lang, `官方默认值核对日期：${checked}。`, `Documented defaults checked on ${checked}.`)}</small></p>}
      {error && <p role="alert">{error}</p>}
      {rows?.map(row => <ModelCard key={`${row.provider}/${row.model}/${row.setting.mode ?? ''}/${row.setting.intervalSeconds ?? ''}`} row={row} onSaved={() => setReload(value => value + 1)} />)}
    </div>
  </details>
}
