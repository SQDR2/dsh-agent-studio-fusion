/**
 * The Antigravity (agy) management console, rendered inside FusionSettings.
 *
 * Ported from dsh-agy-worker (`src/client/index.ts`), MIT License,
 * Copyright (c) 2026 dsh-agy-worker contributors; dsh-agy-worker is a fork of
 * dsh-agy-link (https://github.com/amlyczz/dsh-agy-link). See
 * docs/ATTRIBUTION-AGY.md.
 *
 * What changed in the port: Fusion is the single plugin identity, so this is a
 * plain module rather than a client entry. It keeps the console component, the
 * shared status poll and the quota/progress presentation it renders. The
 * standalone plugin's own `main`, `sidebar.panellist`, `plugins.*` and
 * header-badge registrations are deliberately absent — FusionSettings is the
 * only entry — and so are its page-level DOM scanners (settings-nav icon,
 * mermaid, reasoning, images, decisions, scroll guard). The route surface it
 * talks to is unchanged: `/plugins/agy-worker/*`.
 */
import { createElement, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AccountPoolData, ModelQuotaInfo, ManagedAccount } from '../../host/agy/pool-types.js'
import { BRAND_COLORS, BRAND_PATHS, UI_PATHS } from './brand-icons.js'
import type { AgyLocaleSource } from './locale.js'
import { useAgyTranslation } from './locale.js'
import { NS, en, es, ptBR, zh, type AgyLocaleKey } from './locales.js'
import { setOverlaySuspended } from './scroll-guard.js'

/**
 * The console builds its tree with a permissive `createElement`.
 *
 * Upstream compiled against a loose `require('react')` shim; this file is typed
 * against the real React types, where every helper that returns `unknown` is a
 * `ReactNode` mismatch. The shim keeps the ported call sites verbatim (one
 * function, same argument shape) instead of rewriting several hundred nodes.
 */
const h = createElement as unknown as (
	(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown
)

const win = globalThis as unknown as {
	location?: { origin?: string };
	fetch?: (url: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
	open?: (url: string, target?: string) => void;
	document?: { body?: unknown } | null;
	localStorage?: {
		getItem(key: string): string | null;
		setItem(key: string, value: string): void;
		removeItem(key: string): void;
	};
	addEventListener?: (type: string, listener: (ev: Event) => void, useCapture?: boolean) => void;
	removeEventListener?: (type: string, listener: (ev: Event) => void, useCapture?: boolean) => void;
};

interface StatusPayload {
	bin?: string | null;
	version?: string | null;
	dormantReason?: string | null;
	enabled?: boolean;
	permissionMode?: string;
	workspaceRoot?: string;
	defaultModel?: string;
	defaultEffort?: string;
	auth?: {
		phase: string;
		accountId?: string;
		url?: string;
		qrDataUrl?: string;
		startedAt?: number;
		expiresAt?: number;
		message?: string;
	};
	pool?: AccountPoolData;
	poolAuth?: {
		phase: 'idle' | 'waiting' | 'exchanging' | 'done' | 'failed';
		stagingId?: string;
		alias?: string;
		url?: string;
		mode?: 'auto' | 'manual';
		browserOpened?: boolean;
		code?: string;
	};
	catalog?: { source: string; count: number; lastError: string | null };
	catalogModels?: ReadonlyArray<{ id: string; name: string }>;
	hiddenModels?: readonly string[];
	autoWarmup?: boolean;
	warmupModels?: readonly string[];
	bindings?: number;
	lastRun?: { ok: boolean; code: string; durationMs: number; model: string } | null;
}

interface ToastNotice {
	text: string;
	type: 'success' | 'info' | 'warn' | 'error';
	id: number;
}

const base = win.location?.origin ?? '';

const STATUS_CACHE_KEY = 'dsh_agy_status_cache';

function loadInitialStatusCache(): StatusPayload | null {
	try {
		const raw = win.localStorage?.getItem(STATUS_CACHE_KEY);
		if (raw) {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object') return parsed as StatusPayload;
		}
	} catch {
		// Ignore storage quota / parsing errors
	}
	return null;
}

// Module-level cache for instant remount rendering (preloaded from localStorage for zero-flicker startup)
let statusCache: StatusPayload | null = loadInitialStatusCache();

async function getStatus(): Promise<StatusPayload | null> {
	try {
		// A bounded fetch: the poll loop must never stack behind a hung request
		// (undici/browser defaults can park far longer than one poll period).
		const init: Record<string, unknown> = {};
		if (typeof AbortSignal !== 'undefined' && typeof (AbortSignal as { timeout?: unknown }).timeout === 'function') {
			init.signal = (AbortSignal as { timeout: (ms: number) => unknown }).timeout(5000);
		}
		const res = await win.fetch?.(base + '/plugins/agy-worker/status', init);
		if (!res || !res.ok) return null;
		return (await res.json()) as StatusPayload;
	} catch {
		return null;
	}
}

async function postJson(path: string, body: Record<string, unknown>): Promise<any> {
	try {
		const res = await win.fetch?.(base + path, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
		if (!res) return null;
		try {
			const payload = await res.json();
			// Surface HTTP failure as ok:false so callers can distinguish
			// "saved" from "server refused" instead of always toasting success.
			if (!res.ok && payload !== null && typeof payload === 'object') {
				return { ok: false, ...(payload as Record<string, unknown>) };
			}
			return payload;
		} catch {
			return { ok: res.ok };
		}
	} catch {
		return null;
	}
}

async function getJson<T = any>(path: string): Promise<T | null> {
	try {
		const res = await win.fetch?.(base + path);
		if (!res || !res.ok) return null;
		return (await res.json()) as T;
	} catch {
		return null;
	}
}

// ---- shared status polling ----
// ONE module-level fetch loop serves every mounted consumer (settings panel,
// header badge, modal). Per-component 3s loops used to stack (three full
// payload fetches per interval with the modal open), had no overlap guard,
// and let a slow stale response overwrite a newer one.
const statusListeners = new Set<(s: StatusPayload) => void>();
let statusPollTimer: ReturnType<typeof setInterval> | null = null;
let statusPollInterval = 3000;
let statusFetchSeq = 0;

function isStatusEqual(a: StatusPayload | null, b: StatusPayload | null): boolean {
	if (a === b) return true;
	if (a === null || b === null) return false;
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}

function notifyStatus(st: StatusPayload): void {
	statusCache = st;
	try {
		win.localStorage?.setItem(STATUS_CACHE_KEY, JSON.stringify(st));
	} catch {
		// Ignore storage quota / parsing errors
	}
	for (const fn of [...statusListeners]) {
		try { fn(st); } catch { /* a dead consumer must not kill the loop */ }
	}
}

async function statusPollTick(): Promise<void> {
	const seq = ++statusFetchSeq;
	const st = await getStatus();
	// A slow response from an older tick must never overwrite newer data.
	// Only notify when payload actually changed to prevent needless re-renders.
	if (st !== null && seq === statusFetchSeq) {
		if (!isStatusEqual(statusCache, st)) {
			notifyStatus(st);
		}
	}
}

function ensureStatusPolling(): void {
	if (statusPollTimer !== null) {
		if (statusPollInterval !== 3000) {
			clearInterval(statusPollTimer);
			statusPollTimer = null;
		} else {
			return;
		}
	}
	statusPollInterval = 3000;
	void statusPollTick();
	statusPollTimer = setInterval(() => { void statusPollTick(); }, 3000);
}

function stopStatusPollingIfIdle(): void {
	// Keep statusCache warm so opening a session never faces an empty or stale snapshot.
	// When idle (no active mounted viewers), relax the polling interval to 15s.
	if (statusListeners.size === 0 && statusPollTimer !== null && statusPollInterval === 3000) {
		clearInterval(statusPollTimer);
		statusPollInterval = 15000;
		statusPollTimer = setInterval(() => { void statusPollTick(); }, 15000);
	}
}

/**
 * Subscribe a component to the shared status poll. Returns the latest
 * snapshot plus a manual refresh that keeps the last good snapshot on a
 * transient failure (a failed refresh used to flip the whole panel back to
 * its loading state).
 */
function useAgyStatus(): { status: StatusPayload | null; refresh: () => Promise<void> } {
	const [status, setStatus] = useState<StatusPayload | null>(statusCache);
	useEffect(() => {
		statusListeners.add(setStatus);
		ensureStatusPolling();
		return () => {
			statusListeners.delete(setStatus);
			stopStatusPollingIfIdle();
		};
	}, []);
	const refresh = async (): Promise<void> => {
		const st = await getStatus();
		if (st !== null && !isStatusEqual(statusCache, st)) notifyStatus(st);
	};
	return { status, refresh };
}


const agyModalStore = {
	open: false,
	listeners: new Set<() => void>(),
	setOpen(v: boolean) {
		if (agyModalStore.open === v) return;
		agyModalStore.open = v;
		// OVERLAY ISOLATION CONTRACT (2026-10-28 — "打开控制台后滚动闪屏"):
		// an open console must FREEZE the page behind it, not merely draw on top.
		//   * suspend the plugin's global DOM scanners so nothing is injected into
		//     the conversation while it composites under the overlay;
		//   * toggle `agy-console-modal-open` on <html> so CSS locks the
		//     conversation scroller (scrollbar-gutter:stable keeps the width from
		//     jumping). The class is namespaced because FusionSettings renders this
		//     console inline, so the marker must not collide with another panel.
		// Without this, wheel/inertia and the modal's 3s polling keep reflowing
		// and repainting the page behind the fixed overlay -> visible flashing.
		setOverlaySuspended(v);
		if (typeof document !== 'undefined' && document.documentElement) {
			document.documentElement.classList.toggle('agy-console-modal-open', v);
		}
		agyModalStore.listeners.forEach((fn) => fn());
	},
	subscribe(fn: () => void) {
		agyModalStore.listeners.add(fn);
		return () => {
			agyModalStore.listeners.delete(fn);
		};
	},
};

/**
 * Global modal host manager: ensures exactly one mounted session header
 * hosts the modal dialog portal reactively. The most recently focused or mounted
 * header is prioritized immediately to prevent host handoff flicker when opened.
 * If the primary header unmounts, the next available header is seamlessly notified.
 */
const modalHostManager = {
	listeners: new Map<string, (isPrimary: boolean) => void>(),
	activeId: null as string | null,

	register(id: string, onChange: (isPrimary: boolean) => void) {
		modalHostManager.listeners.set(id, onChange);
		// The first mounted session header takes priority as the active host.
		// Never steal activeId if a host is already assigned (prevents unmount/remount
		// thrashing during multi-header updates or quota sync).
		if (modalHostManager.activeId === null) {
			modalHostManager.activeId = id;
		}
		onChange(modalHostManager.activeId === id);

		return () => {
			modalHostManager.listeners.delete(id);
			if (modalHostManager.activeId === id) {
				const next = modalHostManager.listeners.keys().next().value ?? null;
				modalHostManager.activeId = next;
				if (next) {
					try { modalHostManager.listeners.get(next)?.(true); } catch {}
				}
			}
		};
	},

	claim(id: string) {
		if (modalHostManager.activeId !== id) {
			const prev = modalHostManager.activeId;
			modalHostManager.activeId = id;
			if (prev && prev !== id) {
				try { modalHostManager.listeners.get(prev)?.(false); } catch {}
			}
			try { modalHostManager.listeners.get(id)?.(true); } catch {}
		}
	},
};

/**
 * Format reset timestamp into readable date/time + relative countdown.
 */
function formatQuotaWindow(t: (key: AgyLocaleKey) => string, resetTimeStr?: string): {
	resetText: string;
	/** resetTime exists but is already in the past (window has rolled over). */
	expired: boolean;
} {
	if (!resetTimeStr) return { resetText: '', expired: false };
	try {
		const d = new Date(resetTimeStr);
		const diffMs = d.getTime() - Date.now();
		// A stale (already passed) resetTime means the window has ROLLED OVER —
		// the backend keeps reporting the previous boundary once the quota is
		// back at 100%, and a countdown into the past would be nonsense. Hide
		// the time but tell the caller so it can say "已重置" instead of a
		// mysterious blank (2026-10-16: every full 5h row lost its ↻ note).
		if (Number.isNaN(d.getTime()) || diffMs <= 0) return { resetText: '', expired: true };

		const totalMins = Math.ceil(diffMs / 60000);
		const days = Math.floor(totalMins / 1440);
		const hours = Math.floor((totalMins % 1440) / 60);
		const mins = totalMins % 60;
		const isWeekly = days >= 1;

		const countdown = days > 0
			? `${days}${t('duration.day')} ${hours}${t('duration.hour')}`
			: hours > 0 ? `${hours}${t('duration.hour')} ${mins}${t('duration.minute')}` : `${mins}${t('duration.minute')}`;
		const hh = d.getHours().toString().padStart(2, '0');
		const mm = d.getMinutes().toString().padStart(2, '0');
		const resetText = isWeekly
			? `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm} (${countdown})`
			: `${hh}:${mm} (${countdown})`;

		return { resetText, expired: false };
	} catch {
		return { resetText: '', expired: true };
	}
}

type BrandKey = keyof typeof BRAND_PATHS;
type UiIconKey = keyof typeof UI_PATHS;

/** Inline brand logo (Gemini / Claude / OpenAI) as a crisp SVG mark. */
function brandIcon(key: BrandKey, size = 13): unknown {
	return h('svg', {
		viewBox: '0 0 24 24',
		width: size,
		height: size,
		'aria-hidden': true,
		style: { display: 'inline-block', verticalAlign: '-2px', flexShrink: 0 },
	}, h('path', { d: BRAND_PATHS[key], fill: BRAND_COLORS[key] }));
}

/** Clean outline/filled SVG icon (Lucide-style), zero emoji dependency. */
function uiIcon(key: UiIconKey, size = 12, color = 'currentColor'): unknown {
	const p = UI_PATHS[key];
	const isFilled = key === 'star';
	return h('svg', {
		viewBox: '0 0 24 24',
		width: size,
		height: size,
		'aria-hidden': true,
		style: { display: 'inline-block', verticalAlign: '-1.5px', flexShrink: 0 },
	}, h('path', {
		d: p,
		fill: isFilled ? color : 'none',
		stroke: isFilled ? 'none' : color,
		'stroke-width': isFilled ? undefined : 2,
		'stroke-linecap': isFilled ? undefined : 'round',
		'stroke-linejoin': isFilled ? undefined : 'round',
	}));
}

const FAMILY_BRAND: Record<'google' | 'argon' | 'anthropic' | 'openai', BrandKey> = {
	google: 'gemini',
	// Gemini 4 Argon is a Google model — it keeps the Gemini mark.
	argon: 'gemini',
	anthropic: 'claude',
	openai: 'openai',
};

/**
 * Antigravity logo mark: 3D orbit sphere with specular highlight, luminous front/back rings
 * and twin satellite nodes matching the official assets/icon.svg.
 */
function agyIcon(size = 16): unknown {
	const uid = 'agy-logo';
	return h('svg', {
		viewBox: '0 0 36 36',
		width: size,
		height: size,
		fill: 'none',
		'aria-hidden': true,
		style: { display: 'inline-block', verticalAlign: '-2.5px', flexShrink: 0 },
	},
		h('defs', null,
			h('linearGradient', { id: `${uid}-orb`, x1: '12', y1: '11', x2: '25', y2: '25', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', 'stop-color': '#38BDF8' }),
				h('stop', { offset: '45%', 'stop-color': '#6366F1' }),
				h('stop', { offset: '85%', 'stop-color': '#9333EA' }),
				h('stop', { offset: '100%', 'stop-color': '#C026D3' }),
			),
			h('linearGradient', { id: `${uid}-rf`, x1: '6', y1: '24', x2: '31', y2: '12', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', 'stop-color': '#00D2FF' }),
				h('stop', { offset: '40%', 'stop-color': '#38BDF8' }),
				h('stop', { offset: '70%', 'stop-color': '#818CF8' }),
				h('stop', { offset: '100%', 'stop-color': '#F43F5E' }),
			),
			h('linearGradient', { id: `${uid}-rb`, x1: '7', y1: '12', x2: '29', y2: '24', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', 'stop-color': '#38BDF8', 'stop-opacity': '0.4' }),
				h('stop', { offset: '100%', 'stop-color': '#A855F7', 'stop-opacity': '0.4' }),
			),
			h('linearGradient', { id: `${uid}-hl`, x1: '14', y1: '12', x2: '19', y2: '18', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', 'stop-color': '#FFFFFF', 'stop-opacity': '0.65' }),
				h('stop', { offset: '100%', 'stop-color': '#FFFFFF', 'stop-opacity': '0.05' }),
			),
		),
		h('path', {
			d: 'M 6.8 14.2 C 8.2 9.6 17.8 7.2 26.2 10.8 C 28.0 11.6 29.3 12.6 30.2 13.8',
			stroke: `url(#${uid}-rb)`,
			'stroke-width': '2.4',
			'stroke-linecap': 'round',
		}),
		h('circle', { cx: 18, cy: 18, r: 7.5, fill: `url(#${uid}-orb)` }),
		h('path', {
			d: 'M 13.2 15.2 A 5.5 5.5 0 0 1 21.0 13.0 A 6.2 6.2 0 0 0 14.0 18.0 Z',
			fill: `url(#${uid}-hl)`,
		}),
		h('path', {
			d: 'M 30.2 13.8 C 31.4 18.2 21.8 26.2 12.8 24.2 C 9.4 23.4 7.4 21.8 6.6 19.6',
			stroke: `url(#${uid}-rf)`,
			'stroke-width': '2.6',
			'stroke-linecap': 'round',
		}),
		h('circle', { cx: 8.2, cy: 18.2, r: 2.2, fill: '#00D2FF' }),
		h('circle', { cx: 8.2, cy: 18.2, r: 1.0, fill: '#FFFFFF' }),
		h('circle', { cx: 28.4, cy: 20.4, r: 1.8, fill: '#F43F5E' }),
		h('circle', { cx: 28.4, cy: 20.4, r: 0.8, fill: '#FFFFFF' }),
	);
}

/**
 * Settings dialog navigation icon replacement for Antigravity.
 * DSH settings shell projects nav glyphs from a closed list and falls back to a generic gear
 * for third-party sections. We dynamically inject a stylesheet matching Antigravity's section
 * row to display the custom Antigravity brand logo.

 */
function renderFamilyQuotaBar(
	t: (key: AgyLocaleKey) => string,
	label: string,
	familyKey: 'google' | 'argon' | 'anthropic' | 'openai',
	acc: ManagedAccount,
	isRefreshing = false,
): unknown {
	const info = acc.quotas[familyKey];
	const cd = acc.cooldowns[familyKey];
	const inCooldown = cd && cd.cooldownUntil > Date.now();

	// 5-Hour limit
	const has5h = typeof info?.remainingFraction === 'number' && Number.isFinite(info.remainingFraction);
	const pct5h = has5h ? Math.max(0, Math.min(100, Math.round(info!.remainingFraction! * 100))) : -1;
	// Cooldown is a LOCAL heuristic — never overwrite the server-reported
	// fraction with 0% (a ghost cooldown used to show a 98%-full account as
	// empty). Surface it as a note next to the reset time instead.
	const cdNote = inCooldown ? t('account.localCooldown') : '';
	const w5h = formatQuotaWindow(t, info?.resetTime);
	// Full-quota rows: the backend keeps the LAST window's resetTime, so
	// the row would go silently blank. When the time has expired but the
	// fraction is full, say "已重置" instead — the quota is usable now.
	const expiredFull5h = w5h.expired && has5h && pct5h >= 100;

	// Weekly limit
	const hasWeekly = typeof info?.weeklyFraction === 'number' && Number.isFinite(info.weeklyFraction);
	const pctWeekly = hasWeekly ? Math.max(0, Math.min(100, Math.round(info!.weeklyFraction! * 100))) : -1;
	const wWeekly = formatQuotaWindow(t, info?.weeklyResetTime);
	const expiredFullWeekly = wWeekly.expired && hasWeekly && pctWeekly >= 100;

	const getColors = (pct: number) => {
		if (pct < 0) {
			return {
				bar: 'var(--agy-quota-none-border)',
				text: 'var(--agy-quota-none-text)',
				bg: 'var(--agy-quota-none-bg)',
				border: 'var(--agy-quota-none-border)',
			};
		}
		if (pct <= 20) {
			return {
				bar: 'linear-gradient(90deg, #dc2626, #ef4444)',
				text: 'var(--agy-quota-low-text)',
				bg: 'var(--agy-quota-low-bg)',
				border: 'var(--agy-quota-low-border)',
			};
		}
		if (pct <= 50) {
			return {
				bar: 'linear-gradient(90deg, #d97706, #f59e0b)',
				text: 'var(--agy-quota-med-text)',
				bg: 'var(--agy-quota-med-bg)',
				border: 'var(--agy-quota-med-border)',
			};
		}
		return {
			bar: 'linear-gradient(90deg, #059669, #10b981)',
			text: 'var(--agy-quota-high-text)',
			bg: 'var(--agy-quota-high-bg)',
			border: 'var(--agy-quota-high-border)',
		};
	};

	const c5h = getColors(pct5h);
	const cWeekly = getColors(pctWeekly);

	const renderLine = (windowName: string, percent: number, c: { bar: string; text: string; bg: string; border: string }, resetStr: string, rawFraction?: number, rawReset?: string) => {
		const isShimmer = percent < 0 || isRefreshing;
		const tooltipText = typeof rawFraction === 'number'
			? `${(rawFraction * 100).toFixed(1)}% (raw: ${rawFraction})${rawReset ? ` · reset: ${rawReset}` : ''}`
			: resetStr ? `↻ ${resetStr}` : undefined;
		return h('div', { style: { display: 'flex', alignItems: 'center', fontSize: '11.5px', margin: '4px 0' } },
			h('span', { style: { minWidth: '72px', whiteSpace: 'nowrap', color: 'var(--agy-text-secondary)', fontSize: '12px', fontWeight: 500, flexShrink: 0 } }, windowName),
			h('div', {
				className: isShimmer ? 'agy-shimmer-track' : '',
				style: S.progressBarBg,
			},
				h('div', {
					className: 'agy-progress-fill',
					style: {
						width: `${percent < 0 ? 100 : percent}%`,
						height: '100%',
						background: c.bar,
						borderRadius: '999px',
					},
				}),
			),
			h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', minWidth: '185px', justifyContent: 'flex-end', flexShrink: 0, fontVariantNumeric: 'tabular-nums' } },
				h('span', {
					title: tooltipText,
					style: {
						padding: '2px 6px',
						borderRadius: '4px',
						background: c.bg,
						color: c.text,
						border: `1px solid ${c.border}`,
						fontWeight: 600,
						fontSize: '11.5px',
						minWidth: '46px',
						textAlign: 'center',
						lineHeight: 1.2,
						cursor: tooltipText ? 'help' : 'default',
					},
				}, percent < 0 ? '—' : `${percent}%`),
				resetStr ? h('span', { style: { color: 'var(--agy-text-secondary)', fontSize: '11px', fontWeight: 500, minWidth: '132px', textAlign: 'right', whiteSpace: 'nowrap' } }, `↻ ${resetStr}`) : null,
			),
		);
	};

	return h('div', { key: familyKey, style: { padding: '8px 0', borderTop: familyKey === 'google' ? 'none' : '1px solid var(--agy-border-divider)' } },
		h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, fontSize: '12.5px', marginBottom: '5px', color: 'var(--agy-text-primary)' } },
			brandIcon(FAMILY_BRAND[familyKey], 14),
			h('span', null, label),
		),
		// Argon is a WEEKLY-only counter today: render the 5h row only when
		// the backend actually reports one, never as a permanent "—" ghost.
		(familyKey !== 'argon' || has5h) ? renderLine(t('quota.fiveHour'), pct5h, c5h, w5h.resetText ? w5h.resetText + cdNote : expiredFull5h ? t('quota.windowReset') + cdNote : cdNote.replace(/^ · /, ''), info?.remainingFraction, info?.resetTime) : null,
		renderLine(t('quota.weekly'), pctWeekly, cWeekly, wWeekly.resetText ? wWeekly.resetText : expiredFullWeekly ? t('quota.windowReset') : '', info?.weeklyFraction, info?.weeklyResetTime),
	);
}

/**
 * The console's own stylesheet.
 *
 * Ported keys and rules are unchanged, but every custom property is declared on
 * `.agy-console` instead of `:root`/`body`: the standalone plugin owned the whole
 * document, while here the console is one section of FusionSettings and must not
 * repaint Fusion's pages or DSH's theme. The component renders this text inline,
 * which is the same pattern FusionSettings uses for its own CSS.
 */
export const AGY_CONSOLE_CSS = `
@keyframes agy-spin {
	0% { transform: rotate(0deg); }
	100% { transform: rotate(360deg); }
}

.agy-console {
	--agy-font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif);
	--agy-bg-panel: var(--dsw-alias-bg-module-platform, #ffffff);
	--agy-bg-card: var(--dsw-alias-bg-module-platform, #ffffff);
	--agy-bg-card-primary: var(--dsw-alias-bg-layer-1, #f8fafc);
	--agy-bg-header: var(--dsw-alias-bg-module-platform, #f8fafc);
	--agy-bg-box: var(--dsw-alias-bg-layer-1, #f8fafc);
	--agy-bg-subbox: var(--dsw-alias-bg-layer-2, #f1f5f9);
	--agy-bg-input: var(--dsw-alias-bg-layer-1, #ffffff);
	--agy-bg-btn: var(--dsw-alias-bg-layer-1, #f1f5f9);
	--agy-bg-btn-hover: var(--dsw-alias-interactive-bg-hover, #e2e8f0);
	--agy-bg-btn-primary: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #1677ff));
	--agy-bg-progress-track: var(--dsw-alias-bg-layer-2, #e2e8f0);

	--agy-border-card: var(--dsw-alias-border-l2, #e2e8f0);
	--agy-border-card-primary: var(--dsw-alias-border-l1, #cbd5e1);
	--agy-border-box: var(--dsw-alias-border-l2, #e2e8f0);
	--agy-border-subbox: var(--dsw-alias-border-l1, #cbd5e1);
	--agy-border-input: var(--dsw-alias-border-l2, #cbd5e1);
	--agy-border-input-focus: var(--dsw-alias-brand-primary, #1677ff);
	--agy-border-btn: var(--dsw-alias-border-l2, #cbd5e1);
	--agy-border-btn-primary: transparent;
	--agy-border-divider: var(--dsw-alias-border-l1, #e2e8f0);

	--agy-text-primary: var(--dsw-alias-label-primary, #0f172a);
	--agy-text-secondary: var(--dsw-alias-label-secondary, #334155);
	--agy-text-tertiary: var(--dsw-alias-label-tertiary, #64748b);
	--agy-text-muted: var(--dsw-alias-label-caption, #94a3b8);
	--agy-text-btn: var(--dsw-alias-label-primary, #0f172a);
	--agy-text-btn-primary: var(--dsw-alias-label-primary-foreground, #ffffff);
	--agy-text-window-label: var(--dsw-alias-label-secondary, #334155);

	--agy-shadow-card: none;
	--agy-shadow-card-hover: 0 1px 3px rgba(0, 0, 0, 0.05);
	--agy-shadow-card-primary: none;
	--agy-shadow-modal: 0 20px 50px rgba(0, 0, 0, 0.18);
	--agy-modal-backdrop: rgba(15, 23, 42, 0.5);

	/* Badges */
	--agy-badge-primary-bg: var(--dsw-alias-bg-layer-1, #eff6ff);
	--agy-badge-primary-text: var(--dsw-alias-brand-primary, #1677ff);
	--agy-badge-primary-border: var(--dsw-alias-border-l2, #bfdbfe);

	--agy-badge-tag-bg: var(--dsw-alias-bg-layer-1, #f1f5f9);
	--agy-badge-tag-text: var(--dsw-alias-label-secondary, #334155);
	--agy-badge-tag-border: var(--dsw-alias-border-l2, #cbd5e1);

	--agy-badge-email-bg: var(--dsw-alias-bg-layer-1, #f8fafc);
	--agy-badge-email-text: var(--dsw-alias-label-secondary, #334155);
	--agy-badge-email-border: var(--dsw-alias-border-l2, #cbd5e1);

	--agy-badge-proxy-bg: var(--dsw-alias-bg-layer-1, #f8fafc);
	--agy-badge-proxy-text: var(--dsw-alias-label-secondary, #334155);
	--agy-badge-proxy-border: var(--dsw-alias-border-l2, #cbd5e1);

	--agy-badge-ready-bg: rgba(16, 185, 129, 0.12);
	--agy-badge-ready-text: #059669;
	--agy-badge-ready-border: rgba(16, 185, 129, 0.35);

	--agy-badge-unready-bg: rgba(245, 158, 11, 0.12);
	--agy-badge-unready-text: #d97706;
	--agy-badge-unready-border: rgba(245, 158, 11, 0.35);

	/* Quota status pills */
	--agy-quota-high-bg: rgba(16, 185, 129, 0.12);
	--agy-quota-high-text: #059669;
	--agy-quota-high-border: rgba(16, 185, 129, 0.3);
	--agy-quota-med-bg: rgba(217, 119, 6, 0.12);
	--agy-quota-med-text: #b45309;
	--agy-quota-med-border: rgba(217, 119, 6, 0.3);
	--agy-quota-low-bg: rgba(220, 38, 38, 0.12);
	--agy-quota-low-text: #b91c1c;
	--agy-quota-low-border: rgba(220, 38, 38, 0.3);
	--agy-quota-none-bg: var(--dsw-alias-bg-layer-1, #f1f5f9);
	--agy-quota-none-text: var(--dsw-alias-label-tertiary, #64748b);
	--agy-quota-none-border: var(--dsw-alias-border-l2, #cbd5e1);

	/* Danger button */
	--agy-danger-bg: rgba(220, 38, 38, 0.08);
	--agy-danger-text: #b91c1c;
	--agy-danger-border: rgba(220, 38, 38, 0.25);
	--agy-danger-hover-bg: rgba(220, 38, 38, 0.15);

	/* Warning banner */
	--agy-warn-bg: rgba(217, 119, 6, 0.1);
	--agy-warn-text: #92400e;
	--agy-warn-border: rgba(217, 119, 6, 0.3);
	--agy-warn-btn-bg: rgba(217, 119, 6, 0.15);
	--agy-warn-btn-text: #92400e;
	--agy-warn-btn-border: rgba(217, 119, 6, 0.35);

	/* Toast notices */
	--agy-toast-success-bg: rgba(16, 185, 129, 0.12);
	--agy-toast-success-text: #065f46;
	--agy-toast-success-border: rgba(16, 185, 129, 0.3);
	--agy-toast-info-bg: var(--dsw-alias-bg-layer-1, #eff6ff);
	--agy-toast-info-text: var(--dsw-alias-label-primary, #0f172a);
	--agy-toast-info-border: var(--dsw-alias-border-l2, #93c5fd);
	--agy-toast-warn-bg: rgba(217, 119, 6, 0.1);
	--agy-toast-warn-text: #92400e;
	--agy-toast-warn-border: rgba(217, 119, 6, 0.3);
	--agy-toast-error-bg: rgba(220, 38, 38, 0.1);
	--agy-toast-error-text: #991b1b;
	--agy-toast-error-border: rgba(220, 38, 38, 0.3);

	/* Auth Modal / Box */
	--agy-auth-box-bg: var(--dsw-alias-bg-layer-1, #f0f7ff);
	--agy-auth-box-border: var(--dsw-alias-border-l2, #3b82f6);

	/* Segment control */
	--agy-seg-group-bg: var(--dsw-alias-bg-module-platform, #e2e8f0);
	--agy-seg-group-border: var(--dsw-alias-border-l2, #cbd5e1);
	--agy-seg-btn-text: var(--dsw-alias-label-secondary, #475569);
	--agy-seg-btn-active-bg: var(--dsw-alias-bg-layer-1, #ffffff);
	--agy-seg-btn-active-text: var(--dsw-alias-label-primary, #0f172a);
	--agy-seg-danger-bg: #dc2626;
	--agy-seg-danger-text: #ffffff;
	--agy-seg-danger-border: transparent;
}

:where(body[data-ds-dark-theme], body.dark, [data-theme="dark"]) .agy-console {
	--agy-bg-panel: var(--dsw-alias-bg-module-platform, #0f172a);
	--agy-bg-card: var(--dsw-alias-bg-module-platform, #1e293b);
	--agy-bg-card-primary: var(--dsw-alias-bg-layer-1, #111d33);
	--agy-bg-header: var(--dsw-alias-bg-module-platform, #1e293b);
	--agy-bg-box: var(--dsw-alias-bg-layer-1, #0f172a);
	--agy-bg-subbox: var(--dsw-alias-bg-layer-2, #090d16);
	--agy-bg-input: var(--dsw-alias-bg-layer-1, #090d16);
	--agy-bg-btn: var(--dsw-alias-bg-layer-1, #334155);
	--agy-bg-btn-hover: var(--dsw-alias-interactive-bg-hover, #475569);
	--agy-bg-btn-primary: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #1677ff));
	--agy-bg-progress-track: var(--dsw-alias-bg-layer-2, #1e293b);

	--agy-border-card: var(--dsw-alias-border-l2, #334155);
	--agy-border-card-primary: var(--dsw-alias-border-l1, #3b82f6);
	--agy-border-box: var(--dsw-alias-border-l2, #1e293b);
	--agy-border-subbox: var(--dsw-alias-border-l1, #334155);
	--agy-border-input: var(--dsw-alias-border-l2, #334155);
	--agy-border-input-focus: var(--dsw-alias-brand-primary, #3b82f6);
	--agy-border-btn: var(--dsw-alias-border-l2, #475569);
	--agy-border-btn-primary: transparent;
	--agy-border-divider: var(--dsw-alias-border-l1, #334155);

	--agy-text-primary: var(--dsw-alias-label-primary, #f8fafc);
	--agy-text-secondary: var(--dsw-alias-label-secondary, #cbd5e1);
	--agy-text-tertiary: var(--dsw-alias-label-tertiary, #94a3b8);
	--agy-text-muted: var(--dsw-alias-label-caption, #64748b);
	--agy-text-btn: var(--dsw-alias-label-primary, #ffffff);
	--agy-text-btn-primary: var(--dsw-alias-label-primary-foreground, #ffffff);
	--agy-text-window-label: var(--dsw-alias-label-secondary, #cbd5e1);

	--agy-shadow-card: none;
	--agy-shadow-card-hover: 0 1px 3px rgba(0, 0, 0, 0.2);
	--agy-shadow-card-primary: none;
	--agy-shadow-modal: 0 25px 60px rgba(0, 0, 0, 0.8);
	--agy-modal-backdrop: rgba(0, 0, 0, 0.75);

	/* Badges */
	--agy-badge-primary-bg: rgba(59, 130, 246, 0.15);
	--agy-badge-primary-text: #93c5fd;
	--agy-badge-primary-border: rgba(59, 130, 246, 0.35);

	--agy-badge-tag-bg: var(--dsw-alias-bg-layer-1, #0f172a);
	--agy-badge-tag-text: var(--dsw-alias-label-secondary, #cbd5e1);
	--agy-badge-tag-border: var(--dsw-alias-border-l2, #334155);

	--agy-badge-email-bg: var(--dsw-alias-bg-layer-1, #1e293b);
	--agy-badge-email-text: var(--dsw-alias-label-secondary, #cbd5e1);
	--agy-badge-email-border: var(--dsw-alias-border-l2, #334155);

	--agy-badge-proxy-bg: var(--dsw-alias-bg-layer-1, #1e293b);
	--agy-badge-proxy-text: var(--dsw-alias-label-secondary, #cbd5e1);
	--agy-badge-proxy-border: var(--dsw-alias-border-l2, #334155);

	--agy-badge-ready-bg: rgba(16, 185, 129, 0.15);
	--agy-badge-ready-text: #34d399;
	--agy-badge-ready-border: rgba(16, 185, 129, 0.35);

	--agy-badge-unready-bg: rgba(245, 158, 11, 0.15);
	--agy-badge-unready-text: #fbbf24;
	--agy-badge-unready-border: rgba(245, 158, 11, 0.35);

	/* Quota status pills */
	--agy-quota-high-bg: rgba(16, 185, 129, 0.15);
	--agy-quota-high-text: #34d399;
	--agy-quota-high-border: rgba(16, 185, 129, 0.35);
	--agy-quota-med-bg: rgba(217, 119, 6, 0.15);
	--agy-quota-med-text: #fbbf24;
	--agy-quota-med-border: rgba(217, 119, 6, 0.35);
	--agy-quota-low-bg: rgba(220, 38, 38, 0.15);
	--agy-quota-low-text: #f87171;
	--agy-quota-low-border: rgba(220, 38, 38, 0.35);
	--agy-quota-none-bg: var(--dsw-alias-bg-layer-1, #1e293b);
	--agy-quota-none-text: var(--dsw-alias-label-tertiary, #94a3b8);
	--agy-quota-none-border: var(--dsw-alias-border-l2, #475569);

	/* Danger button */
	--agy-danger-bg: rgba(220, 38, 38, 0.15);
	--agy-danger-text: #fca5a5;
	--agy-danger-border: rgba(220, 38, 38, 0.35);
	--agy-danger-hover-bg: rgba(220, 38, 38, 0.25);

	/* Warning banner */
	--agy-warn-bg: rgba(217, 119, 6, 0.15);
	--agy-warn-text: #fbbf24;
	--agy-warn-border: rgba(217, 119, 6, 0.35);
	--agy-warn-btn-bg: rgba(217, 119, 6, 0.25);
	--agy-warn-btn-text: #fbbf24;
	--agy-warn-btn-border: rgba(217, 119, 6, 0.4);

	/* Toast notices */
	--agy-toast-success-bg: rgba(16, 185, 129, 0.15);
	--agy-toast-success-text: #34d399;
	--agy-toast-success-border: rgba(16, 185, 129, 0.35);
	--agy-toast-info-bg: var(--dsw-alias-bg-layer-1, #1e293b);
	--agy-toast-info-text: var(--dsw-alias-label-primary, #f8fafc);
	--agy-toast-info-border: var(--dsw-alias-border-l2, #3b82f6);
	--agy-toast-warn-bg: rgba(217, 119, 6, 0.15);
	--agy-toast-warn-text: #fbbf24;
	--agy-toast-warn-border: rgba(217, 119, 6, 0.35);
	--agy-toast-error-bg: rgba(220, 38, 38, 0.15);
	--agy-toast-error-text: #fca5a5;
	--agy-toast-error-border: rgba(220, 38, 38, 0.35);

	/* Auth Modal / Box */
	--agy-auth-box-bg: var(--dsw-alias-bg-layer-1, #0f223a);
	--agy-auth-box-border: var(--dsw-alias-border-l2, #3b82f6);

	/* Segment control */
	--agy-seg-group-bg: var(--dsw-alias-bg-module-platform, #090d16);
	--agy-seg-group-border: var(--dsw-alias-border-l2, #334155);
	--agy-seg-btn-text: var(--dsw-alias-label-secondary, #94a3b8);
	--agy-seg-btn-active-bg: var(--dsw-alias-bg-layer-1, #1e293b);
	--agy-seg-btn-active-text: var(--dsw-alias-label-primary, #ffffff);
	--agy-seg-danger-bg: #dc2626;
	--agy-seg-danger-text: #ffffff;
	--agy-seg-danger-border: transparent;
}

.agy-settings-card {
	border-radius: 10px;
	padding: 4px 18px;
	background: var(--agy-bg-card);
	border: 1px solid var(--agy-border-card);
}
.agy-settings-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 12px 0;
	gap: 12px;
	flex-wrap: wrap;
	border-top: 1px solid var(--agy-border-divider);
}
.agy-settings-row:first-child {
	border-top: none;
}
@media (prefers-reduced-motion: reduce) {
	.agy-console *, .agy-console *::after {
		animation: none !important;
		transition: none !important;
		transform: none !important;
	}
}
}

.agy-spinner {
	display: inline-block;
	width: 12px;
	height: 12px;
	border: 2px solid currentColor;
	border-top-color: transparent;
	border-radius: 50%;
	animation: agy-spin 0.75s linear infinite;
	vertical-align: -2px;
	margin-right: 5px;
}
.agy-pulse-dot {
	display: inline-block;
	width: 8px;
	height: 8px;
	border-radius: 50%;
}
.agy-card-hover {
	transition: border-color 0.2s ease, box-shadow 0.2s ease, transform 0.18s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s ease;
}
.agy-card-hover:hover {
	border-color: var(--agy-border-card-primary, #3b82f6) !important;
	box-shadow: var(--agy-shadow-card-hover) !important;
}

.agy-btn {
	transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, filter 0.15s ease, transform 0.15s ease;
	user-select: none;
}
.agy-btn:hover:not(:disabled) {
	filter: brightness(1.08);
	transform: translateY(-0.5px);
}
.agy-btn:active:not(:disabled) {
	transform: translateY(0.5px);
}
.agy-progress-fill {
	transition: width 0.4s cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes agy-shimmer {
	0% { transform: translateX(-100%); }
	100% { transform: translateX(100%); }
}
.agy-shimmer-track {
	position: relative;
	overflow: hidden;
	contain: paint;
	transform: translateZ(0);
	isolation: isolate;
}
.agy-shimmer-track::after {
	content: '';
	position: absolute;
	top: 0; left: 0; right: 0; bottom: 0;
	background: linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.22) 50%, transparent 100%);
	transform: translateX(-100%) translateZ(0);
	will-change: transform;
	animation: agy-shimmer 1.8s infinite ease-in-out;
	pointer-events: none;
}
.agy-modal-backdrop {
	position: fixed;
	inset: 0;
	z-index: 9999;
	background: var(--agy-modal-backdrop);
	/* NO full-screen backdrop blur here. Filtering the whole viewport forces
	   Chromium/Electron to re-sample the page every frame while anything behind
	   it moves (scroll, streaming, animations) — the recurring "打开控制台后滚动
	   闪屏" root cause. The rgba dim below is stable and flicker-free. */
	overscroll-behavior: contain;
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 16px;
	box-sizing: border-box;
}
/* While the console is open, freeze the conversation scroller behind it so
   nothing moves/reflows under the fixed overlay. scrollbar-gutter:stable on the
   host scroller keeps the width from jumping when overflow flips to hidden. */
html.agy-console-modal-open [data-conversation-scroll] {
	overflow: hidden !important;
	overscroll-behavior: contain;
}
.agy-modal-panel {
	position: relative;
	width: 100%;
	max-width: 640px;
	max-height: min(820px, calc(100vh - 48px));
	background: var(--agy-bg-panel);
	border: 1px solid var(--agy-border-card);
	border-radius: 14px;
	box-shadow: var(--agy-shadow-modal);
	display: flex;
	flex-direction: column;
	overflow: hidden;
	color: var(--agy-text-primary);
	font-family: var(--agy-font-family);
	transform: translateZ(0);
	contain: content;
}
.agy-submodel-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 7px 10px;
	font-size: 11.5px;
	border-radius: 6px;
	background: var(--agy-bg-subbox);
	border: 1px solid var(--agy-border-box);
	margin: 4px 0;
	color: var(--agy-text-primary);
}
`;

const S: Record<string, Record<string, unknown>> = {
	container: {
		lineHeight: 1.5,
		fontSize: '13px',
		fontFamily: 'var(--agy-font-family)',
		color: 'var(--agy-text-primary)',
	},
	headerCard: {
		display: 'flex',
		alignItems: 'center',
		justifyContent: 'space-between',
		padding: '14px 18px',
		background: 'var(--agy-bg-header)',
		border: '1px solid var(--agy-border-card)',
		borderRadius: '10px',
		marginBottom: '12px',
		color: 'var(--agy-text-primary)',
		boxShadow: 'none',
		flexWrap: 'wrap',
		gap: '10px',
	},
	badgePrimary: {
		display: 'inline-flex',
		alignItems: 'center',
		gap: '4px',
		background: 'var(--agy-badge-primary-bg)',
		color: 'var(--agy-badge-primary-text)',
		border: '1px solid var(--agy-badge-primary-border)',
		padding: '2px 8px',
		borderRadius: '5px',
		fontSize: '11px',
		fontWeight: 700,
	},
	badgeTag: {
		display: 'inline-flex',
		alignItems: 'center',
		gap: '4px',
		background: 'var(--agy-badge-tag-bg)',
		color: 'var(--agy-badge-tag-text)',
		border: '1px solid var(--agy-badge-tag-border)',
		padding: '2px 7px',
		borderRadius: '5px',
		fontSize: '11px',
		fontWeight: 600,
	},
	badgeReady: {
		display: 'inline-flex',
		alignItems: 'center',
		gap: '4px',
		background: 'var(--agy-badge-ready-bg)',
		color: 'var(--agy-badge-ready-text)',
		border: '1px solid var(--agy-badge-ready-border)',
		padding: '2px 8px',
		borderRadius: '5px',
		fontSize: '11px',
		fontWeight: 700,
	},
	badgeUnready: {
		display: 'inline-flex',
		alignItems: 'center',
		gap: '4px',
		background: 'var(--agy-badge-unready-bg)',
		color: 'var(--agy-badge-unready-text)',
		border: '1px solid var(--agy-badge-unready-border)',
		padding: '2px 8px',
		borderRadius: '5px',
		fontSize: '11px',
		fontWeight: 700,
	},
	card: {
		background: 'var(--agy-bg-card)',
		border: '1px solid var(--agy-border-card)',
		borderRadius: '10px',
		padding: '16px 18px',
		marginBottom: '10px',
		color: 'var(--agy-text-primary)',
		boxShadow: 'none',
		transition: 'border-color 0.15s ease',
	},
	cardPrimary: {
		background: 'var(--agy-bg-card)',
		border: '1px solid var(--agy-border-card)',
		borderRadius: '10px',
		padding: '16px 18px',
		marginBottom: '10px',
		color: 'var(--agy-text-primary)',
		boxShadow: 'none',
		transition: 'border-color 0.15s ease',
	},
	quotaBox: {
		background: 'var(--agy-bg-box)',
		border: '1px solid var(--agy-border-box)',
		borderRadius: '8px',
		padding: '10px 14px',
		marginTop: '10px',
	},
	progressBarBg: {
		flex: '1',
		height: '6px',
		borderRadius: '999px',
		background: 'var(--agy-bg-progress-track)',
		overflow: 'hidden',
		margin: '0 10px',
	},
	btn: {
		display: 'inline-flex',
		alignItems: 'center',
		justifyContent: 'center',
		padding: '6px 12px',
		borderRadius: '8px',
		border: '1px solid var(--agy-border-btn)',
		background: 'var(--agy-bg-btn)',
		color: 'var(--agy-text-btn)',
		cursor: 'pointer',
		fontSize: '12.5px',
		fontWeight: 500,
		transition: 'background-color 0.15s ease, border-color 0.15s ease',
	},
	btnPrimary: {
		display: 'inline-flex',
		alignItems: 'center',
		justifyContent: 'center',
		padding: '6px 14px',
		borderRadius: '8px',
		border: '1px solid transparent',
		background: 'var(--agy-bg-btn-primary)',
		color: 'var(--agy-text-btn-primary)',
		cursor: 'pointer',
		fontSize: '12.5px',
		fontWeight: 500,
		boxShadow: 'none',
		transition: 'background-color 0.15s ease, transform 0.12s ease',
	},
	btnDanger: {
		display: 'inline-flex',
		alignItems: 'center',
		justifyContent: 'center',
		padding: '4px 8px',
		borderRadius: '6px',
		border: '1px solid var(--agy-danger-border)',
		background: 'var(--agy-danger-bg)',
		color: 'var(--agy-danger-text)',
		cursor: 'pointer',
		fontSize: '11px',
		fontWeight: 500,
		transition: 'background-color 0.15s ease',
	},
	btnSm: {
		display: 'inline-flex',
		alignItems: 'center',
		justifyContent: 'center',
		padding: '4px 10px',
		borderRadius: '6px',
		border: '1px solid var(--agy-border-btn)',
		background: 'var(--agy-bg-btn)',
		color: 'var(--agy-text-btn)',
		cursor: 'pointer',
		fontSize: '12px',
		fontWeight: 500,
		transition: 'background-color 0.15s ease, border-color 0.15s ease',
	},
	btnSmPrimary: {
		display: 'inline-flex',
		alignItems: 'center',
		justifyContent: 'center',
		padding: '4px 10px',
		borderRadius: '6px',
		border: '1px solid transparent',
		background: 'var(--agy-bg-btn-primary)',
		color: 'var(--agy-text-btn-primary)',
		cursor: 'pointer',
		fontSize: '12px',
		fontWeight: 500,
		boxShadow: 'none',
		transition: 'background-color 0.15s ease',
	},
	segGroup: {
		display: 'inline-flex',
		background: 'var(--agy-seg-group-bg)',
		borderRadius: '8px',
		padding: '3px',
		border: '1px solid var(--agy-seg-group-border)',
	},
	segBtn: {
		padding: '4px 10px',
		borderRadius: '6px',
		border: 'none',
		background: 'transparent',
		color: 'var(--agy-seg-btn-text)',
		cursor: 'pointer',
		fontSize: '12px',
		fontWeight: 500,
		transition: 'background-color 0.15s ease, color 0.15s ease',
	},
	segBtnActive: {
		padding: '4px 10px',
		borderRadius: '6px',
		border: 'none',
		background: 'var(--agy-seg-btn-active-bg)',
		color: 'var(--agy-seg-btn-active-text)',
		cursor: 'pointer',
		fontSize: '12px',
		fontWeight: 600,
		boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08)',
	},
	input: {
		flex: '1',
		padding: '7px 12px',
		borderRadius: '6px',
		border: '1.5px solid var(--agy-border-input)',
		background: 'var(--agy-bg-input)',
		color: 'var(--agy-text-primary)',
		fontSize: '12.5px',
		outline: 'none',
	},
	muted: { color: 'var(--agy-text-tertiary)', fontSize: '11.5px' },
	noticeBanner: {
		display: 'flex',
		alignItems: 'center',
		justifyContent: 'space-between',
		padding: '10px 14px',
		borderRadius: '8px',
		marginBottom: '12px',
		fontSize: '12.5px',
		fontWeight: 500,
	},
	authModal: {
		background: 'var(--agy-auth-box-bg)',
		border: '1.5px solid var(--agy-auth-box-border)',
		borderRadius: '10px',
		padding: '14px 16px',
		marginBottom: '14px',
		color: 'var(--agy-text-primary)',
	},
};

/**
 * Register the `agy-worker` dictionaries and the two languages DSH does not ship.
 * Idempotent: an existing dictionary is kept (equivalent content), and a
 * language the Host already owns is never added twice.
 */
export function registerAgyLocale(locale: AgyLocaleSource): () => void {
	const addLanguageIfMissing = (language: { id: string; label: string; fallback: string }): (() => void) => {
		try {
			const wanted = language.id.toLowerCase();
			const snapshot = locale.getSnapshot?.();
			const existing = snapshot?.locales?.some((entry) => entry.id.toLowerCase() === wanted) ?? false;
			if (existing) return () => {};
			return locale.addLanguage(language);
		} catch {
			return () => {};
		}
	};
	const registerDictionary = (language: string, dictionary: Record<string, string>): (() => void) => {
		try {
			return locale.register(NS, language, dictionary);
		} catch {
			return () => {};
		}
	};
	const disposePtBR = addLanguageIfMissing({ id: 'pt-BR', label: 'Português (Brasil)', fallback: 'en' });
	const disposeEs = addLanguageIfMissing({ id: 'es', label: 'Español', fallback: 'en' });
	const disposeZh = registerDictionary('zh', zh);
	const disposeEn = registerDictionary('en', en);
	const disposePtBRDictionary = registerDictionary('pt-BR', ptBR);
	const disposeEsDictionary = registerDictionary('es', es);
	return () => { disposeEsDictionary(); disposePtBRDictionary(); disposeEn(); disposeZh(); disposeEs(); disposePtBR(); };
}

/**
 * The Antigravity console. FusionSettings renders it inline (`isModal: false`);
 * the modal presentation is kept for reuse, e.g. a future dialog opener.
 */
export function AgyConsole(props?: { isModal?: boolean }): ReactNode {
		const t = useAgyTranslation();
		const { status, refresh } = useAgyStatus();
		const [aliasInput, setAliasInput] = useState('');
		const [proxyInputs, setProxyInputs] = useState<Record<string, string>>({});
		const [editingProxyId, setEditingProxyId] = useState<string | null>(null);
		const [addingAccount, setAddingAccount] = useState(false);
		const [authCodeInput, setAuthCodeInput] = useState('');
		const [loadingAction, setLoadingAction] = useState<string | null>(null);
		const [toast, setToast] = useState<ToastNotice | null>(null);
		const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>({});
		const [addProxyInput, setAddProxyInput] = useState('');
		const [optimisticActiveId, setOptimisticActiveId] = useState<string | null>(null);


		// Cooldown expiry and quota countdowns are Date.now()-derived while the
		// payload itself does NOT change when they lapse — without a wall-clock
		// tick the "cooldown" banner and the minutes-left froze forever.
		const [, setTimeTick] = useState(0);
		useEffect(() => {
			const timer = setInterval(() => setTimeTick((n) => n + 1), 30_000);
			return () => clearInterval(timer);
		}, []);

		const flowStartedRef = useRef(false);
		const safeMessage = (code?: string): string => {
			const key = `auth.code.${code ?? ''}` as AgyLocaleKey;
			return code && key in en ? t(key) : t('api.genericError');
		};
		useEffect(() => {
			if (!addingAccount || !flowStartedRef.current) return;
			const pa = status?.poolAuth;
			if (!pa) return;
			if (pa.phase === 'done') {
				flowStartedRef.current = false;
				setAddingAccount(false);
				setAuthCodeInput('');
				setAliasInput('');
				setAddProxyInput('');
				showToast(safeMessage(pa.code), 'success');
			} else if (pa.phase === 'failed') {
				flowStartedRef.current = false;
				showToast(safeMessage(pa.code), 'error');
			}
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [addingAccount, status?.poolAuth?.phase, status?.poolAuth?.code]);

		const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		useEffect(() => () => {
			// Unmount must not leave a pending timer writing state into a dead
			// component; a second same-text toast also used to be cleared early
			// by the FIRST toast's leftover timer.
			if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
		}, []);
		const showToast = (text: string, type: ToastNotice['type'] = 'info') => {
			setToast({ text, type, id: Date.now() });
			if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
			toastTimerRef.current = setTimeout(() => {
				toastTimerRef.current = null;
				setToast((prev) => (prev !== null && prev.text === text ? null : prev));
			}, 6000);
		};

		const actionFailed = (): void => {
			showToast(t('api.genericError'), 'error');
		};

		const handleBeginAddAccount = async (): Promise<void> => {
			setLoadingAction('pool:beginAdd');
			const alias = aliasInput.trim();
			const proxyUrl = addProxyInput.trim();
			const res = await postJson('/plugins/agy-worker/pool/begin-add', {
				...(alias ? { alias } : {}),
				...(proxyUrl ? { proxyUrl } : {}),
			});
			setLoadingAction(null);
			if (res && res.ok) {
				flowStartedRef.current = true;
				await refresh();
				if (res.browserOpened) {
					showToast(t('auth.browserOpened'), 'info');
				} else {
					showToast(t('auth.browserManual'), 'warn');
				}
			} else {
				showToast(res?.code ? safeMessage(res.code) : t('auth.startFailed'), 'error');
			}
		};

		const handleCompleteAddAccount = async (): Promise<void> => {
			if (!authCodeInput.trim()) return;
			setLoadingAction('pool:completeAdd');
			const res = await postJson('/plugins/agy-worker/pool/complete-add', { code: authCodeInput.trim() });
			setLoadingAction(null);
			if (res && res.ok) {
				flowStartedRef.current = false;
				setAuthCodeInput('');
				setAliasInput('');
				setAddProxyInput('');
				setAddingAccount(false);
				await refresh();
				showToast(safeMessage(res.code), 'success');
			} else {
				showToast(safeMessage(res?.code), 'error');
			}
		};

		const handleCancelAddAccount = async (): Promise<void> => {
			flowStartedRef.current = false;
			await postJson('/plugins/agy-worker/pool/cancel-add', {});
			setAuthCodeInput('');
			setAliasInput('');
			setAddProxyInput('');
			setAddingAccount(false);
			await refresh();
		};

		const reorderAccounts = async (newIds: string[]): Promise<void> => {
			setLoadingAction('pool:reorder');
			const res = await postJson('/plugins/agy-worker/pool/reorder', { ids: newIds });
			setLoadingAction(null);
			if (res && res.ok) {
				await refresh();
				showToast(t('account.reordered'), 'success');
			} else {
				actionFailed();
			}
		};

		const moveAccount = async (accId: string, delta: number): Promise<void> => {
			const ids = (status?.pool?.accounts ?? []).map((a) => a.id);
			const idx = ids.indexOf(accId);
			if (idx === -1) return;
			const newIdx = idx + delta;
			if (newIdx < 0 || newIdx >= ids.length) return;
			const [moved] = ids.splice(idx, 1);
			if (moved) ids.splice(newIdx, 0, moved);
			await reorderAccounts(ids);
		};

		const setCfg = async (key: string, value: unknown): Promise<void> => {
			setLoadingAction(`config:${key}`);
			const res = await postJson('/plugins/agy-worker/config', { key, value });
			if (res === null || res?.ok === false) {
				setLoadingAction(null);
				actionFailed();
				return;
			}
			await refresh();
			setLoadingAction(null);
		};

		const hiddenPendingRef = useRef<Set<string> | null>(null);
		const toggleModelHidden = async (id: string, hide: boolean): Promise<void> => {
			// Merge against the PENDING set, not the last-rendered snapshot:
			// two rapid clicks used to read the same stale status and the
			// second silently overwrote the first (lost update).
			const next = new Set(hiddenPendingRef.current ?? status?.hiddenModels ?? []);
			if (hide) next.add(id); else next.delete(id);
			hiddenPendingRef.current = next;
			try {
				await setCfg('hiddenModels', Array.from(next));
			} finally {
				if (hiddenPendingRef.current === next) hiddenPendingRef.current = null;
			}
		};

		const setActiveAccount = async (id: string): Promise<void> => {
			setOptimisticActiveId(id);
			setLoadingAction(`active:${id}`);
			try {
				const res = await postJson('/plugins/agy-worker/pool/set-active', { id });
				if (res && res.ok) {
					await refresh();
					showToast(t('account.activeSet'), 'success');
				} else {
					setOptimisticActiveId(null);
					showToast(res?.error || t('account.activeSetFailed'), 'error');
				}
			} catch {
				setOptimisticActiveId(null);
				showToast(t('account.activeSetFailed'), 'error');
			} finally {
				setOptimisticActiveId(null);
				setLoadingAction(null);
			}
		};

		const removeAccount = async (id: string, alias: string): Promise<void> => {
			setLoadingAction(`remove:${id}`);
			const res = await postJson('/plugins/agy-worker/pool/remove', { id });
			if (res === null || res?.ok === false) {
				setLoadingAction(null);
				actionFailed();
				return;
			}
			await refresh();
			setLoadingAction(null);
			showToast(t('account.removed', { alias }), 'info');
		};

		const toggleAccountEnabled = async (acc: ManagedAccount): Promise<void> => {
			const nextState = !acc.enabled;
			setLoadingAction(`enable:${acc.id}`);
			const res = await postJson('/plugins/agy-worker/pool/enable', { id: acc.id, enabled: nextState });
			if (res === null || res?.ok === false) {
				setLoadingAction(null);
				actionFailed();
				return;
			}
			await refresh();
			setLoadingAction(null);
			const legacyDefault = acc.defaultAlias === undefined && acc.systemHome && acc.alias === '主账号 (系统登录)';
			const displayAlias = acc.defaultAlias || legacyDefault
				? acc.systemHome ? t('account.defaultAlias') : acc.alias
				: acc.alias;
			showToast(t(nextState ? 'account.enabledToast' : 'account.disabledToast', { alias: displayAlias }), 'success');
		};

		const refreshQuota = async (id?: string): Promise<void> => {
			setLoadingAction(id ? `refresh:${id}` : 'refresh:all');
			try {
				const res = await postJson('/plugins/agy-worker/pool/refresh-quota', { id });
				if (res === null || res?.ok === false) {
					actionFailed();
					return;
				}
				await refresh();
				showToast(t('quota.refreshed'), 'success');
			} finally {
				setLoadingAction(null);
			}
		};

		const warmupAccount = async (id?: string): Promise<void> => {
			setLoadingAction(id ? `warmup:${id}` : 'warmup:all');
			try {
				const res = await postJson('/plugins/agy-worker/pool/warmup', {
					id,
					force: true,
					...(id ? {} : { all: true }),
				});
				if (res === null || res?.ok === false) {
					actionFailed();
					return;
				}
				await refresh();
				const results: any[] = Array.isArray(res.results) ? res.results : [];
				const skippedCount = results.filter((r) => r.skipped).length;
				// `success: true, skipped: true` means "nothing was due"; it must
				// not count as a successful probe (all-failed used to toast success).
				const successCount = results.filter((r) => r.success && !r.skipped).length;
				const failedCount = results.length - skippedCount - successCount;
				if (successCount > 0) {
					showToast(id ? t('warmup.success') : t('warmup.allSuccess'), 'success');
				} else if (skippedCount > 0 && failedCount === 0) {
					showToast(t('warmup.skipped'), 'info');
				} else {
					actionFailed();
				}
			} finally {
				setLoadingAction(null);
			}
		};

		const saveProxy = async (id: string): Promise<void> => {
			setLoadingAction(`proxy:${id}`);
			const proxyUrl = proxyInputs[id];
			const res = await postJson('/plugins/agy-worker/pool/proxy', { id, proxyUrl });
			if (res === null || res?.ok === false) {
				setLoadingAction(null);
				actionFailed();
				return;
			}
			setEditingProxyId(null);
			await refresh();
			setLoadingAction(null);
			showToast(t('proxy.saved'), 'success');
		};

		const setMode = async (mode: string): Promise<void> => {
			setLoadingAction(`mode:${mode}`);
			const res = await postJson('/plugins/agy-worker/pool/mode', { mode });
			if (res === null || res?.ok === false) {
				setLoadingAction(null);
				actionFailed();
				return;
			}
			await refresh();
			setLoadingAction(null);
		};

		const clearCooldown = async (id?: string): Promise<void> => {
			setLoadingAction(id ? `clearCooldown:${id}` : 'clearCooldown:all');
			const res = await postJson('/plugins/agy-worker/pool/clear-cooldown', { id });
			if (res === null || res?.ok === false) {
				setLoadingAction(null);
				actionFailed();
				return;
			}
			await refresh();
			setLoadingAction(null);
			showToast(t('account.clearCooldown'), 'success');
		};

		const toggleExpand = (accId: string) => {
			setExpandedModels((prev) => ({ ...prev, [accId]: !prev[accId] }));
		};

		const authPhase = status?.auth?.phase ?? 'unknown';
		const pool = status?.pool;
		const catalogModels = status?.catalogModels ?? [];
		const hiddenModelSet = new Set(status?.hiddenModels ?? []);
		const accounts = pool?.accounts ?? [];
		const isAuthed = authPhase === 'ok' || accounts.length > 0;
		// Per-action busy scoping (2026-10-23): `isBusy` used to be
		// `loadingAction !== null` and was applied to EVERY account button, so
		// one refresh flipped 40 `disabled` attributes at once (measured: 40
		// attribute mutations for 2 added nodes) and repainted the whole panel.
		// Each control now derives its own busy state from the action that
		// concerns it, so an unrelated action leaves its DOM untouched.
		const isBusy = loadingAction !== null;
		/** Busy for a per-account action; also blocks while a global action runs. */
		const accountActionBusy = (acc: ManagedAccount, action: string): boolean =>
			loadingAction === `${action}:${acc.id}`;
		/** Global actions (add/sync-all/save) genuinely conflict with everything. */
		const globalBusy = isBusy && !loadingAction?.includes(':');

		const renderSpinner = () => h('span', { className: 'agy-spinner' });

		const renderToastBanner = () => {
			if (!toast) return null;
			const typeStyles = {
				success: { background: 'var(--agy-toast-success-bg)', border: '1px solid var(--agy-toast-success-border)', color: 'var(--agy-toast-success-text)' },
				info: { background: 'var(--agy-toast-info-bg)', border: '1px solid var(--agy-toast-info-border)', color: 'var(--agy-toast-info-text)' },
				warn: { background: 'var(--agy-toast-warn-bg)', border: '1px solid var(--agy-toast-warn-border)', color: 'var(--agy-toast-warn-text)' },
				error: { background: 'var(--agy-toast-error-bg)', border: '1px solid var(--agy-toast-error-border)', color: 'var(--agy-toast-error-text)' },
			};
			const style = typeStyles[toast.type];
			return h('div', { style: { ...S.noticeBanner, ...style } },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 } },
					uiIcon(toast.type === 'success' ? 'check' : toast.type === 'error' || toast.type === 'warn' ? 'alert' : 'globe', 14, style.color),
					h('span', null, toast.text),
				),
				h('button', {
					type: 'button',
					style: { background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', padding: '0 4px', opacity: 0.8, display: 'inline-flex', alignItems: 'center' },
					onClick: () => setToast(null),
					'aria-label': t('aria.closeToast'),
				}, uiIcon('x', 12)),
			);
		};

		// Scoped shimmer (2026-10-23): the global 'refresh-quota' flag used to be
		// passed to EVERY account's quota bars, so refreshing one account started
		// the infinite shimmer animation on all of them — extra compositing and
		// repaints across the whole panel while the user scrolls.
		const renderQuotaBar = (label: string, familyKey: 'google' | 'argon' | 'anthropic' | 'openai', acc: ManagedAccount): unknown =>
			renderFamilyQuotaBar(
				t,
				label,
				familyKey,
				acc,
				loadingAction === 'refresh:all' || loadingAction === `refresh:${acc.id}`,
			);

		// Authoritative active account: trust pool.activeAccountId computed by
		// the scheduler, falling back to lastActiveAccountId, activeAccountIds.google, or primaryAccountId.
		// Optimistic selection takes priority for instant zero-flicker feedback.
		const authoritativeActiveId = pool?.activeAccountId ?? pool?.lastActiveAccountId ?? pool?.activeAccountIds?.google ?? pool?.primaryAccountId;
		const activeAccountId = optimisticActiveId ?? authoritativeActiveId;
		const renderedAccountCards = accounts.map((acc: ManagedAccount) => {
			const isPrimary = acc.id === pool?.primaryAccountId;
			const hasCooldown = Object.entries(acc.cooldowns).some(([, cd]) => cd && cd.cooldownUntil > Date.now());
			const isAuthRequired = acc.authRequired;
			const isInUse = acc.enabled && !isAuthRequired && activeAccountId !== undefined && activeAccountId === acc.id;
			const dotColor = !acc.enabled ? '#64748b' : isAuthRequired ? '#ef4444' : hasCooldown ? '#f59e0b' : '#10b981';
			const isEditingProxy = editingProxyId === acc.id;
			const isExpanded = expandedModels[acc.id] ?? false;
			const accIndex = accounts.indexOf(acc);

			const cardStyle = {
				...S.card,
				cursor: 'default',
				padding: '10px 14px',
				marginBottom: '8px',
				...(!acc.enabled ? { opacity: 0.72 } : {}),
			};
			// Built-in aliases are canonical server data; translate display only.
			const legacyDefault = acc.defaultAlias === undefined && acc.systemHome && acc.alias === '主账号 (系统登录)';
			const displayAlias = acc.defaultAlias || legacyDefault
				? acc.systemHome ? t('account.defaultAlias') : t('account.aliasDefault', { number: accIndex + 1 })
				: acc.alias;
			const effectiveProxy = acc.proxyUrl || pool?.systemProxy;

			const googleModels = acc.quotas.google?.models ?? [];
			const argonModels = acc.quotas.argon?.models ?? [];
			const anthropicModels = acc.quotas.anthropic?.models ?? [];
			const openaiModels = acc.quotas.openai?.models ?? [];
			const allChildModels: { family: string; model: ModelQuotaInfo }[] = [
				...googleModels.map((m) => ({ family: 'Google', model: m })),
				...argonModels.map((m) => ({ family: 'Argon', model: m })),
				...anthropicModels.map((m) => ({ family: 'Anthropic', model: m })),
				...openaiModels.map((m) => ({ family: 'OpenAI', model: m })),
			];

			return h('div', {
				key: acc.id,
				className: 'agy-card-hover',
				style: cardStyle,
			},
				// Header row
				h('div', {
					style: {
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'space-between',
						userSelect: 'none',
						gap: '8px',
						marginBottom: (acc.email || effectiveProxy) ? '6px' : '8px',
						flexWrap: 'wrap',
					},
				},
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flex: '1', minWidth: 0 } },
						h('span', {
							style: {
								...S.badgeTag,
								fontWeight: 700,
								fontSize: '10.5px',
								padding: '1px 5px',
								background: isPrimary ? 'var(--agy-badge-primary-bg)' : 'var(--agy-badge-tag-bg)',
								color: isPrimary ? 'var(--agy-badge-primary-text)' : 'var(--agy-badge-tag-text)',
								borderColor: isPrimary ? 'var(--agy-badge-primary-border)' : 'var(--agy-badge-tag-border)',
							},
							title: `优先级 #${accIndex + 1}`,
						}, `#${accIndex + 1}`),
						accounts.length > 1 ? h('div', {
							style: { display: 'inline-flex', gap: '2px', alignItems: 'center' },
						},
							accIndex > 0 ? h('button', {
								type: 'button',
								className: 'agy-btn',
								style: { ...S.btnSm, padding: '1px 4px', fontSize: '10px', lineHeight: 1, height: '18px' },
								title: t('account.moveUp'),
								onClick: () => void moveAccount(acc.id, -1),
							}, uiIcon('arrowUp', 10)) : null,
							accIndex < accounts.length - 1 ? h('button', {
								type: 'button',
								className: 'agy-btn',
								style: { ...S.btnSm, padding: '1px 4px', fontSize: '10px', lineHeight: 1, height: '18px' },
								title: t('account.moveDown'),
								onClick: () => void moveAccount(acc.id, 1),
							}, uiIcon('arrowDown', 10)) : null,
						) : null,
						h('span', {
							className: 'agy-pulse-dot',
							style: { background: dotColor, boxShadow: `0 0 6px ${dotColor}aa`, marginLeft: '1px' },
						}),
						h('span', {
							style: {
								fontWeight: 700,
								fontSize: '13px',
								color: 'var(--agy-text-primary)',
								whiteSpace: 'nowrap',
							},
							title: displayAlias,
						}, displayAlias),
						h('span', {
							style: {
								...S.badgeTag,
								background: 'rgba(59, 130, 246, 0.12)',
								color: '#3b82f6',
								borderColor: 'rgba(59, 130, 246, 0.35)',
								fontSize: '10px',
								padding: '1px 5px',
								fontWeight: 700,
							},
						}, 'AGY'),
						isAuthRequired ? h('span', {
							style: {
								...S.badgeTag,
								background: 'var(--agy-badge-email-bg)',
								color: '#ef4444',
								borderColor: '#fca5a5',
								gap: '3px',
								fontSize: '10px',
								padding: '1px 5px',
								fontWeight: 700,
							},
						}, uiIcon('alert', 10, '#ef4444'), t('status.authRequired')) : null,
						hasCooldown ? h('span', {
							style: {
								...S.badgeTag,
								background: 'rgba(245, 158, 11, 0.15)',
								color: '#f59e0b',
								borderColor: 'rgba(245, 158, 11, 0.4)',
								gap: '3px',
								fontSize: '10px',
								padding: '1px 5px',
								fontWeight: 700,
							},
						}, uiIcon('alert', 10, '#f59e0b'), '冷却中') : null,
						isInUse ? h('span', {
							style: {
								...S.badgeTag,
								background: 'rgba(16, 185, 129, 0.12)',
								color: '#10b981',
								borderColor: 'rgba(16, 185, 129, 0.45)',
								gap: '3px',
								fontSize: '10px',
								padding: '1px 5px',
								fontWeight: 700,
							},
							title: t('status.inUse'),
						}, uiIcon('zap', 10, '#10b981'), t('status.inUse')) : null,
						!acc.enabled ? h('span', {
							style: {
								...S.badgeTag,
								background: 'var(--agy-bg-subbox)',
								color: 'var(--agy-text-secondary)',
								borderColor: 'var(--agy-border-subbox)',
								gap: '3px',
								fontSize: '10px',
								padding: '1px 5px',
								fontWeight: 700,
							},
							title: t('status.disabled'),
						}, uiIcon('power', 10, '#64748b'), t('status.disabled')) : null,
					),
					h('div', {
						style: { display: 'flex', gap: '4px', alignItems: 'center', flexShrink: 0 },
					},
						h('button', {
							type: 'button',
							className: 'agy-btn',
							style: acc.enabled
								? { ...S.btnSm, gap: '3px', fontSize: '11px', padding: '2px 6px' }
								: { ...S.btnSmPrimary, gap: '3px', fontSize: '11px', padding: '2px 6px' },
							title: acc.enabled ? t('account.disableTitle') : t('account.enableTitle'),
							disabled: accountActionBusy(acc, 'enable'),
							onClick: () => void toggleAccountEnabled(acc),
						}, loadingAction === `enable:${acc.id}` ? renderSpinner() : uiIcon('power', 10, acc.enabled ? 'var(--agy-text-secondary)' : '#ffffff'), ` ${acc.enabled ? t('account.disable') : t('account.enable')}`),
						h('button', {
							type: 'button',
							className: 'agy-btn',
							style: { ...S.btnSm, gap: '3px', fontSize: '11px', padding: '2px 6px', minWidth: '58px', justifyContent: 'center' },
							title: t('account.syncTitle'),
							disabled: accountActionBusy(acc, 'refresh'),
							onClick: () => void refreshQuota(acc.id),
						}, loadingAction === `refresh:${acc.id}` ? renderSpinner() : uiIcon('refresh', 10), ` ${t('account.sync')}`),
						acc.enabled && !acc.authRequired ? h('button', {
							type: 'button',
							className: 'agy-btn',
							style: { ...S.btnSm, gap: '3px', fontSize: '11px', padding: '2px 6px', minWidth: '58px', justifyContent: 'center' },
							title: t('account.warmupTitle'),
							disabled: accountActionBusy(acc, 'warmup'),
							onClick: () => void warmupAccount(acc.id),
						}, loadingAction === `warmup:${acc.id}` ? renderSpinner() : uiIcon('flame', 10, '#f97316'), ` ${t('account.warmup')}`) : null,
						acc.enabled && !isInUse ? h('button', {
							type: 'button',
							className: 'agy-btn',
							style: { ...S.btnSm, gap: '3px', fontSize: '11px', padding: '2px 6px' },
							title: t('account.setActive'),
							disabled: accountActionBusy(acc, 'active'),
							onClick: () => void setActiveAccount(acc.id),
						}, loadingAction === `active:${acc.id}` ? renderSpinner() : uiIcon('zap', 10), ` ${t('account.setActive')}`) : null,

						h('button', {
							type: 'button',
							className: 'agy-btn',
							style: isEditingProxy ? { ...S.btnSmPrimary, gap: '3px', fontSize: '11px', padding: '2px 6px' } : { ...S.btnSm, gap: '3px', fontSize: '11px', padding: '2px 6px' },
							disabled: accountActionBusy(acc, 'proxy'),
							onClick: () => setEditingProxyId(isEditingProxy ? null : acc.id),
						}, uiIcon('globe', 10), ` ${t('proxy.button')}`),
						accounts.length > 1 ? h('button', {
							type: 'button',
							className: 'agy-btn',
							style: { ...S.btnDanger, padding: '2px 6px', fontSize: '11px' },
							title: t('account.removeTitle'),
							'aria-label': t('account.removeTitle'),
							disabled: accountActionBusy(acc, 'remove'),
							onClick: () => void removeAccount(acc.id, displayAlias),
						}, loadingAction === `remove:${acc.id}` ? renderSpinner() : uiIcon('trash', 11, 'var(--agy-danger-text)')) : null,
					),
				),
				(acc.email || effectiveProxy) ? h('div', {
					style: {
						display: 'flex',
						alignItems: 'center',
						gap: '12px',
						fontSize: '12px',
						color: 'var(--agy-text-secondary)',
						marginBottom: '8px',
						padding: '0 2px',
						flexWrap: 'wrap',
					},
				},
					acc.email ? h('span', {
						style: { display: 'inline-flex', alignItems: 'center', gap: '4px' },
						title: acc.email,
					}, uiIcon('mail', 11, 'var(--agy-text-tertiary)'), acc.email) : null,
					effectiveProxy ? h('span', {
						style: { display: 'inline-flex', alignItems: 'center', gap: '4px' },
						title: effectiveProxy,
					}, uiIcon('globe', 11, 'var(--agy-text-tertiary)'), `${t('status.proxy')}: ${effectiveProxy}`) : null,
				) : null,
				// Body: Always directly visible, showing quota
				h('div', { key: 'agy-body', style: S.quotaBox },
						renderQuotaBar('Gemini', 'google', acc),
						// Gemini 4 Argon (Pro/Ultra only): the backend reports its own
						// quota group/weekly bucket ONLY for accounts that have the
						// permission, so gate the row on the data itself — free and
						// legacy plans never see an empty Argon panel.
						acc.quotas.argon ? renderQuotaBar('Argon', 'argon', acc) : null,
						h('button', {
							type: 'button',
							className: 'agy-btn',
							style: {
								width: '100%',
								display: 'flex',
								alignItems: 'center',
								justifyContent: 'center',
								gap: '5px',
								marginTop: '8px',
								padding: '6px 10px',
								fontSize: '11.5px',
								fontWeight: 500,
								cursor: 'pointer',
								color: 'var(--agy-text-secondary)',
								background: 'var(--agy-bg-btn)',
								border: '1px solid var(--agy-border-btn)',
								borderRadius: '6px',
							},
							onClick: () => toggleExpand(acc.id),
						},
							uiIcon(isExpanded ? 'chevronUp' : 'chevronDown', 10),
							h('span', null, isExpanded ? t('account.collapseOthers') : t('account.expandOthers')),
						),
						isExpanded ? [
							renderQuotaBar('Claude', 'anthropic', acc),
							renderQuotaBar('GPT-OSS', 'openai', acc),
							allChildModels.length > 0 ? h('div', {
								style: {
									marginTop: '8px',
									paddingTop: '8px',
									borderTop: '1px solid var(--agy-border-divider)',
								},
							},
								h('div', { style: { color: 'var(--agy-text-secondary)', marginBottom: '6px', fontWeight: 600, fontSize: '11px' } }, t('account.models')),
								allChildModels.map(({ family, model }) => {
									const frac = model.remainingFraction ?? 1;
									const pct = Math.round(frac * 100);
									const w = formatQuotaWindow(t, model.resetTime);
									const pColor = pct <= 20 ? 'var(--agy-quota-low-text)' : pct <= 50 ? 'var(--agy-quota-med-text)' : 'var(--agy-quota-high-text)';
									return h('div', { key: `${family}-${model.modelId}`, className: 'agy-submodel-row' },
										h('span', { style: { fontWeight: 500, color: 'var(--agy-text-primary)' } }, `[${family}] ${model.displayName || model.modelId}`),
										h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
											h('span', { style: { color: pColor, fontWeight: 700 } }, `${pct}%`),
											w.resetText ? h('span', { style: { color: 'var(--agy-text-tertiary)', fontSize: '10.5px' } }, `↻ ${w.resetText}`) : null,
										),
									);
								}),
							) : null,
						] : null,
					),
				hasCooldown ? h('div', {
					key: 'cd-body',
					style: {
						background: 'var(--agy-warn-bg)',
						border: '1px solid var(--agy-warn-border)',
						borderRadius: '7px',
						padding: '6px 10px',
						color: 'var(--agy-warn-text)',
						fontSize: '11.5px',
						fontWeight: 600,
						marginTop: '8px',
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'space-between',
					},
				},
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
						uiIcon('alert', 13, 'var(--agy-warn-text)'),
						h('span', null, t('account.cooldown')),
					),
					h('button', {
						type: 'button',
						className: 'agy-btn',
						style: { ...S.btnSm, color: 'var(--agy-warn-btn-text)', borderColor: 'var(--agy-warn-btn-border)', background: 'var(--agy-warn-btn-bg)', gap: '4px' },
						disabled: accountActionBusy(acc, 'clearCooldown'),
						onClick: () => void clearCooldown(acc.id),
					}, loadingAction === `clearCooldown:${acc.id}` ? [renderSpinner(), ''] : [uiIcon('zap', 11, 'var(--agy-warn-btn-text)'), ` ${t('account.clearCooldown')}`]),
				) : null,
				isEditingProxy ? h('div', {
					key: 'proxy-body',
					style: {
						marginTop: '8px',
						padding: '10px 12px',
						background: 'var(--agy-bg-subbox)',
						borderRadius: '7px',
						border: '1px solid var(--agy-border-subbox)',
					},
				},
					h('div', { style: { display: 'flex', gap: '8px' } },
						h('input', {
							style: S.input,
							value: proxyInputs[acc.id] !== undefined ? proxyInputs[acc.id] : (acc.proxyUrl ?? ''),
							placeholder: pool?.systemProxy ? `${t('proxy.placeholder')} (${pool.systemProxy})` : t('proxy.placeholder'),
							'aria-label': t('aria.proxyInput'),
							onChange: (e: { target: { value: string } }) => setProxyInputs({ ...proxyInputs, [acc.id]: e.target.value }),
						}),
						h('button', {
							type: 'button',
							className: 'agy-btn',
							style: S.btnPrimary,
							disabled: accountActionBusy(acc, 'proxy'),
							onClick: () => void saveProxy(acc.id),
						}, loadingAction === `proxy:${acc.id}` ? [renderSpinner(), t('proxy.save')] : t('proxy.save')),
						h('button', {
							type: 'button',
							className: 'agy-btn',
							style: S.btn,
							onClick: () => setEditingProxyId(null),
						}, t('cancel')),
					),
				) : null,
			);
		});

		const poolAuth = status?.poolAuth;
		const flowPhase = poolAuth?.phase ?? 'idle';
		const flowActive = flowPhase === 'waiting' || flowPhase === 'exchanging';

		const addAccountSection = addingAccount
			? h('div', { style: S.authModal, role: 'group', 'aria-label': t('account.add') },
				h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' } },
					h('div', { style: { fontWeight: 700, fontSize: '13.5px', display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--agy-text-primary)' } },
						uiIcon('plus', 13, 'var(--agy-btn-primary-bg)'),
						t('account.add'),
					),
					),
				(!flowActive
						? h('div', null,
							h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' } },
								h('input', {
									style: S.input,
									value: aliasInput,
									placeholder: t('account.aliasPlaceholder'),
									'aria-label': t('aria.aliasInput'),
									onChange: (e: { target: { value: string } }) => setAliasInput(e.target.value),
								}),
								h('input', {
									style: S.input,
									value: addProxyInput,
									placeholder: pool?.systemProxy ? `${t('account.proxyPlaceholder')} (${pool.systemProxy})` : t('account.proxyPlaceholder'),
									'aria-label': t('aria.proxyInput'),
									onChange: (e: { target: { value: string } }) => setAddProxyInput(e.target.value),
								}),
							),
							h('div', { style: { display: 'flex', gap: '8px' } },
								h('button', {
									type: 'button',
									className: 'agy-btn',
									style: { ...S.btnPrimary, gap: '4px' },
									disabled: isBusy,
									onClick: () => void handleBeginAddAccount(),
								}, loadingAction === 'pool:beginAdd' ? [renderSpinner(), t('auth.openingBrowser')] : [uiIcon('externalLink', 12, '#ffffff'), ` ${t('auth.openBrowser')}`]),
								h('button', {
									type: 'button',
									className: 'agy-btn',
									style: S.btn,
									onClick: () => handleCancelAddAccount(),
								}, t('cancel')),
							),
							flowPhase === 'failed' ? h('div', {
								style: { ...S.muted, color: 'var(--agy-danger-text)', marginTop: '8px', display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 600 },
							}, uiIcon('alert', 12, 'var(--agy-danger-text)'), safeMessage(poolAuth?.code)) : null,
						)
						: h('div', null,
							h('div', { style: { display: 'flex', alignItems: 'center', color: 'var(--agy-text-secondary)', marginBottom: '8px', lineHeight: 1.5, fontSize: '12px' } },
								renderSpinner(),
								flowPhase === 'exchanging'
									? t('auth.exchanging')
									: t('auth.waiting'),
							),
							poolAuth?.url ? h('div', { style: { marginBottom: '8px' } },
								h('a', {
									href: poolAuth.url,
									target: '_blank',
									style: { color: 'var(--dsw-alias-state-business-primary, #2563eb)', textDecoration: 'underline', fontSize: '12px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' },
								}, uiIcon('externalLink', 12, 'currentColor'), t('auth.openManual')),
							) : null,
							h('div', { style: { color: 'var(--agy-text-tertiary)', marginBottom: '6px', fontSize: '11px', fontWeight: 500 } },
								t('auth.pasteHint'),
							),
							h('div', { style: { display: 'flex', gap: '8px' } },
								h('input', {
									style: S.input,
									value: authCodeInput,
									placeholder: t('auth.codePlaceholder'),
									'aria-label': t('aria.authCodeInput'),
									onChange: (e: { target: { value: string } }) => setAuthCodeInput(e.target.value),
								}),
								h('button', {
									type: 'button',
									className: 'agy-btn',
									style: { ...S.btnPrimary, gap: '4px' },
									disabled: isBusy || !authCodeInput.trim(),
									onClick: () => void handleCompleteAddAccount(),
								}, loadingAction === 'pool:completeAdd' ? [renderSpinner(), t('auth.activating')] : [uiIcon('check', 12, '#ffffff'), ` ${t('auth.activate')}`]),
								h('button', {
									type: 'button',
									className: 'agy-btn',
									style: S.btn,
									onClick: () => handleCancelAddAccount(),
								}, t('cancel')),
							),
						))
)
			: null;

		// FusionSettings is the only placement: the console is an inline section of
		// that page, never its own panel or dialog.
		const containerStyle = props?.isModal
			? S.container
			: {
				...S.container,
				boxSizing: 'border-box' as const,
				width: '100%',
				maxWidth: '920px',
			};

		if (status === null) {
			return h('div', { className: 'agy-console', style: { ...containerStyle, minHeight: '120px', display: 'flex', alignItems: 'center', justifyContent: 'center' } },
				h('style', { key: 'css' }, AGY_CONSOLE_CSS),
				h('span', { style: S.muted }, [renderSpinner(), t('status.loading')]),
			) as ReactNode;
		}

		return h('div', { className: 'agy-console', style: containerStyle },
			h('style', { key: 'css' }, AGY_CONSOLE_CSS),
			h('div', { style: S.headerCard },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
					agyIcon(18),
					h('span', { style: { fontWeight: 700, fontSize: '14px', color: 'var(--agy-text-primary)' } }, 'Antigravity'),
					h('span', { style: isAuthed ? S.badgeReady : S.badgeUnready }, isAuthed ? t('status.ready') : t('status.needsAuth')),
				),
				h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
					!addingAccount ? h('button', {
						type: 'button',
						className: 'agy-btn',
						style: { ...S.btnPrimary, gap: '4px' },
						onClick: () => setAddingAccount(true),
					}, [uiIcon('plus', 12, '#ffffff'), ` ${t('account.add')}`]) : null,
					h('button', {
						type: 'button',
						className: 'agy-btn',
						style: { ...S.btn, gap: '4px' },
						disabled: isBusy,
						onClick: () => void warmupAccount(),
					}, loadingAction === 'warmup:all' ? [renderSpinner(), t('header.warmingUp')] : [uiIcon('flame', 12, '#f97316'), ` ${t('header.warmup')}`]),
					h('button', {
						type: 'button',
						className: 'agy-btn',
						style: { ...S.btn, gap: '4px' },
						disabled: isBusy,
						onClick: () => void refreshQuota(),
					}, loadingAction === 'refresh:all' ? [renderSpinner(), t('header.refreshing')] : [uiIcon('refresh', 12, 'var(--agy-text-btn)'), ` ${t('header.refreshQuota')}`]),
				),
			),
			renderToastBanner(),
			addAccountSection,
			h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px', padding: '0 2px' } },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
					h('span', { style: { fontWeight: 700, fontSize: '12.5px', color: 'var(--agy-text-primary)' } }, `账号池 (${accounts.length})`),
				),
			),
			renderedAccountCards,
			h('div', { style: { marginTop: '16px', paddingTop: '12px', borderTop: '1px solid var(--agy-border-divider)' } },
				h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
					h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
						h('span', { style: { color: 'var(--agy-text-primary)', fontWeight: 600, fontSize: '12.5px' } }, t('permission.label')),
						h('div', { style: S.segGroup },
							h('button', {
								type: 'button',
								style: status?.permissionMode === 'plan' ? S.segBtnActive : S.segBtn,
								onClick: () => void setCfg('permissionMode', 'plan'),
							}, t('permission.plan')),
							h('button', {
								type: 'button',
								style: status?.permissionMode === 'accept-edits' ? S.segBtnActive : S.segBtn,
								onClick: () => void setCfg('permissionMode', 'accept-edits'),
							}, t('permission.acceptEdits')),
							h('button', {
								type: 'button',
								style: status?.permissionMode === 'skip' ? { ...S.segBtnActive, color: 'var(--agy-seg-danger-text)', background: 'var(--agy-seg-danger-bg)', border: '1px solid var(--agy-seg-danger-border)' } : S.segBtn,
								onClick: () => void setCfg('permissionMode', 'skip'),
							}, t('permission.skip')),
						),
					),
					h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
						h('span', { style: { color: 'var(--agy-text-primary)', fontWeight: 600, fontSize: '12.5px' } }, t('effort.label')),
						h('div', { style: S.segGroup },
							h('button', {
								type: 'button',
								style: status?.defaultEffort === '' ? S.segBtnActive : S.segBtn,
								onClick: () => void setCfg('defaultEffort', ''),
							}, t('effort.auto')),
							h('button', {
								type: 'button',
								style: status?.defaultEffort === 'low' ? S.segBtnActive : S.segBtn,
								onClick: () => void setCfg('defaultEffort', 'low'),
							}, t('effort.low')),
							h('button', {
								type: 'button',
								style: status?.defaultEffort === 'medium' ? S.segBtnActive : S.segBtn,
								onClick: () => void setCfg('defaultEffort', 'medium'),
							}, t('effort.medium')),
							h('button', {
								type: 'button',
								style: status?.defaultEffort === 'high' ? S.segBtnActive : S.segBtn,
								onClick: () => void setCfg('defaultEffort', 'high'),
							}, t('effort.high')),
						),
					),
					h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
						h('span', { style: { color: 'var(--agy-text-primary)', fontWeight: 600, fontSize: '12.5px' } }, t('pool.label')),
						h('div', { style: S.segGroup },
							h('button', {
								type: 'button',
								style: pool?.mode === 'sequential' || !pool?.mode ? S.segBtnActive : S.segBtn,
								onClick: () => void setMode('sequential'),
							}, t('pool.sequential')),
							h('button', {
								type: 'button',
								style: pool?.mode === 'round-robin' ? S.segBtnActive : S.segBtn,
								onClick: () => void setMode('round-robin'),
							}, t('pool.roundRobin')),
						),
					),
					h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
						h('div', { style: { display: 'flex', flexDirection: 'column' } },
							h('span', { style: { color: 'var(--agy-text-primary)', fontWeight: 600, fontSize: '12.5px' } }, t('config.autoWarmup')),
							h('span', { style: S.muted }, t('config.autoWarmupDesc')),
						),
						h('button', {
							type: 'button',
							style: status?.autoWarmup !== false ? S.segBtnActive : S.segBtn,
							disabled: loadingAction === 'config:autoWarmup',
							onClick: () => void setCfg('autoWarmup', status?.autoWarmup === false),
						}, status?.autoWarmup !== false ? t('account.disable') : t('account.enable')),
					),
					h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
						h('span', { style: { color: 'var(--agy-text-primary)', fontWeight: 600, fontSize: '12.5px' } }, t('models.label')),
						catalogModels.length === 0
							? h('span', { style: S.muted }, t('models.empty'))
							: h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
								catalogModels.map((m) => {
									const isHidden = hiddenModelSet.has(m.id);
									return h('button', {
										type: 'button',
										key: m.id,
										title: m.id,
										disabled: loadingAction === 'config:hiddenModels',
										style: isHidden ? { ...S.segBtn, opacity: 0.45, textDecoration: 'line-through' } : S.segBtnActive,
										onClick: () => void toggleModelHidden(m.id, !isHidden),
									}, m.name);
								}),
							),
						h('span', { style: S.muted }, t('models.hint')),
					),
				),
			),
		) as ReactNode;
}
