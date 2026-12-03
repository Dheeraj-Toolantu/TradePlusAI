import {
  evaluateAllLevels, istDateOf, istMinutesOf, normaliseCandles, previousDayLevels, rankScore, validateEntry,
  type PdlBfCandle, type PdlBfConfig, type PdlBfContractInfo, type PdlBfSetup, type TradeStatus,
} from "./pdl-bf-engine";
import { journalEntryOnFill, journalExitUpdate, performanceStats, type PdlBfJournalEntry, type PdlBfPerformance } from "./pdl-bf-journal";

/**
 * Historical replay of PDL-BF (spec 14) on each contract's own 5-minute premium candles.
 *
 *  1. PDL only from the prior completed session of the same contract.
 *  2. Breakdown and confirmation use only candles that had completed at that time (the live engine).
 *  3. Entry no earlier than the next candle: its OPEN plus slippage (the executable-price assumption).
 *  4. SL = confirmation low; target from the simulated fill; quantity from the ₹ risk budget.
 *  5. Same-candle SL and target: OHLC cannot say which came first, so the STOP is assumed first
 *     (conservative, documented). A candle opening through the stop exits at that open (gap).
 *  6. One position at a time, the daily trade cap and loss limit, 15:30 IST square-off.
 *  7. Brokerage, STT, exchange charges, SEBI, stamp duty and GST; slippage on entry and exit.
 */
export type BacktestContract = { contract: PdlBfContractInfo; candles: PdlBfCandle[] };
export type BacktestEvent = { date: string; symbol: string; state: string; text: string };
export type PdlBfBacktestResult = {
  days: string[];
  breakdowns: number;
  confirmedSetups: number;
  skipped: Array<{ date: string; symbol: string; reason: string }>;
  trades: PdlBfJournalEntry[];
  performance: PdlBfPerformance;
  assumptions: string[];
};

const round2 = (value: number) => Math.round(value * 100) / 100;
const SQUARE_OFF_MINUTES = 15 * 60 + 30;

type Signal = { setup: PdlBfSetup; entryCandle: PdlBfCandle; candles: PdlBfCandle[]; item: BacktestContract };

function simulateExit(candles: PdlBfCandle[], from: number, entry: number, stop: number, target: number, slip: number, intervalMs: number) {
  let high = entry; let low = entry;
  for (let index = from; index < candles.length; index += 1) {
    const candle = candles[index];
    const minutes = istMinutesOf(candle.time);
    if (minutes >= SQUARE_OFF_MINUTES) {
      const previous = candles[index - 1] ?? candle;
      return { price: previous.close * (1 - slip), time: candle.time, reason: "SQUARE_OFF_15_30", high, low };
    }
    if (index > from && candle.open <= stop) return { price: candle.open * (1 - slip), time: candle.time, reason: "STOPLOSS_HIT_GAP", high: Math.max(high, candle.open), low: Math.min(low, candle.open) };
    high = Math.max(high, candle.high); low = Math.min(low, candle.low);
    const hitStop = candle.low <= stop;
    const hitTarget = candle.high >= target;
    if (hitStop) return { price: stop * (1 - slip), time: candle.time + intervalMs, reason: hitTarget ? "STOPLOSS_HIT_SAME_CANDLE_AS_TARGET" : "STOPLOSS_HIT", high, low };
    if (hitTarget) return { price: target * (1 - slip), time: candle.time + intervalMs, reason: "TARGET_HIT", high, low };
  }
  const last = candles.at(-1)!;
  return { price: last.close * (1 - slip), time: last.time + intervalMs, reason: "SQUARE_OFF_END_OF_DATA", high, low };
}

export function backtestPdlBf(input: { contracts: BacktestContract[]; config: PdlBfConfig; capital?: number }): PdlBfBacktestResult {
  const { config } = input;
  const intervalMs = config.timeframeMinutes * 60_000;
  const slip = config.slippagePct / 100;
  const prepared = input.contracts.map((item) => ({ ...item, candles: normaliseCandles(item.candles) }));
  const allDays = [...new Set(prepared.flatMap((item) => item.candles.map((candle) => istDateOf(candle.time))))].sort();
  const days = allDays.slice(1);
  const trades: PdlBfJournalEntry[] = [];
  const skipped: PdlBfBacktestResult["skipped"] = [];
  let breakdowns = 0; let confirmedSetups = 0;

  for (const day of days) {
    const sessionPrev = allDays[allDays.indexOf(day) - 1];
    let tradesToday = 0; let realizedToday = 0; let busyUntil = -Infinity;
    const tradeMap = new Map<string, Record<string, TradeStatus>>();
    const done = new Set<string>();
    // Process the day: repeatedly find the earliest pending entry across contracts.
    for (let guard = 0; guard < 200; guard += 1) {
      const signals: Signal[] = [];
      for (const item of prepared) {
        const dayCandles = item.candles.filter((candle) => istDateOf(candle.time) === day);
        if (!dayCandles.length || (item.contract.expiry && item.contract.expiry < day)) continue;
        const levels = previousDayLevels(item.candles.filter((candle) => istDateOf(candle.time) <= day), day, config, sessionPrev);
        if (!levels.ok) continue;
        // PDL and previous-4H-low setups (the 4H morning level needs the previous session's candles).
        const setups = evaluateAllLevels({ contract: item.contract, levels: levels.levels, candles: item.candles.filter((candle) => istDateOf(candle.time) <= day), now: dayCandles.at(-1)!.time + intervalMs, config, trades: tradeMap.get(item.contract.symbol) ?? {} });
        if (guard === 0) {
          breakdowns += setups.filter((setup) => setup.breakdownTime !== null).length;
          confirmedSetups += setups.filter((setup) => setup.confirmation !== null).length;
        }
        for (const setup of setups) {
          if (!setup.confirmation || done.has(setup.setupId) || tradeMap.get(item.contract.symbol)?.[setup.setupId]) continue;
          const entryCandle = dayCandles.find((candle) => candle.time === setup.entryWindowStart);
          if (!entryCandle) { done.add(setup.setupId); skipped.push({ date: day, symbol: item.contract.symbol, reason: "NO_ENTRY_CANDLE" }); continue; }
          signals.push({ setup, entryCandle, candles: dayCandles, item });
        }
      }
      if (!signals.length) break;
      const earliest = Math.min(...signals.map((signal) => signal.entryCandle.time));
      const batch = signals.filter((signal) => signal.entryCandle.time === earliest)
        .sort((a, b) => rankScore({ setup: b.setup, quote: quoteOf(b) }, config.ranking) - rankScore({ setup: a.setup, quote: quoteOf(a) }, config.ranking));
      let taken = false;
      for (const signal of batch) {
        done.add(signal.setup.setupId);
        if (taken || earliest < busyUntil) { skipped.push({ date: day, symbol: signal.item.contract.symbol, reason: taken ? "RANKED_LOWER" : "POSITION_ALREADY_OPEN" }); continue; }
        const setup = { ...signal.setup, state: "ENTRY_PENDING" as const };
        const open = signal.entryCandle.open;
        const decision = validateEntry(setup, { ltp: open, bid: open, ask: open * (1 + slip), volume: Infinity, openInterest: Infinity, at: earliest }, earliest, config, { tradesToday, realizedToday, availableFunds: input.capital ?? 1e12 });
        if (!decision.ok) { skipped.push({ date: day, symbol: signal.item.contract.symbol, reason: decision.reason }); continue; }
        const plan = decision.plan;
        const fill = round2(plan.entryReference);
        const from = signal.candles.indexOf(signal.entryCandle);
        const exit = simulateExit(signal.candles, from, fill, plan.stopLoss, plan.target, slip, intervalMs);
        const entry = journalEntryOnFill(setup, { tradeId: `BT-${setup.setupId}`, entryTime: earliest, entryPrice: fill, quantity: plan.quantity, lots: plan.lots, stopLoss: plan.stopLoss, target: plan.target, entryReference: open, mode: "BACKTEST", notes: `ranked by ${config.ranking}` }, earliest);
        const row = { ...entry, ...journalExitUpdate(entry, { exitTime: exit.time, exitPrice: exit.price, exitReason: exit.reason, highestPremium: exit.high, lowestPremium: exit.low, exchange: signal.item.contract.underlying === "SENSEX" ? "BSE" : "NSE" }, exit.time) } as PdlBfJournalEntry;
        trades.push(row);
        tradesToday += 1;
        realizedToday += row.netPnl ?? 0;
        busyUntil = exit.time;
        const status: TradeStatus = { state: /TARGET/.test(exit.reason) ? "TARGET_HIT" : /STOP/.test(exit.reason) ? "STOPLOSS_HIT" : "CLOSED", exitAt: exit.time };
        tradeMap.set(signal.item.contract.symbol, { ...(tradeMap.get(signal.item.contract.symbol) ?? {}), [setup.setupId]: status });
        taken = true;
      }
    }
  }
  return {
    days, breakdowns, confirmedSetups, skipped, trades, performance: performanceStats(trades),
    assumptions: [
      "Entry at the open of the candle after the confirmation candle, plus slippage (never the confirmation close).",
      "When one candle touches both the stop and the target, the stop is assumed to fill first (conservative).",
      "A candle opening at or below the stop exits at that open (gap through the stop).",
      `Slippage ${config.slippagePct}% per side; NSE/BSE intraday option charges (₹40 brokerage, 0.1% STT on sell, exchange, SEBI, stamp, GST).`,
      "Positions still open at 15:30 IST are squared off at the last completed candle's close.",
      "Liquidity filters (volume, OI, spread) are not applied in the backtest: historical candles carry no quotes.",
    ],
  };
}

function quoteOf(signal: Signal) {
  const open = signal.entryCandle.open;
  return { ltp: open, bid: open, ask: open, volume: signal.setup.confirmation?.volume ?? 0, openInterest: 0, at: signal.entryCandle.time };
}
