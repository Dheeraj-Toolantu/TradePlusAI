import { hedge15Config, HEDGE_15M_INDICES, HEDGE_DAILY_LOSS, selectHedge, type Hedge15Config, type HedgeLegPick, type HedgeSelection } from "../../../../services/strategy/src/hedge-15m/hedge-selector";
import { optionCharges } from "../../../../services/strategy/src/pdl-bf/pdl-bf-engine";
import { onScalperExit, valueOption, type PositionView, type ScalperContract, type ScalperPlan } from "../../../../services/paper-trading/src/smart-scalper";
import { readSafeModeState } from "../../../../services/execution/src/safe-mode";
import { getScalper } from "../scalper-instance";
import { ensureScalperMonitor } from "../scalper-monitor";
import { istClock } from "../underlyings";
import { parallelIgnoreRules } from "../vwap-auto-trader";
import { liveHedgeChain } from "./live-chain";
import { firestoreHedge15Store, type Hedge15Store } from "./store";

/**
 * 15-Min Opening Hedge (HEDGE_15M), PAPER ONLY, on the Smart Scalper.
 *
 * live.ts calls runHedge15 for NIFTY, BANKNIFTY and SENSEX as soon as the first strikes trade on Groww's WebSocket;
 * the auto-trader's timed passes are the fallback with REST prices. Inside the entry window (09:15 up to 09:20 IST) it picks the best call-put pair (hedge-selector) and buys both, 3 lots
 * each. Up to `maxTrades` (5) hedges per index per day: the next one once both legs of the last are closed. Each leg has its own stop (−5 points) and target (+10 points) from its fill;
 * the Scalper monitor closes them, and closes whatever is left 15 minutes after entry.
 * If the second leg is refused the first is sold at once: it never leaves half a hedge open.
 */
export type HedgeChain = { spot: number; contracts: ScalperContract[]; updatedAt: number };
export type Hedge15Deps = {
  chain(underlying: string): Promise<HedgeChain | null>;
  /** True once the index has a candle from today's session (false on exchange holidays). */
  tradedToday(underlying: string): Promise<boolean>;
  now(): number;
  safety(): string | null;
  store: Hedge15Store;
  slippagePct: number;
};
export type HedgeLegRecord = { positionId: string; symbol: string; type: "CE" | "PE"; strike: number; lots: number; quantity: number; entry: number; stop: number; target: number; status: "OPEN" | "CLOSED"; exitTime?: string; exitPrice?: number; exitReason?: string; netPnl?: number };
export type HedgeRecord = { id: string; tradingDate: string; underlying: string; entryTime: string; spot: number; score: number; status: "OPEN" | "CLOSED" | "CANCELLED"; legs: HedgeLegRecord[]; netPnl: number | null };
export type HedgeRunResult = { placed: boolean; waiting: boolean; blockedByOpenTrade?: boolean; error?: string; summary: string; position?: PositionView; selection?: HedgeSelection };

type Read = { at: string; status: "PLACED" | "WAITING" | "BLOCKED" | "PREVIEW"; text: string; selection: HedgeSelection | null };
type State = { deps: Hedge15Deps | null; origin: string; config: Hedge15Config; loaded: boolean; journalLoaded: boolean; journal: Map<string, HedgeRecord>; reads: Record<string, Read>; running: Set<string> };
const fresh = (): State => ({ deps: null, origin: "", config: hedge15Config(), loaded: false, journalLoaded: false, journal: new Map(), reads: {}, running: new Set() });
const holder = globalThis as typeof globalThis & { __tradepulseHedge15?: State; __tradepulseHedge15ExitListener?: () => void };
const state = (holder.__tradepulseHedge15 ??= fresh());

const RULE = "HEDGE_15M" as const;
const MAX_CHAIN_AGE_MS = 30_000;
/** With the WebSocket connected, the slower REST chain is not used for the first seconds of the window. */
const LIVE_FIRST_SECONDS = 10;
const round2 = (value: number) => Math.round(value * 100) / 100;
const norm = (value: string) => value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
const istDate = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const exchangeOf = (underlying: string) => (underlying === "SENSEX" ? "BSE" as const : "NSE" as const);

function defaultDeps(): Hedge15Deps {
  const read = (path: string) => fetch(`${state.origin}${path}`, { cache: "no-store", signal: AbortSignal.timeout(12_000) }).then((response) => (response.ok ? response.json() : null)).catch(() => null);
  return {
    chain: async (underlying) => {
      const body = await read(`/api/option-chain?symbol=${encodeURIComponent(underlying)}&full=1`) as { spot?: number; expiry?: string; contracts?: ScalperContract[]; updatedAt?: string } | null;
      if (!body || !Array.isArray(body.contracts) || !(Number(body.spot) > 0)) return null;
      return { spot: Number(body.spot), contracts: body.contracts.map((row) => ({ ...row, expiry: row.expiry || String(body.expiry ?? "") })), updatedAt: Date.parse(String(body.updatedAt ?? "")) || 0 };
    },
    tradedToday: async (underlying) => {
      const today = istDate(Date.now());
      const body = await read(`/api/market-data/history?provider=groww&symbol=${encodeURIComponent(underlying)}&timeframe=1m&period=day&date=${today}`) as { candles?: Array<{ time: number }> } | null;
      return Array.isArray(body?.candles) && body!.candles.some((bar) => { const ms = Number(bar.time) * 1000; return istDate(ms) === today && istClock(ms).minutes >= 9 * 60 + 15; });
    },
    now: () => Date.now(),
    safety: () => { const safety = readSafeModeState(); return safety.killSwitch ? `KILL_SWITCH_ACTIVE: ${safety.killSwitchReason}` : safety.safeMode ? `SAFE_MODE_ACTIVE: ${safety.safeModeReason}` : null; },
    store: firestoreHedge15Store,
    slippagePct: Number(process.env.SCALPER_SLIPPAGE_PCT ?? 0.3) / 100,
  };
}
const deps = () => (state.deps ??= defaultDeps());

async function ensureLoaded() {
  if (!state.loaded) {
    try { const saved = await deps().store.loadConfig(); if (saved) state.config = hedge15Config(saved); state.loaded = true; } catch { /* defaults; retried next time */ }
  }
  if (!state.journalLoaded) {
    try { for (const row of await deps().store.listJournal(200)) if (!state.journal.has(String(row.id))) state.journal.set(String(row.id), row as unknown as HedgeRecord); state.journalLoaded = true; } catch { /* retried next time */ }
  }
}
const save = (record: HedgeRecord) => { void deps().store.saveJournal(record.id, record).catch((error: unknown) => console.warn("15-Min Hedge journal write failed:", error instanceof Error ? error.message : error)); };
const windowText = (config: Hedge15Config) => `${hhmm(config.entryStartMinutes)}-${hhmm(config.entryEndMinutes)} IST`;

const inWindow = (ms: number, config: Hedge15Config) => { const { minutes } = istClock(ms); return minutes >= config.entryStartMinutes && minutes < config.entryEndMinutes; };

/** One pass for one index. Without `place` it only previews the strikes (any time of day). */
export async function runHedge15(underlying: string, options: { place: boolean } = { place: true }): Promise<HedgeRunResult> {
  underlying = underlying.toUpperCase();
  if (!(HEDGE_15M_INDICES as readonly string[]).includes(underlying)) return { placed: false, waiting: false, error: "The 15-Min Hedge trades NIFTY, BANKNIFTY and SENSEX options only.", summary: "" };
  if (state.running.has(underlying)) return { placed: false, waiting: true, summary: `15-Min Hedge ${underlying}: a scan is already running` };
  state.running.add(underlying);
  try { return await run(underlying, options.place); } finally { state.running.delete(underlying); }
}

const hedgesOf = (underlying: string, now: number) => [...state.journal.values()].filter((item) => item.underlying === underlying && item.tradingDate === istDate(now)).sort((a, b) => Date.parse(a.entryTime) - Date.parse(b.entryTime));
/** A refused leg ends the day for that index: buying and selling back again would only cost money. */
const finished = (hedges: HedgeRecord[], config: Hedge15Config) => hedges.length >= config.maxTrades || hedges.some((item) => item.status === "CANCELLED");

async function run(underlying: string, place: boolean): Promise<HedgeRunResult> {
  await ensureLoaded();
  const config = state.config;
  const now = deps().now();
  const note = (status: Read["status"], text: string, selection: HedgeSelection | null = null) => { state.reads[underlying] = { at: new Date(now).toISOString(), status, text, selection: selection ?? state.reads[underlying]?.selection ?? null }; };
  const wait = (text: string, selection?: HedgeSelection): HedgeRunResult => { note("WAITING", text, selection ?? null); return { placed: false, waiting: true, summary: `15-Min Hedge ${underlying}: ${text}`, selection }; };
  const block = (text: string, extra: Partial<HedgeRunResult> = {}): HedgeRunResult => { note("BLOCKED", text, extra.selection ?? null); return { placed: false, waiting: false, error: text, summary: "", ...extra }; };
  const today = hedgesOf(underlying, now);
  const id = `HEDGE15-${istDate(now)}-${underlying}${today.length ? `-${today.length + 1}` : ""}`;
  const ignoreRules = parallelIgnoreRules(RULE);
  const scalper = getScalper();

  if (place) {
    // Cheap checks first: outside the window nothing is fetched.
    if (!config.indices.includes(underlying)) return wait("this index is switched off in the strategy settings");
    const { weekday, minutes } = istClock(now);
    const open = today.find((item) => item.status === "OPEN");
    if (open) return wait(`hedge ${today.length} of ${config.maxTrades} is open (${open.legs.filter((leg) => leg.status === "OPEN").map((leg) => leg.symbol).join(" + ")})`);
    if (today.some((item) => item.status === "CANCELLED")) return wait("a hedge was cancelled today (one leg was refused); next one on the next trading day");
    if (today.length && (finished(today, config) || minutes >= config.entryEndMinutes)) return wait(`${today.length} of ${config.maxTrades} hedges closed today (net ₹${round2(today.reduce((sum, item) => sum + (item.netPnl ?? 0), 0))}); next one on the next trading day`);
    if (weekday === 0 || weekday === 6 || minutes < config.entryStartMinutes || minutes >= config.entryEndMinutes) {
      // After the window keep today's reason for not trading on screen.
      const last = state.reads[underlying];
      const missed = last && minutes >= config.entryEndMinutes && istDate(Date.parse(last.at)) === istDate(now) && inWindow(Date.parse(last.at), config) && last.status !== "PREVIEW" ? last.text : null;
      if (missed) return { placed: false, waiting: true, summary: `15-Min Hedge ${underlying}: no hedge today (${missed})` };
      return wait(`entries only ${windowText(config)} on trading days`);
    }
    const safety = deps().safety();
    if (safety) return block(`Entry blocked: ${safety}`);
    const other = await scalper.currentEngineTrade((position) => position.trail?.rule !== RULE && !(position.trail && ignoreRules.includes(position.trail.rule)));
    if (other) return block(`Another strategy's trade is open (BUY ${other.label}): run the strategies in parallel to allow both`, { blockedByOpenTrade: true });
  }

  const live = place ? liveHedgeChain(underlying, now) : null;
  const sinceStart = istClock(now).minutes * 60 + new Date(now).getUTCSeconds() - config.entryStartMinutes * 60;
  if (live && !live.ready && sinceStart < LIVE_FIRST_SECONDS) return wait("live feed connected: waiting for the first trades");
  const [chain, traded] = live?.ready ? [live.chain, true] : await Promise.all([deps().chain(underlying).catch(() => null), place ? deps().tradedToday(underlying).catch(() => false) : Promise.resolve(true)]);
  if (!chain || deps().now() - chain.updatedAt > MAX_CHAIN_AGE_MS) return place ? wait("option chain unavailable or stale; retrying next minute") : block("Option chain unavailable or stale");
  if (!traded) return wait("no index candle from today's session yet (just opened, or an exchange holiday)");
  const selection = selectHedge({ spot: chain.spot, rows: chain.contracts, now, config, slippagePct: deps().slippagePct });
  if (!selection.ok || !selection.best) return wait(selection.reason, selection);
  const { call, put, score } = selection.best;
  if (!place) { const text = `Preview: BUY ${call.symbol} + ${put.symbol}, ${config.lots} lots each`; note("PREVIEW", text, selection); return { placed: false, waiting: true, summary: text, selection }; }
  // The chain fetch takes time: never enter after the window has closed.
  if (istClock(deps().now()).minutes >= config.entryEndMinutes) return wait(`entries only ${windowText(config)} on trading days`, selection);

  const buy = (leg: HedgeLegPick) => {
    const row = chain.contracts.find((item) => norm(item.symbol) === norm(leg.symbol))!;
    const quantity = config.lots * leg.lotSize;
    const plan: ScalperPlan = {
      kind: "HEDGE", side: leg.type, lots: config.lots, quantity,
      legs: [{ symbol: row.symbol, contract: row.contract, strike: row.strike, side: "BUY", price: leg.ask, valuation: valueOption(row, chain.spot) }],
      entry: leg.ask, stop: round2(leg.ask - config.stopPoints), target: round2(leg.ask + config.targetPoints),
      riskPerLot: round2(config.stopPoints * leg.lotSize), rewardPerLot: round2(config.targetPoints * leg.lotSize), riskReward: round2(config.targetPoints / config.stopPoints),
      spot: { entry: chain.spot, stop: 0, target: 0 }, maxHoldMinutes: config.holdMinutes,
      reason: `15-Min Hedge ${underlying}: ${call.strike} CE + ${put.strike} PE at spot ${chain.spot} (score ${score}); SL ${config.stopPoints} / target ${config.targetPoints} points a leg, time exit ${config.holdMinutes} min`,
      trail: { rule: RULE, costPerUnit: round2(optionCharges(leg.ask, leg.ask, quantity, exchangeOf(underlying)) / quantity) },
      risk: { maxEntry: round2(leg.ask * 1.02), maxTarget: 0, minRiskReward: 0, stopGap: (row.tickSize || 0.05) * 2, feesAtStopPerLot: optionCharges(leg.ask, leg.ask - config.stopPoints, leg.lotSize, exchangeOf(underlying)), lotSize: leg.lotSize, fixedLots: config.lots, premiumPoints: { stop: config.stopPoints, target: config.targetPoints } },
    };
    return scalper.place(underlying, plan, chain.contracts, { setupId: `${id}-${leg.type}`, settings: { maxDailyLoss: HEDGE_DAILY_LOSS, maxTrades: 20 }, ignoreRules });
  };
  const legs: Array<{ pick: HedgeLegPick; position: PositionView }> = [];
  for (const pick of [call, put]) {
    const result = await buy(pick);
    if (result.placed && "position" in result && result.position) { legs.push({ pick, position: result.position }); continue; }
    const error = String((result as { error?: string }).error ?? "refused");
    if (!legs.length) return block(`Hedge not placed: ${error}`, { selection, blockedByOpenTrade: Boolean((result as { blockedByOpenTrade?: boolean }).blockedByOpenTrade) });
    // The second leg was refused: sell the first one, a hedge is both legs or nothing.
    const record: HedgeRecord = { id, tradingDate: istDate(now), underlying, entryTime: new Date(now).toISOString(), spot: chain.spot, score, status: "CANCELLED", legs: [], netPnl: null };
    state.journal.set(id, record);
    const first = legs[0].position;
    await scalper.exit(underlying, [first.id], chain.contracts, "HEDGE_LEG_REFUSED");
    save(record);
    return block(`Hedge cancelled: ${pick.symbol} was refused (${error}) and ${first.label} was sold back`, { selection });
  }
  ensureScalperMonitor(state.origin || undefined);
  const record: HedgeRecord = {
    id, tradingDate: istDate(now), underlying, entryTime: legs[0].position.openedAt, spot: chain.spot, score, status: "OPEN", netPnl: null,
    legs: legs.map(({ pick, position }) => ({ positionId: position.id, symbol: pick.symbol, type: pick.type, strike: pick.strike, lots: config.lots, quantity: position.quantity, entry: position.entry, stop: position.stop ?? 0, target: position.target ?? 0, status: "OPEN" })),
  };
  state.journal.set(id, record);
  save(record);
  const summary = `15-Min Hedge ${underlying} (${today.length + 1} of ${config.maxTrades}): ${record.legs.map((leg) => `BUY ${leg.symbol} × ${leg.quantity} @ ₹${leg.entry} (SL ₹${leg.stop} · T ₹${leg.target})`).join(" + ")} · time exit ${config.holdMinutes} min`;
  note("PLACED", summary, selection);
  return { placed: true, waiting: false, summary, position: legs[0].position, selection };
}

/** For live.ts: the settings, the indices that are done for today, and those with a hedge open now. */
export async function hedge15Settings(now: number) {
  await ensureLoaded();
  const pick = (test: (hedges: HedgeRecord[]) => boolean): string[] => HEDGE_15M_INDICES.filter((index) => test(hedgesOf(index, now)));
  return { config: state.config, done: pick((hedges) => finished(hedges, state.config)), open: pick((hedges) => hedges.some((item) => item.status === "OPEN")) };
}
export const readHedgeChain = (underlying: string) => { state.origin ||= process.env.SCALPER_MONITOR_ORIGIN ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`; return deps().chain(underlying).catch(() => null); };

/** Exit fills complete the journal; the hedge is closed when both legs are. */
async function onExit(view: PositionView) {
  if (view.trail?.rule !== RULE) return;
  await ensureLoaded();
  const record = [...state.journal.values()].find((item) => item.legs.some((leg) => leg.positionId === view.id));
  const leg = record?.legs.find((item) => item.positionId === view.id);
  if (!record || !leg) return;
  const exitPrice = view.exitValue ?? view.value;
  Object.assign(leg, { status: "CLOSED", exitTime: view.exitAt, exitPrice, exitReason: view.exitReason ?? "EXIT", netPnl: round2((view.realizedPnl ?? 0) - optionCharges(view.entry, exitPrice, view.quantity, exchangeOf(record.underlying))) });
  if (record.legs.every((item) => item.status === "CLOSED")) Object.assign(record, { status: "CLOSED", netPnl: round2(record.legs.reduce((sum, item) => sum + (item.netPnl ?? 0), 0)) });
  save(record);
}
holder.__tradepulseHedge15ExitListener?.();
holder.__tradepulseHedge15ExitListener = onScalperExit((view) => { void onExit(view); });

export async function hedge15Dashboard() {
  await ensureLoaded();
  const positions = (await getScalper().snapshot()).positions.filter((position) => position.trail?.rule === RULE);
  const journal = [...state.journal.values()].sort((a, b) => Date.parse(b.entryTime) - Date.parse(a.entryTime));
  const closed = journal.filter((item) => item.status === "CLOSED");
  const wins = closed.filter((item) => (item.netPnl ?? 0) > 0).length;
  return {
    config: state.config, entryWindow: windowText(state.config), reads: state.reads, positions, journal: journal.slice(0, 60),
    stats: { hedges: closed.length, winRate: closed.length ? round2(wins / closed.length * 100) : null, net: round2(closed.reduce((sum, item) => sum + (item.netPnl ?? 0), 0)) },
  };
}

export async function setHedge15Config(input: Record<string, unknown>) {
  await ensureLoaded();
  if ((await getScalper().snapshot()).positions.some((position) => position.trail?.rule === RULE)) throw new Error("A 15-Min Hedge is open: change the settings after it has closed.");
  const next = hedge15Config({ ...state.config, ...input });
  await deps().store.saveConfig(next);
  state.config = next;
  return next;
}

export function configureHedge15Runner(input: { origin?: string; deps?: Hedge15Deps }) {
  if (input.origin) state.origin = input.origin;
  if (input.deps) state.deps = input.deps;
}
/** Tests only. */
export function resetHedge15Runner() { Object.assign(state, fresh()); }
