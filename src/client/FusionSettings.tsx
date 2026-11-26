import { FusionHistory } from './FusionHistory.js'
import { FusionCache } from './FusionCache.js'
import { AgyConsole } from './agy/AgyConsole.js'
import { AcpSettingsGuide } from './AcpSettingsGuide.js'
import { STUDIO_TITLE } from './studio-brand.js'
import { useEffect, useState } from 'react'
import type { PhysicalRoute } from '../contracts.js'
import type { PairChoice, PairRole, SettingsCatalog } from '../host/settings.js'
import { missingRoutes } from '../host/settings.js'
import { FOREMAN_MAX_OUTPUT_TOKENS, FOREMAN_TIMEOUT_MS } from '../profile/foreman.js'
import { settingsChanged } from './settings-events.js'
import { tr, useLang } from './i18n.js'
import { FUSION_API_PATH } from '../identity.js'

/** One saved combo as the page shows it: its id, its label and its pair. */
export interface SavedPairView { id: string; name: string; pair: PairChoice; authorized: boolean; reason?: string }
interface SettingsState {
  revision: number
  catalog: SettingsCatalog
  pairs: SavedPairView[]
  maxPairs: number
  authorized: boolean
  managedAuthorization?: boolean
  reason?: string
}
/** A row being edited. `id` is absent until the list is saved for the first time. */
interface DraftCombo { key: string; id?: string; name: string; pair: Partial<PairChoice> }
const styles = `
.fusion-page{box-sizing:border-box;width:100%;height:100%;min-width:0;min-height:0;flex:1 1 auto;overflow:auto;display:flex;flex-direction:column;align-items:center;scrollbar-gutter:stable;padding:0 clamp(24px,4vw,48px) 48px;--dsh-scrollbar-width:9px;--dsh-scrollbar-thumb-border:2px}
.fusion-settings{box-sizing:border-box;width:100%;max-width:680px;margin:0 auto;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:18px}
.fusion-settings h2{margin:0;font-size:22px;line-height:30px;font-weight:600;letter-spacing:-0.02em}
.fusion-settings p{margin:0;font-size:13px;line-height:21px;color:var(--dsw-alias-label-secondary)}
.fusion-settings header{display:flex;flex-direction:column;gap:8px;padding-top:28px}
.fusion-settings header p{max-width:64ch}
[data-platform='darwin'] .fusion-settings header{padding-top:calc(28px + var(--dsh-frame-top-clearance,0px))}
.fusion-settings .fusion-card{padding:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;display:flex;flex-direction:column;gap:18px;background:var(--dsw-alias-bg-module-platform)}
.fusion-settings fieldset{padding:0;margin:0;border:0;min-inline-size:0;display:flex;flex-direction:column;gap:10px}
.fusion-card>fieldset{padding-top:16px;border-top:1px solid var(--dsw-alias-border-l1);min-inline-size:0;display:flex;flex-direction:column;gap:10px}
.fusion-card>fieldset:first-of-type{border-top:0;padding-top:0}
.fusion-settings legend{font-size:14px;font-weight:600;padding:0 0 2px;color:var(--dsw-alias-label-primary)}
.fusion-settings .fusion-card label:not(.fusion-toggle){display:grid;grid-template-columns:85px minmax(0,1fr);align-items:center;gap:12px;font-size:13px}
.fusion-settings :is(select,option,optgroup){background-color:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);color-scheme:inherit}
.fusion-settings select{box-sizing:border-box;min-width:0;width:100%;min-height:36px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:6px 10px;font:inherit;transition:border-color .15s ease}
.fusion-settings select:hover{border-color:var(--dsw-alias-border-l1)}
.fusion-settings .fusion-actions{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.fusion-settings .fusion-card button:not(.fusion-combo-main):not(.fusion-combo-actions):not(.fusion-combo-add),.fusion-settings .fusion-actions button,.fusion-cache button,.fusion-history button{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground,#fff);padding:7px 18px;font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:transform .12s ease,background-color .15s ease,border-color .15s ease,box-shadow .15s ease}
.fusion-settings .fusion-card button:not(.fusion-combo-main):not(.fusion-combo-actions):not(.fusion-combo-add):hover:not(:disabled),.fusion-settings .fusion-actions button:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 2px 6px rgba(0,0,0,0.08)}
.fusion-settings .fusion-card button:not(.fusion-combo-main):not(.fusion-combo-actions):not(.fusion-combo-add):active:not(:disabled),.fusion-settings .fusion-actions button:active:not(:disabled){transform:translateY(0)}
.fusion-settings button:disabled{opacity:.5;cursor:default}
.fusion-settings :is(button,select):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.fusion-settings [role=alert]{color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.fusion-settings details{font-size:13px;line-height:21px}
.fusion-settings summary{cursor:pointer;font-weight:500}
.fusion-settings .fusion-limits{display:flex;flex-direction:column;gap:12px;padding-top:14px}
.fusion-settings :is(input[type=number],input[type=text]){min-width:0;width:100%;box-sizing:border-box;background-color:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:7px 10px;font:inherit;transition:border-color .15s ease}
.fusion-settings :is(input[type=number],input[type=text]):hover{border-color:var(--dsw-alias-border-l1)}
.fusion-settings .fusion-consent{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:18px}
.fusion-optional{display:flex;flex-direction:column;gap:12px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l1)}
/* Two classes on purpose: the shared .fusion-settings label grid (85px first
   column) would otherwise win and push the box 85px away from its own text. */
.fusion-settings .fusion-toggle{display:flex;align-items:flex-start;gap:10px;padding:11px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background-color:var(--dsw-alias-bg-layer-1);cursor:pointer;font-size:13px;line-height:20px;transition:border-color .15s ease,background-color .15s ease}
.fusion-settings .fusion-toggle:hover{background-color:var(--dsw-alias-interactive-bg-hover)}
.fusion-settings .fusion-toggle:focus-within{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.fusion-settings .fusion-toggle[data-on=true]{border-color:var(--dsw-alias-brand-primary);background-color:var(--dsw-alias-interactive-bg-hover-accent)}
.fusion-settings .fusion-toggle input{flex:none;width:16px;height:16px;margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.fusion-toggle-text{display:flex;flex-direction:column;gap:3px;min-width:0}
.fusion-toggle-title{font-size:13px;font-weight:600;overflow-wrap:anywhere}
.fusion-toggle-text small{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.fusion-foreman-panel{display:flex;flex-direction:column;gap:12px;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background-color:var(--dsw-alias-bg-module-platform)}
.fusion-foreman-panel>p{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.fusion-field-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.fusion-settings :is(input[type=number],input[type=text])[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.fusion-combos{display:flex;flex-direction:column;gap:8px}
.fusion-settings .fusion-combo{display:flex;align-items:stretch;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background-color:var(--dsw-alias-bg-layer-1);font-size:13px;overflow:hidden;transition:border-color .15s ease,background-color .15s ease,box-shadow .15s ease}
.fusion-settings .fusion-combo:hover{border-color:var(--dsw-alias-border-l1);background-color:var(--dsw-alias-interactive-bg-hover)}
.fusion-settings .fusion-combo[data-active=true]{border-color:var(--dsw-alias-brand-primary);background-color:var(--dsw-alias-bg-layer-1);box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary)}
.fusion-settings .fusion-combo-main{flex:1 1 auto;display:flex;align-items:center;gap:10px;min-width:0;padding:11px 12px;background:none;border:0;border-radius:0;color:inherit;font:inherit;text-align:left;cursor:pointer}
.fusion-settings .fusion-combo-main:hover{background:none}
.fusion-settings .fusion-combo :is(.fusion-combo-main,.fusion-combo-actions):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.fusion-settings .fusion-combo-check{position:relative;flex:none;width:14px;height:14px;border:1.5px solid var(--dsw-alias-border-l2);border-radius:50%;transition:border-color .15s ease}
.fusion-settings .fusion-combo:hover .fusion-combo-check{border-color:var(--dsw-alias-label-tertiary)}
.fusion-settings .fusion-combo[data-active=true] .fusion-combo-check{border-color:var(--dsw-alias-brand-primary)}
.fusion-settings .fusion-combo[data-active=true] .fusion-combo-check::after{content:'';position:absolute;inset:2.5px;border-radius:50%;background:var(--dsw-alias-brand-primary)}
.fusion-settings .fusion-combo-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.fusion-settings .fusion-combo-name{font-weight:600;overflow-wrap:anywhere}
.fusion-settings .fusion-combo-routes{color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.fusion-settings .fusion-combo-roles{color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.fusion-settings .fusion-combo-stale{color:var(--dsw-alias-state-error-primary);font-size:12px;overflow-wrap:anywhere}
.fusion-settings .fusion-combo-actions{flex:none;align-self:stretch;display:flex;align-items:center;padding:0 14px;border:0;border-left:1px solid var(--dsw-alias-border-l1);border-radius:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;transition:color .15s ease,background-color .15s ease}
.fusion-settings .fusion-combo-actions:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);background-color:var(--dsw-alias-interactive-bg-hover-danger)}
.fusion-settings .fusion-combo-actions:disabled{opacity:.4;cursor:default}
.fusion-settings .fusion-combo-add{align-self:flex-start;padding:8px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;cursor:pointer;transition:background-color .15s ease,border-color .15s ease}
.fusion-settings .fusion-combo-add:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l1)}
.fusion-tip{padding:10px 14px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l1);border-left:3px solid var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.fusion-cache{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-module-platform);padding:16px;display:flex;flex-direction:column;gap:12px}
.fusion-cache h3{margin:0}
.fusion-cache-summary{cursor:pointer;font-weight:600;font-size:14px;display:flex;align-items:center;justify-content:space-between;list-style:none;user-select:none;padding:2px 0;transition:color .15s ease}
.fusion-cache-summary:hover{color:var(--dsw-alias-label-primary)}
.fusion-cache-summary::-webkit-details-marker{display:none}
.fusion-cache-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:4px}
.fusion-cache-title{display:inline-flex;align-items:center;gap:6px}
.fusion-cache-title h3{margin:0;font-size:15px;font-weight:600}
.fusion-cache-indicator{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
.fusion-cache-chevron{display:inline-block;width:7px;height:7px;border-right:2px solid var(--dsw-alias-label-secondary);border-bottom:2px solid var(--dsw-alias-label-secondary);transform:rotate(-45deg);transition:transform .15s ease;margin-left:2px}
.fusion-cache[open] .fusion-cache-chevron{transform:rotate(45deg)}
.fusion-cache-content{display:flex;flex-direction:column;gap:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2);margin-top:4px}
.fusion-cache-model{display:flex;flex-direction:column;gap:8px;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.fusion-cache-model small{display:block;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.fusion-cache-controls{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) auto;gap:10px;align-items:end}
.fusion-cache-controls label{display:grid;grid-template-columns:1fr;gap:4px}
.fusion-cache-controls button{padding:6px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12.5px;font-weight:500;cursor:pointer;height:36px;transition:background-color .15s ease,border-color .15s ease}
.fusion-cache-controls button:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l1)}
.fusion-cache a{color:var(--dsw-alias-brand-primary)}
@media(max-width:560px){.fusion-cache-controls{grid-template-columns:1fr}}
.fusion-history{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-module-platform);padding:16px;display:flex;flex-direction:column;gap:12px}
.fusion-history-summary{cursor:pointer;font-weight:600;font-size:14px;display:flex;align-items:center;justify-content:space-between;list-style:none;user-select:none;padding:2px 0;transition:color .15s ease}
.fusion-history-summary:hover{color:var(--dsw-alias-label-primary)}
.fusion-history-summary::-webkit-details-marker{display:none}
.fusion-history-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:4px}
.fusion-history-title{display:inline-flex;align-items:center;gap:6px}
.fusion-history-title h3{margin:0;font-size:15px;font-weight:600}
.fusion-history-indicator{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
.fusion-history-chevron{display:inline-block;width:7px;height:7px;border-right:2px solid var(--dsw-alias-label-secondary);border-bottom:2px solid var(--dsw-alias-label-secondary);transform:rotate(-45deg);transition:transform .15s ease;margin-left:2px}
.fusion-history[open] .fusion-history-chevron{transform:rotate(45deg)}
.fusion-history-content{display:flex;flex-direction:column;gap:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2);margin-top:4px}
.fusion-history-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.fusion-history-header button{padding:6px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12.5px;font-weight:500;cursor:pointer;transition:background-color .15s ease,border-color .15s ease}
.fusion-history-header button:hover:not(:disabled){background-color:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l1)}
.fusion-history-panel{box-sizing:border-box;width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-module-platform);padding:16px;display:flex;flex-direction:column;gap:12px}
.fusion-history-usage h3{margin:0;font-size:14px;font-weight:600}
.fusion-history table{width:100%;border-collapse:collapse;font-size:12px;text-align:left}
.fusion-history :is(th,td){padding:8px;border-bottom:1px solid var(--dsw-alias-border-l2);font-weight:400;vertical-align:top;font-variant-numeric:tabular-nums}
.fusion-history thead th{background:var(--dsw-alias-bg-layer-1);font-weight:600;color:var(--dsw-alias-label-secondary)}
.fusion-history caption{text-align:left;font-size:13px;margin-bottom:8px}
.fusion-history small{display:block;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.fusion-history ol{padding-left:20px;margin:0}
.fusion-history li{padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.fusion-history li:last-child{border-bottom:0}
.fusion-history h3{margin:0;font-size:14px;font-weight:600}
.fusion-history p{overflow-wrap:anywhere}
.fusion-history-tasks-summary{cursor:pointer;font-weight:600;font-size:14px;display:flex;align-items:center;justify-content:space-between;list-style:none;user-select:none;padding:2px 0;transition:color .15s ease}
.fusion-history-tasks-summary:hover{color:var(--dsw-alias-label-primary)}
.fusion-history-tasks-summary::-webkit-details-marker{display:none}
.fusion-history-tasks-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:4px}
.fusion-history-tasks-title{display:inline-flex;align-items:center;gap:6px}
.fusion-history-count{font-size:13px;font-weight:400;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.fusion-history-tasks-indicator{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
.fusion-history-tasks-chevron{display:inline-block;width:7px;height:7px;border-right:2px solid var(--dsw-alias-label-secondary);border-bottom:2px solid var(--dsw-alias-label-secondary);transform:rotate(-45deg);transition:transform .15s ease;margin-left:2px}
.fusion-history-tasks[open] .fusion-history-tasks-chevron{transform:rotate(45deg)}
.fusion-history-tasks-content{display:flex;flex-direction:column;gap:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2);margin-top:4px}
.fusion-history-item-header{display:flex;align-items:center;justify-content:space-between;gap:12px}
.fusion-history-item-header h3{margin:0;font-size:14px;font-weight:600}
.fusion-history-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}
.fusion-history-actions button{padding:4px 12px;font-size:12px;font-weight:500;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground,#fff);cursor:pointer;transition:background-color .15s ease}
.fusion-history-actions button.fusion-btn-subtle{background:transparent;border-color:transparent;color:var(--dsw-alias-label-primary);padding:4px 10px}
.fusion-history-actions button.fusion-btn-subtle:hover{background:var(--dsw-alias-interactive-bg-hover)}
.fusion-history-confirm-text{font-size:12px;color:var(--dsw-alias-label-secondary)}
.fusion-history-plan-review{margin-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.fusion-history-plan-review summary{cursor:pointer;overflow-wrap:anywhere}
.fusion-history-plan-review ul{margin:6px 0 0;padding-left:18px;display:flex;flex-direction:column;gap:6px}
.fusion-history-plan-review small{display:block;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}
@media(max-width:480px){.fusion-page{padding:0 16px 32px}.fusion-settings .fusion-card label:not(.fusion-toggle){grid-template-columns:1fr;gap:6px}.fusion-settings .fusion-card{padding:16px}}
.fusion-nav{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l2);align-self:flex-start;flex-wrap:wrap;margin:0}
.fusion-nav button{border-radius:7px;padding:6px 14px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;cursor:pointer;transition:background-color .15s ease,color .15s ease,border-color .15s ease,box-shadow .15s ease}
.fusion-nav button:hover:not([aria-pressed=true]){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.fusion-nav button[aria-pressed=true]{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,0.06)}
.fusion-section{display:flex;flex-direction:column;gap:18px;min-width:0}
.fusion-section>h3{margin:0;font-size:16px;line-height:24px;font-weight:600;letter-spacing:-0.01em;color:var(--dsw-alias-label-primary)}
/* An author rule beats the UA [hidden] style, so hiding a section needs its own rule. */
.fusion-section[hidden]{display:none}
@media(prefers-reduced-motion:reduce){.fusion-settings button,.fusion-settings .fusion-card button,.fusion-settings .fusion-actions button,.fusion-settings .fusion-combo,.fusion-settings .fusion-combo-actions,.fusion-settings .fusion-combo-add,.fusion-settings .fusion-nav button,.fusion-settings .fusion-toggle{transition:none !important;transform:none !important}}
`

const key = (route: PhysicalRoute | undefined) => route ? JSON.stringify([route.provider, route.model]) : ''

export function ModelChoice({ role, route, catalog, onChange }: {
  role: 'Lead' | 'Sidekick' | 'compactor' | 'Foreman'; route?: PhysicalRoute; catalog: SettingsCatalog; onChange(route: PhysicalRoute | undefined): void
}) {
  const lang = useLang()
  const name = role === 'compactor' ? tr(lang, '压缩', 'Compaction') : role === 'Foreman' ? tr(lang, '工长', 'Foreman') : role
  const selectedGroup = catalog.groups.find(group => group.id === route?.provider)
  const model = selectedGroup?.models.find(model => model.id === route?.model)
  const unsupported = role === 'Foreman' && selectedGroup?.foremanUnsupported === 'acp-agent'
  // A saved route the catalog no longer offers would otherwise fall back to the
  // placeholder, silently reading as "nothing chosen" — and hiding which model
  // went away. Keep it listed, disabled and labelled, until it is replaced.
  const stale = route !== undefined && model === undefined
  return <fieldset>
    <legend>{name}</legend>
    <p>{role === 'Lead' ? tr(lang, '回答问题、制定方案并审查结果。', 'Answers, plans and reviews.') : role === 'Sidekick' ? tr(lang, '执行命令和修改，接收反馈后继续。', 'Runs commands and makes changes, then continues with feedback.') : role === 'Foreman' ? tr(lang, '独立审查计划，发现潜在语义缺陷。', 'Independently audits plans to identify semantic gaps.') : tr(lang, '整理较早的上下文，供 Lead 或 Worker 继续工作。', 'Summarises older context so the Lead or Sidekick can continue.')}</p>
    <label>{tr(lang, '模型', 'Model')}<select aria-label={tr(lang, `${name} 模型`, `${name} model`)} value={key(route)} onChange={event => {
      if (!event.target.value) { onChange(undefined); return }
      const [provider, model] = JSON.parse(event.target.value) as [string, string]
      onChange({ provider, model })
    }}>
      <option value="" disabled={role !== 'compactor'}>{role === 'compactor' ? tr(lang, '使用当前角色模型', 'Use the role\'s own model') : tr(lang, '选择已连接的模型', 'Choose a connected model')}</option>
      {stale && route && <option value={key(route)} disabled>{tr(lang, `已不可用：${route.provider}/${route.model}`, `No longer available: ${route.provider}/${route.model}`)}</option>}
      {catalog.groups.map(group => <optgroup key={group.id} label={group.name} disabled={role === 'Foreman' && group.foremanUnsupported === 'acp-agent'}>
        {group.models.map(model => <option key={model.id} value={key({ provider: group.id, model: model.id })}>{model.name}</option>)}
      </optgroup>)}
    </select></label>
    {stale && route && <p role="alert">{tr(lang, `这个角色保存的模型 ${route.provider}/${route.model} 已不可用，请重新选择。`,
      `This role's saved model ${route.provider}/${route.model} is no longer available; choose another.`)}</p>}
    {unsupported && route && <p role="alert">{tr(lang, `工长不能使用 ACP Agent 线路 ${route.provider}/${route.model}，请选择其他线路。`,
      `Foreman cannot use ACP agent route ${route.provider}/${route.model}; choose another route.`)}</p>}
    {!unsupported && model?.reasoning && route && <label>{tr(lang, '推理强度', 'Reasoning')}<select aria-label={tr(lang, `${name} 推理强度`, `${name} reasoning`)} value={route.reasoningEffort ?? ''} onChange={event => {
      const { reasoningEffort: _old, ...physical } = route
      onChange({ ...physical, ...(event.target.value ? { reasoningEffort: event.target.value } : {}) })
    }}>
      <option value="">{tr(lang, '模型默认', 'Model default')}{model.reasoning.defaultEffort ? ` · ${model.reasoning.defaultEffort}` : ''}</option>
      {model.reasoning.efforts.map(effort => <option key={effort.id} value={effort.id}>{effort.name}</option>)}
    </select></label>}
  </fieldset>
}

/** Same physical route, including reasoning effort: a different effort is a different arm. */
const sameRoute = (left: { provider: string; model: string; reasoningEffort?: string },
  right: { provider: string; model: string; reasoningEffort?: string } | undefined): boolean =>
  right !== undefined && left.provider === right.provider && left.model === right.model
  && left.reasoningEffort === right.reasoningEffort

let draftKeys = 0
const toDraft = (pairs: readonly SavedPairView[]): DraftCombo[] => pairs.map(({ id, name, pair }) => ({ key: id, id, name, pair }))

/** The three regions of this one page. Fusion is the default and the plugin's core. */
type StudioSection = 'fusion' | 'antigravity' | 'acp'
const STUDIO_SECTIONS: readonly StudioSection[] = ['fusion', 'antigravity', 'acp']
const SECTION_ID = (section: StudioSection) => `fusion-section-${section}`

export function FusionSettings() {
  const lang = useLang()
  const [section, setSection] = useState<StudioSection>('fusion')
  const [state, setState] = useState<SettingsState>()
  const [draft, setDraft] = useState<DraftCombo[]>([])
  const [active, setActive] = useState(0)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [saving, setSaving] = useState(false)
  const current = draft[Math.min(active, draft.length - 1)]
  const routeName = (route?: PhysicalRoute) => route
    ? state?.catalog.groups.find(group => group.id === route.provider)?.models.find(model => model.id === route.model)?.name
      ?? `${route.provider}/${route.model}` : '—'
  const roleLabel = (role: PairRole) => role === 'lead' ? tr(lang, 'Lead', 'Lead')
    : role === 'worker' ? tr(lang, 'Sidekick', 'Sidekick') : role === 'foreman' ? tr(lang, '工长', 'Foreman') : tr(lang, '压缩模型', 'Compaction model')
  const update = (change: (combo: DraftCombo) => DraftCombo) => setDraft(value => value.map((combo, index) =>
    combo.key === current?.key ? change(combo) : combo))
  const chooseModel = (role: 'lead' | 'worker', route: PhysicalRoute) => update(combo => ({ ...combo, pair: { ...combo.pair, [role]: route,
    ...(combo.pair.cacheKeepalive ? { cacheKeepalive: { ...combo.pair.cacheKeepalive, [role]: role === 'lead' ? 'auto' : false } } : {}) } }))
  // One reader for both the first load and the post-save confirmation. A refusal
  // from the Host names the reason (stale revision, missing credential, a check
  // that threw); reporting only "cannot read settings" left nothing to act on,
  // which is exactly how a missing API route used to look from this page.
  const readSettings = async (signal?: AbortSignal): Promise<SettingsState> => {
    const response = await fetch(`${FUSION_API_PATH}?view=settings`, { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) })
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null
      throw new Error(tr(lang, '无法读取 Fusion 设置', 'Cannot read Fusion settings')
        + tr(lang, '：', ': ') + (body?.error ?? `HTTP ${response.status}`))
    }
    return await response.json() as SettingsState
  }
  useEffect(() => {
    const abort = new AbortController()
    void readSettings(abort.signal)
      .then(value => { setState(value); setDraft(toDraft(value.pairs)); setActive(0) })
      .catch(error => { if (!abort.signal.aborted) setError(String(error)) })
    return () => abort.abort()
  }, [])
  const addCombo = () => {
    draftKeys += 1
    setDraft(value => [...value, { key: `new-${draftKeys}`, name: tr(lang, `组合 ${value.length + 1}`, `Combo ${value.length + 1}`), pair: {} }])
    setActive(draft.length)
  }
  const removeCombo = (index: number) => {
    setDraft(value => value.filter((_, position) => position !== index))
    setActive(Math.max(0, Math.min(active > index ? active - 1 : active, draft.length - 2)))
  }
  const save = async () => {
    if (!state) return
    const invalid = draft.findIndex(combo => !combo.pair.lead || !combo.pair.worker || !combo.name.trim())
    if (invalid >= 0) { setError(tr(lang, `第 ${invalid + 1} 个组合还不完整：需要名称、Lead 和 Sidekick。`, `Combo ${invalid + 1} is incomplete: it needs a name, a Lead and a Sidekick.`)); return }
    const missingForeman = draft.findIndex(combo => combo.pair.foreman && (!combo.pair.foreman.route || !combo.pair.foreman.route.model || !combo.pair.foreman.route.model.trim()))
    if (missingForeman >= 0) {
      setError(tr(lang, `第 ${missingForeman + 1} 个组合开启了工长审查，必须选择工长模型。`, `Combo ${missingForeman + 1} has Foreman review enabled: choose a Foreman model.`))
      return
    }
    // Checked here as well as on the Host so the message can name the combo, the
    // field and the value the user typed, instead of restating every bound at once.
    const badForeman = draft.flatMap((combo, index) => {
      const foreman = combo.pair.foreman
      if (!foreman) return []
      if (!Number.isSafeInteger(foreman.maxOutputTokens) || foreman.maxOutputTokens < 1 || foreman.maxOutputTokens > FOREMAN_MAX_OUTPUT_TOKENS) {
        return [tr(lang, `第 ${index + 1} 个组合的工长输出上限必须是 1–${FOREMAN_MAX_OUTPUT_TOKENS} 的整数 Token，现在是 ${foreman.maxOutputTokens}。`,
          `Combo ${index + 1}: the Foreman output limit must be an integer of 1–${FOREMAN_MAX_OUTPUT_TOKENS} tokens; it is ${foreman.maxOutputTokens}.`)]
      }
      if (foreman.timeoutMs !== undefined
        && (!Number.isSafeInteger(foreman.timeoutMs) || foreman.timeoutMs < FOREMAN_TIMEOUT_MS.min || foreman.timeoutMs > FOREMAN_TIMEOUT_MS.max)) {
        return [tr(lang, `第 ${index + 1} 个组合的工长超时必须 ${FOREMAN_TIMEOUT_MS.min}–${FOREMAN_TIMEOUT_MS.max} 毫秒（留空表示不设上限），现在是 ${foreman.timeoutMs}。`,
          `Combo ${index + 1}: the Foreman timeout must be ${FOREMAN_TIMEOUT_MS.min}–${FOREMAN_TIMEOUT_MS.max} ms (leave it empty for no ceiling); it is ${foreman.timeoutMs}.`)]
      }
      return []
    })
    if (badForeman.length) { setError(badForeman.join(tr(lang, ' ', ' '))); return }
    // A route that no longer exists cannot be saved, and the Host's own refusal
    // names only the role. Checked here so the message can name the combo too:
    // with several rows, "the Lead model is gone" does not say which row to open.
    const stale = draft.flatMap((combo, index) => missingRoutes(combo.pair, state.catalog).map(({ role, route }) =>
      tr(lang, `第 ${index + 1} 个组合「${combo.name.trim() || tr(lang, '未命名组合', 'Untitled combo')}」的 ${roleLabel(role)} 模型已不可用：${route.provider}/${route.model}。请为该角色重新选择模型。`,
        `Combo ${index + 1} "${combo.name.trim() || 'Untitled combo'}" still names a ${roleLabel(role)} model that is no longer available: ${route.provider}/${route.model}. Choose a model for that role again.`)))
    if (stale.length) { setError(stale.join(tr(lang, ' ', ' '))); return }
    setSaving(true); setError(undefined); setNotice(undefined)
    try {
      const pairs = draft.map(({ id, name, pair }) => {
        const { outputTokens, ...rest } = pair
        const limits = Object.fromEntries(Object.entries(outputTokens ?? {}).filter(([, tokens]) => Number.isSafeInteger(tokens) && Number(tokens) > 0))
        return { ...(id ? { id } : {}), name: name.trim(), pair: { ...rest, ...(Object.keys(limits).length ? { outputTokens: limits } : {}) } }
      })
      const response = await fetch(FUSION_API_PATH, { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'configure', revision: state.revision, pairs }) })
      const result = await response.json() as { revision: number; error?: string }
      if (!response.ok) throw new Error(result.error ?? tr(lang, '保存失败，请刷新后重试', 'Save failed; refresh and try again'))
      const confirmed = await readSettings().catch(error => { throw new Error(tr(lang, '配置已提交，但暂时无法确认，请刷新', 'Saved, but not confirmed yet; refresh')
        + tr(lang, '：', ': ') + (error instanceof Error ? error.message : String(error))) })
      const next = confirmed
      const nextDraft = toDraft(next.pairs)
      setState(next); setDraft(nextDraft)
      // Stay on the combo the user was editing. The Host keeps the submitted order and
      // reuses the ids it already knew, so the saved row is still the same row; resetting
      // to 0 hid the row just saved and looked like the save had replaced it.
      const saved = current?.id ? nextDraft.findIndex(combo => combo.id === current.id) : -1
      setActive(saved >= 0 ? saved : Math.min(active, nextDraft.length - 1))
      settingsChanged()
      setNotice(tr(lang, '组合已保存。模型菜单中每个组合各占一项，不同会话可以同时使用不同组合。', 'Combos saved. Each one is its own model-menu entry, so different conversations can use different combos at the same time.'))
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setSaving(false) }
  }
  const dirty = state ? JSON.stringify(draft.map(({ id, name, pair }) => ({ id, name, pair })))
    !== JSON.stringify(state.pairs.map(({ id, name, pair }) => ({ id, name, pair }))) : false
  const blocked = state?.pairs.filter(pair => !pair.authorized) ?? []
  // Flagged while the user types, so an out-of-range number is visible before the
  // save round trip — the Host's refusal used to arrive as one sentence covering
  // model, output limit and timeout together, naming none of them.
  const foremanNow = current?.pair.foreman
  const foremanTokensInvalid = foremanNow !== undefined
    && (!Number.isSafeInteger(foremanNow.maxOutputTokens) || foremanNow.maxOutputTokens < 1 || foremanNow.maxOutputTokens > FOREMAN_MAX_OUTPUT_TOKENS)
  const foremanTimeoutInvalid = foremanNow?.timeoutMs !== undefined
    && (!Number.isSafeInteger(foremanNow.timeoutMs) || foremanNow.timeoutMs < FOREMAN_TIMEOUT_MS.min || foremanNow.timeoutMs > FOREMAN_TIMEOUT_MS.max)
  return <div className="fusion-page">
    <style>{styles}</style>
    <div className="fusion-settings">
      <header data-window-drag><h2>{STUDIO_TITLE}</h2>
        <p>{tr(lang, '一个插件整合三种能力：Fusion 组合（在这里配置，Lead 与 Sidekick 分摊工作与成本）、Antigravity（agy CLI 模型线路，账号与额度管理）与 ACP 代理线路（接入说明）。左侧边栏只有 Fusion 一个入口，三个区域在本页内切换。',
          'One plugin for three capabilities: Fusion combos (configured here — a Lead and a Sidekick sharing the work and the cost), Antigravity (the agy CLI model route, with account and quota management) and ACP agent routes (setup guidance). The sidebar has one entry — Fusion — and the three are sections of this page.')}</p>
      </header>
      {/* A button group, not a tablist: no roving tabindex, no arrow-key focus
          management, so it must not claim role="tab". The sections stay plain
          accessible regions the buttons point at. */}
      <nav className="fusion-nav" aria-label={tr(lang, '本页区域', 'Page sections')}>
        {STUDIO_SECTIONS.map(name => <button key={name} type="button"
          aria-pressed={section === name}
          aria-controls={SECTION_ID(name)}
          onClick={() => setSection(name)}>{name === 'fusion' ? tr(lang, 'Fusion 组合', 'Fusion combos')
            : name === 'antigravity' ? tr(lang, 'Antigravity', 'Antigravity') : tr(lang, 'ACP 线路', 'ACP routes')}</button>)}
      </nav>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {/* The Fusion region stays mounted while another section is shown: unsaved
          combo edits and the selected row live in this component's state, and a
          hidden section keeps them. `hidden` (not unmounting) is what preserves them. */}
      <div className="fusion-section" id={SECTION_ID('fusion')} hidden={section !== 'fusion'}
        role="region" aria-label={tr(lang, 'Fusion 组合', 'Fusion combos')}>
        <h3>{tr(lang, 'Fusion 组合', 'Fusion combos')}</h3>
        <p>{tr(lang, '每个组合是一对 Lead 和 Sidekick，会作为单独的一项出现在模型菜单里。开启多个会话时，可以为每个会话选择不同的组合。', 'Each combo is a Lead and a Sidekick pair, listed as its own entry in the model menu. With several conversations open, each one can use a different combo.')}</p>
        <p>{tr(lang, 'Lead 处理日常请求、安排工作并审查结果；Sidekick 执行委派的任务。', 'The Lead handles requests, plans and reviews; the Sidekick does the delegated work.')}</p>
        <p className="fusion-tip"><b>{tr(lang, '搭配建议', 'Pairing tip')}</b>: {tr(lang, 'Fusion 省钱靠的是 Sidekick 比 Lead 便宜得多。选一个强的前沿模型当 Lead，再选一个价格低很多（最好 5 倍以上）的模型当 Sidekick；两者价格越接近，越省不了钱。',
          'Fusion saves money because the Sidekick is much cheaper than the Lead. Pick a strong frontier Lead and a Sidekick that costs far less (ideally 5× or more); the closer their prices, the smaller the saving.')}</p>
        {!state && !error && <p role="status">{tr(lang, '正在读取模型…', 'Loading models…')}</p>}
        {state && <>
        <section className="fusion-card" aria-label={tr(lang, '组合列表', 'Combo list')}>
          <div className="fusion-combos">
            {draft.map((combo, index) => {
              const selected = combo.key === current?.key
              const label = combo.name.trim() || tr(lang, '未命名组合', 'Untitled combo')
              // The whole row is the selection target: the button spans the row up to the Delete
              // button, so the padding and the empty space beside the text select the combo too.
              return <div className="fusion-combo" key={combo.key} data-active={selected}>
                <button type="button" className="fusion-combo-main" aria-pressed={selected}
                  onClick={() => setActive(index)}>
                  <span className="fusion-combo-check" aria-hidden="true" />
                  <span className="fusion-combo-text">
                    <span className="fusion-combo-name">{label}</span>
                    <span className="fusion-combo-routes">{`${routeName(combo.pair.lead)} → ${routeName(combo.pair.worker)}`}</span>
                    {combo.pair.foreman && <span className="fusion-combo-roles">
                      {tr(lang, `工长：${routeName(combo.pair.foreman.route)}`, `Foreman: ${routeName(combo.pair.foreman.route)}`)}</span>}
                    {missingRoutes(combo.pair, state.catalog).length > 0 && <span className="fusion-combo-stale">
                      {tr(lang, '有模型已不可用，需要重新选择', 'A model is no longer available; choose it again')}</span>}
                  </span>
                </button>
                <button type="button" className="fusion-combo-actions" disabled={saving || draft.length <= 1}
                  aria-label={tr(lang, `删除组合 ${label}`, `Delete combo ${label}`)}
                  onClick={event => { event.stopPropagation(); removeCombo(index) }}>{tr(lang, '删除', 'Delete')}</button>
              </div>
            })}
            {!draft.length && <p>{tr(lang, '还没有组合。新增一个，选择 Lead 和 Sidekick 后保存。', 'No combos yet. Add one, choose a Lead and a Sidekick, then save.')}</p>}
          </div>
          <button type="button" className="fusion-combo-add" disabled={saving || draft.length >= state.maxPairs} onClick={addCombo}>{tr(lang, '＋ 新增组合', '+ Add combo')}</button>
          <p>{tr(lang, `最多保存 ${state.maxPairs} 个组合；模型菜单中的名称是「Fusion · 组合名称」。`, `Up to ${state.maxPairs} combos; the model menu shows them as “Fusion · name”.`)}</p>
        </section>
        {current && <fieldset className="fusion-card" disabled={saving}>
          <label>{tr(lang, '名称', 'Name')}<input type="text" maxLength={40} aria-label={tr(lang, '组合名称', 'Combo name')}
            value={current.name} onChange={event => update(combo => ({ ...combo, name: event.target.value }))} /></label>
          <ModelChoice role="Lead" route={current.pair.lead} catalog={state.catalog} onChange={route => { if (route) chooseModel('lead', route) }} />
          <ModelChoice role="Sidekick" route={current.pair.worker} catalog={state.catalog} onChange={route => { if (route) chooseModel('worker', route) }} />
          <details><summary>{tr(lang, '上下文压缩模型 · 可选', 'Compaction model · optional')}</summary>
            <div className="fusion-limits">
              <p>{tr(lang, '默认由当前角色模型压缩。也可以单独选择已连接的模型；请求由所选账号计费。', 'By default each role compacts with its own model. You can pick another connected model; its account is billed.')}</p>
              <ModelChoice role="compactor" route={current.pair.compactor?.route} catalog={state.catalog} onChange={route => update(combo => {
                const { compactor, ...rest } = combo.pair
                return { ...combo, pair: route ? { ...rest, compactor: { route, maxOutputTokens: compactor?.maxOutputTokens ?? 8192 } } : rest }
              })} />
              {current.pair.compactor && <label>{tr(lang, '输出上限', 'Output limit')}<input aria-label={tr(lang, '压缩输出 Token 上限', 'Compaction output token limit')} type="number" min="1" max="128000"
                value={current.pair.compactor.maxOutputTokens} onChange={event => { const maxOutputTokens = Number(event.target.value)
                  update(combo => combo.pair.compactor ? { ...combo, pair: { ...combo.pair, compactor: { ...combo.pair.compactor, maxOutputTokens } } } : combo) }} /></label>}
            </div>
          </details>
          <div className="fusion-optional">
            <label className="fusion-toggle" data-on={Boolean(current.pair.foreman)}>
              <input
                type="checkbox"
                aria-label={tr(lang, '启用工长审查', 'Enable Foreman review')}
                checked={Boolean(current.pair.foreman)}
                onChange={event => {
                  const enabled = event.target.checked
                  update(combo => {
                    const { foreman: _old, ...rest } = combo.pair
                    if (!enabled) return { ...combo, pair: rest }
                    return {
                      ...combo,
                      pair: {
                        ...rest,
                        foreman: {
                          route: combo.pair.lead && !state.catalog.groups.some(group => group.id === combo.pair.lead?.provider && group.foremanUnsupported)
                            ? combo.pair.lead : { provider: '', model: '' },
                          // A review that finds many problems must still fit its budget, and a
                          // slow reviewer must be allowed to finish: 4096 output tokens and 30
                          // seconds turned real reviews into `max-tokens` and `TimeoutError`
                          // aborts, producing no audit verdict. 8192 then aborted two reviews at
                          // exactly the cap, because thinking counts as output on a `high` route,
                          // so a new reviewer starts at 16384. A new reviewer has no time
                          // ceiling: it ends on its own verdict, and the inspection cap plus the
                          // final-answer request are what bound it.
                          maxOutputTokens: 16384,
                        },
                      },
                    }
                  })
                }}
              />
              <span className="fusion-toggle-text">
                {/* A span, not <b>: the section's only bold lead-in is the pairing tip. */}
                <span className="fusion-toggle-title">{tr(lang, '工长计划审查', 'Foreman plan review')}</span>
                {/* The closed row still says what it is set to: a bare checkbox left
                    the user guessing whether a Foreman was configured at all. */}
                <small>{current.pair.foreman
                  ? current.pair.foreman.route.provider && current.pair.foreman.route.model
                    ? tr(lang, `已启用 · ${routeName(current.pair.foreman.route)} · 每一份计划都先审查`,
                      `On · ${routeName(current.pair.foreman.route)} · every plan is reviewed first`)
                    : tr(lang, '已启用，但还没有选择工长模型：保存前必须选一个。', 'On, but no Foreman model is chosen yet; choose one before saving.')
                  : tr(lang, '可选。开启后每一份候选计划都先由独立模型审查，发现语义缺陷；关闭时不影响任何流程。',
                    'Optional. When on, an independent model reviews every candidate plan before it runs; when off nothing changes.')}</small>
              </span>
            </label>
            {current.pair.foreman && (
              <div className="fusion-foreman-panel">
                <p>{tr(lang, '工长只审查 Lead 定稿的方案，可通过 Fusion 检查证据，但不负责修改或修复。Antigravity 审查直接请求模型，不启动 agy；ACP Agent 在隔离空目录与禁用原生工具权限下运行，仅通过 Fusion 查证。审查不可用时不派工。',
                  'Foreman audits finalized Lead plans and can inspect evidence through Fusion, but does not edit or apply fixes. Antigravity reviews use direct model inference without starting agy; ACP agents run in an isolated empty sandbox with native tools rejected and inspect only through Fusion. An unavailable review blocks dispatch.')}</p>
                {/* The plan warns against a hard price check and for a same-model arm: the same
                    model in a separate context is a valid experiment, so this is a hint, and
                    saving is never refused for it. */}
                {current.pair.foreman.route.provider && current.pair.foreman.route.model
                  && sameRoute(current.pair.foreman.route, current.pair.lead)
                  && <p role="status">{tr(lang, '工长与 Lead 使用同一个模型。独立上下文仍然是有效的审查，但两者会看到同样的盲区；可以换一个模型提高独立性。',
                    'The Foreman uses the same model as the Lead. A separate context still reviews independently, but both share the same blind spots; a different model would be more independent.')}</p>}
                {current.pair.foreman.route.provider && current.pair.foreman.route.model
                  && sameRoute(current.pair.foreman.route, current.pair.worker)
                  && <p role="status">{tr(lang, '工长与 Sidekick 使用同一个模型。这不阻止保存；两者职责不同，独立上下文仍是有效的审查。',
                    'The Foreman uses the same model as the Sidekick. This does not block saving; the roles differ, so a separate context still reviews independently.')}</p>}
                <ModelChoice
                  role="Foreman"
                  route={current.pair.foreman.route}
                  catalog={state.catalog}
                  onChange={route => {
                    update(combo => {
                      if (!combo.pair.foreman) return combo
                      return {
                        ...combo,
                        pair: {
                          ...combo.pair,
                          foreman: {
                            ...combo.pair.foreman,
                            route: route ?? { provider: '', model: '' },
                          },
                        },
                      }
                    })
                  }}
                />
                <label>
                  {tr(lang, '输出上限', 'Output limit')}
                  <input
                    aria-label={tr(lang, '工长输出 Token 上限', 'Foreman output token limit')}
                    aria-invalid={foremanTokensInvalid}
                    type="number"
                    min="1"
                    max={FOREMAN_MAX_OUTPUT_TOKENS}
                    value={current.pair.foreman.maxOutputTokens}
                    onChange={event => {
                      const maxOutputTokens = Number(event.target.value)
                      update(combo =>
                        combo.pair.foreman
                          ? { ...combo, pair: { ...combo.pair, foreman: { ...combo.pair.foreman, maxOutputTokens } } }
                          : combo,
                      )
                    }}
                  />
                </label>
                {foremanTokensInvalid && <p className="fusion-field-error" role="alert">
                  {tr(lang, `输出上限要在 1–${FOREMAN_MAX_OUTPUT_TOKENS} 之间，现在是 ${current.pair.foreman.maxOutputTokens}。`,
                    `The output limit must be 1–${FOREMAN_MAX_OUTPUT_TOKENS}; it is ${current.pair.foreman.maxOutputTokens}.`)}</p>}
                <label>
                  {tr(lang, '超时 (ms，可留空)', 'Timeout (ms, optional)')}
                  <input
                    aria-label={tr(lang, '工长超时毫秒', 'Foreman timeout (ms)')}
                    aria-invalid={foremanTimeoutInvalid}
                    type="number"
                    min={FOREMAN_TIMEOUT_MS.min}
                    max={FOREMAN_TIMEOUT_MS.max}
                    placeholder={tr(lang, '留空 = 不限时', 'empty = no ceiling')}
                    value={current.pair.foreman.timeoutMs ?? ''}
                    onChange={event => {
                      const raw = event.target.value.trim()
                      const timeoutMs = raw === '' ? undefined : Number(raw)
                      update(combo => {
                        if (!combo.pair.foreman) return combo
                        const { timeoutMs: _old, ...rest } = combo.pair.foreman
                        return { ...combo, pair: { ...combo.pair, foreman: { ...rest, ...(timeoutMs === undefined ? {} : { timeoutMs }) } } }
                      })
                    }}
                  />
                </label>
                {foremanTimeoutInvalid && <p className="fusion-field-error" role="alert">
                  {tr(lang, `超时要 ${FOREMAN_TIMEOUT_MS.min}–${FOREMAN_TIMEOUT_MS.max} 毫秒（最多 15 分钟），留空表示不设上限；现在是 ${current.pair.foreman.timeoutMs}。`,
                    `The timeout must be ${FOREMAN_TIMEOUT_MS.min}–${FOREMAN_TIMEOUT_MS.max} ms (up to 15 minutes); leave it empty for no ceiling. It is ${current.pair.foreman.timeoutMs}.`)}</p>}
              </div>
            )}
          </div>
        </fieldset>}
        <div className="fusion-actions"><p>{tr(lang, '已选中的会话保留原组合；新选择使用新组合。额度耗尽后要换当前任务的 Sidekick，用该会话的 Fusion 恢复面板，而不是只改这里。', 'Conversations already using Fusion keep their pair; new selections use the new one. After a quota stop, switch this conversation\'s Sidekick from its Fusion recovery panel, not only here.')}</p>
          <button disabled={saving || !dirty || !draft.length} onClick={() => { void save() }}>{saving ? tr(lang, '正在保存…', 'Saving…') : tr(lang, '保存组合', 'Save combos')}</button>
        </div>
        <p>{tr(lang, '输出参数跟随原生模型设置，Fusion 不额外限制请求次数或任务轮数。', 'Output settings follow the native model settings; Fusion adds no request or round limits.')}</p>
        <p>{tr(lang, '保存即表示允许 Fusion 使用所选模型的现有账号；费用由这些账号计入，当前未提供可靠的实际账单金额。', 'Saving lets Fusion use the chosen models\' existing accounts; they are billed there, and no reliable billed amount is available here.')}</p>
        {blocked.map(pair => <p key={pair.id} role="status">{`${pair.name}: ${tr(lang, '尚未就绪，需要重新保存这个组合', 'not ready yet; save this combo again')}${pair.reason ? `: ${pair.reason}` : ''}`}</p>)}
        {state.managedAuthorization && <p>{tr(lang, '运行额度由外部授权配置管理。', 'Run limits are managed by an external authorization file.')}</p>}
      </>}
        <FusionCache refresh={state?.revision ?? 0} />
        <FusionHistory />
      </div>
      {/* Both regions stay in the document so every `aria-controls` resolves, and
          both are `hidden` while unselected. Only their CONTENTS mount on demand:
          the console starts a 3s status poll and reads the account pool on mount,
          so an unvisited section must not pay for it. */}
      <div className="fusion-section" id={SECTION_ID('antigravity')} hidden={section !== 'antigravity'}
        role="region" aria-label={tr(lang, 'Antigravity（agy CLI）', 'Antigravity (agy CLI)')}>
        <h3>{tr(lang, 'Antigravity', 'Antigravity')}</h3>
        <p>{tr(lang, '把 Google Antigravity（agy CLI）作为模型路线与 Sidekick 使用。这里管理它的账号、额度、模型可见性与权限模式；路线名为 antigravity，命令为 /agy。',
          'Use Google Antigravity (agy CLI) as a model route and as a Sidekick. This section manages its accounts, quota, model visibility and permission mode; the route is antigravity and the command is /agy.')}</p>
        {section === 'antigravity' && <AgyConsole isModal={false} />}
      </div>
      <div className="fusion-section" id={SECTION_ID('acp')} hidden={section !== 'acp'}
        role="region" aria-label={tr(lang, 'ACP 线路', 'ACP routes')}>
        {section === 'acp' && <AcpSettingsGuide />}
      </div>
    </div>
  </div>
}
