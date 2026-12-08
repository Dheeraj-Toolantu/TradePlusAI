import {
  evaluateAllLevels, evaluateContract, fourHourReferences, istDateOf, LEVEL_NAMES, istMinutesOf, istTimeLabel, minutesToHhmm, normaliseCandles, optionCharges, pdlBfConfig, previousDayLevels, referencesFor, scoreStrikes, selectStrikes, validateEntry,
  type EntryQuote, type PdlBfCandle, type PdlBfConfig, type PdlBfContractInfo, type PdlBfSetup, type PdlBfState, type PreviousDayLevels, type TradeStatus,
} from "../../../../services/strategy/src/pdl-bf/pdl-bf-engine";
import { journalEntryOnFill, journalExitUpdate, journalScaledExit, performanceStats, type PdlBfJournalEntry } from "../../../../services/strategy/src/pdl-bf/pdl-bf-journal";
import { onScalperExit, valueOption, type PositionView, type ScalperContract, type ScalperPlan } from "../../../../services/paper-trading/src/smart-scalper";
import { readSafeModeState } from "../../../../services/execution/src/safe-mode";
import { readLiveConfig } from "../live/config";
import { liveAutoArm, lostLiveAutoArm } from "../live/auto-arm";
import { liveService } from "../live/default-deps";
import type { AutoPlaceInput } from "../live/service";
import { getScalper } from "../scalper-instance";
import { ensureScalperMonitor } from "../scalper-monitor";
import * as store from "./journal-store";

/**
 * Live PDL-BF runner (paper): scans each index's option contracts, keeps every contract's setup
 * state, and places a confirmed breakdown failure on the paper Smart Scalper at the start of the
 * next 5-minute candle. Called by the server-side auto-trader after every 1-minute close (and by
 * the dashboard for a read-only scan). Two levels per contract: the previous day low (target 1:2) and
 * the previous 4-hour candle's low (target 1:1.5); a breakdown failure of either is placed on the
 * scalper with its own R:R. The scalper then manages the fixed stop / target, and
 * every trade is written to the PDL-BF journal with its premiums, times and P&L.
 *
 * Two trades per setup on ONE strike per index: trade 1 (1 lot) on the 5-minute confirmation, trade 2
 * (3 lots) on a 1-minute close back above the level, scaled out in points (T1 lot, T2 lot or breakeven,
 * the last lot trailed). The strike is the confirmed one with the best delta / gamma / theta score and
 * stays locked while the index has an open PDL-BF trade; indexMode FIRST_CONFIRMED trades only the index
 * that confirmed first until its trades exit, ALL trades every index.
 */

export type ChainRow = ScalperContract & { freezeQuantity?: number; gamma?: number };
export type ChainSnapshot = { spot: number; expiry: string; contracts: ChainRow[]; updatedAt: number };
export type PdlBfDeps = {
  chain(underlying: string): Promise<ChainSnapshot | null>;
  /** The contract's premium candles: 5-minute covering the previous session and today, or 1-minute for today (trade 2). */
  candles(symbol: string, timeframeMinutes?: number): Promise<PdlBfCandle[]>;
  now(): number;
  safety(): { blocked: string | null };
  availableFunds(): number;
  /**
   * Real money: the lots PDL-BF is armed for today (server live + auto switches on, armed with the PIN),
   * or null for paper. Only trade 1 (5-minute confirmation) goes live; trade 2 stays on paper.
   */
  liveArm?(): { lots: number } | null;
  /** Armed for PDL-BF earlier today but lost on a server restart (trades go to paper until re-armed), else null. */
  lostLiveArm?(): { lots: number; armedAt: string } | null;
  /** Sends a live trade-1 order to Groww through the live service (its own limits accept or refuse it). */
  placeLive?(input: AutoPlaceInput): Promise<LivePlaceResult>;
};
export type LivePlaceResult = { ok: boolean; error?: string; order?: { id: string; price: number; quantity: number; stopLoss?: number; target?: number; createdAt?: string } };
/** Live PDL-BF targets at least 1:2 net of charges (a previous-4H-low setup's 1:1.5 is raised to 1:2 live). */
export const LIVE_PDL_BF_MIN_REWARD_RISK = 2;

export type PdlBfAlert = { at: string; level: "INFO" | "WARN" | "HIGH"; type: string; underlying: string; symbol?: string; optionType?: string; strike?: number; expiry?: string; pdl?: number; price?: number | null; state?: PdlBfState | string; text: string };
export type ScannerRow = {
  underlying: string; symbol: string; optionType: "CE" | "PE"; strike: number; expiry: string; pdl: number | null; pdh: number | null; pdc: number | null;
  previousSessionDate: string | null; ltp: number | null; breakdownLow: number | null; state: PdlBfState | "EXCLUDED"; note: string; setupId: string | null; updatedAt: string;
  /** The previous-4H-candle low in force now (null before it is known / when off). */
  p4hl: number | null;
  /** Which level the row's state belongs to. */
  levelKind: "PDL" | "P4HL" | null;
};
export type ConfirmedSignal = {
  setupId: string; underlying: string; symbol: string; optionType: "CE" | "PE"; strike: number; expiry: string; pdl: number;
  /** PDL or P4HL, and the level that broke and recovered. */
  levelKind: "PDL" | "P4HL"; level: number;
  breakdownTime: string | null; breakdownPrice: number | null; lowestAfterBreakdown: number | null; breakdownDepthPct: number | null;
  confirmation: { time: string; open: number; high: number; low: number; close: number; volume: number } | null;
  entryReference: number | null; stopLoss: number | null; target: number | null; riskReward: number; validation: string; state: PdlBfState;
};
export type RunResult = { placed: boolean; waiting: boolean; blockedByOpenTrade?: boolean; error?: string; summary: string; position?: PositionView; reasons?: string[] };

type Placed = { symbol: string; tradeId: string; status: TradeStatus };
type State = {
  deps: PdlBfDeps | null; origin: string; config: PdlBfConfig; configLoaded: boolean; configHistory: Array<{ at: string; config: PdlBfConfig }>;
  date: string; levels: Map<string, PreviousDayLevels | { excluded: string }>;
  candles: Map<string, { bucket: number; candles: PdlBfCandle[] }>;
  setups: Map<string, PdlBfSetup[]>; setups1m: Map<string, PdlBfSetup[]>; info: Map<string, PdlBfContractInfo>;
  /** The latest strike choice per index (delta / gamma / theta scores). */
  strikeNotes: Map<string, string>;
  scanner: Map<string, ScannerRow[]>; signals: Map<string, ConfirmedSignal>; validation: Map<string, string>;
  placed: Map<string, Placed>; journalLoaded: boolean; journalCache: Map<string, PdlBfJournalEntry>;
  alerts: PdlBfAlert[]; lastStates: Map<string, string>; dataHealthy: Map<string, boolean>; lastScanAt: Map<string, number>;
  counters: { breakdowns: Set<string>; confirmed: Set<string> };
};

const holder = globalThis as typeof globalThis & { __tradepulsePdlBf?: State };
const fresh = (): State => ({
  deps: null, origin: "", config: pdlBfConfig(), configLoaded: false, configHistory: [], date: "", levels: new Map(), candles: new Map(), setups: new Map(), setups1m: new Map(), strikeNotes: new Map(), info: new Map(),
  scanner: new Map(), signals: new Map(), validation: new Map(), placed: new Map(), journalLoaded: false, journalCache: new Map(), alerts: [], lastStates: new Map(),
  dataHealthy: new Map(), lastScanAt: new Map(), counters: { breakdowns: new Set(), confirmed: new Set() },
});
const state = (holder.__tradepulsePdlBf ??= fresh());
const PDL_BF_INDICES = new Set(["NIFTY", "BANKNIFTY", "SENSEX"]);
const ACTIVE: PdlBfState[] = ["BREAKDOWN_DETECTED", "WAITING_FOR_RECOVERY", "CONFIRMED", "ENTRY_PENDING", "POSITION_OPEN"];
/** The scanner shows one row per contract: its most advanced setup across both levels. */
const PRIORITY: Partial<Record<PdlBfState, number>> = { POSITION_OPEN: 6, ENTRY_PENDING: 5, CONFIRMED: 4, WAITING_FOR_RECOVERY: 3, BREAKDOWN_DETECTED: 2 };
const headline = (setups: PdlBfSetup[]) => setups.reduce((best, setup) => ((PRIORITY[setup.state] ?? 0) > (PRIORITY[best.state] ?? 0) || ((PRIORITY[setup.state] ?? 0) === (PRIORITY[best.state] ?? 0) && (PRIORITY[setup.state] ?? 0) > 0 && (setup.events.at(-1)?.at ?? 0) > (best.events.at(-1)?.at ?? 0)) ? setup : best), setups[0]);
/** "PDL" / "4H low", with "(1m)" for trade 2's 1-minute setups. */
const levelName = (setup: PdlBfSetup) => `${LEVEL_NAMES[setup.reference.kind]}${/^[A-Z0-9]+1M:/.test(setup.setupId) ? " (1m)" : ""}`;
const round2 = (value: number) => Math.round(value * 100) / 100;
const norm = (value: string) => value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
const optionTypeOf = (row: ChainRow): "CE" | "PE" => (row.contract === "PUT" ? "PE" : "CE");

function defaultDeps(): PdlBfDeps {
  return {
    chain: async (underlying) => {
      const body = await fetch(`${state.origin}/api/option-chain?symbol=${encodeURIComponent(underlying)}&full=1`, { cache: "no-store", signal: AbortSignal.timeout(20_000) }).then((response) => (response.ok ? response.json() : null)).catch(() => null) as { spot?: number; expiry?: string; contracts?: ChainRow[]; updatedAt?: string } | null;
      if (!body || !Array.isArray(body.contracts) || !(Number(body.spot) > 0)) return null;
      return { spot: Number(body.spot), expiry: String(body.expiry ?? ""), contracts: body.contracts.map((row) => ({ ...row, expiry: row.expiry || String(body.expiry ?? "") })), updatedAt: Date.parse(String(body.updatedAt ?? "")) || Date.now() };
    },
    candles: async (symbol, timeframeMinutes = state.config.timeframeMinutes) => {
      const body = await fetch(`${state.origin}/api/market-data/option-history?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframeMinutes}m&days=${timeframeMinutes === 1 ? 1 : 7}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) }).then((response) => response.json()).catch(() => null) as { candles?: PdlBfCandle[] } | null;
      return Array.isArray(body?.candles) ? body!.candles : [];
    },
    now: () => Date.now(),
    safety: () => { const safety = readSafeModeState(); return { blocked: safety.killSwitch ? `KILL_SWITCH_ACTIVE: ${safety.killSwitchReason}` : safety.safeMode ? `SAFE_MODE_ACTIVE: ${safety.safeModeReason}` : null }; },
    availableFunds: () => Number(process.env.PAPER_CAPITAL ?? 100_000),
    liveArm: () => {
      const live = readLiveConfig();
      const arm = live.enabled && live.autoEnabled ? liveAutoArm(Date.now()) : null;
      return arm && arm.strategy === "PDL_BF" ? { lots: arm.lots } : null;
    },
    lostLiveArm: () => {
      const live = readLiveConfig();
      const lost = live.enabled && live.autoEnabled ? lostLiveAutoArm(Date.now()) : null;
      return lost && lost.strategy === "PDL_BF" ? { lots: lost.lots, armedAt: lost.armedAt } : null;
    },
    placeLive: async (input) => {
      const result = await liveService().autoPlace(input);
      return result.ok ? { ok: true, order: result.order } : { ok: false, error: String(result.error ?? "refused") };
    },
  };
}
const deps = () => (state.deps ??= defaultDeps());

function alert(input: Omit<PdlBfAlert, "at">) {
  const full: PdlBfAlert = { ...input, at: new Date(deps().now()).toISOString() };
  state.alerts = [full, ...state.alerts].slice(0, 200);
  if (input.level === "HIGH") console.warn(`[PDL-BF] ${input.text}`);
  return full;
}

async function ensureConfig() {
  if (state.configLoaded) return;
  state.configLoaded = true;
  try { const saved = await store.loadConfig(); if (saved) state.config = pdlBfConfig(migrateWindow(saved as Record<string, unknown>)); } catch { /* defaults */ }
}

/**
 * Configs saved with old defaults move to the new ones; values the user changed stay:
 * the window 09:20-14:45 → the full session, the 12-candle setup timeout → valid all day.
 */
export function migrateWindow(saved: Record<string, unknown>): Record<string, unknown> {
  const out = { ...saved };
  if (out.entryStartMinutes === 9 * 60 + 20 || out.entryStartMinutes === "09:20") delete out.entryStartMinutes;
  if (out.entryEndMinutes === 14 * 60 + 45 || out.entryEndMinutes === "14:45") delete out.entryEndMinutes;
  if (out.setupTimeoutCandles === 12) delete out.setupTimeoutCandles;
  // Two trades per setup across up to three indices: the old default cap (3) and index list move too.
  if (out.maxTradesPerDay === 3) delete out.maxTradesPerDay;
  if (Array.isArray(out.underlyings) && out.underlyings.length === 1 && out.underlyings[0] === "NIFTY") delete out.underlyings;
  return out;
}

/** Today's placed setups from the journal (a restart must not place the same setup twice). */
async function ensureJournal() {
  if (state.journalLoaded) return;
  state.journalLoaded = true;
  try {
    const today = istDateOf(deps().now());
    for (const entry of await store.listJournal(200)) {
      state.journalCache.set(entry.tradeId, entry);
      if (entry.tradingDate !== today) continue;
      const status: TradeStatus = entry.status === "OPEN" ? { state: "POSITION_OPEN" } : { state: entry.outcome === "TARGET_HIT" ? "TARGET_HIT" : entry.outcome === "STOPLOSS_HIT" ? "STOPLOSS_HIT" : "CLOSED", exitAt: entry.exitTime ? Date.parse(entry.exitTime) : null };
      state.placed.set(entry.setupId, { symbol: entry.symbol, tradeId: entry.tradeId, status });
    }
  } catch { /* the scalper's own setup ids still guard against a double placement */ }
}

function rollDay(now: number) {
  const today = istDateOf(now);
  if (state.date === today) return;
  state.date = today;
  state.levels.clear(); state.candles.clear(); state.setups.clear(); state.setups1m.clear(); state.strikeNotes.clear(); state.scanner.clear(); state.signals.clear(); state.validation.clear();
  state.lastStates.clear(); state.counters = { breakdowns: new Set(), confirmed: new Set() };
  for (const [setupId, placed] of state.placed) if (!setupId.includes(`:${today}:`)) state.placed.delete(setupId);
}

/** Today's candles are re-read only after a new candle has completed (or while the latest is missing). */
async function candlesFor(symbol: string, now: number, timeframeMinutes = state.config.timeframeMinutes) {
  const interval = timeframeMinutes * 60_000;
  const lastCompletedStart = Math.floor((now + 330 * 60_000) / interval) * interval - 330 * 60_000 - interval;
  const key = timeframeMinutes === state.config.timeframeMinutes ? symbol : `${symbol}@${timeframeMinutes}m`;
  const cached = state.candles.get(key);
  if (cached && cached.bucket >= lastCompletedStart) return cached.candles;
  const candles = normaliseCandles(await deps().candles(symbol, timeframeMinutes).catch(() => [] as PdlBfCandle[]));
  const hasLatest = candles.some((candle) => candle.time >= lastCompletedStart);
  if (candles.length) state.candles.set(key, { bucket: hasLatest ? lastCompletedStart : -Infinity, candles });
  return candles.length ? candles : cached?.candles ?? [];
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const index = next++; out[index] = await work(items[index]); } }));
  return out;
}

const tradesFor = (symbol: string) => Object.fromEntries([...state.placed.entries()].filter(([, placed]) => placed.symbol === symbol).map(([setupId, placed]) => [setupId, placed.status]));

function trackTransitions(underlying: string, setup: PdlBfSetup, ltp: number | null) {
  const key = setup.setupId;
  const before = state.lastStates.get(key);
  const c = setup.contract;
  const base = { underlying, symbol: c.symbol, optionType: c.optionType, strike: c.strike, expiry: c.expiry, pdl: setup.reference.level, price: ltp, state: setup.state };
  const name = levelName(setup);
  if (before === setup.state) return;
  state.lastStates.set(key, setup.state);
  if (setup.breakdownTime !== null && !state.counters.breakdowns.has(key)) {
    state.counters.breakdowns.add(key);
    alert({ ...base, level: "INFO", type: "BREAKDOWN", state: "BREAKDOWN_DETECTED", price: setup.breakdownPrice, text: `${name} breakdown: ${c.symbol} traded ₹${setup.breakdownPrice} below its ${name} ₹${setup.reference.level} at ${istTimeLabel(setup.breakdownTime)}. No entry; recovery monitoring started.` });
  }
  if (setup.confirmation && !state.counters.confirmed.has(key)) {
    state.counters.confirmed.add(key);
    alert({ ...base, level: "INFO", type: "CONFIRMED", state: "CONFIRMED", price: setup.confirmation.close, text: `Breakdown failure confirmed: ${c.symbol} ${istTimeLabel(setup.confirmation.time)} candle closed ₹${setup.confirmation.close} > ${name} ₹${setup.reference.level}. SL ₹${setup.stopLoss}; entry on the next candle, target 1:${setup.reference.riskReward}.` });
  }
  if (setup.state === "INVALIDATED" || setup.state === "EXPIRED") alert({ ...base, level: "WARN", type: setup.state, text: `${c.symbol} setup ${setup.state.toLowerCase()}: ${setup.invalidationReason ?? setup.events.at(-1)?.text ?? ""}` });
  if (setup.breakdownTime !== null) {
    void store.saveSignal({
      setupId: setup.setupId, tradingDate: setup.levels.tradingDate, underlying, symbol: c.symbol, optionType: c.optionType, strike: c.strike, expiry: c.expiry,
      previousDayLow: setup.levels.previousDayLow, levelKind: setup.reference.kind, referenceLevel: setup.reference.level, state: setup.state, breakdownTime: new Date(setup.breakdownTime).toISOString(), breakdownPrice: setup.breakdownPrice,
      lowestAfterBreakdown: setup.lowestAfterBreakdown, confirmationTime: setup.confirmation ? new Date(setup.confirmation.time).toISOString() : null,
      confirmation: setup.confirmation ? { open: setup.confirmation.open, high: setup.confirmation.high, low: setup.confirmation.low, close: setup.confirmation.close, volume: setup.confirmation.volume } : null,
      entryReferencePrice: null, stopLoss: setup.stopLoss, target: null, invalidationReason: setup.invalidationReason, updatedAt: new Date(deps().now()).toISOString(),
    }).catch(() => undefined);
  }
}

/**
 * One scan of an index (and, when `place` is set and an entry candle has begun, one placement).
 */
export async function runPdlBf(underlying: string, options: { place: boolean } = { place: true }): Promise<RunResult> {
  underlying = underlying.toUpperCase();
  if (!PDL_BF_INDICES.has(underlying)) return { placed: false, waiting: false, error: "PDL-BF trades NIFTY, BANKNIFTY and SENSEX options.", summary: "" };
  await ensureConfig();
  if (!state.config.underlyings.includes(underlying)) return { placed: false, waiting: true, summary: `PDL-BF: ${underlying} is not in the strategy's index list (${state.config.underlyings.join(", ")})` };
  await ensureJournal();
  const now = deps().now();
  rollDay(now);
  const config = state.config;
  state.lastScanAt.set(underlying, now);
  // A restart dropped today's live arming: PDL-BF trades go to paper until re-armed. Never silently.
  const lostArm = options.place && deps().placeLive && !deps().liveArm?.() ? deps().lostLiveArm?.() ?? null : null;
  if (lostArm && state.lastStates.get(`live-arm-lost:${state.date}`) !== "1") {
    state.lastStates.set(`live-arm-lost:${state.date}`, "1");
    alert({ level: "HIGH", type: "LIVE_ARM_LOST", underlying, text: `Live auto-trading was armed for PDL-BF (${lostArm.lots} lot(s)) at ${lostArm.armedAt}, but the server restarted since: PDL-BF trades are going to PAPER. Re-arm with your PIN under Live positions to trade live.` });
  }
  const chain = await deps().chain(underlying).catch(() => null);
  const healthy = Boolean(chain && now - chain.updatedAt <= config.maxQuoteAgeSeconds * 1000 && chain.contracts.length);
  const wasHealthy = state.dataHealthy.get(underlying);
  if (wasHealthy !== healthy) {
    state.dataHealthy.set(underlying, healthy);
    if (!healthy) alert({ level: "HIGH", type: "DATA_DISCONNECTED", underlying, text: `${underlying}: option chain unavailable or stale. New PDL-BF entries suspended until the feed is healthy.` });
    else if (wasHealthy === false) alert({ level: "INFO", type: "DATA_RECOVERED", underlying, text: `${underlying}: market data recovered. Scanning resumed.` });
  }
  if (!chain || !healthy) return { placed: false, waiting: false, error: `Market data unavailable for ${underlying}: new PDL-BF entries suspended.`, summary: "" };

  // FR-01: the universe (ATM ± N strikes, CE and PE) plus every contract with a live setup.
  const rows = chain.contracts.filter((row) => row.symbol && row.strike > 0 && (!row.expiry || row.expiry >= state.date));
  const universe = selectStrikes<{ row: ChainRow; strike: number; optionType: "CE" | "PE" }>(rows.map((row) => ({ row, strike: row.strike, optionType: optionTypeOf(row) })), chain.spot, config).map((item) => item.row);
  const active = [...state.setups.entries()].filter(([symbol, setups]) => !universe.some((row) => row.symbol === symbol) && setups.some((setup) => ACTIVE.includes(setup.state))).map(([symbol]) => rows.find((row) => row.symbol === symbol)).filter((row): row is ChainRow => Boolean(row));
  const scan = [...universe, ...active];
  const history = await mapLimit(scan, 4, async (row) => ({ row, candles: await candlesFor(row.symbol, now) }));
  // The previous session is the one the liquid contracts traded: the latest earlier date seen.
  const priorDates = history.flatMap(({ candles }) => [...new Set(candles.map((candle) => istDateOf(candle.time)))].filter((date) => date < state.date));
  const referenceDate = priorDates.sort().at(-1);
  const scanner: ScannerRow[] = [];
  const pending: Array<{ setup: PdlBfSetup; quote: EntryQuote; row: ChainRow; kind: "5M" | "1M" }> = [];
  const config1m: typeof config = { ...config, timeframeMinutes: 1 };
  for (const { row, candles } of history) {
    const optionType = optionTypeOf(row);
    const info: PdlBfContractInfo = { symbol: row.symbol, underlying, optionType, strike: row.strike, expiry: row.expiry, lotSize: row.lotSize, tickSize: row.tickSize || 0.05, freezeQuantity: row.freezeQuantity };
    state.info.set(row.symbol, info);
    let levels = state.levels.get(row.symbol);
    if (!levels || "excluded" in levels) {
      const result = previousDayLevels(candles, state.date, config, referenceDate);
      levels = result.ok ? result.levels : { excluded: result.reason };
      // A contract that lacked data is re-checked on the next scan; a good level is fixed for the session (FR-02).
      if (result.ok) {
        state.levels.set(row.symbol, levels);
        alert({ level: "INFO", type: "PDL_READY", underlying, symbol: row.symbol, optionType, strike: row.strike, expiry: row.expiry, pdl: result.levels.previousDayLow, price: row.premium, state: "SCANNING", text: `PDL calculated: ${row.symbol} PDL ₹${result.levels.previousDayLow} (${result.levels.previousSessionDate}); ready for monitoring.` });
      }
    }
    const base = { underlying, symbol: row.symbol, optionType, strike: row.strike, expiry: row.expiry, ltp: row.premium || null, updatedAt: new Date(now).toISOString() };
    if ("excluded" in levels) { scanner.push({ ...base, pdl: null, pdh: null, pdc: null, previousSessionDate: null, breakdownLow: null, state: "EXCLUDED", note: levels.excluded, setupId: null, p4hl: null, levelKind: null }); continue; }
    // Both levels: the previous day low and the previous 4H candle's low (each its own setup and R:R).
    const ltp = row.premium > 0 ? { price: row.premium, at: chain.updatedAt } : null;
    const trades = tradesFor(row.symbol);
    const setups = evaluateAllLevels({ contract: info, levels, candles, now, ltp, config, trades });
    state.setups.set(row.symbol, setups);
    // Trade 2: the same levels on 1-minute candles (a 1-minute close back above the level), fetched only
    // for contracts that have come near a level today (or already have a live 1-minute setup).
    let setups1m: PdlBfSetup[] = [];
    if (config.trade2Enabled) {
      const references = referencesFor(candles, levels, now, config);
      const todayLows = candles.filter((candle) => istDateOf(candle.time) === state.date).map((candle) => candle.low);
      const lowest = Math.min(...todayLows, row.premium > 0 ? row.premium : Infinity);
      const near = references.some((reference) => lowest <= reference.level * 1.03);
      const live = (state.setups1m.get(row.symbol) ?? []).some((item) => ACTIVE.includes(item.state));
      if (near || live) {
        const minute = await candlesFor(row.symbol, now, 1);
        if (minute.length) setups1m = references.flatMap((reference) => evaluateContract({ contract: info, levels, candles: minute, now, ltp, config: config1m, trades, reference, idSuffix: "1M" }));
      }
      state.setups1m.set(row.symbol, setups1m);
    }
    const setup = headline([...setups, ...setups1m]);
    const p4hl = fourHourReferences(candles, levels, now, config).at(-1)?.level ?? null;
    for (const item of [...setups, ...setups1m]) trackTransitions(underlying, item, row.premium || null);
    for (const item of [...setups, ...setups1m]) if (item.confirmation) state.signals.set(item.setupId, signalOf(underlying, item));
    const near = setup.state === "SCANNING" && row.premium > 0 && row.premium <= levels.previousDayLow * 1.02;
    if (near && state.lastStates.get(`${setup.setupId}:near`) !== "1") {
      state.lastStates.set(`${setup.setupId}:near`, "1");
      alert({ level: "INFO", type: "APPROACHING_PDL", underlying, symbol: row.symbol, optionType, strike: row.strike, expiry: row.expiry, pdl: levels.previousDayLow, price: row.premium, state: setup.state, text: `${row.symbol} ₹${row.premium} is within 2% of its PDL ₹${levels.previousDayLow}.` });
    }
    scanner.push({ ...base, pdl: levels.previousDayLow, pdh: levels.previousDayHigh, pdc: levels.previousDayClose, previousSessionDate: levels.previousSessionDate, breakdownLow: setup.lowestAfterBreakdown === null ? null : round2(setup.lowestAfterBreakdown), state: setup.state, note: setup.events.at(-1)?.text ?? (near ? "Approaching PDL" : ""), setupId: setup.setupId, p4hl, levelKind: setup.reference.kind });
    // Every setup in its entry candle, whichever level it came from, goes to the scalper.
    const quote = { ltp: row.premium, bid: row.bid, ask: row.ask, volume: row.volume, openInterest: row.openInterest, at: chain.updatedAt };
    for (const item of setups) if (item.state === "ENTRY_PENDING") pending.push({ setup: item, row, quote, kind: "5M" });
    for (const item of setups1m) if (item.state === "ENTRY_PENDING") pending.push({ setup: item, row, quote, kind: "1M" });
  }
  state.scanner.set(underlying, scanner.sort((a, b) => a.strike - b.strike || a.optionType.localeCompare(b.optionType)));

  const watching = scanner.filter((row) => row.state === "WAITING_FOR_RECOVERY" || row.state === "BREAKDOWN_DETECTED");
  // One contract can confirm on both levels at once: one candidate per contract and entry candle
  // (the previous-day-low setup comes first in evaluation order, so it is the one kept).
  const seen = new Set<string>();
  const candidates = pending.filter((item) => { const key = `${item.row.symbol}:${item.kind}:${item.setup.entryWindowStart}`; if (seen.has(key)) return false; seen.add(key); return true; });
  const waitText = `PDL-BF ${underlying}: ${scanner.filter((row) => row.state !== "EXCLUDED").length} contracts scanned, ${watching.length} in breakdown awaiting recovery${watching.length ? ` (${watching.slice(0, 3).map((row) => row.symbol).join(", ")})` : ""}`;
  if (!candidates.length) return { placed: false, waiting: true, summary: waitText };
  if (!options.place) return { placed: false, waiting: true, summary: `${waitText}; ${candidates.length} confirmed setup(s) in their entry candle (auto-execute is off)` };

  const blocked = deps().safety().blocked;
  if (blocked) {
    for (const item of candidates) noteValidation(underlying, item.setup, `Entry blocked: ${blocked}`);
    return { placed: false, waiting: false, error: blocked, summary: "" };
  }
  const scalper = getScalper();
  // Another strategy's engine trade blocks PDL-BF (and an open PDL-BF trade blocks the others).
  const other = await scalper.currentEngineTrade((position) => position.trail?.rule !== "PDL_BF");
  if (other) {
    for (const item of candidates) noteValidation(underlying, item.setup, `Skipped: a trade is already open (${other.label})`);
    return { placed: false, waiting: false, blockedByOpenTrade: true, error: `A trade is already open (BUY ${other.label}): PDL-BF waits until it exits.`, summary: "" };
  }
  const pdlOpen = (await scalper.snapshot()).positions.filter((position) => position.status === "OPEN" && position.trail?.rule === "PDL_BF");
  // FIRST_CONFIRMED: the index that confirmed first keeps the strategy until its trades have exited.
  const elsewhere = config.indexMode === "FIRST_CONFIRMED" ? pdlOpen.find((position) => position.underlying !== underlying) : undefined;
  if (elsewhere) {
    const text = `First-confirmed mode: PDL-BF is trading ${elsewhere.underlying} (${elsewhere.label}); ${underlying} waits until it exits`;
    for (const item of candidates) noteValidation(underlying, item.setup, `Skipped: ${text}`);
    return { placed: false, waiting: false, error: text, summary: "" };
  }
  // One strike per index: an open PDL-BF trade on this index locks its strike for the second trade.
  const locked = pdlOpen.find((position) => position.underlying === underlying)?.legs[0]?.symbol ?? null;
  let pool = locked ? candidates.filter((item) => norm(item.row.symbol) === norm(locked)) : candidates;
  const lockText = `One strike per index: ${underlying} is trading ${locked}; setups on other strikes are skipped`;
  for (const item of candidates) if (!pool.includes(item)) noteValidation(underlying, item.setup, `Skipped: ${lockText}`);
  if (!pool.length) return { placed: false, waiting: false, error: lockText, summary: "" };
  if (!locked) {
    // Several strikes confirmed: the one that can move best by delta, gamma and theta.
    const rows = [...new Map(pool.map((item) => [item.row.symbol, item.row])).values()];
    const scores = scoreStrikes(rows.map((row) => ({ symbol: row.symbol, optionType: optionTypeOf(row), strike: row.strike, premium: row.premium, delta: row.delta, gamma: row.gamma, theta: row.theta, iv: row.iv, expiry: row.expiry })), chain.spot, state.date, config);
    const best = scores.find((score) => score.eligible);
    state.strikeNotes.set(underlying, scores.map((score) => `${score.symbol}: ${score.note}`).join(" | "));
    if (!best) {
      const text = `No confirmed strike inside the delta band ${config.minDelta}-${config.maxDelta} (${scores.map((score) => `${score.symbol} Δ ${score.delta}`).join(", ")})`;
      for (const item of pool) noteValidation(underlying, item.setup, `Skipped: ${text}`);
      return { placed: false, waiting: false, error: text, summary: "" };
    }
    for (const item of pool) if (item.row.symbol !== best.symbol) noteValidation(underlying, item.setup, `Skipped: ${best.symbol} has the better strike score (${best.score} vs ${scores.find((score) => score.symbol === item.row.symbol)?.score ?? "--"})`);
    pool = pool.filter((item) => item.row.symbol === best.symbol);
  }
  // Per strike, at most one trade 1 and one trade 2 at a time (a contract confirming on both levels, or
  // a second level later, does not stack a third position): trade 2 is the one with the scale-out ladder.
  const openKinds = new Set(pdlOpen.map((position) => `${norm(position.legs[0]?.symbol ?? "")}:${position.ladder ? "1M" : "5M"}`));
  const busy = pool.filter((item) => openKinds.has(`${norm(item.row.symbol)}:${item.kind}`));
  for (const item of busy) noteValidation(underlying, item.setup, `Skipped: ${item.row.symbol} already has an open ${item.kind === "1M" ? "trade 2 (1m)" : "trade 1 (5m)"}`);
  pool = pool.filter((item) => !busy.includes(item));
  if (!pool.length) return { placed: false, waiting: false, blockedByOpenTrade: false, error: `PDL-BF ${underlying}: ${busy.map((item) => item.row.symbol).join(", ")} already in trade`, summary: "" };
  // Trade 2 (1-minute) first: it normally confirms before the 5-minute candle completes.
  pool.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "1M" ? -1 : 1));
  const stats = await scalper.ruleStats("PDL_BF");
  let tradesToday = stats.trades;
  const reasons: string[] = [];
  const placedViews: PositionView[] = [];
  const summaries: string[] = [];
  const scale = config.scaleOut[underlying as keyof typeof config.scaleOut];
  // Real money: when PDL-BF is armed live, trade 1 goes to Groww at exactly the armed lots.
  const liveArm = deps().placeLive ? deps().liveArm?.() ?? null : null;
  for (const candidate of pool) {
    const { row, setup, kind } = candidate;
    const oneMinute = kind === "1M";
    const liveLots = !oneMinute && liveArm ? liveArm.lots : null;
    const trade1Lots = liveLots ?? config.trade1Lots;
    const tradeName = oneMinute ? `trade 2 (1m, ${config.trade2Lots} lots)` : `trade 1 (5m, ${trade1Lots} lot${trade1Lots === 1 ? "" : "s"}${liveLots !== null ? ", LIVE" : ""})`;
    const decision = validateEntry(setup, candidate.quote, now, config, { tradesToday, realizedToday: stats.realized, availableFunds: deps().availableFunds() }, oneMinute ? { lots: config.trade2Lots, pointTarget: scale.t2Points } : { lots: trade1Lots });
    if (!decision.ok) {
      reasons.push(`${row.symbol} ${tradeName}: ${decision.reason}`);
      noteValidation(underlying, setup, `Entry validation failed: ${decision.reason} (${decision.checks.filter((check) => !check.passed).map((check) => check.label).join("; ")})`);
      continue;
    }
    noteValidation(underlying, setup, `Entry validation passed (${tradeName})`);
    const plan = decision.plan;
    const lot = row.lotSize;
    const exchange = underlying === "SENSEX" ? "BSE" : "NSE";
    const chargesPerLotAtStop = optionCharges(plan.entryReference, plan.stopLoss, lot, exchange);
    const rr = setup.reference.riskReward;
    const name = levelName(setup);
    const exits = oneMinute
      ? `1 lot at +${scale.t1Points} pts (stop → breakeven), 1 lot at +${scale.t2Points} pts or breakeven, the last lot trailed ${scale.trailPoints} pts (never below breakeven)`
      : `target 1:${rr}`;
    if (liveLots !== null) {
      const liveRr = Math.max(rr, LIVE_PDL_BF_MIN_REWARD_RISK);
      alert({ level: "HIGH", type: "ORDER_SUBMITTED", underlying, symbol: row.symbol, optionType: setup.contract.optionType, strike: row.strike, expiry: row.expiry, pdl: setup.reference.level, price: plan.entryReference, state: "ENTRY_PENDING", text: `LIVE entry sent to Groww (${tradeName}, ${name}): BUY ${liveLots} lot(s) ${row.symbol} near ₹${plan.entryReference} · SL ₹${plan.stopLoss} at Groww · target 1:${liveRr} after charges` });
      const result = await deps().placeLive!({
        symbol: row.symbol, lots: liveLots, stopLoss: plan.stopLoss, target: plan.target, strategy: "PDL_BF", setupId: setup.setupId,
        source: `AUTO PDL-BF ${underlying}`, netRewardRisk: liveRr,
      }).catch((error: unknown): LivePlaceResult => ({ ok: false, error: error instanceof Error ? error.message : "live order failed" }));
      if (!result.ok || !result.order) {
        const error = result.error ?? "refused";
        reasons.push(`${row.symbol} ${tradeName}: ${error}`);
        alert({ level: "WARN", type: "ORDER_REJECTED", underlying, symbol: row.symbol, optionType: setup.contract.optionType, strike: row.strike, expiry: row.expiry, pdl: setup.reference.level, price: plan.entryReference, state: "ENTRY_PENDING", text: `LIVE entry not placed (${tradeName}): ${error}. No position assumed.` });
        noteValidation(underlying, setup, `Live entry not placed: ${error}`);
        continue;
      }
      tradesToday += 1;
      const order = result.order;
      const stop = Number(order.stopLoss ?? plan.stopLoss);
      const target = Number(order.target ?? plan.target);
      const entry: PdlBfJournalEntry = {
        ...journalEntryOnFill(setup, {
          tradeId: order.id, entryTime: Date.parse(order.createdAt ?? "") || now, entryPrice: order.price, quantity: order.quantity, lots: Math.round(order.quantity / lot),
          stopLoss: stop, target, entryReference: plan.entryReference, mode: "LIVE",
          notes: `${tradeName}; ${name} setup; target 1:${liveRr} after charges; stop-loss order at Groww; exit is managed and recorded under Live positions; volume ${row.volume}; OI ${row.openInterest}`,
        }, now),
        tradeType: kind,
      };
      state.journalCache.set(entry.tradeId, entry);
      state.placed.set(setup.setupId, { symbol: row.symbol, tradeId: order.id, status: { state: "POSITION_OPEN" } });
      void store.saveJournalEntry(entry).catch((error: unknown) => console.warn("PDL-BF journal write failed:", error instanceof Error ? error.message : error));
      void store.saveSignal({ ...signalRecord(underlying, setup), state: "POSITION_OPEN", entryReferencePrice: plan.entryReference, stopLoss: stop, target }).catch(() => undefined);
      const signal = state.signals.get(setup.setupId);
      if (signal) state.signals.set(setup.setupId, { ...signal, entryReference: plan.entryReference, stopLoss: stop, target, state: "POSITION_OPEN", validation: "Placed LIVE" });
      const summary = `LIVE PDL-BF ${underlying} ${tradeName}: BUY ${row.symbol} × ${order.quantity} @ ₹${order.price} (Groww MIS) · SL ₹${stop} at Groww · T ₹${target} (1:${liveRr} net) · ${name} ₹${setup.reference.level}`;
      alert({ level: "HIGH", type: "ORDER_FILLED", underlying, symbol: row.symbol, optionType: setup.contract.optionType, strike: row.strike, expiry: row.expiry, pdl: setup.reference.level, price: order.price, state: "POSITION_OPEN", text: `Entry filled (LIVE): ${summary}` });
      summaries.push(summary);
      continue;
    }
    const scalperPlan: ScalperPlan = {
      kind: "SCALP", side: setup.contract.optionType,
      legs: [{ symbol: row.symbol, contract: row.contract, strike: row.strike, side: "BUY", price: plan.entryReference, valuation: valueOption(row, chain.spot) }],
      lots: plan.lots, quantity: plan.quantity, entry: plan.entryReference, stop: plan.stopLoss, target: plan.target,
      riskPerLot: round2(plan.riskPerUnit * lot), rewardPerLot: round2((plan.target - plan.entryReference) * lot), riskReward: oneMinute ? plan.riskReward : rr,
      spot: { entry: chain.spot, stop: 0, target: 0 },
      reason: `PDL-BF ${tradeName} (${name}): ${row.symbol} broke its ${name} ₹${setup.reference.level} and a ${oneMinute ? 1 : config.timeframeMinutes}m candle closed back above it (₹${setup.confirmation!.close}); SL = confirmation low ₹${plan.stopLoss}; ${exits}`,
      trail: { rule: "PDL_BF", costPerUnit: round2(optionCharges(plan.entryReference, plan.entryReference, plan.quantity, exchange) / plan.quantity) },
      risk: {
        maxEntry: plan.maxEntry, maxTarget: 0, minRiskReward: oneMinute ? 0 : round2(rr - 0.01), stopGap: (row.tickSize || 0.05) * 2, feesAtStopPerLot: chargesPerLotAtStop, lotSize: lot, fixedLots: plan.lots,
        ...(oneMinute ? { ladder: { t1Points: scale.t1Points, t2Points: scale.t2Points, trailPoints: scale.trailPoints, t1Lots: 1, t2Lots: 1 } } : {}),
      },
    };
    alert({ level: "INFO", type: "ORDER_SUBMITTED", underlying, symbol: row.symbol, optionType: setup.contract.optionType, strike: row.strike, expiry: row.expiry, pdl: setup.reference.level, price: plan.entryReference, state: "ENTRY_PENDING", text: `Entry order submitted (paper, ${tradeName}, ${name}): BUY ${plan.quantity} ${row.symbol} near ₹${plan.entryReference} · SL ₹${plan.stopLoss} · ${exits}` });
    const result = await scalper.place(underlying, scalperPlan, chain.contracts, {
      setupId: setup.setupId,
      settings: { maxLossPerTrade: config.maxRiskPerTrade, maxDailyLoss: config.maxDailyLoss, maxTrades: 20, lots: config.maxLots, smartTrail: false, runPastTarget: false },
      ruleLimits: { maxTrades: config.maxTradesPerDay, maxConsecutiveLosses: 99 },
    });
    if (!result.placed || !("position" in result) || !result.position) {
      const error = String((result as { error?: string }).error ?? "refused");
      reasons.push(`${row.symbol} ${tradeName}: ${error}`);
      alert({ level: "WARN", type: "ORDER_REJECTED", underlying, symbol: row.symbol, optionType: setup.contract.optionType, strike: row.strike, expiry: row.expiry, pdl: setup.reference.level, price: plan.entryReference, state: "ENTRY_PENDING", text: `Entry rejected (${tradeName}): ${error}. No position assumed.` });
      noteValidation(underlying, setup, `Entry rejected: ${error}`);
      if ((result as { blockedByOpenTrade?: boolean }).blockedByOpenTrade) break;
      continue;
    }
    tradesToday += 1;
    const position = result.position;
    ensureScalperMonitor(state.origin || undefined);
    // FR-07 / FR-09: the journal records the ACTUAL fill, quantity, stop and the target re-derived from it.
    const entry: PdlBfJournalEntry = {
      ...journalEntryOnFill(setup, {
        tradeId: position.id, entryTime: Date.parse(position.openedAt) || now, entryPrice: position.entry, quantity: position.quantity, lots: Math.round(position.quantity / lot),
        stopLoss: position.stop ?? plan.stopLoss, target: position.target ?? plan.target, entryReference: plan.entryReference, mode: "PAPER",
        notes: `${tradeName}; ${name} setup; ${exits}; ${state.strikeNotes.get(underlying)?.split(" | ").find((item) => item.startsWith(row.symbol)) ?? `strike locked to the open ${underlying} trade`}; entry gap ${plan.entryGapPct}%; volume ${row.volume}; OI ${row.openInterest}`,
      }, now),
      tradeType: kind,
    };
    state.journalCache.set(entry.tradeId, entry);
    state.placed.set(setup.setupId, { symbol: row.symbol, tradeId: position.id, status: { state: "POSITION_OPEN" } });
    void store.saveJournalEntry(entry).catch((error: unknown) => console.warn("PDL-BF journal write failed:", error instanceof Error ? error.message : error));
    void store.saveSignal({ ...signalRecord(underlying, setup), state: "POSITION_OPEN", entryReferencePrice: plan.entryReference, stopLoss: entry.stopLoss, target: entry.target }).catch(() => undefined);
    const signal = state.signals.get(setup.setupId);
    if (signal) state.signals.set(setup.setupId, { ...signal, entryReference: plan.entryReference, stopLoss: entry.stopLoss, target: entry.target, state: "POSITION_OPEN", validation: "Placed" });
    const summary = `PDL-BF ${underlying} ${tradeName}: BUY ${row.symbol} × ${position.quantity} @ ₹${position.entry} (signal ₹${plan.entryReference}) · SL ₹${position.stop} · T ₹${position.target}${oneMinute ? ` (T1 ₹${position.ladder?.t1.price})` : ` (1:${rr})`} · ${name} ₹${setup.reference.level}`;
    alert({ level: "INFO", type: "ORDER_FILLED", underlying, symbol: row.symbol, optionType: setup.contract.optionType, strike: row.strike, expiry: row.expiry, pdl: setup.reference.level, price: position.entry, state: "POSITION_OPEN", text: `Entry filled (paper): ${summary}` });
    placedViews.push(position);
    summaries.push(summary);
  }
  if (summaries.length) return { placed: true, waiting: false, summary: summaries.join(" | "), position: placedViews[0] };
  return { placed: false, waiting: false, error: `PDL-BF entry skipped: ${reasons.join("; ")}`, reasons, summary: "" };
}

function noteValidation(underlying: string, setup: PdlBfSetup, text: string) {
  if (state.validation.get(setup.setupId) === text) return;
  state.validation.set(setup.setupId, text);
  const signal = state.signals.get(setup.setupId);
  if (signal) state.signals.set(setup.setupId, { ...signal, validation: text });
  const c = setup.contract;
  alert({ level: /passed/.test(text) ? "INFO" : "WARN", type: /passed/.test(text) ? "ENTRY_VALIDATION_PASSED" : "ENTRY_VALIDATION_FAILED", underlying, symbol: c.symbol, optionType: c.optionType, strike: c.strike, expiry: c.expiry, pdl: setup.reference.level, state: setup.state, text: `${c.symbol} (${levelName(setup)}): ${text}` });
}

function signalRecord(underlying: string, setup: PdlBfSetup): store.PdlBfSignalRecord {
  const c = setup.contract;
  return {
    setupId: setup.setupId, tradingDate: setup.levels.tradingDate, underlying, symbol: c.symbol, optionType: c.optionType, strike: c.strike, expiry: c.expiry, previousDayLow: setup.levels.previousDayLow, levelKind: setup.reference.kind, referenceLevel: setup.reference.level, state: setup.state,
    breakdownTime: setup.breakdownTime === null ? null : new Date(setup.breakdownTime).toISOString(), breakdownPrice: setup.breakdownPrice, lowestAfterBreakdown: setup.lowestAfterBreakdown,
    confirmationTime: setup.confirmation ? new Date(setup.confirmation.time).toISOString() : null,
    confirmation: setup.confirmation ? { open: setup.confirmation.open, high: setup.confirmation.high, low: setup.confirmation.low, close: setup.confirmation.close, volume: setup.confirmation.volume } : null,
    entryReferencePrice: null, stopLoss: setup.stopLoss, target: null, invalidationReason: setup.invalidationReason, updatedAt: new Date(deps().now()).toISOString(),
  };
}

function signalOf(underlying: string, setup: PdlBfSetup): ConfirmedSignal {
  const previous = state.signals.get(setup.setupId);
  const c = setup.contract;
  return {
    setupId: setup.setupId, underlying, symbol: c.symbol, optionType: c.optionType, strike: c.strike, expiry: c.expiry, pdl: setup.levels.previousDayLow, levelKind: setup.reference.kind, level: setup.reference.level,
    breakdownTime: setup.breakdownTime === null ? null : new Date(setup.breakdownTime).toISOString(), breakdownPrice: setup.breakdownPrice,
    lowestAfterBreakdown: setup.lowestAfterBreakdown === null ? null : round2(setup.lowestAfterBreakdown), breakdownDepthPct: setup.breakdownDepthPct,
    confirmation: setup.confirmation ? { time: new Date(setup.confirmation.time).toISOString(), open: setup.confirmation.open, high: setup.confirmation.high, low: setup.confirmation.low, close: setup.confirmation.close, volume: setup.confirmation.volume } : null,
    entryReference: previous?.entryReference ?? null, stopLoss: previous?.stopLoss ?? setup.stopLoss, target: previous?.target ?? null, riskReward: setup.reference.riskReward,
    validation: state.validation.get(setup.setupId) ?? previous?.validation ?? (setup.state === "ENTRY_PENDING" ? "Validating" : setup.state === "EXPIRED" ? setup.invalidationReason ?? "Expired" : "Awaiting entry candle"),
    state: setup.state,
  };
}

/** Exit fills from the scalper update the journal: exit premium, time, reason, gross / net P&L and R. */
async function onExit(view: PositionView) {
  if (view.trail?.rule !== "PDL_BF") return;
  const slice = /-p[0-9a-z]+$/.test(view.id);
  const tradeId = view.id.replace(/-p[0-9a-z]+$/, "");
  const entry = state.journalCache.get(tradeId) ?? await store.readJournalEntry(tradeId).catch(() => null);
  if (!entry) return;
  const exitAt = Date.parse(view.exitAt ?? "") || deps().now();
  const exit = { exitTime: exitAt, exitPrice: view.exitValue ?? view.value, exitReason: view.exitReason ?? "EXIT", quantity: view.quantity, highestPremium: view.highWater, lowestPremium: view.lowWater ?? null, exchange: (view.underlying === "SENSEX" ? "BSE" : "NSE") as "NSE" | "BSE" };
  // Trade 2 books its T1 / T2 lots as slices; the row closes with totals when the last lot exits.
  const scaled = slice || entry.tradeType === "1M";
  const update = scaled ? journalScaledExit(entry, exit, slice) : journalExitUpdate(entry, exit);
  const merged = { ...entry, ...update } as PdlBfJournalEntry;
  state.journalCache.set(tradeId, merged);
  await store.updateJournalEntry(tradeId, update).catch((error: unknown) => console.warn("PDL-BF journal exit write failed:", error instanceof Error ? error.message : error));
  if (slice) {
    const booked = merged.scaleOuts?.at(-1);
    alert({ level: "INFO", type: "SCALE_OUT", underlying: entry.underlying, symbol: entry.symbol, optionType: entry.optionType, strike: entry.strike, expiry: entry.expiry, pdl: entry.previousDayLow, price: booked?.exitPrice ?? null, state: "POSITION_OPEN", text: `${entry.symbol} ${view.exitReason === "SCALE_OUT_T1" ? "T1" : "T2"} booked: ${booked?.quantity} @ ₹${booked?.exitPrice} (net ₹${booked?.netPnl})${view.exitReason === "SCALE_OUT_T1" ? "; stop moved to breakeven" : "; last lot trailing"}` });
    return;
  }
  const status: TradeStatus = { state: merged.outcome === "TARGET_HIT" ? "TARGET_HIT" : merged.outcome === "STOPLOSS_HIT" ? "STOPLOSS_HIT" : "CLOSED", exitAt };
  for (const [setupId, placed] of state.placed) if (placed.tradeId === tradeId) { state.placed.set(setupId, { ...placed, status }); const signal = state.signals.get(setupId); if (signal) state.signals.set(setupId, { ...signal, state: status.state === "CLOSED" ? "EXPIRED" : status.state }); }
  alert({
    level: merged.outcome === "TARGET_HIT" ? "INFO" : "WARN", type: merged.outcome === "TARGET_HIT" ? "TARGET_ACHIEVED" : merged.outcome === "STOPLOSS_HIT" ? "STOPLOSS_TRIGGERED" : "POSITION_CLOSED",
    underlying: entry.underlying, symbol: entry.symbol, optionType: entry.optionType, strike: entry.strike, expiry: entry.expiry, pdl: entry.previousDayLow, price: update.exitPrice ?? null, state: status.state,
    text: `${entry.symbol} exited (${view.exitReason}) @ ₹${update.exitPrice}: gross ₹${update.grossPnl}, charges ₹${update.charges}, net ₹${update.netPnl} (${update.rMultiple}R)`,
  });
}
const listenerHolder = globalThis as typeof globalThis & { __tradepulsePdlBfExitListener?: () => void };
listenerHolder.__tradepulsePdlBfExitListener?.();
listenerHolder.__tradepulsePdlBfExitListener = onScalperExit((view) => { void onExit(view); });

// ---- dashboard -----------------------------------------------------------------------------------
const DASHBOARD_READ_MS = 30_000;
const dashboardReads = { at: -Infinity, signals: { breakdowns: 0, confirmed: 0 } };
export async function pdlBfDashboard() {
  await ensureConfig();
  await ensureJournal();
  // Firestore is read at most every 30 s (the page polls every 15 s); this process's own trades and
  // exits are already in journalCache, so the view stays current in between.
  const now = deps().now();
  if (now - dashboardReads.at > DASHBOARD_READ_MS) {
    const [journal, signals] = await Promise.all([store.listJournal(500).catch(() => null), store.listSignals(2000).catch(() => null)]);
    if (journal) for (const entry of journal) if (!state.journalCache.has(entry.tradeId) || state.journalCache.get(entry.tradeId)!.status !== "CLOSED") state.journalCache.set(entry.tradeId, entry);
    if (signals) dashboardReads.signals = { breakdowns: signals.filter((signal) => signal.breakdownTime).length, confirmed: signals.filter((signal) => signal.confirmationTime).length };
    dashboardReads.at = now;
  }
  const rows = [...state.journalCache.values()].sort((a, b) => Date.parse(b.entryTime) - Date.parse(a.entryTime));
  const snapshot = await getScalper().snapshot();
  return {
    config: state.config,
    configHistory: state.configHistory.slice(0, 10),
    scanner: Object.fromEntries(state.scanner),
    lastScanAt: Object.fromEntries([...state.lastScanAt].map(([key, value]) => [key, new Date(value).toISOString()])),
    signals: [...state.signals.values()].sort((a, b) => String(b.confirmation?.time ?? "").localeCompare(String(a.confirmation?.time ?? ""))),
    positions: snapshot.positions.filter((position) => position.trail?.rule === "PDL_BF"),
    journal: rows,
    performance: {
      totalBreakdowns: Math.max(dashboardReads.signals.breakdowns, state.counters.breakdowns.size),
      confirmedSignals: Math.max(dashboardReads.signals.confirmed, state.counters.confirmed.size),
      today: { breakdowns: state.counters.breakdowns.size, confirmed: state.counters.confirmed.size },
      ...performanceStats(rows),
    },
    alerts: state.alerts.slice(0, 60),
    strikeSelection: Object.fromEntries(state.strikeNotes),
    entryWindow: `${minutesToHhmm(state.config.entryStartMinutes)}-${minutesToHhmm(state.config.entryEndMinutes)} IST`,
    marketMinutes: istMinutesOf(deps().now()),
  };
}

export async function pdlBfJournalRows() {
  await ensureJournal();
  const journal = await store.listJournal(2000).catch(() => [...state.journalCache.values()]);
  return journal.sort((a, b) => Date.parse(a.entryTime) - Date.parse(b.entryTime));
}

export async function setPdlBfConfig(input: Record<string, unknown>) {
  await ensureConfig();
  const next = pdlBfConfig({ ...state.config, ...input } as Record<string, unknown>);
  state.configHistory = [{ at: new Date(deps().now()).toISOString(), config: state.config }, ...state.configHistory].slice(0, 20);
  state.config = next;
  state.candles.clear();
  await store.saveConfig(next, state.configHistory).catch(() => undefined);
  alert({ level: "INFO", type: "CONFIG_CHANGED", underlying: "ALL", text: `PDL-BF configuration updated` });
  return next;
}

export function pdlBfConfigNow() { return state.config; }
export function lastPdlBfScanAt(underlying: string) { return state.lastScanAt.get(underlying.toUpperCase()) ?? null; }

export function configurePdlBfRunner(input: { origin?: string; deps?: PdlBfDeps }) {
  if (input.origin) state.origin = input.origin;
  if (!state.origin) state.origin = process.env.SCALPER_MONITOR_ORIGIN ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`;
  if (input.deps) state.deps = input.deps;
}

/** Tests only. */
export function resetPdlBfRunner() { Object.assign(state, fresh()); dashboardReads.at = -Infinity; dashboardReads.signals = { breakdowns: 0, confirmed: 0 }; }
