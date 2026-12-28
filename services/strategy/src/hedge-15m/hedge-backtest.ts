import { estimateHalfSpread } from "../option-spread";
import { optionCharges } from "../pdl-bf/pdl-bf-engine";
import { bs, yearsToExpiry } from "../sweep-reversal/option-selector";
import { HEDGE_DAILY_LOSS, selectHedge, type Hedge15Config, type HedgeRow } from "./hedge-selector";

/**
 * Historical replay of the 15-Min Opening Hedge on 1-minute option candles. Pure functions, no I/O.
 *
 *  - Entry: each minute of the entry window in turn (09:15 .. 09:19), as the live server does, with the live
 *    strike picker. It sees only what was known then: that minute's OPEN of the index and of each contract,
 *    and the open interest of the last completed candle. IV and delta are solved from the premium.
 *  - Fill: estimated ask + slippage, rounded up to a tick; stop and target are points from that fill.
 *  - Exit: stop, target, or the first open at / after the time exit; then slippage and all charges.
 *  - Up to `maxTrades` hedges per index a day: the next entry is the first minute after both legs have closed,
 *    still inside the window, and none once the day's loss limit is reached (as live).
 *  - A 1-minute candle that touches both the stop and the target does not say which came first. The main result
 *    assumes the STOP (worst case); `netIfTargetFirst` assumes the target. The truth lies between the two.
 */
export type HedgeBar = { time: number; open: number; high: number; low: number; close: number; volume?: number | null; oi?: number | null };
export type HedgeBacktestContract = { symbol: string; type: "CE" | "PE"; strike: number; expiry: string; lotSize: number; bars: HedgeBar[] };
export type HedgeBacktestDay = { date: string; underlying: string; spot: HedgeBar[]; contracts: HedgeBacktestContract[] };

export type BacktestLeg = {
  symbol: string; type: "CE" | "PE"; strike: number; quantity: number; entry: number; stop: number; target: number;
  exit: number; exitTime: number; reason: "TARGET" | "STOP" | "TIME"; net: number; charges: number;
  /** The stop and the target were inside the same candle: the order is unknown. */
  ambiguous: boolean; netIfTargetFirst: number;
};
export type BacktestHedge = { date: string; underlying: string; entryTime: number; spot: number; score: number; legs: [BacktestLeg, BacktestLeg]; net: number; charges: number; netIfTargetFirst: number };
export type HedgeStats = {
  hedges: number; wins: number; winRate: number | null; net: number; charges: number; average: number | null; best: number | null; worst: number | null;
  maxDrawdown: number; netIfTargetFirst: number; ambiguousLegs: number; exits: { target: number; stop: number; time: number };
};
export type HedgeBacktestResult = { trades: BacktestHedge[]; skipped: Array<{ date: string; underlying: string; reason: string }>; total: HedgeStats; byIndex: Record<string, HedgeStats>; entryMinutes: Record<string, number> };

const TICK = 0.05;
const IST_S = 330 * 60;
const round2 = (value: number) => Math.round(value * 100) / 100;
const minuteOf = (epochS: number) => Math.floor((epochS + IST_S) / 60) % 1440;
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const buyFill = (price: number, slip: number) => round2(Math.ceil(price * (1 + slip) / TICK - 1e-9) * TICK);
const sellFill = (price: number, slip: number) => Math.max(round2(Math.floor(price * (1 - slip) / TICK + 1e-9) * TICK), TICK);

/** IV (%) that gives this premium, or 0 when none does (premium below intrinsic value). */
export function impliedVol(type: "CE" | "PE", spot: number, strike: number, years: number, premium: number) {
  let low = 1; let high = 200;
  if (bs(type, spot, strike, years, low).price > premium || bs(type, spot, strike, years, high).price < premium) return 0;
  for (let step = 0; step < 40; step += 1) { const mid = (low + high) / 2; if (bs(type, spot, strike, years, mid).price < premium) low = mid; else high = mid; }
  return round2((low + high) / 2);
}

function rowsAt(day: HedgeBacktestDay, time: number, spot: number): HedgeRow[] {
  const rows = day.contracts.flatMap((contract): HedgeRow[] => {
    const at = contract.bars.findIndex((bar) => bar.time === time);
    const bar = contract.bars[at];
    if (!bar || !(bar.open > 0) || !((bar.volume ?? 0) > 0)) return []; // not traded in this minute
    const years = yearsToExpiry(contract.expiry, time * 1000);
    const iv = impliedVol(contract.type, spot, contract.strike, years, bar.open);
    return [{
      symbol: contract.symbol, contract: contract.type === "CE" ? "CALL" : "PUT", expiry: contract.expiry, strike: contract.strike, premium: bar.open, ask: round2(bar.open + estimateHalfSpread(bar.open, iv, TICK)),
      // The last completed candle's OI; at the first candle of the data, its own (OI barely moves in a minute).
      openInterest: Number(contract.bars[at - 1]?.oi ?? bar.oi ?? 0), volume: 1, iv, delta: iv > 0 ? bs(contract.type, spot, contract.strike, years, iv).delta : 0, lotSize: contract.lotSize, tickSize: TICK,
    }];
  });
  // Without any OI in the feed the liquidity checks cannot be applied: treat every strike alike.
  return rows.some((row) => row.openInterest > 0) ? rows : rows.map((row) => ({ ...row, openInterest: 1 }));
}

function walk(bars: HedgeBar[], from: number, levels: { stop: number; target: number }, exitBy: number, targetFirst: boolean) {
  let last: HedgeBar | null = null;
  for (const bar of bars) {
    if (bar.time < from) continue;
    if (bar.time >= exitBy) return { price: bar.open, time: bar.time, reason: "TIME" as const, ambiguous: false };
    // A later candle can open beyond a level (a gap): the fill is that open. The entry candle opens at the LTP.
    if (bar.time > from && bar.open <= levels.stop) return { price: bar.open, time: bar.time, reason: "STOP" as const, ambiguous: false };
    if (bar.time > from && bar.open >= levels.target) return { price: bar.open, time: bar.time, reason: "TARGET" as const, ambiguous: false };
    const stop = bar.low <= levels.stop; const target = bar.high >= levels.target;
    if (stop && !(target && targetFirst)) return { price: levels.stop, time: bar.time, reason: "STOP" as const, ambiguous: target };
    if (target) return { price: levels.target, time: bar.time, reason: "TARGET" as const, ambiguous: stop };
    last = bar;
  }
  return { price: last?.close ?? levels.stop, time: last?.time ?? from, reason: "TIME" as const, ambiguous: false };
}

export function replayHedgeDay(day: HedgeBacktestDay, config: Hedge15Config, slippagePct: number): { trades: BacktestHedge[] } | { skipped: string } {
  const trades: BacktestHedge[] = [];
  let freeFrom = 0;
  let reason = "no index candle in the entry window (exchange holiday or missing data)";
  for (let minute = config.entryStartMinutes; minute < config.entryEndMinutes; minute += 1) {
    const spotBar = day.spot.find((bar) => minuteOf(bar.time) === minute);
    if (!spotBar || spotBar.time < freeFrom) continue;
    const time = spotBar.time; const spot = spotBar.open;
    const rows = rowsAt(day, time, spot);
    if (!rows.length) { reason = "no option candles for this day"; continue; }
    const selection = selectHedge({ spot, rows, now: time * 1000, config, slippagePct });
    if (!selection.best) { reason = selection.reason; continue; }
    const exchange = day.underlying === "SENSEX" ? "BSE" as const : "NSE" as const;
    const leg = (pick: typeof selection.best.call): BacktestLeg => {
      const contract = day.contracts.find((item) => item.symbol === pick.symbol)!;
      const quantity = config.lots * contract.lotSize;
      const entry = buyFill(pick.ask, slippagePct);
      const levels = { stop: round2(entry - config.stopPoints), target: round2(entry + config.targetPoints) };
      const settle = (targetFirst: boolean) => {
        const out = walk(contract.bars, time, levels, time + config.holdMinutes * 60, targetFirst);
        const exit = sellFill(out.price, slippagePct);
        const charges = optionCharges(entry, exit, quantity, exchange);
        return { ...out, exit, charges, net: round2((exit - entry) * quantity - charges) };
      };
      const main = settle(false);
      return { symbol: contract.symbol, type: contract.type, strike: contract.strike, quantity, entry, ...levels, exit: main.exit, exitTime: main.time, reason: main.reason, net: main.net, charges: main.charges, ambiguous: main.ambiguous, netIfTargetFirst: main.ambiguous ? settle(true).net : main.net };
    };
    const legs: [BacktestLeg, BacktestLeg] = [leg(selection.best.call), leg(selection.best.put)];
    const sum = (key: "net" | "charges" | "netIfTargetFirst") => round2(legs[0][key] + legs[1][key]);
    trades.push({ date: day.date, underlying: day.underlying, entryTime: time, spot, score: selection.best.score, legs, net: sum("net"), charges: sum("charges"), netIfTargetFirst: sum("netIfTargetFirst") });
    if (trades.length >= config.maxTrades) break;
    // Exits happen somewhere inside their candle: the next entry is the following minute's open.
    freeFrom = Math.max(...legs.map((item) => item.exitTime)) + 60;
  }
  return trades.length ? { trades } : { skipped: reason };
}

function statsOf(trades: BacktestHedge[]): HedgeStats {
  const total = (pick: (trade: BacktestHedge) => number) => round2(trades.reduce((sum, trade) => sum + pick(trade), 0));
  const legs = trades.flatMap((trade) => trade.legs);
  const nets = trades.map((trade) => trade.net);
  // Drawdown on the day-by-day total: the hedges of one morning run at the same time.
  const daily = new Map<string, number>();
  for (const trade of trades) daily.set(trade.date, (daily.get(trade.date) ?? 0) + trade.net);
  let equity = 0; let peak = 0; let drawdown = 0;
  for (const [, net] of [...daily].sort(([a], [b]) => a.localeCompare(b))) { equity += net; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, peak - equity); }
  const wins = nets.filter((net) => net > 0).length;
  const count = (reason: BacktestLeg["reason"]) => legs.filter((leg) => leg.reason === reason).length;
  return {
    hedges: trades.length, wins, winRate: trades.length ? round2(wins / trades.length * 100) : null, net: total((trade) => trade.net), charges: total((trade) => trade.charges),
    average: trades.length ? round2(total((trade) => trade.net) / trades.length) : null, best: trades.length ? Math.max(...nets) : null, worst: trades.length ? Math.min(...nets) : null,
    maxDrawdown: round2(drawdown), netIfTargetFirst: total((trade) => trade.netIfTargetFirst), ambiguousLegs: legs.filter((leg) => leg.ambiguous).length,
    exits: { target: count("TARGET"), stop: count("STOP"), time: count("TIME") },
  };
}

export function backtestHedge15(days: HedgeBacktestDay[], config: Hedge15Config, slippagePct: number): HedgeBacktestResult {
  const all: BacktestHedge[] = []; const skipped: HedgeBacktestResult["skipped"] = [];
  for (const day of days) {
    const result = replayHedgeDay(day, config, slippagePct);
    if ("trades" in result) all.push(...result.trades); else skipped.push({ date: day.date, underlying: day.underlying, reason: result.skipped });
  }
  all.sort((a, b) => a.entryTime - b.entryTime || a.underlying.localeCompare(b.underlying));
  const trades: BacktestHedge[] = [];
  for (const trade of all) {
    const realised = trades.filter((item) => item.date === trade.date).flatMap((item) => item.legs).filter((leg) => leg.exitTime < trade.entryTime).reduce((sum, leg) => sum + leg.net + leg.charges, 0);
    if (realised > -HEDGE_DAILY_LOSS) trades.push(trade);
    else skipped.push({ date: trade.date, underlying: trade.underlying, reason: `no entry at ${clock(minuteOf(trade.entryTime))}: the day's ₹${HEDGE_DAILY_LOSS.toLocaleString("en-IN")} loss limit was reached` });
  }
  const entryMinutes: Record<string, number> = {};
  for (let minute = config.entryStartMinutes; minute < config.entryEndMinutes; minute += 1) entryMinutes[clock(minute)] = trades.filter((trade) => minuteOf(trade.entryTime) === minute).length;
  return { trades, skipped, total: statsOf(trades), byIndex: Object.fromEntries([...new Set(days.map((day) => day.underlying))].map((index) => [index, statsOf(trades.filter((trade) => trade.underlying === index))])), entryMinutes };
}
