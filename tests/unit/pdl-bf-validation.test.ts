import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateAllLevels, pdlBfConfig, previousDayLevels, type PdlBfCandle, type PdlBfContractInfo, type PdlBfSetup } from "../../services/strategy/src/pdl-bf/pdl-bf-engine";

/**
 * Validation of the PDL-BF rules for BOTH levels (previous day low, previous 4H candle low).
 *
 * 1. The live data feed: the option-history route must ask Groww for TODAY's candles (IST times).
 * 2. The engine against an independent re-implementation of the written rules (the "oracle" below,
 *    written from the rules, not from the engine), on thousands of random sessions.
 */

// ---- 1. option-history asks Groww for the live session ------------------------------------------
const requested: string[] = [];
vi.mock("../../adapters/groww/src/groww-adapter", () => ({
  createGrowwTransport: () => ({ request: async (path: string) => { requested.push(path); return { payload: { candles: [[1_793_682_000, 100, 101, 99, 100.5, 1000]] } }; } }),
}));
vi.mock("../../adapters/groww/src/groww-instruments", () => ({ loadGrowwInstrumentCatalog: async () => [] }));
vi.mock("../../apps/web/lib/underlying-catalog", () => ({ contractBySymbol: () => ({ exchange: "NSE", segment: "FNO", tradingSymbol: "NIFTY26N1024800CE" }) }));

describe("option-history (the PDL-BF candle feed) asks Groww for the live session", () => {
  afterEach(() => { vi.useRealTimers(); requested.length = 0; });
  it("sends IST wall-clock start / end times, so today's completed candles are included", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-11-03T10:00:00+05:30")); // 10:00 IST = 04:30 UTC
    const { GET } = await import("../../apps/web/app/api/market-data/option-history/route");
    const response = await GET(new Request("http://test/api/market-data/option-history?symbol=NIFTY26N1024800CE&timeframe=5m&days=3"));
    const body = await response.json() as { candles: unknown[] };
    expect(body.candles).toHaveLength(1);
    const query = new URLSearchParams(requested[0].split("?")[1]);
    expect(query.get("end_time")).toBe("2026-11-03 10:00:00"); // was "2026-11-03 04:30:00": before the open
    expect(query.get("start_time")).toBe("2026-10-31 10:00:00");
    expect(query.get("interval_in_minutes")).toBe("5");
  });
});

// ---- 2. engine vs an independent oracle -----------------------------------------------------------
const MIN5 = 5 * 60_000;
const ist = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00+05:30`);
const istMinutes = (ms: number) => { const d = new Date(ms + 330 * 60_000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const PREV = "2026-11-02";
const DAY = "2026-11-03";
const config = pdlBfConfig({ minVolume: 0, minPremium: 1, maxPremium: 10_000 });
const contract: PdlBfContractInfo = { symbol: "NIFTY26N1024800CE", underlying: "NIFTY", optionType: "CE", strike: 24800, expiry: "2026-11-10", lotSize: 65, tickSize: 0.05 };

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const tick = (value: number) => Math.max(0.05, Math.round(value / 0.05) * 0.05);
const r2 = (value: number) => Math.round(value * 100) / 100;

/** A random walk of 5m candles from 09:15 on `date`; volatile enough to cross levels often. */
function walk(random: () => number, date: string, count: number, start: number, vol: number): PdlBfCandle[] {
  const out: PdlBfCandle[] = [];
  let price = start;
  for (let index = 0; index < count; index += 1) {
    const open = tick(price + (random() < 0.05 ? (random() - 0.5) * vol * 6 : 0)); // occasional gap
    const close = tick(open + (random() - 0.5) * vol * 2);
    const high = tick(Math.max(open, close) + random() * vol);
    const low = tick(Math.max(0.05, Math.min(open, close) - random() * vol));
    out.push({ time: Math.floor((ist(date, "09:15") + index * MIN5) / 1000), open, high, low, close, volume: 1000 + Math.floor(random() * 5000) });
    price = close;
  }
  return out;
}

type Expected = { state: string; breakdownTime: number | null; confirmationTime: number | null; stopLoss: number | null; entryWindowStart: number | null; reason: string | null };

/**
 * The written rules, applied to one level L with its window [from, until):
 *   breakdown  = a completed candle (starting inside the window) trades below L; no entry then;
 *   invalid    = the premium falls more than maxBreakdownDepthPct below L, or no close above L within
 *                setupTimeoutCandles candles of the breakdown candle (0, the default: no timeout, valid all day);
 *   confirm    = a completed candle closes strictly above L (the breakdown candle itself may, intrabar);
 *   stop       = the confirmation candle's low, rounded down to the tick;
 *   entry      = only during the next candle; if that candle completes without a trade the setup expires.
 * One setup per level per day (re-entry off).
 */
function oracle(today: PdlBfCandle[], L: number, from: number, until: number, now: number): Expected {
  const done = today.map((candle) => ({ ...candle, time: candle.time * 1000 })).filter((candle) => candle.time >= from && candle.time + MIN5 <= now);
  let state = "SCANNING"; let breakdownTime: number | null = null; let lowest = Infinity; let confirmation: (PdlBfCandle | null) = null; let reason: string | null = null;
  const depthPct = () => r2(((L - lowest) / L) * 100);
  for (const candle of done) {
    if (state === "SCANNING") {
      if (candle.time >= until) break;
      if (!(candle.low < L)) continue;
      breakdownTime = candle.time; lowest = candle.low;
      if (depthPct() > config.maxBreakdownDepthPct) { state = "INVALIDATED"; reason = "BREAKDOWN_TOO_DEEP"; break; }
      if (candle.close > L) { state = "CONFIRMED"; confirmation = candle; continue; }
      state = "WAITING_FOR_RECOVERY"; continue;
    }
    if (state === "WAITING_FOR_RECOVERY") {
      lowest = Math.min(lowest, candle.low);
      if (depthPct() > config.maxBreakdownDepthPct) { state = "INVALIDATED"; reason = "BREAKDOWN_TOO_DEEP"; break; }
      if (candle.close > L) { state = "CONFIRMED"; confirmation = candle; continue; }
      if (config.setupTimeoutCandles > 0 && Math.round((candle.time - breakdownTime!) / MIN5) >= config.setupTimeoutCandles) { state = "INVALIDATED"; reason = "SETUP_TIMEOUT"; break; }
      continue;
    }
    if (state === "CONFIRMED") { state = "EXPIRED"; reason = "ENTRY_WINDOW_MISSED"; break; } // the entry candle completed untraded
  }
  const entryWindowStart = confirmation ? confirmation.time + MIN5 : null;
  if (state === "CONFIRMED" && now >= entryWindowStart! && now < entryWindowStart! + MIN5) state = "ENTRY_PENDING";
  return { state, breakdownTime, confirmationTime: confirmation?.time ?? null, stopLoss: confirmation ? r2(Math.floor(confirmation.low / 0.05 + 1e-9) * 0.05) : null, entryWindowStart, reason };
}

/** The levels, from their definitions: PDL; the previous 4H candle low (4H candles from 09:15). */
function oracleLevels(previous: PdlBfCandle[], today: PdlBfCandle[], now: number) {
  const lowIn = (candles: PdlBfCandle[], fromMin: number, toMin: number, need: number) => {
    const inside = candles.filter((candle) => istMinutes(candle.time * 1000) >= fromMin && istMinutes(candle.time * 1000) < toMin);
    return inside.length >= need ? r2(Math.min(...inside.map((candle) => candle.low))) : null;
  };
  const out: Array<{ kind: "PDL" | "P4HL"; L: number; from: number; until: number }> = [{ kind: "PDL", L: r2(Math.min(...previous.map((candle) => candle.low))), from: -Infinity, until: Infinity }];
  const morning = lowIn(previous, 13 * 60 + 15, 15 * 60 + 30, 17); // 27 five-minute candles, 60% present
  if (morning !== null) out.push({ kind: "P4HL", L: morning, from: ist(DAY, "09:15"), until: ist(DAY, "13:15") });
  if (now >= ist(DAY, "13:15")) {
    const afternoon = lowIn(today, 9 * 60 + 15, 13 * 60 + 15, 29); // 48 candles, 60% present
    if (afternoon !== null) out.push({ kind: "P4HL", L: afternoon, from: ist(DAY, "13:15"), until: ist(DAY, "15:30") });
  }
  return out;
}

const view = (setup: PdlBfSetup | undefined): Expected | null => setup ? {
  state: setup.state, breakdownTime: setup.breakdownTime, confirmationTime: setup.confirmation?.time ?? null, stopLoss: setup.stopLoss,
  entryWindowStart: setup.entryWindowStart, reason: setup.invalidationReason ? setup.invalidationReason.split(":")[0] : null,
} : null;

describe("engine vs the written rules (independent oracle), both levels", () => {
  it("agrees on 4,000 random sessions: breakdown, invalidation, confirmation, stop, entry candle and expiry", () => {
    const random = rng(20261203);
    const tally: Record<string, number> = {};
    let compared = 0;
    for (let run = 0; run < 4000; run += 1) {
      const previous = walk(random, PREV, 75, 80 + random() * 120, 2 + random() * 6);
      const prevLow = Math.min(...previous.map((candle) => candle.low));
      // Start today near one of the levels so breakdowns, recoveries and failures all happen.
      const todayCount = 1 + Math.floor(random() * 75);
      const today = walk(random, DAY, todayCount, prevLow * (0.97 + random() * 0.12), 1.5 + random() * 5);
      const now = (today.at(-1)!.time * 1000) + MIN5 + Math.floor(random() * MIN5); // during the candle after the last completed one
      const levels = previousDayLevels([...previous, ...today], DAY, config);
      expect(levels.ok).toBe(true);
      const setups = evaluateAllLevels({ contract, levels: levels.levels!, candles: [...previous, ...today], now, config });
      for (const level of oracleLevels(previous, today, now)) {
        const engine = setups.find((setup) => setup.reference.kind === level.kind && setup.reference.level === level.L && setup.reference.from === level.from);
        const expected = oracle(today, level.L, level.from, level.until, now);
        expect(view(engine), `run ${run} ${level.kind} ${level.L} at ${new Date(now).toISOString()}`).toEqual(expected);
        expect(engine!.reference.riskReward).toBe(level.kind === "PDL" ? 2 : 1.5);
        tally[`${level.kind}:${expected.state}`] = (tally[`${level.kind}:${expected.state}`] ?? 0) + 1;
        compared += 1;
      }
      // Nothing the oracle does not know about.
      expect(setups).toHaveLength(oracleLevels(previous, today, now).length);
    }
    // The random sessions really exercised every outcome on both levels.
    for (const kind of ["PDL", "P4HL"]) for (const state of ["SCANNING", "WAITING_FOR_RECOVERY", "ENTRY_PENDING", "EXPIRED", "INVALIDATED"]) expect(tally[`${kind}:${state}`] ?? 0, `${kind}:${state}`).toBeGreaterThan(5);
    expect(compared).toBeGreaterThan(8000);
  });
});
