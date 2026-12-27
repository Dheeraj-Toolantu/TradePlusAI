import { doc, getDoc, setDoc } from "firebase/firestore";
import { db } from "./firebase";
import { getScalper } from "./scalper-instance";
import { entryOpen, entryWindowLabel, istClock } from "./underlyings";
import type { PositionView, ScalperSettings, TrailRule } from "../../../services/paper-trading/src/smart-scalper";

/**
 * Server-side auto-execution of the selected strategy onto the paper Smart Scalper: the VWAP-EMA-ADX
 * scalper (VWAP_EMA_SCALP, NIFTY / BANKNIFTY / SENSEX) or NIFTY Sniper AI (NIFTY_SNIPER, NIFTY only).
 *
 * When it is switched on for an index, the Node server re-runs the strategy and every V5 gate a few
 * seconds after each 1-minute close (POST /api/algo-trading PLACE_ON_SCALPER, the same path as the
 * "Place on Scalper" button) and places a CONFIRMED setup, with or without a browser open.
 *
 * One trade at a time: while a VWAP-EMA trade is open on any index the trader does not even run the
 * strategy, and SmartScalper.place() refuses a new entry anyway. The next entry is allowed once that
 * trade has exited (target, SL or trailing SL, or a time / momentum / 15:30 / manual exit).
 *
 * Everything the placement path already enforces still applies: the kill switch, SAFE_MODE, daily
 * risk, broker health, the trade cap, the loss cool-down, each underlying's session (09:15-15:30 IST index options, 09:20-22:45 IST MCX). Paper only.
 *
 * PARALLEL STRATEGIES: a second strategy (`parallelStrategy`, with its own indices) can run alongside the
 * primary one. Each tick runs both; each keeps its own one-trade-at-a-time rule, and the partner's open
 * trade does not block it (the Smart Scalper is told to ignore the partner's trail rule). Off by default:
 * then exactly one strategy trades and any open engine trade blocks the next entry, as before.
 */

export type AutoStrategy = "PDL_BF" | "VWAP_EMA_SCALP" | "NIFTY_SNIPER" | "SWEEP_REV" | "HEDGE_15M";
export const AUTO_STRATEGY_NAMES: Record<AutoStrategy, string> = { PDL_BF: "PDL-BF", VWAP_EMA_SCALP: "VWAP-EMA", NIFTY_SNIPER: "NIFTY Sniper AI", SWEEP_REV: "NIFTY Sweep Reversal", HEDGE_15M: "15-Min Hedge" };
/** The Smart Scalper trail rule each strategy's trades carry. */
export const RULE_OF: Record<AutoStrategy, TrailRule> = { PDL_BF: "PDL_BF", VWAP_EMA_SCALP: "VWAP_EMA", NIFTY_SNIPER: "SNIPER", SWEEP_REV: "SWEEP_REV", HEDGE_15M: "HEDGE_15M" };
/** Strategies whose server runner manages several / its own open trades: it runs every tick even with a trade open. */
const SELF_MANAGED = new Set<AutoStrategy>(["PDL_BF", "SWEEP_REV", "HEDGE_15M"]);
/** PDL-BF (Previous Day Low Breakdown Failure) is the default strategy of the auto-trader. */
export const DEFAULT_AUTO_STRATEGY: AutoStrategy = "PDL_BF";
/** Bumped when the default strategy changes: a saved config from before is moved onto the new default once. */
const DEFAULTS_VERSION = 2;
export type AutoTraderConfig = {
  enabled: boolean; strategy: AutoStrategy; indices: string[]; riskReward: "1:1" | "1:2"; settings: Partial<ScalperSettings>; updatedAt: string | null; defaultsVersion?: number;
  /** A second strategy run in parallel with the primary one (null = off), and the indices it trades. */
  parallelStrategy?: AutoStrategy | null; parallelIndices?: string[];
};
export type AutoTraderEvent = { at: string; index: string; status: "PLACED" | "WAITING" | "BLOCKED" | "IN_TRADE" | "CLOSED" | "ERROR"; text: string; strategy?: AutoStrategy };
export type AutoTraderDeps = {
  /** Run the strategy and place a confirmed setup; mirrors POST /api/algo-trading PLACE_ON_SCALPER. */
  place(input: { underlying: string; riskReward: string; settings: Partial<ScalperSettings>; strategy: AutoStrategy }): Promise<{ status: number; body: Record<string, unknown> }>;
  /** The open engine trade; with `rule`, only that strategy's own trade (parallel mode). */
  openTrade(rule?: TrailRule): Promise<PositionView | null>;
  now(): number;
  load(): Promise<Partial<AutoTraderConfig> | null>;
  save(config: AutoTraderConfig): Promise<void>;
};

type State = {
  config: AutoTraderConfig; loaded: boolean; loading?: Promise<void> | null; hedgeBusy?: string[]; timer: ReturnType<typeof setTimeout> | null; hedgeTimer?: ReturnType<typeof setTimeout> | null; busy: boolean; origin: string; deps: AutoTraderDeps | null;
  lastRunAt: string | null; nextRunAt: string | null; lastPlacedAt: string | null; openTrade: PositionView | null; events: AutoTraderEvent[]; lastByIndex: Record<string, AutoTraderEvent>;
  /** Parallel mode: each strategy's own open trade and latest event per index. */
  openByStrategy: Partial<Record<AutoStrategy, PositionView | null>>; lastByStrategy: Partial<Record<AutoStrategy, Record<string, AutoTraderEvent>>>;
};

// Index options and MCX commodity options; each is traded inside its own session (lib/underlyings).
const INDICES = new Set(["NIFTY", "BANKNIFTY", "SENSEX", "CRUDEOIL", "GOLD"]);
export const STRATEGY_INDICES: Record<AutoStrategy, Set<string>> = { PDL_BF: new Set(["NIFTY", "BANKNIFTY", "SENSEX"]), VWAP_EMA_SCALP: INDICES, NIFTY_SNIPER: new Set(["NIFTY"]), SWEEP_REV: new Set(["NIFTY"]), HEDGE_15M: new Set(["NIFTY", "BANKNIFTY", "SENSEX"]) };
const KNOWN = new Set<AutoStrategy>(["PDL_BF", "VWAP_EMA_SCALP", "NIFTY_SNIPER", "SWEEP_REV", "HEDGE_15M"]);
const strategyOf = (value: unknown): AutoStrategy => (KNOWN.has(value as AutoStrategy) ? value as AutoStrategy : DEFAULT_AUTO_STRATEGY);
/** Strategies that trade a fixed index set with one switch (their own settings choose the indices). */
const ALL_INDICES_SWITCH = new Set<AutoStrategy>(["PDL_BF", "SWEEP_REV", "HEDGE_15M"]);
const CONFIG_DOC = ["settings", "vwapAutoTrader"] as const;
/** Seconds after each minute's close: the 1-minute candle has to be complete in the feed. */
const AFTER_CLOSE_MS = 6_000;
const EMPTY: AutoTraderConfig = { enabled: false, strategy: DEFAULT_AUTO_STRATEGY, indices: [], riskReward: "1:2", settings: {}, updatedAt: null, defaultsVersion: DEFAULTS_VERSION, parallelStrategy: null, parallelIndices: [] };

const holder = globalThis as typeof globalThis & { __tradepulseVwapAutoTrader?: State };
const state = (holder.__tradepulseVwapAutoTrader ??= {
  config: { ...EMPTY }, loaded: false, timer: null, busy: false, origin: "", deps: null,
  lastRunAt: null, nextRunAt: null, lastPlacedAt: null, openTrade: null, events: [], lastByIndex: {}, openByStrategy: {}, lastByStrategy: {},
});
state.openByStrategy ??= {};
state.lastByStrategy ??= {};

function defaultDeps(): AutoTraderDeps {
  return {
    place: async (input) => {
      // contracts are omitted: the route reads the live chain itself.
      const response = await fetch(`${state.origin}/api/algo-trading`, {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(55_000),
        body: JSON.stringify({ action: "PLACE_ON_SCALPER", underlying: input.underlying, riskReward: input.riskReward, settings: input.settings, strategy: input.strategy, origin: "AUTO_TRADER" }),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
    },
    openTrade: (rule) => getScalper().currentEngineTrade(rule ? (position) => position.trail?.rule === rule : undefined),
    now: () => Date.now(),
    load: async () => { const snapshot = await getDoc(doc(db, ...CONFIG_DOC)); return snapshot.exists() ? snapshot.data() as Partial<AutoTraderConfig> : null; },
    save: async (config) => { await setDoc(doc(db, ...CONFIG_DOC), config); },
  };
}
const deps = () => (state.deps ??= defaultDeps());

function record(event: Omit<AutoTraderEvent, "at">) {
  const full = { ...event, at: new Date(deps().now()).toISOString() };
  if (event.strategy) (state.lastByStrategy[event.strategy] ??= {})[event.index] = full;
  // lastByIndex is the primary strategy's view (the page's status line); the parallel one has lastByStrategy.
  if (!event.strategy || event.strategy === state.config.strategy) state.lastByIndex[event.index] = full;
  // Repeated "waiting" lines for the same reason are not news: keep the log to changes.
  const last = state.events[0];
  if (!(last && last.index === full.index && last.status === full.status && last.text === full.text)) state.events = [full, ...state.events].slice(0, 30);
}

const sanitize = (raw: Partial<AutoTraderConfig> | null | undefined): AutoTraderConfig => {
  // A config saved before PDL-BF became the default is moved onto it once; later choices are kept.
  const strategy = raw && raw.defaultsVersion !== DEFAULTS_VERSION ? DEFAULT_AUTO_STRATEGY : strategyOf(raw?.strategy);
  const allowed = STRATEGY_INDICES[strategy];
  const indices = [...new Set((Array.isArray(raw?.indices) ? raw!.indices : []).map((item) => String(item).toUpperCase()).filter((item) => allowed.has(item)))];
  // The parallel strategy must differ from the primary one.
  const parallel = raw?.parallelStrategy && KNOWN.has(raw.parallelStrategy) && raw.parallelStrategy !== strategy ? raw.parallelStrategy : null;
  const parallelIndices = parallel ? [...new Set((Array.isArray(raw?.parallelIndices) ? raw!.parallelIndices : []).map((item) => String(item).toUpperCase()).filter((item) => STRATEGY_INDICES[parallel].has(item)))] : [];
  return { enabled: Boolean(raw?.enabled) && indices.length > 0, strategy, indices, riskReward: raw?.riskReward === "1:1" ? "1:1" : "1:2", settings: raw?.settings && typeof raw.settings === "object" ? raw.settings : {}, updatedAt: raw?.updatedAt ?? null, defaultsVersion: DEFAULTS_VERSION, parallelStrategy: parallel, parallelIndices };
};

const parallelOn = (config: AutoTraderConfig) => Boolean(config.parallelStrategy && (config.parallelIndices ?? []).length);

/**
 * The partner strategy's trail rule(s) a placement must not be blocked by (parallel mode), else []. Used by
 * every placement path (PDL-BF, Sweep Reversal, VWAP-EMA, NIFTY Sniper).
 */
export function parallelIgnoreRules(strategy: AutoStrategy | string): TrailRule[] {
  const config = state.config;
  if (!config.parallelStrategy) return [];
  if (strategy === config.strategy) return [RULE_OF[config.parallelStrategy]];
  if (strategy === config.parallelStrategy) return [RULE_OF[config.strategy]];
  return [];
}

const LOAD_TIMEOUT_MS = 8_000;
async function ensureLoaded() {
  if (state.loaded) return;
  // One read at a time. A failed read is retried on the next pass: it must not leave the trader off all day.
  await (state.loading ??= (async () => {
    try {
      // A read that hangs (Firestore unreachable) would otherwise hold up every pass after it.
      const saved = await Promise.race([deps().load(), new Promise<never>((_, reject) => { setTimeout(() => reject(new Error("timed out")), LOAD_TIMEOUT_MS).unref?.(); })]);
      if (!state.loaded) state.config = sanitize(saved);
      state.loaded = true;
    } catch (error) { console.warn("Auto-trader settings could not be read; retrying:", error instanceof Error ? error.message : error); }
    finally { state.loading = null; }
  })());
}
/** The user's choice stands from here on, also when the earlier read had failed. */
async function persistConfig() { state.loaded = true; await deps().save(state.config).catch(() => undefined); }

/** One pass: skip outside hours or while a trade is open; else try each watched index until one places. Public for tests. */
export async function vwapAutoTraderTick() {
  if (state.busy) return { skipped: "busy" as const };
  state.busy = true;
  try {
    await ensureLoaded();
    const { config } = state;
    state.lastRunAt = new Date(deps().now()).toISOString();
    const parallel = parallelOn(config);
    const runs: Array<{ strategy: AutoStrategy; indices: string[] }> = [];
    if (config.enabled && config.indices.length) runs.push({ strategy: config.strategy, indices: config.indices });
    if (parallel) runs.push({ strategy: config.parallelStrategy!, indices: config.parallelIndices! });
    if (!runs.length) return { skipped: "off" as const };
    // The 15-Min Hedge has a five-minute entry window: it never waits for the other strategy's scan.
    if (runs[1]?.strategy === "HEDGE_15M") runs.reverse();
    const results = [];
    for (const run of runs) results.push(await runStrategy(run.strategy, run.indices, parallel));
    // One strategy: its own result, as before. Two: placed if either placed.
    if (results.length === 1) return results[0];
    const placed = results.map((result) => ("placed" in result ? result.placed : null)).find(Boolean) ?? null;
    return { placed, results };
  } finally {
    state.busy = false;
  }
}

async function runStrategy(strategy: AutoStrategy, indices: string[], parallel: boolean) {
  const { config } = state;
  // Each underlying has its own entry window (index options 09:15-15:30, MCX 09:20-22:45).
  const now = deps().now();
  const tradable = indices.filter((index) => entryOpen(index, now));
  for (const index of indices.filter((item) => !tradable.includes(item))) record({ index, strategy, status: "BLOCKED", text: `Market closed for new entries (${entryWindowLabel(index)} on trading days)` });
  if (!tradable.length) return { skipped: "hours" as const };
  // Parallel mode: only this strategy's own trade counts; otherwise any engine trade (one at a time).
  const before = parallel ? state.openByStrategy[strategy] ?? null : state.openTrade;
  const open = await deps().openTrade(parallel ? RULE_OF[strategy] : undefined);
  if (parallel) state.openByStrategy[strategy] = open;
  if (!parallel || strategy === config.strategy) state.openTrade = open;
  const name = AUTO_STRATEGY_NAMES[strategy];
  if (before && !open) record({ index: before.underlying, strategy, status: "CLOSED", text: `${before.label} exited: the next ${name} entry is allowed` });
  if (open && !SELF_MANAGED.has(strategy)) {
    record({ index: open.underlying, strategy, status: "IN_TRADE", text: `${parallel ? `${name}: ` : ""}BUY ${open.label} open (SL ₹${open.stop ?? "--"} · T ₹${open.target ?? "--"}): no new trade until it exits at its target, SL or trailing SL` });
    return { skipped: "in-trade" as const };
  }
  let placedIndex: string | null = null;
  for (const index of tradable) {
    const result = await deps().place({ underlying: index, riskReward: config.riskReward, settings: config.settings, strategy }).catch((error: unknown) => ({ status: 0, body: { error: error instanceof Error ? error.message : "request failed" } as Record<string, unknown> }));
    const body = result.body;
    if (result.status === 200 && body.placed) {
      state.lastPlacedAt = new Date(deps().now()).toISOString();
      const position = (body.position as PositionView | undefined) ?? null;
      if (parallel) state.openByStrategy[strategy] = position;
      if (!parallel || strategy === config.strategy) state.openTrade = position;
      record({ index, strategy, status: "PLACED", text: `${parallel ? `${name}: ` : ""}${String(body.summary ?? "Placed on the Smart Scalper")}` });
      // PDL-BF runs one strike per index side by side (or only the first-confirmed index; its runner
      // decides): the other indices are still scanned this minute.
      if (SELF_MANAGED.has(strategy)) { placedIndex ??= index; continue; }
      return { placed: index };
    }
    const reasons = Array.isArray(body.reasons) ? (body.reasons as unknown[]).slice(0, 4).join(", ") : "";
    const error = String(body.error ?? `HTTP ${result.status}`);
    if (body.waiting) { record({ index, strategy, status: "WAITING", text: String(body.summary ?? `${name}: waiting for a confirmed setup`) }); continue; }
    if (body.blockedByOpenTrade) { record({ index, strategy, status: "IN_TRADE", text: open ? `BUY ${open.label} open (SL ₹${open.stop ?? "--"} · T ₹${open.target ?? "--"}): ${error}` : error }); return { placed: null }; }
    if (result.status === 0) record({ index, strategy, status: "ERROR", text: error });
    else if (error.startsWith("V5 no-trade gate")) record({ index, strategy, status: "WAITING", text: `${name}: waiting for a confirmed setup${body.strategyReason && strategy === "NIFTY_SNIPER" ? ` (${String(body.strategyReason).slice(0, 160)})` : reasons ? `: ${reasons}` : ""}` });
    else record({ index, strategy, status: "BLOCKED", text: `${error}${reasons ? ` (${reasons})` : ""}` });
  }
  return { placed: placedIndex };
}

/**
 * The 15-Min Hedge has five minutes to enter, and a minute's pass can be late or miss a feed that is still
 * waking up. From 09:15 to 09:20 IST it is therefore also tried every 15 seconds, independently of the other
 * strategy's scan. The runner keeps it to one hedge per index per day and checks its own entry window.
 * `ready`: the indices whose opening prices have just arrived on the WebSocket (hedge-15m/live.ts); they are tried
 * at once. Each index runs on its own, so a slow one never holds up another.
 */
export async function hedgeWindowTick(ready?: string[]) {
  const active = await hedgeIndices();
  const minutes = istClock(deps().now()).minutes;
  if (!ready && (minutes < HEDGE_WINDOW.start || minutes >= HEDGE_WINDOW.end)) return;
  await Promise.all(active.filter((index) => !ready || ready.includes(index)).map(async (index) => {
    const busy = (state.hedgeBusy ??= []);
    if (busy.includes(index)) return;
    busy.push(index);
    try { await runStrategy("HEDGE_15M", [index], parallelOn(state.config)); } finally { state.hedgeBusy = (state.hedgeBusy ?? []).filter((item) => item !== index); }
  }));
}
/** The indices the 15-Min Hedge is switched on for (none = off). */
export async function hedgeIndices(): Promise<string[]> {
  await ensureLoaded();
  const { config } = state;
  return config.enabled && config.strategy === "HEDGE_15M" ? config.indices : parallelOn(config) && config.parallelStrategy === "HEDGE_15M" ? config.parallelIndices! : [];
}
/** Before the window: one order request that the runner turns down, so the route is loaded when it counts. */
export async function warmHedgeRoute() {
  const { config } = state;
  await deps().place({ underlying: "NIFTY", riskReward: config.riskReward, settings: config.settings, strategy: "HEDGE_15M" }).catch(() => undefined);
}
const HEDGE_WINDOW = { start: 9 * 60 + 15, end: 9 * 60 + 20 };
const HEDGE_RETRY_MS = 15_000;
function scheduleHedge() {
  if (state.hedgeTimer) clearTimeout(state.hedgeTimer);
  // :02, :17, :32 and :47 of every minute, clear of the minute pass at :06.
  const phase = (deps().now() - 2_000) % HEDGE_RETRY_MS;
  state.hedgeTimer = setTimeout(() => { void hedgeWindowTick().catch(() => undefined).finally(scheduleHedge); }, HEDGE_RETRY_MS - phase);
  state.hedgeTimer.unref?.();
}

function schedule() {
  if (state.timer) clearTimeout(state.timer);
  const now = deps().now();
  const next = Math.ceil((now - AFTER_CLOSE_MS) / 60_000) * 60_000 + AFTER_CLOSE_MS;
  const at = next > now ? next : next + 60_000;
  state.nextRunAt = new Date(at).toISOString();
  state.timer = setTimeout(() => { void vwapAutoTraderTick().finally(schedule); }, at - now);
  state.timer.unref?.();
}

/** Start once per server process (idempotent): loads the saved switch and runs after every 1m close. */
export function ensureVwapAutoTrader(origin?: string, injected?: AutoTraderDeps) {
  if (origin) state.origin = origin;
  if (!state.origin) state.origin = process.env.SCALPER_MONITOR_ORIGIN ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`;
  if (injected) state.deps = injected;
  if (state.timer || (process.env.VITEST && !injected)) return;
  void ensureLoaded();
  schedule();
  scheduleHedge();
}

/** Switch auto-execution on or off for one index (the others keep their state), and save it. */
export async function setVwapAutoTrader(input: { index: string; enabled: boolean; riskReward?: string; settings?: Partial<ScalperSettings>; strategy?: AutoStrategy }) {
  await ensureLoaded();
  const index = input.index.toUpperCase();
  // The parallel strategy's own switch: on / off for its indices, the primary is untouched.
  if (input.strategy && state.config.parallelStrategy && strategyOf(input.strategy) === state.config.parallelStrategy && state.config.parallelStrategy !== state.config.strategy) {
    const parallel = state.config.parallelStrategy;
    if (input.enabled && !STRATEGY_INDICES[parallel].has(index)) throw new Error(`${AUTO_STRATEGY_NAMES[parallel]} trades ${[...STRATEGY_INDICES[parallel]].join(", ")} only.`);
    const current = state.config.parallelIndices ?? [];
    const parallelIndices = ALL_INDICES_SWITCH.has(parallel) ? (input.enabled ? [...STRATEGY_INDICES[parallel]] : []) : input.enabled ? [...new Set([...current, index])] : current.filter((item) => item !== index);
    state.config = sanitize({ ...state.config, parallelIndices, settings: input.settings ?? state.config.settings, updatedAt: new Date(deps().now()).toISOString() });
    record({ index, strategy: parallel, status: input.enabled ? "WAITING" : "BLOCKED", text: input.enabled ? `Parallel auto-execution on: ${AUTO_STRATEGY_NAMES[parallel]} runs alongside ${AUTO_STRATEGY_NAMES[state.config.strategy]}` : `Parallel ${AUTO_STRATEGY_NAMES[parallel]} auto-execution off for ${index}` });
    await persistConfig();
    return vwapAutoTraderStatus();
  }
  // One strategy drives the auto-trader at a time; switching it applies to every watched index.
  const strategy = input.strategy ? strategyOf(input.strategy) : state.config.strategy;
  if (!INDICES.has(index)) throw new Error("Auto-execution trades NIFTY, BANKNIFTY, SENSEX, CRUDEOIL and GOLD options.");
  if (input.enabled && !STRATEGY_INDICES[strategy].has(index)) throw new Error(`${AUTO_STRATEGY_NAMES[strategy]} trades ${[...STRATEGY_INDICES[strategy]].join(", ")} only.`);
  const switched = strategy !== state.config.strategy;
  const current = state.config.indices.filter((item) => STRATEGY_INDICES[strategy].has(item));
  // PDL-BF: one switch for NIFTY, BANKNIFTY and SENSEX together (its own settings choose the indices
  // and whether only the first-confirmed one trades).
  const indices = ALL_INDICES_SWITCH.has(strategy) ? (input.enabled ? [...STRATEGY_INDICES[strategy]] : []) : input.enabled ? [...new Set([...current, index])] : current.filter((item) => item !== index);
  state.config = sanitize({ ...state.config, strategy, indices, enabled: indices.length > 0, riskReward: (input.riskReward ?? state.config.riskReward) as AutoTraderConfig["riskReward"], settings: input.settings ?? state.config.settings, updatedAt: new Date(deps().now()).toISOString() });
  const name = AUTO_STRATEGY_NAMES[strategy];
  record({ index, status: input.enabled ? "WAITING" : "BLOCKED", text: input.enabled ? `Auto-execution on: a confirmed ${name} setup on ${index} is placed on the Smart Scalper${switched ? ` (strategy switched to ${name})` : ""}` : `Auto-execution off for ${index}` });
  await persistConfig();
  return vwapAutoTraderStatus();
}

/**
 * Choose the strategy that runs IN PARALLEL with the primary one (null = parallel off), and switch it on or
 * off. PDL-BF and Sweep Reversal trade their own index set with one switch; VWAP-EMA / Sniper take `index`.
 */
export async function setParallelStrategy(input: { strategy: AutoStrategy | string | null; enabled?: boolean; index?: string }) {
  await ensureLoaded();
  if (!input.strategy) {
    const was = state.config.parallelStrategy;
    state.config = sanitize({ ...state.config, parallelStrategy: null, parallelIndices: [], updatedAt: new Date(deps().now()).toISOString() });
    if (was) record({ index: "ALL", strategy: was, status: "BLOCKED", text: `Parallel strategy off (${AUTO_STRATEGY_NAMES[was]})` });
    await persistConfig();
    return vwapAutoTraderStatus();
  }
  const strategy = String(input.strategy).toUpperCase() as AutoStrategy;
  if (!KNOWN.has(strategy)) throw new Error("Unknown strategy for parallel execution.");
  if (strategy === state.config.strategy) throw new Error(`${AUTO_STRATEGY_NAMES[strategy]} is already the primary strategy: choose a different one to run in parallel.`);
  const allowed = STRATEGY_INDICES[strategy];
  const index = String(input.index ?? "").toUpperCase();
  if (input.enabled && !ALL_INDICES_SWITCH.has(strategy) && !allowed.has(index)) throw new Error(`${AUTO_STRATEGY_NAMES[strategy]} trades ${[...allowed].join(", ")} only.`);
  const keep = state.config.parallelStrategy === strategy ? state.config.parallelIndices ?? [] : [];
  const parallelIndices = input.enabled === undefined ? keep : !input.enabled ? [] : ALL_INDICES_SWITCH.has(strategy) ? [...allowed] : [...new Set([...keep, index])];
  state.config = sanitize({ ...state.config, parallelStrategy: strategy, parallelIndices, updatedAt: new Date(deps().now()).toISOString() });
  record({ index: index || "ALL", strategy, status: parallelIndices.length ? "WAITING" : "BLOCKED", text: parallelIndices.length ? `Parallel: ${AUTO_STRATEGY_NAMES[strategy]} runs alongside ${AUTO_STRATEGY_NAMES[state.config.strategy]} on ${parallelIndices.join(", ")}; each keeps its own one-trade-at-a-time rule` : `Parallel strategy set to ${AUTO_STRATEGY_NAMES[strategy]} (off until switched on)` });
  await persistConfig();
  return vwapAutoTraderStatus();
}

const tradeView = (trade: PositionView | null | undefined) => (trade ? { label: trade.label, underlying: trade.underlying, entry: trade.entry, stop: trade.stop, target: trade.target, stage: trade.trail?.stage ?? null } : null);
export function vwapAutoTraderStatus() {
  return {
    ...state.config, running: Boolean(state.timer), lastRunAt: state.lastRunAt, nextRunAt: state.nextRunAt, lastPlacedAt: state.lastPlacedAt,
    openTrade: tradeView(state.openTrade),
    lastByIndex: state.lastByIndex, events: state.events.slice(0, 15),
    parallelStrategy: state.config.parallelStrategy ?? null, parallelIndices: state.config.parallelIndices ?? [], parallelEnabled: parallelOn(state.config),
    parallelOpenTrade: state.config.parallelStrategy ? tradeView(state.openByStrategy[state.config.parallelStrategy]) : null,
    lastByStrategy: state.lastByStrategy,
  };
}

/** Tests only. */
export function resetVwapAutoTrader() {
  if (state.timer) clearTimeout(state.timer);
  if (state.hedgeTimer) clearTimeout(state.hedgeTimer);
  Object.assign(state, { config: { ...EMPTY }, loaded: false, loading: null, hedgeTimer: null, hedgeBusy: [], timer: null, busy: false, deps: null, lastRunAt: null, nextRunAt: null, lastPlacedAt: null, openTrade: null, events: [], lastByIndex: {}, openByStrategy: {}, lastByStrategy: {} });
}
