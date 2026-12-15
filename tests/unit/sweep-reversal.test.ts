import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluate, feasibility, manageUnderlyingStop, referencesFor, sessionLevels, sweepConfig, normaliseCandles, type Candle,
} from "../../services/strategy/src/sweep-reversal/sweep-reversal-engine";
import { bs, selectOption, selectorConfig, type OptionRow } from "../../services/strategy/src/sweep-reversal/option-selector";
import { SmartScalper, valueOption, type ScalperContract, type ScalperPlan } from "../../services/paper-trading/src/smart-scalper";

/**
 * NIFTY Sweep Reversal (v5.0 requirements): CALL on a failed breakdown of PDL / previous 4H low, PUT on a
 * failed breakout of PDH / previous 4H high, 50 SMA + VWAP + candle + volume gates, next-candle trigger,
 * 1.5 ATR / 2R feasibility, structural stop and ATR trail, VIX + Greeks strike selection.
 */
const PREV = "2026-11-02";
const DAY = "2026-11-03";
const ist = (date: string, hhmm: string, seconds = 0) => Date.parse(`${date}T${hhmm}:00+05:30`) + seconds * 1000;
const MIN5 = 5 * 60_000;
type Bar = [number, number, number, number, number?];
const bars = (date: string, start: string, items: Bar[]): Candle[] => items.map(([open, high, low, close, volume], index) => ({ time: Math.floor((ist(date, start) + index * MIN5) / 1000), open, high, low, close, volume: volume ?? 1000 }));
const flat = (n: number, close = 26020): Bar[] => Array.from({ length: n }, () => [close, close + 10, close - 10, close]);

/**
 * Previous session (75 candles): opens at the PDH 26300, then flat 26010-26030 (no strict swing pivots);
 * PDL 26000 at 14:15 (afternoon 4H block), `extra` lets a test add a swing high in the afternoon.
 */
function previousSession(opts: { pdlIndex?: number; swingHigh?: number; dropAfternoon?: boolean } = {}): Candle[] {
  const items: Bar[] = flat(75);
  items[0] = [26290, 26300, 26030, 26040];
  items[opts.pdlIndex ?? 60] = [26020, 26030, 26000, 26020];
  if (opts.swingHigh) items[66] = [26020, opts.swingHigh, 26010, 26020];
  const all = bars(PREV, "09:15", items);
  return opts.dropAfternoon ? all.filter((candle) => candle.time * 1000 < ist(PREV, "13:15")) : all;
}
/** Today: flat until 09:55, sweep below PDL at 10:00, bullish reclaim at 10:05, trigger break at 10:10. */
const SWEEP: Bar = [26012, 26014, 25990, 25996];
const RECLAIM: Bar = [25996, 26032, 25994, 26028, 3000];
const BREAK: Bar = [26028, 26040, 26025, 26036];
const today = (...tail: Bar[]) => bars(DAY, "09:15", [...flat(9), ...tail]);
const config = sweepConfig();
const at = (hhmm: string, seconds = 5) => ist(DAY, hhmm, seconds);
const run = (candles: Candle[], now: number, ltp: number | null = null, traded: Record<string, { exitAt: number | null }> = {}, cfg = config) =>
  evaluate({ candles, now, config: cfg, ltp: ltp === null ? null : { price: ltp, at: now - 1000 }, traded });

/** Reflect prices around 26000 (high <-> low): a CALL scenario becomes its mirrored PUT scenario. */
const mirror = (candles: Candle[]): Candle[] => candles.map((c) => ({ ...c, open: 52000 - c.open, close: 52000 - c.close, high: 52000 - c.low, low: 52000 - c.high }));

describe("levels and references", () => {
  it("PDL / PDH come from the previous completed session; the 4H levels only from COMPLETED 4H candles (AC-4H-05)", () => {
    const candles = normaliseCandles([...previousSession(), ...today()]);
    const levels = sessionLevels(candles, DAY, config);
    expect(levels).toMatchObject({ ok: true, levels: { pdl: 26000, pdh: 26300, previousSessionDate: PREV } });
    if (!levels.ok) return;
    const morning = referencesFor(candles, levels.levels, at("12:00"), config).refs;
    expect(morning.map((ref) => ref.kind)).toEqual(["PDL", "PDH", "P4HL", "P4HH"]);
    expect(morning.find((ref) => ref.kind === "P4HL")).toMatchObject({ level: 26000, source: `4H ${PREV} 13:15-15:30` });
    // Today's 09:15-13:15 candle is still forming at 12:00: not a reference. From 13:15 it is.
    const full = normaliseCandles([...previousSession(), ...bars(DAY, "09:15", flat(60))]);
    const afternoon = referencesFor(full, levels.levels, at("13:20"), config).refs.filter((ref) => ref.kind === "P4HL");
    expect(afternoon.map((ref) => ref.source)).toEqual([`4H ${PREV} 13:15-15:30`, `4H ${DAY} 09:15-13:15`]);
  });

  it("an incomplete 4H candle disables only the 4H setups (AC-4H-07)", () => {
    const candles = normaliseCandles([...previousSession({ pdlIndex: 10, dropAfternoon: true }), ...bars(PREV, "13:15", flat(3)), ...today()]);
    const levels = sessionLevels(candles, DAY, { minPreviousSessionCandles: 40 });
    expect(levels.ok).toBe(true);
    if (!levels.ok) return;
    const { refs, fourHourDisabled } = referencesFor(candles, levels.levels, at("10:00"), config);
    expect(fourHourDisabled).toMatch(/incomplete/);
    expect(refs.map((ref) => ref.kind)).toEqual(["PDL", "PDH"]);
  });
});

describe("CALL setup state machine (sections 6-8)", () => {
  it("price below PDL without a completed close back above: no entry, waiting (AC-01)", () => {
    const result = run([...previousSession(), ...today(SWEEP)], at("10:05"));
    expect(result.candidates).toHaveLength(0);
    expect(result.setups.find((setup) => setup.family === "CALL-PDL")).toMatchObject({ state: "SWEEP_WATCH", code: "WAIT_NO_RECLAIM" });
  });

  it("reclaim above PDL but below SMA50 is rejected (AC-02)", () => {
    const result = run([...previousSession(), ...today(SWEEP, [25996, 26010, 25994, 26008, 3000])], at("10:10"));
    expect(result.setups.find((setup) => setup.family === "CALL-PDL")).toMatchObject({ state: "RECLAIM_PENDING", code: "REJ_BELOW_SMA50" });
    expect(result.candidates).toHaveLength(0);
  });

  it("reclaim above PDL and SMA50 but below VWAP: no entry (AC-03)", () => {
    const heavy = bars(DAY, "09:15", [[26090, 26110, 26090, 26100, 200_000], ...flat(8), SWEEP, RECLAIM]);
    const result = run([...previousSession(), ...heavy], at("10:10"));
    expect(result.setups.find((setup) => setup.family === "CALL-PDL")).toMatchObject({ code: "WAIT_BELOW_VWAP" });
  });

  it("a confirmed reclaim waits for the trigger and expires without it (AC-04)", () => {
    const confirmed = run([...previousSession(), ...today(SWEEP, RECLAIM)], at("10:10"));
    const setup = confirmed.setups.find((item) => item.family === "CALL-PDL")!;
    expect(setup).toMatchObject({ state: "CONFIRMATION", trigger: 26032.5, sweepExtreme: 25990 });
    expect(setup.signal).toMatchObject({ close: 26028, relVolume: 3 });
    const quiet: Bar = [26026, 26030, 26020, 26025];
    const expired = run([...previousSession(), ...today(SWEEP, RECLAIM, quiet, quiet, quiet)], at("10:25"));
    expect(expired.setups.filter((item) => item.family === "CALL-PDL").map((item) => item.state)).toContain("EXPIRED");
    expect(expired.candidates).toHaveLength(0);
  });

  it("trigger break -> ENTRY_READY with structural stop, nearest obstacle and RR; PDL + 4H-low confluence is ONE candidate (AC-4H-06)", () => {
    const result = run([...previousSession(), ...today(SWEEP, RECLAIM, BREAK)], at("10:15"), 26034);
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    expect(candidate).toMatchObject({ direction: "CALL", tags: ["PDL", "P4HL"], confluence: true });
    expect(candidate.setupIds).toHaveLength(2);
    const f = candidate.feasibility;
    expect(f.ok).toBe(true);
    expect(f.entry).toBe(26034);
    expect(f.stop).toBeCloseTo(25990 - 0.15 * f.atr, 1);
    expect(f.obstacle).toMatchObject({ price: 26300, label: "PDH" });
    expect(f.rewardRisk!).toBeGreaterThanOrEqual(2);
    expect(candidate.setup.state).toBe("ENTRY_READY");
  });

  it("a nearby swing high caps the target: reward/risk below 2 is rejected (REJ_RR_LOW)", () => {
    const result = run([...previousSession({ swingHigh: 26090 }), ...today(SWEEP, RECLAIM, BREAK)], at("10:15"), 26034);
    expect(result.candidates[0].feasibility).toMatchObject({ ok: false, code: "REJ_RR_LOW", obstacle: { price: 26090 } });
  });

  it("price beyond the max chase distance is cancelled, not chased (AC-08)", () => {
    const result = run([...previousSession(), ...today(SWEEP, RECLAIM, BREAK)], at("10:15"), 26045);
    expect(result.candidates[0].feasibility).toMatchObject({ ok: false, code: "REJ_CHASE" });
  });

  it("stale feed is reported (AC-09) and a traded setup is not offered again (one trade per sweep event)", () => {
    expect(run([...previousSession(), ...today(SWEEP, RECLAIM, BREAK)], at("10:35")).dataIssue).toMatch(/REJ_DATA_STALE/);
    const first = run([...previousSession(), ...today(SWEEP, RECLAIM, BREAK)], at("10:15"), 26034);
    const traded = Object.fromEntries(first.candidates[0].setupIds.map((id) => [id, { exitAt: null }]));
    const later = run([...previousSession(), ...today(SWEEP, RECLAIM, BREAK, BREAK)], at("10:20"), 26040, traded);
    expect(later.candidates).toHaveLength(0);
    expect(later.setups.find((setup) => setup.family === "CALL-PDL" && setup.setupId === first.candidates[0].setupIds[0])).toMatchObject({ state: "POSITION_OPEN" });
  });

  it("a 4H-low setup is evaluated on its own when it is not at the PDL", () => {
    // PDL in the morning (26000); the afternoon 4H low is 26010 (flat candles' low).
    const result = run([...previousSession({ pdlIndex: 10 }), ...today([26018, 26020, 26004, 26006], [26006, 26032, 26005, 26028, 3000], BREAK)], at("10:15"), 26034);
    const families = result.setups.filter((setup) => setup.state !== "IDLE").map((setup) => setup.family);
    expect(families).toContain("CALL-4H-L");
    expect(result.candidates[0].tags).toEqual(["P4HL"]);
  });
});

describe("PUT setup (mirrored, section 22)", () => {
  it("a failed breakout above PDH / 4H high gives a PUT candidate with the stop above the sweep high", () => {
    const candles = mirror([...previousSession(), ...today(SWEEP, RECLAIM, BREAK)]);
    const result = run(candles, at("10:15"), 52000 - 26034);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ direction: "PUT", tags: ["PDH", "P4HH"] });
    const f = result.candidates[0].feasibility;
    expect(f.ok).toBe(true);
    expect(f.stop).toBeGreaterThan(26010);
    expect(f.obstacle?.price).toBe(25700);
  });
  it("a bearish reclaim still above SMA50 is rejected (AC-P02)", () => {
    const candles = mirror([...previousSession(), ...today(SWEEP, [25996, 26010, 25994, 26008, 3000])]);
    expect(run(candles, at("10:10")).setups.find((setup) => setup.family === "PUT-PDH")).toMatchObject({ code: "REJ_ABOVE_SMA50" });
  });
});

describe("feasibility gate (section 8.4 example)", () => {
  const base = { direction: "CALL" as const, entry: 26010, sweepExtreme: 25990, atr: 20, config: sweepConfig({ targetBufferAtr: 0 }) };
  it("26,060 resistance: 50 pts = 2.5 ATR, 23 pts risk, 2.17R passes", () => {
    expect(feasibility({ ...base, obstacles: [{ price: 26060, label: "R" }] })).toMatchObject({ ok: true, stop: 25987, risk: 23, availableMove: 50, availableMoveAtr: 2.5, rewardRisk: 2.17 });
  });
  it("26,045: 1.52R is rejected REJ_RR_LOW; 26,035: under 1.5 ATR REJ_MOVE_TOO_SMALL (AC-05/06); 26,015: REJ_RESISTANCE_NEAR (AC-07)", () => {
    expect(feasibility({ ...base, obstacles: [{ price: 26045, label: "R" }] })).toMatchObject({ ok: false, code: "REJ_RR_LOW", rewardRisk: 1.52 });
    expect(feasibility({ ...base, obstacles: [{ price: 26035, label: "R" }] })).toMatchObject({ ok: false, code: "REJ_MOVE_TOO_SMALL" });
    expect(feasibility({ ...base, obstacles: [{ price: 26015, label: "R" }] })).toMatchObject({ ok: false, code: "REJ_RESISTANCE_NEAR" });
    expect(feasibility({ ...base, obstacles: [] })).toMatchObject({ ok: false, code: "REJ_NO_TARGET" });
  });
});

describe("underlying stop management (section 9)", () => {
  const c = (close: number): Candle => ({ time: 0, open: close, high: close + 5, low: close - 5, close, volume: 1 });
  it("CALL: breakeven at +1R, ATR trail from +1.5R, never loosens (AC-10/11/12)", () => {
    const input = { direction: "CALL" as const, entry: 26000, initialStop: 25980, currentStop: 25980, atr: 10, config };
    expect(manageUnderlyingStop({ ...input, candlesSinceEntry: [c(26010)] })).toMatchObject({ stop: 25980, stage: "INITIAL" });
    expect(manageUnderlyingStop({ ...input, candlesSinceEntry: [c(26020)] })).toMatchObject({ stop: 26002, stage: "BREAKEVEN" });
    expect(manageUnderlyingStop({ ...input, candlesSinceEntry: [c(26050)] })).toMatchObject({ stop: 26030, stage: "TRAILING" });
    // ATR rises: the computed trail (26050 - 2 x 40) would be lower; the stop stays.
    expect(manageUnderlyingStop({ ...input, currentStop: 26030, atr: 40, candlesSinceEntry: [c(26050)] }).stop).toBe(26030);
  });
  it("PUT: the trail ratchets down only (AC-P07)", () => {
    const input = { direction: "PUT" as const, entry: 26000, initialStop: 26020, currentStop: 26020, atr: 10, config };
    expect(manageUnderlyingStop({ ...input, candlesSinceEntry: [c(25950)] })).toMatchObject({ stop: 25970, stage: "TRAILING" });
    expect(manageUnderlyingStop({ ...input, currentStop: 25970, atr: 40, candlesSinceEntry: [c(25950)] }).stop).toBe(25970);
  });
});

// ---- strike selection --------------------------------------------------------------------------------
const NOW = at("10:15");
const EXPIRY = "2026-11-10";
function chain(spot: number, opts: { iv?: number; volume?: number; spreadPct?: number; type?: "CE" | "PE" } = {}): OptionRow[] {
  const type = opts.type ?? "CE";
  const years = (Date.parse(`${EXPIRY}T10:00:00Z`) - NOW) / (365 * 86_400_000);
  return Array.from({ length: 13 }, (_, index) => {
    const strike = Math.round(spot / 50) * 50 + (index - 6) * 50;
    const g = bs(type, spot, strike, years, opts.iv ?? 12);
    const half = (g.price * (opts.spreadPct ?? 0.8)) / 200;
    return { symbol: `NIFTY26N10${strike}${type}`, optionType: type, strike, expiry: EXPIRY, premium: g.price, bid: g.price - half, ask: g.price + half, volume: opts.volume ?? 200_000, openInterest: 300_000, iv: opts.iv ?? 12, delta: g.delta, gamma: g.gamma, theta: g.theta, lotSize: 65, tickSize: 0.05 };
  });
}
const plan = { entry: 26034, stop: 25987, target: 26297, holdMinutes: 45 };
const selectBase = { direction: "CALL" as const, spot: 26034, chainAt: NOW - 2000, now: NOW, plan, riskBudget: 2500, maxLots: 4, minRewardToCost: 3, config: selectorConfig() };

describe("VIX + Greeks strike selection", () => {
  it("moderate VIX: scans CEs, rejects low-delta OTM strikes and picks the LOWEST premium qualified ITM contract (AC-OPT-01 / 03, AC-VIX-01 / 02)", () => {
    const result = selectOption({ ...selectBase, rows: chain(26034), vix: { value: 14, change: 0.2, at: NOW - 5000 } });
    expect(result).toMatchObject({ ok: true, regime: "MODERATE", deltaBand: [0.55, 0.7] });
    expect(result.selected!.greeks.delta).toBeGreaterThanOrEqual(0.55);
    expect(result.selected!.greeks.delta).toBeLessThanOrEqual(0.7);
    const qualified = result.candidates.filter((item) => item.qualified);
    expect(result.selected!.ask).toBe(Math.min(...qualified.map((item) => item.ask)));
    const otm = result.candidates.find((item) => item.strike === 26200)!;
    expect(otm.eligible).toBe(false);
    expect(otm.reasons.join()).toMatch(/\|delta\|.*outside/);
    expect(result.selected!.greeks.source.vega).toBe("MODEL");
    expect(result.selected!.premiumStop).toBeLessThan(result.selected!.ask);
    expect(result.selected!.lots).toBeGreaterThanOrEqual(1);
  });
  it("low VIX uses the 0.60-0.75 band; very high VIX cuts the risk budget or skips", () => {
    expect(selectOption({ ...selectBase, rows: chain(26034), vix: { value: 10, change: null, at: NOW } }).deltaBand).toEqual([0.6, 0.75]);
    const high = selectOption({ ...selectBase, rows: chain(26034, { iv: 28 }), vix: { value: 27, change: null, at: NOW } });
    expect(high.riskBudget).toBe(1250);
    const skip = selectOption({ ...selectBase, rows: chain(26034), vix: { value: 27, change: null, at: NOW }, config: selectorConfig({ veryHighVixPolicy: "SKIP" }) });
    expect(skip).toMatchObject({ ok: false, code: "NO_TRADE_VIX_EXTREME" });
  });
  it("no trade without a fresh VIX, with stale quotes or wide spreads, or with missing Greeks (FR-35, AC-OPT-04, AC-VIX-07 / 08)", () => {
    expect(selectOption({ ...selectBase, rows: chain(26034), vix: null })).toMatchObject({ ok: false, code: "NO_TRADE_VIX_UNAVAILABLE" });
    const vix = { value: 14, change: null, at: NOW };
    expect(selectOption({ ...selectBase, rows: chain(26034), vix, chainAt: NOW - 120_000 })).toMatchObject({ ok: false, code: "NO_TRADE_OPTION_SELECTION_FAILED" });
    expect(selectOption({ ...selectBase, rows: chain(26034, { spreadPct: 6 }), vix })).toMatchObject({ ok: false });
    expect(selectOption({ ...selectBase, rows: chain(26034).map((row) => ({ ...row, iv: 0 })), vix }).candidates.every((item) => item.reasons.includes("Greeks / IV unavailable"))).toBe(true);
  });
  it("a high-delta contract whose lot risk exceeds the budget is excluded; a too-small move is value-insufficient (AC-OPT-05, AC-VIX-09)", () => {
    const vix = { value: 14, change: null, at: NOW };
    const tight = selectOption({ ...selectBase, rows: chain(26034), vix, riskBudget: 300 });
    expect(tight.ok).toBe(false);
    expect(tight.candidates.some((item) => item.reasons.some((reason) => /over the ₹/.test(reason)))).toBe(true);
    const small = selectOption({ ...selectBase, rows: chain(26034), vix, plan: { ...plan, target: 26044 } });
    expect(small).toMatchObject({ ok: false, code: "NO_TRADE_OPTION_VALUE_INSUFFICIENT" });
  });
  it("a bearish signal only ever selects PUTs", () => {
    const result = selectOption({ ...selectBase, direction: "PUT", rows: [...chain(26034), ...chain(26034, { type: "PE" })], plan: { entry: 26034, stop: 26081, target: 25771, holdMinutes: 45 }, vix: { value: 14, change: null, at: NOW } });
    expect(result.ok).toBe(true);
    expect(result.candidates.every((item) => item.optionType === "PE")).toBe(true);
  });
});

// ---- Smart Scalper: SWEEP_REV positions are managed on the NIFTY level ------------------------------
describe("Smart Scalper SWEEP_REV rule", () => {
  const contract: ScalperContract = { symbol: "NIFTY26N1025950CE", contract: "CALL", expiry: EXPIRY, strike: 25950, premium: 200, bid: 199, ask: 200, openInterest: 1, volume: 1, iv: 12, delta: 0.62, theta: -8, lotSize: 65, tickSize: 0.05 };
  const quote = (premium: number) => [{ ...contract, premium, bid: premium - 1, ask: premium }];
  const sweepPlan = (): ScalperPlan => ({
    kind: "SCALP", side: "CE", legs: [{ symbol: contract.symbol, contract: "CALL", strike: 25950, side: "BUY", price: 200, valuation: valueOption(contract, 26034) }],
    lots: 1, quantity: 65, entry: 200, stop: 160, target: 330, riskPerLot: 2600, rewardPerLot: 8450, riskReward: 3.25, spot: { entry: 26034, stop: 25987, target: 26297 }, reason: "Sweep Reversal test",
    trail: { rule: "SWEEP_REV", costPerUnit: 0.6 },
    risk: { maxEntry: 204, maxTarget: 0, minRiskReward: 0, stopGap: 0.1, feesAtStopPerLot: 60, lotSize: 65, fixedLots: 1 },
  });
  const book = async () => {
    const clock = { now: new Date(at("10:15")) };
    const scalper = new SmartScalper({ now: () => clock.now, hydrate: false });
    const placed = await scalper.place("NIFTY", sweepPlan(), [contract], { setupId: "SWR:test", settings: { maxLossPerTrade: 5000, smartTrail: true } });
    expect(placed.placed).toBe(true);
    return { scalper, id: (placed as { position: { id: string } }).position.id };
  };
  it("ignores premium noise, exits when NIFTY breaks the (tightened-only) stop, and on the NIFTY target", async () => {
    const { scalper, id } = await book();
    expect((await scalper.manage({ symbol: "NIFTY", spot: 26000, bars: [], contracts: quote(185) })).exited).toHaveLength(0);
    expect((await scalper.adjustUnderlyingStop(id, { stop: 26036, stage: "BREAKEVEN" })).changed).toBe(true);
    expect((await scalper.adjustUnderlyingStop(id, { stop: 26010, stage: "BREAKEVEN" })).changed).toBe(false);
    const exit = await scalper.manage({ symbol: "NIFTY", spot: 26035, bars: [], contracts: quote(210) });
    expect(exit.exited.map((item) => item.exitReason)).toEqual(["UNDERLYING_BREAKEVEN_STOP"]);
    const second = await book();
    expect((await second.scalper.manage({ symbol: "NIFTY", spot: 26300, bars: [], contracts: quote(330) })).exited.map((item) => item.exitReason)).toEqual(["UNDERLYING_TARGET"]);
  });
  it("the premium stop is the backstop", async () => {
    const { scalper } = await book();
    expect((await scalper.manage({ symbol: "NIFTY", spot: 26020, bars: [], contracts: quote(159) })).exited.map((item) => item.exitReason)).toEqual(["PREMIUM_STOP"]);
  });
  it("parallel mode: another strategy's open trade blocks only when it is not the parallel partner", async () => {
    const { scalper } = await book();
    const vwap: ScalperPlan = { ...sweepPlan(), trail: { rule: "VWAP_EMA", costPerUnit: 0.6 }, spot: { entry: 26034, stop: 25987, target: 26100 } };
    expect((await scalper.place("NIFTY", vwap, [contract], { setupId: "VWAP:1", settings: { maxLossPerTrade: 5000 } })).placed).toBe(false);
    expect((await scalper.place("NIFTY", vwap, [contract], { setupId: "VWAP:2", settings: { maxLossPerTrade: 5000 }, ignoreRules: ["SWEEP_REV"] })).placed).toBe(true);
  });
});

// ---- auto-trader: two strategies in parallel ----------------------------------------------------------
describe("auto-trader parallel strategies", () => {
  afterEach(async () => (await import("../../apps/web/lib/vwap-auto-trader")).resetVwapAutoTrader());
  it("runs the primary and the parallel strategy each tick and tells each placement to ignore its partner", async () => {
    const auto = await import("../../apps/web/lib/vwap-auto-trader");
    const calls: string[] = [];
    auto.ensureVwapAutoTrader("http://test", {
      place: async (input) => { calls.push(`${input.strategy}:${input.underlying}`); return { status: 200, body: { waiting: true, summary: "waiting" } }; },
      openTrade: async () => null, now: () => at("10:15"), load: async () => null, save: async () => undefined,
    });
    await auto.setVwapAutoTrader({ index: "NIFTY", enabled: true, strategy: "PDL_BF" });
    await expect(auto.setParallelStrategy({ strategy: "PDL_BF", enabled: true })).rejects.toThrow(/already the primary/);
    const status = await auto.setParallelStrategy({ strategy: "SWEEP_REV", enabled: true, index: "NIFTY" });
    expect(status).toMatchObject({ strategy: "PDL_BF", parallelStrategy: "SWEEP_REV", parallelIndices: ["NIFTY"], parallelEnabled: true });
    expect(auto.parallelIgnoreRules("PDL_BF")).toEqual(["SWEEP_REV"]);
    expect(auto.parallelIgnoreRules("SWEEP_REV")).toEqual(["PDL_BF"]);
    expect(auto.parallelIgnoreRules("VWAP_EMA_SCALP")).toEqual([]);
    await auto.vwapAutoTraderTick();
    expect(calls).toEqual(["PDL_BF:NIFTY", "PDL_BF:BANKNIFTY", "PDL_BF:SENSEX", "SWEEP_REV:NIFTY"]);
    // The parallel strategy's own switch leaves the primary on.
    const off = await auto.setVwapAutoTrader({ index: "NIFTY", enabled: false, strategy: "SWEEP_REV" });
    expect(off).toMatchObject({ enabled: true, strategy: "PDL_BF", parallelIndices: [], parallelEnabled: false });
    expect((await auto.setParallelStrategy({ strategy: null })).parallelStrategy).toBeNull();
  });
});

// ---- runner end to end (paper) ------------------------------------------------------------------------
describe("Sweep Reversal runner -> Smart Scalper", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
    (await import("../../apps/web/lib/sweep-reversal/runner")).resetSweepReversalRunner();
  });
  afterEach(() => vi.useRealTimers());

  it("places the confirmed CALL on the scalper with the VIX/Greeks strike, journals it, and trails the NIFTY stop", async () => {
    vi.setSystemTime(at("10:15"));
    const runner = await import("../../apps/web/lib/sweep-reversal/runner");
    const saved: Record<string, Record<string, unknown>> = {};
    let candles = [...previousSession(), ...today(SWEEP, RECLAIM, BREAK)];
    let spot = 26034;
    runner.configureSweepReversalRunner({
      origin: "http://test",
      deps: {
        candles: async () => ({ candles, delayed: false, volumeSource: "NEAR_MONTH_FUTURES:TEST" }),
        chain: async () => ({ spot, expiry: EXPIRY, updatedAt: Date.now() - 1000, contracts: chain(spot).map((row) => ({ symbol: row.symbol, contract: "CALL" as const, expiry: EXPIRY, strike: row.strike, premium: row.premium, bid: row.bid, ask: row.ask, openInterest: row.openInterest, volume: row.volume, iv: row.iv, delta: row.delta, gamma: row.gamma, theta: row.theta, lotSize: 65, tickSize: 0.05 })) }),
        vix: async () => ({ value: 14, change: 0.1, at: Date.now() }),
        now: () => Date.now(),
        safety: () => ({ blocked: null }),
        store: { loadConfig: async () => null, saveConfig: async () => undefined, listJournal: async () => [], saveJournal: async (id, entry) => { saved[id] = { ...saved[id], ...entry }; }, saveDecision: async () => undefined },
      },
    });
    const result = await runner.runSweepReversal("NIFTY");
    expect(result.error).toBeUndefined();
    expect(result.placed).toBe(true);
    expect(result.position).toMatchObject({ side: "CE", trail: { rule: "SWEEP_REV" }, spot: { entry: 26034 } });
    const id = result.position!.id;
    expect(saved[id]).toMatchObject({ direction: "CALL", tags: ["PDL", "P4HL"], confluence: true, selection: { regime: "MODERATE", vix: 14 } });
    // The same sweep event is not traded twice.
    expect((await runner.runSweepReversal("NIFTY")).placed).toBe(false);
    // NIFTY runs +1.5R on completed closes: the NIFTY stop moves up (ATR trail), never down.
    const before = result.position!.spot!.stop;
    vi.setSystemTime(at("10:30"));
    candles = [...candles, ...bars(DAY, "10:15", [[26036, 26110, 26030, 26105], [26105, 26112, 26098, 26108]])];
    spot = 26108;
    await runner.runSweepReversal("NIFTY");
    const dashboard = await runner.sweepReversalDashboard();
    const open = dashboard.positions.find((position) => position.id === id)!;
    expect(open.spot!.stop).toBeGreaterThan(before);
    expect(open.trail?.stage).toBe("TRAILING");
    expect(dashboard.decisions.some((decision) => decision.status === "ACCEPTED")).toBe(true);
  });

  it("LIVE: when armed, sends the trade to Groww at exactly the armed lots (not the Scalper), moves the live NIFTY stop, and exits at 15:15", async () => {
    vi.setSystemTime(at("10:15"));
    const runner = await import("../../apps/web/lib/sweep-reversal/runner");
    let candles = [...previousSession(), ...today(SWEEP, RECLAIM, BREAK)];
    const placed: Array<Record<string, unknown>> = [];
    const orders = new Map<string, Record<string, unknown> & { status: string; underlyingLevels: { stop: number; target: number; entry: number; direction: string } }>();
    const adjustments: Array<{ stop: number; stage: string }> = [];
    const exits: string[] = [];
    let lots = 1;
    const chainNow = () => ({ spot: 26034, expiry: EXPIRY, updatedAt: Date.now() - 1000, contracts: chain(26034).map((row) => ({ symbol: row.symbol, contract: "CALL" as const, expiry: EXPIRY, strike: row.strike, premium: row.premium, bid: row.bid, ask: row.ask, openInterest: row.openInterest, volume: row.volume, iv: row.iv, delta: row.delta, gamma: row.gamma, theta: row.theta, lotSize: 65, tickSize: 0.05 })) });
    runner.configureSweepReversalRunner({
      origin: "http://test",
      deps: {
        candles: async () => ({ candles, delayed: false, volumeSource: null }),
        chain: async () => chainNow(),
        vix: async () => ({ value: 14, change: 0.1, at: Date.now() }),
        now: () => Date.now(),
        safety: () => ({ blocked: null }),
        store: { loadConfig: async () => null, saveConfig: async () => undefined, listJournal: async () => [], saveJournal: async () => undefined, saveDecision: async () => undefined },
        liveArm: () => ({ lots }),
        placeLive: async (input) => {
          placed.push(input as unknown as Record<string, unknown>);
          const order = { id: `live-${placed.length}`, symbol: input.symbol, quantity: input.lots * 65, price: 150, stopLoss: input.stopLoss, target: input.target, status: "OPEN", createdAt: new Date(Date.now()).toISOString(), underlyingLevels: { ...input.underlyingLevels! } };
          orders.set(order.id, order);
          return { ok: true, order: order as never };
        },
        liveOrder: async (id) => (orders.get(id) as never) ?? null,
        adjustLive: async (id, input) => { const order = orders.get(id)!; if (input.stop <= order.underlyingLevels.stop) return { changed: false }; order.underlyingLevels.stop = input.stop; adjustments.push(input); return { changed: true }; },
        exitLive: async (id, reason) => { exits.push(reason); Object.assign(orders.get(id)!, { status: "EXITED", exitReason: reason, exitPrice: 170, realizedPnl: 1200, exitAt: new Date(Date.now()).toISOString() }); return { ok: true }; },
      },
    });
    // More lots than the strategy's risk budget can carry: refused, never resized.
    lots = 4;
    const tooBig = await runner.runSweepReversal("NIFTY");
    expect(tooBig).toMatchObject({ placed: false, error: expect.stringContaining("nothing resized") });
    expect(placed).toHaveLength(0);
    lots = 1;
    const result = await runner.runSweepReversal("NIFTY");
    expect(result).toMatchObject({ placed: true, live: true });
    expect(placed[0]).toMatchObject({ strategy: "SWEEP_REV", lots: 1, trailRule: "UNDERLYING", setupId: expect.stringContaining("SWR:"), underlyingLevels: { direction: "CALL", entry: 26034 } });
    expect((placed[0].underlyingLevels as { rewardRisk: number }).rewardRisk).toBeGreaterThanOrEqual(2);
    // Nothing on the paper Scalper.
    expect((await runner.sweepReversalDashboard()).positions).toHaveLength(0);
    // One position at a time: the open live trade blocks a new entry.
    expect((await runner.runSweepReversal("NIFTY")).placed).toBe(false);
    // NIFTY runs: the live NIFTY stop is moved (tighten only).
    vi.setSystemTime(at("10:30"));
    candles = [...candles, ...bars(DAY, "10:15", [[26036, 26110, 26030, 26105], [26105, 26112, 26098, 26108]])];
    await runner.runSweepReversal("NIFTY");
    expect(adjustments.at(-1)).toMatchObject({ stage: "TRAILING" });
    expect(orders.get("live-1")!.underlyingLevels.stop).toBeGreaterThan(26000);
    // 15:15: the strategy exits the live trade and journals the result.
    vi.setSystemTime(at("15:15"));
    await runner.runSweepReversal("NIFTY");
    expect(exits).toEqual(["EOD_EXIT_15_15"]);
    const journal = (await runner.sweepReversalDashboard()).journal.find((row) => row.tradeId === "live-1")!;
    expect(journal).toMatchObject({ live: true, status: "CLOSED", exitReason: "EOD_EXIT_15_15", netPnl: 1200 });
  });

  it("refuses the trade when no fresh India VIX is available (FR-35)", async () => {
    vi.setSystemTime(at("10:15"));
    const runner = await import("../../apps/web/lib/sweep-reversal/runner");
    runner.configureSweepReversalRunner({
      origin: "http://test",
      deps: {
        candles: async () => ({ candles: [...previousSession(), ...today(SWEEP, RECLAIM, BREAK)], delayed: false, volumeSource: null }),
        chain: async () => ({ spot: 26034, expiry: EXPIRY, updatedAt: Date.now(), contracts: chain(26034).map((row) => ({ symbol: row.symbol, contract: "CALL" as const, expiry: EXPIRY, strike: row.strike, premium: row.premium, bid: row.bid, ask: row.ask, openInterest: row.openInterest, volume: row.volume, iv: row.iv, delta: row.delta, gamma: row.gamma, theta: row.theta, lotSize: 65, tickSize: 0.05 })) }),
        vix: async () => null,
        now: () => Date.now(),
        safety: () => ({ blocked: null }),
        store: { loadConfig: async () => null, saveConfig: async () => undefined, listJournal: async () => [], saveJournal: async () => undefined, saveDecision: async () => undefined },
      },
    });
    const result = await runner.runSweepReversal("NIFTY");
    expect(result).toMatchObject({ placed: false, error: expect.stringContaining("NO_TRADE_VIX_UNAVAILABLE") });
  });
});
