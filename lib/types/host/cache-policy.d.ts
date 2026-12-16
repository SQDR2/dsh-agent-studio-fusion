import type { PairProfile, Role } from '../contracts.js';
import type { SqliteFusionStore } from '../task/sqlite-store.js';
import { type CacheDefaults, type CacheMode } from './cache-defaults.js';
/** The pair's workflow policy decides whether a role-separated Lead may ping at all. */
type WorkflowPolicy = PairProfile['workflowPolicy'];
/** The user's choice for one physical model route; absent fields fall back to learned/default values. */
export interface ModelCacheSetting {
    mode?: CacheMode;
    intervalSeconds?: number;
}
/** One model request that followed a wait: the evidence the policy learns from and the settings page shows. */
export interface CacheSample {
    at: string;
    gapSeconds: number;
    ping: boolean;
    hit: boolean;
    cacheRead: number;
    input: number;
    output?: number;
}
export interface ModelCacheStats {
    schemaVersion: 1;
    provider: string;
    model: string;
    samples: CacheSample[];
    totals: {
        /** Real requests after a wait of at least WAIT_SECONDS, and how many still found their prefix cached. */
        waits: number;
        waitHits: number;
        /** Keepalive pings and the tokens they read (mostly at the cache price). */
        pings: number;
        pingHits: number;
        pingTokens: number;
        /** Output tokens of pings; absent on stats recorded before 0.2.3. A route that ignores the output cap shows here. */
        pingOutputTokens?: number;
        /** Prefix tokens served from cache after a wait, and tokens resent uncached after a wait. */
        keptWarmTokens: number;
        resentTokens: number;
    };
    /** Interval shortened after pings kept missing (never lengthened automatically). */
    learnedIntervalSeconds?: number;
    /** Rule that produced learnedIntervalSeconds; values from older rules are ignored. */
    learnedRule?: number;
    updatedAt: string;
}
export interface EffectiveCachePolicy {
    mode: CacheMode;
    intervalSeconds: number;
    modeSource: 'user' | 'pair' | 'role' | CacheDefaults['source'];
    intervalSource: 'user' | 'learned' | CacheDefaults['source'];
    /** The mode a Reset restores, which stays visible while the user's own choice is in effect. */
    resetMode: CacheMode;
    defaults: CacheDefaults;
}
/** A request counts as a wait when this long passed since the previous request of the same agent. */
export declare const WAIT_SECONDS = 120;
/**
 * Rule 2 (0.2.3): shorten only when most recent pings at this interval missed (3 of the last up to 5).
 * Rule 1 shortened on 2 misses, and providers also drop single prefixes at random: the live log had
 * 4 partial misses in 123 pings, each keeping only the shared 3,968-token system+tools head, while
 * a probe of the same route still hit after 10+ idle minutes. That noise cut a 285 s interval to 214 s.
 */
export declare const LEARNING_RULE = 2;
/** A request reused its prefix when most of its input came from the cache. */
export declare const cacheHit: (cacheRead: number, input: number) => boolean;
export declare const clampInterval: (seconds: number) => number;
export declare class CachePolicy {
    #private;
    readonly store: SqliteFusionStore;
    constructor(store: SqliteFusionStore);
    setting(provider: string, model: string): ModelCacheSetting | undefined;
    /** Save or clear (null) the user's choice; invalid values are refused, not coerced. */
    save(provider: string, model: string, setting: ModelCacheSetting | null): void;
    stats(provider: string, model: string): ModelCacheStats | undefined;
    /**
     * Record a request that followed a wait (or any keepalive ping). Pings that keep missing at the current
     * interval shorten it by a quarter: a too-long interval wastes every ping, a too-short one only costs extra
     * cheap reads, so the rule only ever moves toward safety. Lengthening is left to the user (see suggestion).
     */
    observe(provider: string, model: string, sample: Omit<CacheSample, 'at'>, currentIntervalSeconds: number): void;
    /**
     * User setting > pair profile (older explicit choice) > role default (Worker off, and the Lead of an
     * enforced-v3 pair off) > our own route's billing default > model family default > generic.
     */
    resolve(provider: string, model: string, role: Role, pairChoice?: boolean | 'auto', workflowPolicy?: WorkflowPolicy): EffectiveCachePolicy;
    /** Suggest a longer interval only on repeated evidence: real waits that still hit well beyond the interval. */
    suggestion(provider: string, model: string, intervalSeconds: number): number | undefined;
    /** Every route the plugin has evidence or a setting for, plus the given routes (the configured pair). */
    routes(extra?: readonly {
        provider: string;
        model: string;
    }[]): {
        provider: string;
        model: string;
    }[];
}
type Route = {
    provider: string;
    model: string;
};
/** A saved combo's routes, plus its optional per-role keepalive choice and its workflow policy. */
export interface CachePairRoutes {
    readonly lead: Route;
    readonly worker: Route;
    readonly cacheKeepalive?: {
        lead?: boolean | 'auto';
        worker?: boolean | 'auto';
    };
    readonly workflowPolicy?: WorkflowPolicy;
}
/**
 * One row of the settings page: what applies, why, what the defaults say, and
 * what was observed. Every saved combo contributes its routes, so a second
 * combo's models are listed and labelled even before a session uses them.
 */
export declare function cacheView(policy: CachePolicy, pair?: CachePairRoutes | readonly CachePairRoutes[], pairChoice?: {
    lead?: boolean | 'auto';
    worker?: boolean | 'auto';
}): {
    provider: string;
    model: string;
    role: Role | undefined;
    shared: boolean;
    mode: CacheMode;
    intervalSeconds: number;
    modeSource: "user" | "role" | "route" | "pair" | "family" | "generic";
    intervalSource: "user" | "route" | "family" | "generic" | "learned";
    resetMode: CacheMode;
    setting: ModelCacheSetting;
    defaults: {
        route?: {
            label: string;
            reason: {
                zh: string;
                en: string;
            };
        } | undefined;
        family?: {
            label: string;
            lifetime: {
                zh: string;
                en: string;
            };
            discount: string;
            docs: string;
        } | undefined;
        mode: CacheMode;
        intervalSeconds: number;
        source: "route" | "family" | "generic";
    };
    totals: {
        /** Real requests after a wait of at least WAIT_SECONDS, and how many still found their prefix cached. */
        waits: number;
        waitHits: number;
        /** Keepalive pings and the tokens they read (mostly at the cache price). */
        pings: number;
        pingHits: number;
        pingTokens: number;
        /** Output tokens of pings; absent on stats recorded before 0.2.3. A route that ignores the output cap shows here. */
        pingOutputTokens?: number;
        /** Prefix tokens served from cache after a wait, and tokens resent uncached after a wait. */
        keptWarmTokens: number;
        resentTokens: number;
    } | null;
    learnedIntervalSeconds: number | null;
    suggestion: number | null;
    recent: {
        gapSeconds: number;
        ping: boolean;
        hit: boolean;
    }[];
}[];
export {};
