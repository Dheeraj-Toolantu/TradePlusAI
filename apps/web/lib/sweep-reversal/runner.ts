import {
  evaluate, istDateOf, istMinutesOf, istTimeLabel, lastCompletedStart, manageUnderlyingStop, minutesToHhmm, normaliseCandles, REF_NAMES, round2, sweepConfig,
  type Candidate, type Candle, type Evaluation, type SweepConfig,
} from "../../../../services/strategy/src/sweep-reversal/sweep-reversal-engine";
import { selectOption, selectorConfig, type OptionRow, type SelectionResult, type SelectorConfig, type VixReading } from "../../../../services/strategy/src/sweep-reversal/option-selector";
import { optionCharges } from "../../../../services/strategy/src/pdl-bf/pdl-bf-engine";
import { onScalperExit, valueOption, type PositionView, type ScalperContract, type ScalperPlan } from "../../../../services/paper-trading/src/smart-scalper";
import { readSafeModeState } from "../../../../services/execution/src/safe-mode";
import { GrowwAdapter, createGrowwTransport } from "../../../../adapters/groww/src/groww-adapter";
import { getScalper } from "../scalper-instance";
import { ensureScalperMonitor } from "../scalper-monitor";
import { parallelIgnoreRules } from "../vwap-auto-trader";
import { firestoreSweepStore, type SweepStore } from "./store";
import { liveAutoArm } from "../live/auto-arm";
import { readLiveConfig } from "../live/config";
import { liveService } from "../live/default-deps";
import type { AutoPlaceInput } from "../live/service";
import type { OrderRecord } from "../firestore-orders";

/**
 * Live runner for NIFTY Sweep Reversal (SWEEP_REV), paper execution on the Smart Scalper.
 *
 * Called by the server auto-trader a few seconds after every 1-minute close (and read-only by the dashboard):
 *  1. reads NIFTY 5m candles (with near-month futures volume), the option chain (spot = live underlying
 *     price) and India VIX;
 *  2. replays the strategy (sweep-reversal-engine) over today's completed candles;
 *  3. manages open SWEEP_REV trades on the underlying: breakeven at +1R, ATR trail from +1.5R (tighten
 *     only), the strategy's own end-of-day exit; the Scalper monitor exits on the NIFTY level;
 *  4. for an ENTRY_READY candidate (and only with `place`): daily limits, cooldown, one position at a time,
 *     then the VIX / Greeks strike selection, a chain refresh with re-selection right before the order, and
 *     a paper BUY on the Scalper.
 *  5. LIVE: only when the trader armed SWEEP_REV for live auto-trading today (PIN, exact lots) and every
 *     server live switch is on, the order goes to Groww instead (MIS, exactly the armed lots, refused rather
 *     than resized). The live service keeps a Groww stop on the premium and exits on the NIFTY stop / target;
 *     this runner moves the NIFTY stop (breakeven / ATR trail) and exits at the strategy's end-of-day time.
 */

export type ChainRow = ScalperContract & { gamma?: number; vega?: number; freezeQuantity?: number };
export type ChainSnapshot = { spot: number; expiry: string; contracts: ChainRow[]; updatedAt: number };
export type SweepDeps = {
  candles(underlying: string): Promise<{ candles: Candle[]; delayed: boolean; volumeSource: string | null }>;
  chain(underlying: string): Promise<ChainSnapshot | null>;
  vix(): Promise<VixReading | null>;
  now(): number;
  safety(): { blocked: string | null };
  store: SweepStore;
  /** Real money: the lots armed for SWEEP_REV today, or null (paper). */
  liveArm?(): { lots: number } | null;
  placeLive?(input: AutoPlaceInput): Promise<{ ok: true; order: OrderRecord } | { ok: false; error: string }>;
  liveOrder?(id: string): Promise<OrderRecord | null>;
  adjustLive?(id: string, input: { stop: number; stage: string }): Promise<{ changed: boolean }>;
  exitLive?(id: string, reason: string): Promise<{ ok: boolean; error?: string }>;
};
export type SweepSettings = { strategy: SweepConfig; selector: SelectorConfig };
export type SweepDecision = { at: string; id: string; direction?: string; tags?: string[]; status: "ACCEPTED" | "REJECTED" | "WAITING" | "BLOCKED" | "EXITED" | "INFO"; code: string | null; text: string };
export type SweepJournalEntry = {
  tradeId: string; candidateId: string; setupIds: string[]; tradingDate: string; configVersion: string; direction: "CALL" | "PUT"; families: string[]; tags: string[]; confluence: boolean;
  entryTime: string; status: "OPEN" | "CLOSED";
  underlying: { entry: number; stop: number; initialStop: number; target: number; risk: number; rewardRisk: number | null; availableMove: number | null; availableMoveAtr: number | null; atr: number; obstacle: string | null; level: number; reference: string; sweepExtreme: number | null; sweepRatio: number | null; signalTime: string | null };
  option: { symbol: string; strike: number; optionType: "CE" | "PE"; expiry: string; lots: number; quantity: number; entryPrice: number; premiumStop: number; premiumTarget: number; maxLoss: number };
  selection: { regime: string | null; vix: number | null; deltaBand: [number, number] | null; objective: string; reason: string; selected: unknown; candidates: unknown[]; refreshedSymbolChanged: boolean };
  /** True for a real-money Groww order (tradeId = the live order id). */
  live?: boolean;
  exitTime?: string; exitPrice?: number; exitReason?: string; netPnl?: number; underlyingStage?: string;
};
export type SweepRunResult = { placed: boolean; waiting: boolean; blockedByOpenTrade?: boolean; error?: string; summary: string; position?: PositionView; reasons?: string[]; live?: boolean; order?: OrderRecord };

type State = {
  deps: SweepDeps | null; origin: string; settings: SweepSettings; loaded: boolean; history: Array<{ at: string; settings: SweepSettings }>;
  date: string; journal: Map<string, SweepJournalEntry>; journalLoaded: boolean; evaluation: Evaluation | null; lastSelection: SelectionResult | null;
  vix: VixReading | null; decisions: SweepDecision[]; lastCodes: Map<string, string>; lastScanAt: number | null; dataIssue: string | null; lastExitAt: number | null;
};
const holder = globalThis as typeof globalThis & { __tradepulseSweepRev?: State };
const fresh = (): State => ({
  deps: null, origin: "", settings: { strategy: sweepConfig(), selector: selectorConfig() }, loaded: false, history: [], date: "", journal: new Map(), journalLoaded: false,
  evaluation: null, lastSelection: null, vix: null, decisions: [], lastCodes: new Map(), lastScanAt: null, dataIssue: null, lastExitAt: null,
});
const state = (holder.__tradepulseSweepRev ??= fresh());
const RULE = "SWEEP_REV" as const;
const norm = (value: string) => value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
const istDate = (ms: number) => istDateOf(ms);

function defaultDeps(): SweepDeps {
  return {
    candles: async (underlying) => {
      const body = await fetch(`${state.origin}/api/market-data/history?provider=groww&symbol=${encodeURIComponent(underlying)}&timeframe=5m&period=week&volume=futures&date=${istDate(Date.now())}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) })
        .then((response) => response.json()).catch(() => null) as { candles?: Candle[]; delayed?: boolean; volumeSource?: string | null } | null;
      return { candles: Array.isArray(body?.candles) ? body!.candles : [], delayed: Boolean(body?.delayed), volumeSource: body?.volumeSource ?? null };
    },
    chain: async (underlying) => {
      const body = await fetch(`${state.origin}/api/option-chain?symbol=${encodeURIComponent(underlying)}&full=true`, { cache: "no-store", signal: AbortSignal.timeout(20_000) })
        .then((response) => (response.ok ? response.json() : null)).catch(() => null) as { spot?: number; expiry?: string; contracts?: ChainRow[]; updatedAt?: string } | null;
      if (!body || !Array.isArray(body.contracts) || !(Number(body.spot) > 0)) return null;
      return { spot: Number(body.spot), expiry: String(body.expiry ?? ""), contracts: body.contracts.map((row) => ({ ...row, expiry: row.expiry || String(body.expiry ?? "") })), updatedAt: Date.parse(String(body.updatedAt ?? "")) || Date.now() };
    },
    vix: async () => {
      const result = await new GrowwAdapter(createGrowwTransport()).getQuotes(["INDIA VIX"]).catch(() => null);
      if (!result || "error" in result) return null;
      const quote = result.value.find((item) => item.symbol === "INDIA VIX");
      return quote && quote.price > 0 ? { value: quote.price, change: quote.change ?? null, at: Date.now() } : null;
    },
    now: () => Date.now(),
    safety: () => { const safety = readSafeModeState(); return { blocked: safety.killSwitch ? `KILL_SWITCH_ACTIVE: ${safety.killSwitchReason}` : safety.safeMode ? `SAFE_MODE_ACTIVE: ${safety.safeModeReason}` : null }; },
    store: firestoreSweepStore,
    liveArm: () => {
      const live = readLiveConfig();
      const arm = live.enabled && live.autoEnabled ? liveAutoArm(Date.now()) : null;
      return arm && arm.strategy === "SWEEP_REV" ? { lots: arm.lots } : null;
    },
    placeLive: async (input) => {
      const result = await liveService().autoPlace(input);
      return result.ok ? { ok: true, order: result.order } : { ok: false, error: String(result.error ?? "refused") };
    },
    liveOrder: (id) => liveService().order(id),
    adjustLive: async (id, input) => ({ changed: (await liveService().adjustUnderlyingStop(id, input)).changed }),
    exitLive: async (id, reason) => { const result = await liveService().exit(id, reason, undefined, false); return result.ok ? { ok: true } : { ok: false, error: String(result.error ?? "exit failed") }; },
  };
}
const deps = () => (state.deps ??= defaultDeps());

function decide(input: Omit<SweepDecision, "at">, persist = true) {
  // Only changes are news: the same id with the same code and text is not logged again.
  const key = `${input.id}|${input.status}|${input.code ?? ""}`;
  if (state.lastCodes.get(input.id) === `${key}|${input.text}`) return;
  state.lastCodes.set(input.id, `${key}|${input.text}`);
  const full: SweepDecision = { ...input, at: new Date(deps().now()).toISOString() };
  state.decisions = [full, ...state.decisions].slice(0, 300);
  if (persist) void deps().store.saveDecision(`${input.id}:${full.at}`, { ...full, configVersion: state.settings.strategy.version }).catch(() => undefined);
}

async function ensureSettings() {
  if (state.loaded) return;
  state.loaded = true;
  try {
    const saved = await deps().store.loadConfig();
    if (saved) state.settings = { strategy: sweepConfig((saved.strategy ?? {}) as Record<string, unknown>), selector: selectorConfig((saved.selector ?? {}) as Record<string, unknown>) };
  } catch { /* defaults */ }
}

async function ensureJournal() {
  if (state.journalLoaded) return;
  state.journalLoaded = true;
  try { for (const entry of await deps().store.listJournal(200)) state.journal.set(String(entry.tradeId), entry as unknown as SweepJournalEntry); } catch { /* the scalper's setup ids still prevent a double entry */ }
}

function rollDay(now: number) {
  const today = istDate(now);
  if (state.date === today) return;
  state.date = today;
  state.lastCodes.clear();
  state.lastExitAt = null;
  state.evaluation = null;
}

/** Setup ids traded today and their exit times (one trade per sweep event; cooldown). */
function tradedToday(): Record<string, { exitAt: number | null }> {
  const out: Record<string, { exitAt: number | null }> = {};
  for (const entry of state.journal.values()) {
    if (entry.tradingDate !== state.date) continue;
    for (const id of entry.setupIds) out[id] = { exitAt: entry.exitTime ? Date.parse(entry.exitTime) : null };
  }
  return out;
}

const optionRows = (chain: ChainSnapshot): OptionRow[] => chain.contracts.map((row) => ({
  symbol: row.symbol, optionType: row.contract === "PUT" ? "PE" : "CE", strike: row.strike, expiry: row.expiry, premium: row.premium, bid: row.bid, ask: row.ask, volume: row.volume, openInterest: row.openInterest,
  iv: row.iv, delta: row.delta, gamma: row.gamma, theta: row.theta, vega: row.vega, lotSize: row.lotSize, tickSize: row.tickSize || 0.05,
}));

/** Underlying management of open SWEEP_REV trades: breakeven / ATR trail (tighten only) and the EOD exit. */
async function manageOpen(evaluation: Evaluation | null, candles: Candle[], chain: ChainSnapshot | null, now: number) {
  await manageLive(evaluation, candles, now);
  const scalper = getScalper();
  const open = (await scalper.snapshot()).positions.filter((position) => position.status === "OPEN" && position.trail?.rule === RULE);
  if (!open.length) return;
  const config = state.settings.strategy;
  if (istMinutesOf(now) >= config.exitMinutes) {
    const ids = open.map((position) => position.id);
    await scalper.exit("NIFTY", ids, chain?.contracts ?? [], `EOD_EXIT_${minutesToHhmm(config.exitMinutes).replace(":", "_")}`);
    decide({ id: `EOD:${state.date}`, status: "EXITED", code: null, text: `End-of-day exit at ${minutesToHhmm(config.exitMinutes)} IST: ${open.map((position) => position.label).join(", ")}` });
    return;
  }
  if (!evaluation?.ok || !open.some((position) => position.spot)) return;
  const cutoff = lastCompletedStart(now);
  for (const position of open) {
    const entry = state.journal.get(position.id);
    if (!entry || !position.spot) continue;
    const opened = Date.parse(position.openedAt);
    // Completed candles from the entry candle on (5m buckets align with IST 09:15).
    const since = candles.filter((candle) => candle.time >= Math.floor(opened / 300_000) * 300_000 && candle.time <= cutoff);
    const managed = manageUnderlyingStop({ direction: entry.direction, entry: entry.underlying.entry, initialStop: entry.underlying.initialStop, currentStop: position.spot.stop, candlesSinceEntry: since, atr: evaluation.snapshot.atr, config });
    const stage = managed.stage === "TRAILING" ? "TRAILING" : managed.stage === "BREAKEVEN" ? "BREAKEVEN" : "INITIAL";
    const result = await scalper.adjustUnderlyingStop(position.id, { stop: managed.stop, stage });
    if (result.changed) {
      entry.underlying.stop = result.position?.spot?.stop ?? managed.stop;
      entry.underlyingStage = stage;
      void deps().store.saveJournal(entry.tradeId, { underlying: entry.underlying, underlyingStage: stage }, true).catch(() => undefined);
      decide({ id: `MANAGE:${position.id}`, status: "INFO", code: null, direction: entry.direction, text: `${position.label}: NIFTY stop ${entry.underlying.stop} (${stage.toLowerCase()}) · ${managed.note}` });
    }
  }
}

/** Closed live order -> journal row (exit, P&L) and the cooldown. */
function closeLiveEntry(entry: SweepJournalEntry, order: OrderRecord) {
  const update = { status: "CLOSED" as const, exitTime: order.exitAt ?? new Date(deps().now()).toISOString(), exitPrice: Number(order.exitPrice ?? 0), exitReason: String(order.exitReason ?? "EXIT"), netPnl: round2(Number(order.realizedPnl ?? 0)) };
  Object.assign(entry, update);
  state.lastExitAt = Date.parse(update.exitTime) || deps().now();
  void deps().store.saveJournal(entry.tradeId, update, true).catch(() => undefined);
  decide({ id: `EXIT:${entry.tradeId}`, direction: entry.direction, tags: entry.tags, status: "EXITED", code: null, text: `LIVE ${entry.option.symbol} exited (${update.exitReason}) @ ₹${update.exitPrice}: net ₹${update.netPnl}` });
}

/** Live (Groww) Sweep Reversal trades: sync exits, move the NIFTY stop on completed candles, end-of-day exit. */
async function manageLive(evaluation: Evaluation | null, candles: Candle[], now: number) {
  const open = [...state.journal.values()].filter((entry) => entry.live && entry.status === "OPEN");
  if (!open.length || !deps().liveOrder) return;
  const config = state.settings.strategy;
  const cutoff = lastCompletedStart(now);
  for (const entry of open) {
    const order = await deps().liveOrder!(entry.tradeId).catch(() => null);
    if (!order) continue;
    if (order.status !== "OPEN" && order.status !== "FILLED") { closeLiveEntry(entry, order); continue; }
    if (istMinutesOf(now) >= config.exitMinutes) {
      const result = await deps().exitLive?.(entry.tradeId, `EOD_EXIT_${minutesToHhmm(config.exitMinutes).replace(":", "_")}`);
      decide({ id: `EOD:${entry.tradeId}`, status: result?.ok ? "EXITED" : "BLOCKED", code: null, text: result?.ok ? `LIVE end-of-day exit at ${minutesToHhmm(config.exitMinutes)} IST: ${entry.option.symbol}` : `LIVE end-of-day exit of ${entry.option.symbol} failed: ${result?.error ?? "no exit route"} — exit it in the Groww app` });
      const after = await deps().liveOrder!(entry.tradeId).catch(() => null);
      if (after && after.status !== "OPEN" && after.status !== "FILLED") closeLiveEntry(entry, after);
      continue;
    }
    const levels = order.underlyingLevels;
    if (!evaluation?.ok || !levels || !deps().adjustLive) continue;
    const opened = Date.parse(entry.entryTime);
    const since = candles.filter((candle) => candle.time >= Math.floor(opened / 300_000) * 300_000 && candle.time <= cutoff);
    const managed = manageUnderlyingStop({ direction: entry.direction, entry: entry.underlying.entry, initialStop: entry.underlying.initialStop, currentStop: levels.stop, candlesSinceEntry: since, atr: evaluation.snapshot.atr, config });
    const stage = managed.stage === "TRAILING" ? "TRAILING" : managed.stage === "BREAKEVEN" ? "BREAKEVEN" : "INITIAL";
    const result = await deps().adjustLive(entry.tradeId, { stop: managed.stop, stage }).catch(() => ({ changed: false }));
    if (result.changed) {
      entry.underlying.stop = managed.stop;
      entry.underlyingStage = stage;
      void deps().store.saveJournal(entry.tradeId, { underlying: entry.underlying, underlyingStage: stage }, true).catch(() => undefined);
      decide({ id: `MANAGE:${entry.tradeId}`, status: "INFO", code: null, direction: entry.direction, text: `LIVE ${entry.option.symbol}: NIFTY stop ${managed.stop} (${stage.toLowerCase()}) · ${managed.note}` });
    }
  }
}

/** Today's Sweep Reversal results across paper and live (the strategy's daily limits count both). */
function journalStats() {
  const today = [...state.journal.values()].filter((entry) => entry.tradingDate === state.date).sort((a, b) => Date.parse(a.entryTime) - Date.parse(b.entryTime));
  const closed = today.filter((entry) => entry.status === "CLOSED");
  let consecutiveLosses = 0;
  for (const entry of closed) consecutiveLosses = (entry.netPnl ?? 0) < 0 ? consecutiveLosses + 1 : 0;
  return { trades: today.length, realized: round2(closed.reduce((sum, entry) => sum + (entry.netPnl ?? 0), 0)), consecutiveLosses, openLive: today.find((entry) => entry.live && entry.status === "OPEN") ?? null };
}

/**
 * One pass for NIFTY. With `place`, an ENTRY_READY candidate that clears every limit and the strike
 * selection is bought on the paper Scalper.
 */
export async function runSweepReversal(underlying: string, options: { place: boolean } = { place: true }): Promise<SweepRunResult> {
  underlying = underlying.toUpperCase();
  if (underlying !== "NIFTY") return { placed: false, waiting: false, error: "NIFTY Sweep Reversal trades NIFTY options only (signals on NIFTY spot).", summary: "" };
  await ensureSettings();
  await ensureJournal();
  const now = deps().now();
  rollDay(now);
  state.lastScanAt = now;
  const { strategy: config, selector } = state.settings;
  const [history, chain, vix] = await Promise.all([
    deps().candles(underlying).catch(() => ({ candles: [] as Candle[], delayed: true, volumeSource: null })),
    deps().chain(underlying).catch(() => null),
    deps().vix().catch(() => null),
  ]);
  if (vix) state.vix = vix;
  const candles = normaliseCandles(history.candles);
  const chainFresh = Boolean(chain && now - chain.updatedAt <= selector.maxQuoteAgeSeconds * 1000);
  const ltp = chain && chainFresh ? { price: chain.spot, at: chain.updatedAt } : null;
  const evaluation = evaluate({ candles, now, config, ltp, traded: tradedToday() });
  state.evaluation = evaluation;
  const dataIssue = history.delayed ? "REJ_DATA_STALE: only delayed (non-Groww) candles available" : evaluation.dataIssue;
  if (dataIssue !== state.dataIssue) { state.dataIssue = dataIssue; decide({ id: "FEED", status: dataIssue ? "BLOCKED" : "INFO", code: dataIssue ? "REJ_DATA_STALE" : null, text: dataIssue ?? "Market data healthy: entries enabled" }); }
  for (const setup of evaluation.setups) if (setup.state !== "IDLE") decide({ id: setup.setupId, direction: setup.direction, tags: [setup.kind], status: setup.state === "REJECTED" || setup.state === "INVALIDATED" || setup.state === "EXPIRED" ? "REJECTED" : "WAITING", code: setup.code, text: `${setup.family} ${setup.state}: ${setup.reason}` }, setup.state !== "SWEEP_WATCH");
  if (evaluation.fourHourDisabled) decide({ id: `4H:${state.date}`, status: "INFO", code: "REJ_DATA_STALE", text: `4H setups disabled: ${evaluation.fourHourDisabled} (daily PDL / PDH setups continue)` });

  await manageOpen(evaluation, candles, chain, now).catch((error: unknown) => console.warn("Sweep Reversal management failed:", error instanceof Error ? error.message : error));

  if (!evaluation.ok) return { placed: false, waiting: false, error: evaluation.reason ?? "Evaluation failed", summary: "" };
  const ready = evaluation.candidates.filter((candidate) => candidate.feasibility.ok).sort((a, b) => (b.feasibility.rewardRisk ?? 0) - (a.feasibility.rewardRisk ?? 0));
  for (const candidate of evaluation.candidates.filter((item) => !item.feasibility.ok)) decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "REJECTED", code: candidate.feasibility.code, text: `${candidate.families.join(" + ")}: ${candidate.feasibility.reason}` });
  const watching = evaluation.setups.filter((setup) => ["SWEEP_WATCH", "RECLAIM_PENDING", "CONFIRMATION"].includes(setup.state));
  const levels = evaluation.levels;
  const waitText = `Sweep Reversal NIFTY: PDL ${levels?.pdl ?? "--"} / PDH ${levels?.pdh ?? "--"}${evaluation.references.filter((ref) => ref.kind === "P4HL").at(-1) ? ` · 4H ${evaluation.references.filter((ref) => ref.kind === "P4HL").at(-1)!.level}-${evaluation.references.filter((ref) => ref.kind === "P4HH").at(-1)?.level ?? "--"}` : ""} · ${watching.length ? watching.map((setup) => `${setup.family} ${setup.state.toLowerCase()}`).join(", ") : "no active sweep"}`;
  if (!ready.length) return { placed: false, waiting: true, summary: waitText };
  if (!options.place) return { placed: false, waiting: true, summary: `${waitText}; ${ready.length} entry-ready setup(s) (auto-execute is off)` };

  const block = (code: string, text: string, extra: Partial<SweepRunResult> = {}): SweepRunResult => {
    for (const candidate of ready) decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "BLOCKED", code, text });
    return { placed: false, waiting: false, error: text, summary: "", ...extra };
  };
  if (dataIssue) return block("REJ_DATA_STALE", `Entry blocked: ${dataIssue}`);
  if (!chain || !chainFresh) return block("REJ_DATA_STALE", "Entry blocked: option chain unavailable or stale");
  const safety = deps().safety().blocked;
  if (safety) return block("REJ_DAILY_LIMIT", `Entry blocked: ${safety}`);
  const minutes = istMinutesOf(now);
  if (minutes < config.entryStartMinutes || minutes >= config.entryEndMinutes) return block("REJ_OUTSIDE_WINDOW", `Outside the entry window ${minutesToHhmm(config.entryStartMinutes)}-${minutesToHhmm(config.entryEndMinutes)} IST`);
  const scalper = getScalper();
  const paperStats = await scalper.ruleStats(RULE);
  const journal = journalStats();
  // Paper and live trades both count; the stricter view wins.
  const stats = { trades: Math.max(paperStats.trades, journal.trades), realized: Math.min(paperStats.realized, journal.realized), consecutiveLosses: Math.max(paperStats.consecutiveLosses, journal.consecutiveLosses) };
  if (stats.trades >= config.maxTradesPerDay) return block("REJ_DAILY_LIMIT", `Daily trade limit reached (${stats.trades}/${config.maxTradesPerDay})`);
  if (stats.realized <= -config.maxDailyLoss) return block("REJ_DAILY_LIMIT", `Daily loss limit reached (₹${-stats.realized} of ₹${config.maxDailyLoss})`);
  if (stats.consecutiveLosses >= config.maxConsecutiveLosses) return block("REJ_DAILY_LIMIT", `${stats.consecutiveLosses} consecutive losses today (max ${config.maxConsecutiveLosses})`);
  if (state.lastExitAt && now - state.lastExitAt < config.cooldownMinutes * 60_000) return block("REJ_DAILY_LIMIT", `Cooldown after the last exit (${config.cooldownMinutes} min, until ${istTimeLabel(state.lastExitAt + config.cooldownMinutes * 60_000)})`);
  // One position at a time (22.6): an open Sweep Reversal trade, or another strategy's (unless it runs in parallel).
  const ignore = parallelIgnoreRules("SWEEP_REV");
  const other = await scalper.currentEngineTrade((position) => !(position.trail && ignore.includes(position.trail.rule)));
  if (other) return block("REJ_DAILY_LIMIT", `A trade is already open (BUY ${other.label}): Sweep Reversal waits until it exits (no automatic reversal)`, { blockedByOpenTrade: true });
  if (journal.openLive) return block("REJ_DAILY_LIMIT", `A LIVE Sweep Reversal trade is open (${journal.openLive.option.symbol}): no new entry until it exits`, { blockedByOpenTrade: true });

  const candidate = ready[0];
  for (const item of ready.slice(1)) decide({ id: item.candidateId, direction: item.direction, tags: item.tags, status: "BLOCKED", code: null, text: `Skipped: ${candidate.families.join(" + ")} has the better reward/risk (one position at a time)` });
  const budget = Math.min(config.maxRiskPerTrade, Math.max(0, config.maxDailyLoss + Math.min(0, stats.realized)));
  const selectFrom = (snapshot: ChainSnapshot) => selectOption({
    direction: candidate.direction, rows: optionRows(snapshot), spot: snapshot.spot, chainAt: snapshot.updatedAt, now: deps().now(), vix: state.vix,
    plan: { entry: candidate.feasibility.entry, stop: candidate.feasibility.stop, target: candidate.feasibility.target!, holdMinutes: config.expectedHoldMinutes },
    riskBudget: budget, maxLots: config.maxLots, minRewardToCost: config.minRewardToCost, config: selector,
  });
  const first = selectFrom(chain);
  state.lastSelection = first;
  if (!first.ok || !first.selected) {
    decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "REJECTED", code: "REJ_OPTION_ILLIQUID", text: `${first.code}: ${first.reason}` });
    return { placed: false, waiting: false, error: `${first.code}: ${first.reason}`, reasons: first.candidates.slice(0, 6).map((item) => `${item.symbol}: ${item.reasons.join("; ") || "ok"}`), summary: "" };
  }
  // FR-32 / AC-OPT-07: refresh the chain and re-run every check right before the order.
  const refreshed = await deps().chain(underlying).catch(() => null);
  const second = refreshed ? selectFrom(refreshed) : null;
  if (!refreshed || !second || !second.ok || !second.selected) {
    const text = second ? `${second.code}: ${second.reason}` : "Option chain refresh failed before the order";
    decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "REJECTED", code: "REJ_OPTION_ILLIQUID", text: `Pre-order revalidation failed: ${text}` });
    return { placed: false, waiting: false, error: `Pre-order revalidation failed: ${text}`, summary: "" };
  }
  state.lastSelection = second;
  const changed = second.selected.symbol !== first.selected.symbol;
  const pick = second.selected;
  const row = refreshed.contracts.find((item) => norm(item.symbol) === norm(pick.symbol))!;
  const lot = row.lotSize;
  const tick = row.tickSize || 0.05;
  const entryPrice = pick.ask;
  if (!(pick.premiumStop < entryPrice)) return block("REJ_OPTION_ILLIQUID", `${pick.symbol}: the protective premium stop ₹${pick.premiumStop} is not below the ask ₹${entryPrice}`);
  const premiumTarget = Math.max(pick.premiumTarget, round2(entryPrice + tick));
  const feas = candidate.feasibility;
  const name = candidate.families.join(" + ");
  const arm = deps().liveArm?.() ?? null;
  if (arm) return placeLiveTrade({ arm, candidate, pick, row, refreshed, first, second, changed, premiumTarget, name });
  const plan: ScalperPlan = {
    kind: "SCALP", side: candidate.direction === "CALL" ? "CE" : "PE",
    legs: [{ symbol: row.symbol, contract: row.contract, strike: row.strike, side: "BUY", price: entryPrice, valuation: valueOption(row, refreshed.spot) }],
    lots: pick.lots, quantity: pick.quantity, entry: entryPrice, stop: pick.premiumStop, target: premiumTarget,
    riskPerLot: round2((entryPrice - pick.premiumStop) * lot), rewardPerLot: round2((premiumTarget - entryPrice) * lot), riskReward: round2((premiumTarget - entryPrice) / (entryPrice - pick.premiumStop)),
    spot: { entry: feas.entry, stop: feas.stop, target: config.exitAtTarget ? feas.target! : 0 },
    reason: `Sweep Reversal ${name}${candidate.confluence ? " (confluence)" : ""}: NIFTY swept ${candidate.tags.map((tag) => REF_NAMES[tag]).join(" + ")} ${candidate.setup.reference.level} (${candidate.setup.sweepRatio} ATR) and reclaimed; entry ${feas.entry} · NIFTY SL ${feas.stop} · target ${feas.target} (${feas.obstacle?.label}) · ${feas.rewardRisk}R · ${pick.symbol} |delta| ${pick.greeks.delta} (${first.regime} VIX ${state.vix?.value ?? "n/a"})`,
    trail: { rule: RULE, costPerUnit: round2(optionCharges(entryPrice, entryPrice, pick.quantity) / pick.quantity) },
    risk: { maxEntry: round2(entryPrice * 1.02), maxTarget: 0, minRiskReward: 0, stopGap: tick * 2, feesAtStopPerLot: optionCharges(entryPrice, pick.premiumStop, lot), lotSize: lot, fixedLots: pick.lots },
  };
  const result = await scalper.place(underlying, plan, refreshed.contracts, {
    setupId: candidate.candidateId,
    settings: { maxLossPerTrade: config.maxRiskPerTrade, maxDailyLoss: config.maxDailyLoss, maxTrades: 50, lots: config.maxLots, smartTrail: false, runPastTarget: false },
    ruleLimits: { maxTrades: config.maxTradesPerDay, maxConsecutiveLosses: config.maxConsecutiveLosses },
    ignoreRules: ignore,
  });
  if (!result.placed || !("position" in result) || !result.position) {
    const error = String((result as { error?: string }).error ?? "refused");
    decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "REJECTED", code: null, text: `Scalper refused the entry: ${error}` });
    return { placed: false, waiting: false, error, blockedByOpenTrade: Boolean((result as { blockedByOpenTrade?: boolean }).blockedByOpenTrade), summary: "" };
  }
  const position = result.position;
  ensureScalperMonitor(state.origin || undefined);
  const entry: SweepJournalEntry = {
    tradeId: position.id, candidateId: candidate.candidateId, setupIds: candidate.setupIds, tradingDate: state.date, configVersion: config.version, direction: candidate.direction, families: candidate.families, tags: candidate.tags, confluence: candidate.confluence,
    entryTime: position.openedAt, status: "OPEN",
    underlying: {
      entry: feas.entry, stop: feas.stop, initialStop: feas.stop, target: feas.target!, risk: feas.risk, rewardRisk: feas.rewardRisk, availableMove: feas.availableMove, availableMoveAtr: feas.availableMoveAtr, atr: feas.atr, obstacle: feas.obstacle ? `${feas.obstacle.label} ${feas.obstacle.price}` : null,
      level: candidate.setup.reference.level, reference: candidate.setup.reference.source, sweepExtreme: candidate.setup.sweepExtreme, sweepRatio: candidate.setup.sweepRatio, signalTime: candidate.setup.signal ? new Date(candidate.setup.signal.time).toISOString() : null,
    },
    option: { symbol: row.symbol, strike: row.strike, optionType: candidate.direction === "CALL" ? "CE" : "PE", expiry: row.expiry, lots: Math.round(position.quantity / lot), quantity: position.quantity, entryPrice: position.entry, premiumStop: position.stop ?? pick.premiumStop, premiumTarget: position.target ?? premiumTarget, maxLoss: pick.maxLoss },
    selection: { regime: second.regime, vix: state.vix?.value ?? null, deltaBand: second.deltaBand, objective: second.objective, reason: second.reason, selected: pick, candidates: second.candidates, refreshedSymbolChanged: changed },
  };
  state.journal.set(entry.tradeId, entry);
  void deps().store.saveJournal(entry.tradeId, entry as unknown as Record<string, unknown>).catch((error: unknown) => console.warn("Sweep Reversal journal write failed:", error instanceof Error ? error.message : error));
  const summary = `Sweep Reversal ${name}: BUY ${row.symbol} × ${position.quantity} @ ₹${position.entry} · NIFTY entry ${feas.entry}, SL ${feas.stop}, target ${feas.target} (${feas.rewardRisk}R) · premium SL ₹${position.stop} · ${second.regime} VIX ${state.vix?.value ?? "n/a"}${changed ? ` · re-ranked on refresh (was ${first.selected.symbol})` : ""}`;
  decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "ACCEPTED", code: null, text: summary });
  return { placed: true, waiting: false, summary, position };
}

type Picked = NonNullable<SelectionResult["selected"]>;
/**
 * Real money: the confirmed setup goes to Groww at EXACTLY the armed lots. If the strategy's risk budget
 * cannot carry that size the trade is refused (never resized); the live service then applies every live
 * limit (daily loss, trades, open positions, order value, reward:risk) and places the Groww stop.
 */
async function placeLiveTrade(input: { arm: { lots: number }; candidate: Candidate; pick: Picked; row: ChainRow; refreshed: ChainSnapshot; first: SelectionResult; second: SelectionResult; changed: boolean; premiumTarget: number; name: string }): Promise<SweepRunResult> {
  const { arm, candidate, pick, row, first, second, changed, premiumTarget, name } = input;
  const config = state.settings.strategy;
  const feas = candidate.feasibility;
  const lossPerLot = pick.lots > 0 ? pick.maxLoss / pick.lots : Infinity;
  const budget = second.riskBudget;
  if (arm.lots * lossPerLot > budget + 0.01) {
    const text = `LIVE refused: ${arm.lots} armed lot(s) of ${pick.symbol} risk ₹${round2(arm.lots * lossPerLot)} at the stop, above the ₹${budget} budget (${second.regime} VIX) — nothing resized`;
    decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "REJECTED", code: "REJ_RISK_TOO_HIGH", text });
    return { placed: false, waiting: false, error: text, summary: "" };
  }
  if (!deps().placeLive) return { placed: false, waiting: false, error: "No live order route", summary: "" };
  const result = await deps().placeLive!({
    symbol: row.symbol, lots: arm.lots, stopLoss: pick.premiumStop, target: premiumTarget, strategy: "SWEEP_REV", setupId: candidate.candidateId,
    source: `AUTO Sweep Reversal NIFTY`, trailRule: "UNDERLYING",
    underlyingLevels: { direction: candidate.direction, entry: feas.entry, stop: feas.stop, target: config.exitAtTarget ? feas.target! : 0, rewardRisk: feas.rewardRisk ?? 0 },
  });
  if (!result.ok) {
    const error = "error" in result ? result.error : "refused";
    decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "REJECTED", code: null, text: `LIVE order not placed: ${error}` });
    return { placed: false, waiting: false, error: `LIVE order not placed: ${error}`, summary: "" };
  }
  const order = result.order;
  const entry: SweepJournalEntry = {
    tradeId: order.id, candidateId: candidate.candidateId, setupIds: candidate.setupIds, tradingDate: state.date, configVersion: config.version, direction: candidate.direction, families: candidate.families, tags: candidate.tags, confluence: candidate.confluence,
    entryTime: order.createdAt, status: "OPEN", live: true,
    underlying: {
      entry: feas.entry, stop: feas.stop, initialStop: feas.stop, target: feas.target!, risk: feas.risk, rewardRisk: feas.rewardRisk, availableMove: feas.availableMove, availableMoveAtr: feas.availableMoveAtr, atr: feas.atr, obstacle: feas.obstacle ? `${feas.obstacle.label} ${feas.obstacle.price}` : null,
      level: candidate.setup.reference.level, reference: candidate.setup.reference.source, sweepExtreme: candidate.setup.sweepExtreme, sweepRatio: candidate.setup.sweepRatio, signalTime: candidate.setup.signal ? new Date(candidate.setup.signal.time).toISOString() : null,
    },
    option: { symbol: row.symbol, strike: row.strike, optionType: candidate.direction === "CALL" ? "CE" : "PE", expiry: row.expiry, lots: arm.lots, quantity: order.quantity, entryPrice: order.price, premiumStop: Number(order.stopLoss ?? pick.premiumStop), premiumTarget: Number(order.target ?? premiumTarget), maxLoss: round2(arm.lots * lossPerLot) },
    selection: { regime: second.regime, vix: state.vix?.value ?? null, deltaBand: second.deltaBand, objective: second.objective, reason: second.reason, selected: pick, candidates: second.candidates, refreshedSymbolChanged: changed },
  };
  state.journal.set(entry.tradeId, entry);
  void deps().store.saveJournal(entry.tradeId, entry as unknown as Record<string, unknown>).catch((error: unknown) => console.warn("Sweep Reversal journal write failed:", error instanceof Error ? error.message : error));
  const summary = `LIVE Sweep Reversal ${name}: BUY ${row.symbol} × ${order.quantity} @ ₹${order.price} (Groww MIS, ${arm.lots} lot(s)) · NIFTY entry ${feas.entry}, SL ${feas.stop}, target ${feas.target} (${feas.rewardRisk}R) · Groww premium SL ₹${order.stopLoss} · ${second.regime} VIX ${state.vix?.value ?? "n/a"}${changed ? ` · re-ranked on refresh (was ${first.selected?.symbol})` : ""}`;
  decide({ id: candidate.candidateId, direction: candidate.direction, tags: candidate.tags, status: "ACCEPTED", code: null, text: summary });
  return { placed: true, waiting: false, summary, live: true, order };
}

/** Exit fills from the scalper complete the journal row (FR-15) and start the cooldown. */
async function onExit(view: PositionView) {
  if (view.trail?.rule !== RULE) return;
  const entry = state.journal.get(view.id);
  const exitAt = view.exitAt ?? new Date(deps().now()).toISOString();
  state.lastExitAt = Date.parse(exitAt) || deps().now();
  if (!entry) return;
  const exitPrice = view.exitValue ?? view.value;
  const charges = optionCharges(entry.option.entryPrice, exitPrice, view.quantity);
  const update = { status: "CLOSED" as const, exitTime: exitAt, exitPrice, exitReason: view.exitReason ?? "EXIT", netPnl: round2((view.realizedPnl ?? (exitPrice - view.entry) * view.quantity) - charges) };
  Object.assign(entry, update);
  void deps().store.saveJournal(entry.tradeId, update, true).catch(() => undefined);
  decide({ id: `EXIT:${entry.tradeId}`, direction: entry.direction, tags: entry.tags, status: "EXITED", code: null, text: `${entry.option.symbol} exited (${update.exitReason}) @ ₹${exitPrice}: net ₹${update.netPnl} after ₹${charges} charges` });
}
const listenerHolder = globalThis as typeof globalThis & { __tradepulseSweepRevExitListener?: () => void };
listenerHolder.__tradepulseSweepRevExitListener?.();
listenerHolder.__tradepulseSweepRevExitListener = onScalperExit((view) => { void onExit(view); });

// ---- dashboard / config ------------------------------------------------------------------------------
export async function sweepReversalDashboard() {
  await ensureSettings();
  await ensureJournal();
  const evaluation = state.evaluation;
  const snapshot = await getScalper().snapshot();
  const journal = [...state.journal.values()].sort((a, b) => Date.parse(b.entryTime) - Date.parse(a.entryTime));
  const closed = journal.filter((entry) => entry.status === "CLOSED" && typeof entry.netPnl === "number");
  const stats = (rows: SweepJournalEntry[]) => {
    const wins = rows.filter((row) => (row.netPnl ?? 0) > 0);
    const losses = rows.filter((row) => (row.netPnl ?? 0) <= 0);
    const gross = (list: SweepJournalEntry[]) => list.reduce((sum, row) => sum + (row.netPnl ?? 0), 0);
    return { trades: rows.length, winRate: rows.length ? round2((wins.length / rows.length) * 100) : null, net: round2(gross(rows)), profitFactor: losses.length && gross(losses) !== 0 ? round2(gross(wins) / Math.abs(gross(losses))) : null, expectancy: rows.length ? round2(gross(rows) / rows.length) : null };
  };
  // FR-24 / 22.6: performance per setup family and per direction.
  const families = ["CALL-PDL", "CALL-4H-L", "PUT-PDH", "PUT-4H-H"];
  return {
    settings: state.settings,
    configHistory: state.history.slice(0, 10),
    lastScanAt: state.lastScanAt ? new Date(state.lastScanAt).toISOString() : null,
    dataIssue: state.dataIssue,
    vix: state.vix,
    levels: evaluation?.levels ?? null,
    references: (evaluation?.references ?? []).map((ref) => ({ ...ref, from: Number.isFinite(ref.from) ? new Date(ref.from).toISOString() : null, until: Number.isFinite(ref.until) ? new Date(ref.until).toISOString() : null, sourceStart: ref.sourceStart ? new Date(ref.sourceStart).toISOString() : null, sourceEnd: ref.sourceEnd ? new Date(ref.sourceEnd).toISOString() : null })),
    fourHourDisabled: evaluation?.fourHourDisabled ?? null,
    indicators: evaluation?.snapshot ?? null,
    setups: (evaluation?.setups ?? []).filter((setup) => setup.state !== "IDLE" || setup.events.length > 1).map((setup) => ({ ...setup, events: setup.events.slice(-6) })),
    candidates: evaluation?.candidates ?? [],
    lastSelection: state.lastSelection,
    positions: snapshot.positions.filter((position) => position.trail?.rule === RULE),
    journal: journal.slice(0, 100),
    performance: { all: stats(closed), byFamily: Object.fromEntries(families.map((family) => [family, stats(closed.filter((row) => row.families.includes(family)))])), byDirection: { CALL: stats(closed.filter((row) => row.direction === "CALL")), PUT: stats(closed.filter((row) => row.direction === "PUT")) } },
    decisions: state.decisions.slice(0, 80),
    entryWindow: `${minutesToHhmm(state.settings.strategy.entryStartMinutes)}-${minutesToHhmm(state.settings.strategy.entryEndMinutes)} IST · exit ${minutesToHhmm(state.settings.strategy.exitMinutes)}`,
  };
}

/** Change the configuration (no code change). Refused while a Sweep Reversal position is open (Appendix B). */
export async function setSweepReversalConfig(input: { strategy?: Record<string, unknown>; selector?: Record<string, unknown> }) {
  await ensureSettings();
  const open = (await getScalper().snapshot()).positions.some((position) => position.status === "OPEN" && position.trail?.rule === RULE);
  if (open) throw new Error("A Sweep Reversal position is open: the strategy version cannot change until it exits.");
  const strategy = sweepConfig({ ...state.settings.strategy, ...(input.strategy ?? {}) } as Record<string, unknown>);
  const selector = selectorConfig({ ...state.settings.selector, ...(input.selector ?? {}) } as Record<string, unknown>);
  // Any change is a new configuration version.
  const changed = JSON.stringify({ ...strategy, version: "" }) !== JSON.stringify({ ...state.settings.strategy, version: "" }) || JSON.stringify(selector) !== JSON.stringify(state.settings.selector);
  if (changed && strategy.version === state.settings.strategy.version) {
    const [major, minor, patch] = strategy.version.split(".").map((part) => Number(part) || 0);
    strategy.version = `${major}.${minor}.${patch + 1}`;
  }
  state.history = [{ at: new Date(deps().now()).toISOString(), settings: state.settings }, ...state.history].slice(0, 20);
  state.settings = { strategy, selector };
  await deps().store.saveConfig(state.settings, state.history).catch(() => undefined);
  decide({ id: `CONFIG:${strategy.version}`, status: "INFO", code: null, text: `Configuration ${strategy.version} saved` });
  return state.settings;
}

export function sweepReversalSettingsNow() { return state.settings; }
export function lastSweepReversalScanAt() { return state.lastScanAt; }

export function configureSweepReversalRunner(input: { origin?: string; deps?: SweepDeps }) {
  if (input.origin) state.origin = input.origin;
  if (!state.origin) state.origin = process.env.SCALPER_MONITOR_ORIGIN ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`;
  if (input.deps) state.deps = input.deps;
}

/** Tests only. */
export function resetSweepReversalRunner() { Object.assign(state, fresh()); }
export type { Candidate };
