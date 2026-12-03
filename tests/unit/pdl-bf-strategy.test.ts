import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateAllLevels, evaluateContract, fourHourReferences, pdlBfConfig, previousDayLevels, rankCandidates, selectStrikes, validateEntry,
  type EntryQuote, type PdlBfCandle, type PdlBfContractInfo, type PdlBfSetup,
} from "../../services/strategy/src/pdl-bf/pdl-bf-engine";
import { journalCsv, journalEntryOnFill, journalExitUpdate, performanceStats, type PdlBfJournalEntry } from "../../services/strategy/src/pdl-bf/pdl-bf-journal";
import { backtestPdlBf } from "../../services/strategy/src/pdl-bf/pdl-bf-backtest";
import { SmartScalper, valueOption, type ScalperContract, type ScalperPlan } from "../../services/paper-trading/src/smart-scalper";

// ---- helpers --------------------------------------------------------------------------------
const PREV = "2026-11-02"; // Monday
const DAY = "2026-11-03"; // Tuesday
const ist = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00+05:30`);
const sec = (ms: number) => Math.floor(ms / 1000);
const MIN5 = 5 * 60_000;
const config = pdlBfConfig({ minVolume: 0, maxPremium: 1000, minPremium: 1 });
const contract: PdlBfContractInfo = { symbol: "NIFTY26N1024800CE", underlying: "NIFTY", optionType: "CE", strike: 24800, expiry: "2026-11-10", lotSize: 65, tickSize: 0.05, freezeQuantity: 1800 };

/** A full previous session (75 five-minute candles) whose lowest low is exactly 100 and close 125. */
function previousSession(date = PREV, low = 100): PdlBfCandle[] {
  return Array.from({ length: 75 }, (_, index) => {
    const time = sec(ist(date, "09:15") + index * MIN5);
    const base = 130 - (index % 10);
    return { time, open: base, high: base + 4, low: index === 40 ? low : base - 3, close: index === 74 ? 125 : base + 1, volume: 1000 };
  });
}
/** Today's candles from 09:15: each item is [open, high, low, close]. */
function today(rows: Array<[number, number, number, number]>, volume = 1000): PdlBfCandle[] {
  return rows.map(([open, high, low, close], index) => ({ time: sec(ist(DAY, "09:15") + index * MIN5), open, high, low, close, volume: index === rows.length - 1 ? volume * 2 : volume }));
}
const levelsOf = (candles: PdlBfCandle[]) => { const result = previousDayLevels(candles, DAY, config); if (!result.ok) throw new Error(result.reason); return result.levels; };
const evalAt = (todayCandles: PdlBfCandle[], hhmm: string, extra: Partial<Parameters<typeof evaluateContract>[0]> = {}) =>
  evaluateContract({ contract, levels: levelsOf(previousSession()), candles: [...previousSession(), ...todayCandles], now: ist(DAY, hhmm), config, ...extra });
const current = (setups: PdlBfSetup[]) => setups.at(-1)!;
const quote = (price: number, at: number, extra: Partial<EntryQuote> = {}): EntryQuote => ({ ltp: price, bid: price - 0.5, ask: price, volume: 100_000, openInterest: 50_000, at, ...extra });
const limits = { tradesToday: 0, realizedToday: 0, availableFunds: 1_000_000 };

// Breakdown at 09:20 (low 97), recovery close 104 > 100 at 09:25 (low 98), entry candle 09:30.
const BREAK_AND_RECOVER: Array<[number, number, number, number]> = [[110, 112, 103, 104], [103, 104, 97, 99], [99, 106, 98, 104]];

describe("FR-02 previous day low: per contract, previous valid session", () => {
  it("uses the contract's own previous session low, high and close", () => {
    expect(levelsOf(previousSession())).toMatchObject({ previousSessionDate: PREV, previousDayLow: 100, previousDayClose: 125, candles: 75 });
  });
  it("skips weekends and holidays: Monday's PDL comes from Friday", () => {
    const friday = previousSession("2026-10-30", 90);
    const result = previousDayLevels(friday, "2026-11-02", config);
    expect(result.ok && result.levels).toMatchObject({ previousSessionDate: "2026-10-30", previousDayLow: 90 });
  });
  it("excludes the contract when previous-session data is missing or incomplete", () => {
    expect(previousDayLevels([], DAY, config)).toMatchObject({ ok: false, reason: "NO_PREVIOUS_SESSION_DATA" });
    expect(previousDayLevels(previousSession().slice(0, 30), DAY, config).reason).toMatch(/INCOMPLETE_PREVIOUS_SESSION/);
  });
  it("excludes an illiquid contract whose last traded day is older than the real previous session", () => {
    const result = previousDayLevels(previousSession("2026-10-30"), DAY, config, PREV);
    expect(result.reason).toMatch(/PREVIOUS_SESSION_MISMATCH/);
  });
  it("ignores today's candles when computing the level", () => {
    const result = previousDayLevels([...previousSession(), ...today([[90, 95, 50, 60]])], DAY, config);
    expect(result.levels?.previousDayLow).toBe(100);
  });
});

describe("section 13 acceptance criteria", () => {
  it("option trades below PDL → breakdown detected (no entry at that stage)", () => {
    const setup = current(evalAt(today([[110, 112, 103, 104], [103, 104, 97, 99]]), "09:25"));
    expect(setup.state).toBe("WAITING_FOR_RECOVERY");
    expect(setup.breakdownTime).toBe(ist(DAY, "09:20"));
    expect(setup.lowestAfterBreakdown).toBe(97);
    expect(setup.breakdownDepth).toBe(3);
    expect(setup.events.map((event) => event.state)).toContain("BREAKDOWN_DETECTED");
    expect(setup.confirmation).toBeNull();
  });

  it("detects a breach intrabar from the live LTP, before the candle completes", () => {
    const setup = current(evalAt(today([[110, 112, 103, 104]]), "09:22", { ltp: { price: 98.5, at: ist(DAY, "09:21") } }));
    expect(setup).toMatchObject({ state: "BREAKDOWN_DETECTED", breakdownSource: "LTP", breakdownPrice: 98.5 });
  });

  it("option never trades below PDL → no breakdown signal", () => {
    const setup = current(evalAt(today([[110, 112, 103, 104], [104, 108, 101, 107], [107, 109, 100, 108]]), "09:35"));
    expect(setup.state).toBe("SCANNING");
    expect(setup.breakdownTime).toBeNull();
  });

  it("price remains below PDL → no entry", () => {
    const setup = current(evalAt(today([[110, 112, 103, 104], [103, 104, 97, 99], [99, 100.5, 95, 98], [98, 99.9, 96, 99]]), "09:35"));
    expect(setup.state).toBe("WAITING_FOR_RECOVERY");
    expect(setup.entryWindowStart).toBeNull();
  });

  it("candle closes exactly at PDL → no confirmation (strictly greater required)", () => {
    const setup = current(evalAt(today([[110, 112, 103, 104], [103, 104, 97, 99], [99, 101, 98, 100]]), "09:30"));
    expect(setup.state).toBe("WAITING_FOR_RECOVERY");
  });

  it("candle closes above PDL → confirmation; SL = confirmation candle low", () => {
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:30"));
    expect(setup.confirmation).toMatchObject({ time: ist(DAY, "09:25"), open: 99, high: 106, low: 98, close: 104 });
    expect(setup.stopLoss).toBe(98);
    expect(setup.recoveryCandles).toBe(1);
    expect(setup.recovery?.relativeVolume).toBe(2);
  });

  it("confirmation candle incomplete → no confirmation", () => {
    // 09:28: the 09:25 candle is still forming even though its latest close is above PDL.
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:28"));
    expect(setup.state).toBe("WAITING_FOR_RECOVERY");
    expect(setup.confirmation).toBeNull();
  });

  it("next candle begins → entry validation attempted, never at the confirmation close", () => {
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:30"));
    expect(setup.state).toBe("ENTRY_PENDING");
    expect(setup.entryWindowStart).toBe(ist(DAY, "09:30"));
    // Before the next candle begins there is no entry.
    const early = validateEntry({ ...setup, entryWindowStart: ist(DAY, "09:35"), entryWindowEnd: ist(DAY, "09:40") }, quote(105, ist(DAY, "09:30")), ist(DAY, "09:30"), config, limits);
    expect(early).toMatchObject({ ok: false, reason: "OUTSIDE_ENTRY_CANDLE" });
  });

  it("entry above SL → valid risk; target = entry + 2 × (entry − SL); quantity from the ₹ risk in whole lots", () => {
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:30"));
    const decision = validateEntry(setup, quote(105, ist(DAY, "09:30")), ist(DAY, "09:30"), config, limits);
    expect(decision.ok).toBe(true);
    expect(decision.plan).toMatchObject({ entryReference: 105, stopLoss: 98, riskPerUnit: 7, target: 119 });
    // floor(1500 / 7) = 214 units → 3 lots of 65 (195).
    expect(decision.plan).toMatchObject({ lots: 3, quantity: 195, plannedRisk: 1365 });
  });

  it("entry equals or is below SL → trade rejected", () => {
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:30"));
    expect(validateEntry(setup, quote(98, ist(DAY, "09:30")), ist(DAY, "09:30"), config, limits)).toMatchObject({ ok: false, reason: "ENTRY_NOT_ABOVE_STOP" });
    expect(validateEntry(setup, quote(97, ist(DAY, "09:30")), ist(DAY, "09:30"), config, limits)).toMatchObject({ ok: false, reason: "ENTRY_NOT_ABOVE_STOP" });
  });

  it("a large opening jump beyond the max entry gap is skipped", () => {
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:30"));
    expect(validateEntry(setup, quote(110, ist(DAY, "09:30")), ist(DAY, "09:30"), config, limits)).toMatchObject({ ok: false, reason: "ENTRY_GAP_TOO_LARGE" });
  });

  it("stale market data, wide spread, low volume, risk and daily limits block the entry", () => {
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:31"));
    const at = ist(DAY, "09:31");
    expect(validateEntry(setup, quote(105, at - 5 * 60_000), at, config, limits).reason).toBe("STALE_MARKET_DATA");
    expect(validateEntry(setup, quote(105, at, { bid: 95 }), at, config, limits).reason).toBe("SPREAD_TOO_WIDE");
    expect(validateEntry(setup, quote(105, at, { volume: 10 }), at, pdlBfConfig({ minVolume: 1000, minPremium: 1 }), limits).reason).toBe("LOW_VOLUME");
    expect(validateEntry(setup, quote(105, at), at, pdlBfConfig({ minVolume: 0, maxRiskPerTrade: 200 }), limits).reason).toBe("RISK_EXCEEDS_LIMIT");
    expect(validateEntry(setup, quote(105, at), at, config, { ...limits, tradesToday: 6 }).reason).toBe("MAX_TRADES_PER_DAY"); // two trades per setup: 6 a day by default
    expect(validateEntry(setup, quote(105, at), at, config, { ...limits, realizedToday: -4000 }).reason).toBe("MAX_DAILY_LOSS");
    expect(validateEntry(setup, quote(105, at), at, config, { ...limits, availableFunds: 1000 }).reason).toBe("INSUFFICIENT_FUNDS");
  });

  it("the entry candle passes without an entry → setup expires; no retrospective entry", () => {
    const setup = current(evalAt(today([...BREAK_AND_RECOVER, [104, 108, 103, 107]]), "09:36"));
    expect(setup.state).toBe("EXPIRED");
    expect(setup.invalidationReason).toMatch(/ENTRY_WINDOW_MISSED/);
  });

  it("duplicate signal → one setup per contract per day (re-entry disabled by default)", () => {
    const rows: Array<[number, number, number, number]> = [...BREAK_AND_RECOVER, [104, 108, 103, 107], [107, 107, 96, 97], [97, 104, 96, 103]];
    const setups = evalAt(today(rows), "10:00");
    expect(setups).toHaveLength(1);
    const withReEntry = evaluateContract({ contract, levels: levelsOf(previousSession()), candles: [...previousSession(), ...today(rows)], now: ist(DAY, "09:47"), config: pdlBfConfig({ ...config, reEntry: true }) });
    expect(withReEntry).toHaveLength(2);
    expect(withReEntry[1].state).toBe("ENTRY_PENDING");
    expect(withReEntry[1].setupId).not.toBe(withReEntry[0].setupId);
  });

  it("a placed setup follows the position: open, then target / stop", () => {
    const candles = today([...BREAK_AND_RECOVER, [105, 112, 104, 111]]);
    const id = current(evalAt(candles, "09:30")).setupId;
    expect(current(evalAt(candles, "09:36", { trades: { [id]: { state: "POSITION_OPEN" } } })).state).toBe("POSITION_OPEN");
    expect(current(evalAt(candles, "09:36", { trades: { [id]: { state: "TARGET_HIT", exitAt: ist(DAY, "09:34") } } })).state).toBe("TARGET_HIT");
  });

  it("by default a breakdown stays valid all day: a recovery hours later still confirms and enters", () => {
    const below = Array.from({ length: 60 }, () => [99, 99.5, 97, 98] as [number, number, number, number]); // 5 hours under the PDL
    const slow: Array<[number, number, number, number]> = [[110, 112, 103, 104], [103, 104, 97, 99], ...below];
    expect(current(evalAt(today(slow), "14:40"))).toMatchObject({ state: "WAITING_FOR_RECOVERY", invalidationReason: null });
    const recovered = today([...slow, [98, 106, 98, 105]]); // 14:25 candle closes back above the PDL
    expect(current(evalAt(recovered, "14:32"))).toMatchObject({ state: "ENTRY_PENDING" });
  });

  it("invalidates on an optional timeout and on a very deep breakdown, logging the reason", () => {
    const slow: Array<[number, number, number, number]> = [[110, 112, 103, 104], [103, 104, 97, 99], ...Array.from({ length: 12 }, () => [99, 99.5, 97, 98] as [number, number, number, number])];
    expect(current(evalAt(today(slow), "10:30", { config: { ...config, setupTimeoutCandles: 12 } })).invalidationReason).toMatch(/SETUP_TIMEOUT/);
    const deep = current(evalAt(today([[110, 112, 103, 104], [103, 104, 50, 55]]), "09:25"));
    expect(deep).toMatchObject({ state: "INVALIDATED" });
    expect(deep.invalidationReason).toMatch(/BREAKDOWN_TOO_DEEP/);
  });

  it("same-candle sweep: a candle that dips below PDL and closes back above confirms (configurable)", () => {
    expect(current(evalAt(today([[110, 112, 103, 104], [103, 106, 97, 104]]), "09:25")).state).toBe("ENTRY_PENDING");
    const strict = evaluateContract({ contract, levels: levelsOf(previousSession()), candles: [...previousSession(), ...today([[110, 112, 103, 104], [103, 106, 97, 104]])], now: ist(DAY, "09:25"), config: pdlBfConfig({ ...config, allowSameCandleConfirmation: false }) });
    expect(current(strict).state).toBe("WAITING_FOR_RECOVERY");
  });
});

describe("scanner universe and ranking", () => {
  it("selects ATM ± N strikes for the configured option types", () => {
    const rows = [24600, 24650, 24700, 24750, 24800, 24850, 24900].flatMap((strike) => (["CE", "PE"] as const).map((optionType) => ({ strike, optionType })));
    const picked = selectStrikes(rows, 24760, pdlBfConfig({ strikesAroundAtm: 1, optionTypes: ["CE"] }));
    expect(picked.map((row) => `${row.strike}${row.optionType}`)).toEqual(["24700CE", "24750CE", "24800CE"]);
  });
  it("ranks simultaneous confirmations by the configured key", () => {
    const base = current(evalAt(today(BREAK_AND_RECOVER), "09:30"));
    const a = { setup: { ...base, contract: { ...contract, symbol: "A" } }, quote: quote(105, 0, { volume: 10 }) };
    const b = { setup: { ...base, contract: { ...contract, symbol: "B" } }, quote: quote(105, 0, { volume: 99 }) };
    expect(rankCandidates([a, b], "VOLUME").map((item) => item.setup.contract.symbol)).toEqual(["B", "A"]);
  });
});

// ---- Smart Scalper: PDL_BF positions exit only at the fixed SL / target ------------------------
const live = (premium: number): ScalperContract => ({ symbol: contract.symbol, contract: "CALL", expiry: contract.expiry, strike: 24800, premium, bid: premium - 0.5, ask: premium, openInterest: 1, volume: 1, iv: 13, delta: 0.5, theta: -5, lotSize: 65, tickSize: 0.05 });
const pdlPlan = (): ScalperPlan => ({
  kind: "SCALP", side: "CE", legs: [{ symbol: contract.symbol, contract: "CALL", strike: 24800, side: "BUY", price: 105, valuation: valueOption(live(105), 24800) }],
  lots: 3, quantity: 195, entry: 105, stop: 98, target: 119, riskPerLot: 455, rewardPerLot: 910, riskReward: 2, spot: { entry: 24800, stop: 0, target: 0 }, reason: "PDL-BF",
  trail: { rule: "PDL_BF", costPerUnit: 0.3 }, risk: { maxEntry: 109.2, maxTarget: 0, minRiskReward: 1.99, stopGap: 0.1, feesAtStopPerLot: 50, lotSize: 65 },
});

describe("Smart Scalper PDL_BF rule", () => {
  it("re-derives the target from the ACTUAL fill (FR-07) and keeps the stop at the confirmation low", async () => {
    const scalper = new SmartScalper({ now: () => new Date(ist(DAY, "09:30")), hydrate: false, slippagePct: 0.003 });
    const result = await scalper.place("NIFTY", pdlPlan(), [live(105)], { setupId: "s1", settings: { maxLossPerTrade: 1500, smartTrail: true } });
    expect(result.placed).toBe(true);
    const position = result.position!;
    expect(position.entry).toBe(105.35); // 105 + 0.3% slippage, rounded up to the tick
    expect(position.stop).toBe(98);
    expect(position.target).toBe(round(105.35 + 2 * (105.35 - 98)));
    expect(position.controls?.mode).toBe("RULE");
    expect(position.spot).toBeNull();
  });

  it("does not trail, time-stop or use index levels; exits STOPLOSS_HIT at the stop", async () => {
    let now = ist(DAY, "09:30");
    const scalper = new SmartScalper({ now: () => new Date(now), hydrate: false });
    await scalper.place("NIFTY", pdlPlan(), [live(105)], { setupId: "s2", settings: { maxLossPerTrade: 1500 } });
    now = ist(DAY, "11:30"); // two hours later: no time stop
    await scalper.manage({ symbol: "NIFTY", spot: 1, bars: [], contracts: [live(117)] });
    expect(scalper.openEngineTrade()?.stop).toBe(98); // a +12 move did not move the stop
    const result = await scalper.manage({ symbol: "NIFTY", spot: 1, bars: [], contracts: [live(97.9)] });
    expect(result.exited[0]).toMatchObject({ exitReason: "STOPLOSS_HIT" });
  });

  it("exits TARGET_HIT at the target and duplicate setups are refused", async () => {
    const scalper = new SmartScalper({ now: () => new Date(ist(DAY, "09:30")), hydrate: false });
    await scalper.place("NIFTY", pdlPlan(), [live(105)], { setupId: "dup", settings: {} });
    const result = await scalper.manage({ symbol: "NIFTY", spot: 1, bars: [], contracts: [live(125)] });
    expect(result.exited[0]).toMatchObject({ exitReason: "TARGET_HIT" });
    expect((await scalper.place("NIFTY", pdlPlan(), [live(105)], { setupId: "dup", settings: {} })).error).toMatch(/already placed/);
  });
});
const round = (value: number) => Math.round(Math.ceil(value / 0.05 - 1e-9) * 0.05 * 100) / 100;

// ---- journal ------------------------------------------------------------------------------------
describe("trade journal", () => {
  it("records premiums, times, P&L, charges and R for every trade", () => {
    const setup = current(evalAt(today(BREAK_AND_RECOVER), "09:30"));
    const entry = journalEntryOnFill(setup, { tradeId: "t1", entryTime: ist(DAY, "09:30"), entryPrice: 105.35, quantity: 195, lots: 3, stopLoss: 98, target: 120.05, entryReference: 105, mode: "PAPER" });
    expect(entry).toMatchObject({ symbol: contract.symbol, optionType: "CE", previousDayLow: 100, breakdownPrice: 97, lowestAfterBreakdown: 97, confirmationClose: 104, confirmationLow: 98, entryPrice: 105.35, entrySlippage: 0.35, riskPerUnit: 7.35, status: "OPEN", weekday: "Tuesday" });
    const exit = journalExitUpdate(entry, { exitTime: ist(DAY, "10:10"), exitPrice: 120.05, exitReason: "TARGET_HIT", highestPremium: 121 });
    expect(exit).toMatchObject({ status: "CLOSED", outcome: "TARGET_HIT", grossPnl: 2866.5, holdingMinutes: 40, rMultiple: 2, highestPremium: 121 });
    expect(exit.charges).toBeGreaterThan(40);
    expect(exit.netPnl).toBe(Math.round((2866.5 - exit.charges!) * 100) / 100);
    const row = { ...entry, ...exit } as PdlBfJournalEntry;
    const csv = journalCsv([row]).split("\n");
    expect(csv[0]).toMatch(/^tradingDate,weekday,underlying,symbol/);
    expect(csv[1]).toContain(`${DAY} 09:30`);
    const stats = performanceStats([row, { ...row, tradeId: "t2", optionType: "PE", netPnl: -1000, grossPnl: -960, outcome: "STOPLOSS_HIT", exitTime: new Date(ist(DAY, "11:00")).toISOString() }]);
    expect(stats).toMatchObject({ winningTrades: 1, losingTrades: 1, winRate: 50, maxDrawdown: 1000 });
    expect(stats.byOptionType.PE.netPnl).toBe(-1000);
  });
});

// ---- backtest -----------------------------------------------------------------------------------
describe("backtest", () => {
  it("enters at the next candle's open, assumes the stop first when one candle touches both, and nets costs", () => {
    const rows: Array<[number, number, number, number]> = [...BREAK_AND_RECOVER, [105, 106, 104, 105], [105, 125, 97, 110]];
    // PDL only here (today's prices sit under the previous 4H low too; that level is tested below).
    const result = backtestPdlBf({ contracts: [{ contract, candles: [...previousSession(), ...today(rows)] }], config: pdlBfConfig({ ...config, fourHourEnabled: false }) });
    expect(result).toMatchObject({ breakdowns: 1, confirmedSetups: 1 });
    expect(result.trades).toHaveLength(1);
    const trade = result.trades[0];
    expect(trade.entryReferencePrice).toBe(105);
    expect(trade.entryTime).toBe(new Date(ist(DAY, "09:30")).toISOString());
    expect(trade.exitReason).toBe("STOPLOSS_HIT_SAME_CANDLE_AS_TARGET");
    expect(trade.netPnl!).toBeLessThan(trade.grossPnl!);
  });
  it("takes the target when only the target is touched", () => {
    const rows: Array<[number, number, number, number]> = [...BREAK_AND_RECOVER, [105, 106, 104, 105], [105, 125, 104, 124]];
    const result = backtestPdlBf({ contracts: [{ contract, candles: [...previousSession(), ...today(rows)] }], config });
    expect(result.trades[0]).toMatchObject({ exitReason: "TARGET_HIT", outcome: "TARGET_HIT" });
    expect(result.trades[0].rMultiple).toBeGreaterThan(1.9);
  });
});

// ---- runner end to end (paper) ----------------------------------------------------------------
describe("live runner → Smart Scalper → journal", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
    (await import("../../apps/web/lib/pdl-bf/runner")).resetPdlBfRunner();
  });
  afterEach(() => vi.useRealTimers());

  async function harness(rows: Array<[number, number, number, number]>, ltp: number, opts: { chainAge?: number; blocked?: string | null; candles?: PdlBfCandle[] } = {}) {
    const runner = await import("../../apps/web/lib/pdl-bf/runner");
    const candles = opts.candles ?? [...previousSession(), ...today(rows)];
    runner.configurePdlBfRunner({
      origin: "http://test",
      deps: {
        chain: async () => ({ spot: 24800, expiry: contract.expiry, updatedAt: Date.now() - (opts.chainAge ?? 0), contracts: [{ ...live(ltp), volume: 100_000, openInterest: 10_000, freezeQuantity: 1800 }] }),
        candles: async (_symbol: string, timeframe?: number) => (timeframe === 1 ? [] : candles), // trade 2 (1m) has its own tests
        now: () => Date.now(),
        safety: () => ({ blocked: opts.blocked ?? null }),
        availableFunds: () => 1_000_000,
      },
    });
    await runner.setPdlBfConfig({ minVolume: 0, strikesAroundAtm: 0, optionTypes: ["CE"] });
    return runner;
  }

  it("places the confirmed setup on the scalper at the next candle and journals entry and exit", async () => {
    vi.setSystemTime(ist(DAY, "09:30") + 6_000);
    const runner = await harness(BREAK_AND_RECOVER, 105);
    const result = await runner.runPdlBf("NIFTY");
    expect(result.placed).toBe(true);
    expect(result.position).toMatchObject({ stop: 98, trail: { rule: "PDL_BF" } });
    // The previous-day-low setup keeps its 1:2 target (re-derived from the actual fill).
    const fill = result.position!.entry;
    expect(result.position!.target).toBeCloseTo(fill + 2 * (fill - 98), 1);
    // Duplicate: the same setup is never placed twice.
    expect((await runner.runPdlBf("NIFTY")).placed).toBe(false);
    const dashboard = await runner.pdlBfDashboard();
    expect(dashboard.journal).toHaveLength(1);
    expect(dashboard.journal[0]).toMatchObject({ status: "OPEN", levelKind: "PDL", referenceLevel: 100, previousDayLow: 100, confirmationLow: 98, stopLoss: 98, entryReferencePrice: 105 });
    // Two breakdowns: the PDL (100, recovered) and the previous 4H low (118, still below it); one confirmed.
    expect(dashboard.performance).toMatchObject({ today: { breakdowns: 2, confirmed: 1 } });
    // Target exit → the journal row is closed with the exit premium, time, P&L and charges.
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    vi.setSystemTime(ist(DAY, "09:50"));
    await getScalper().manage({ symbol: "NIFTY", spot: 24900, bars: [], contracts: [live(130)] });
    await vi.waitFor(async () => expect((await runner.pdlBfDashboard()).journal[0].status).toBe("CLOSED"));
    const closed = (await runner.pdlBfDashboard()).journal[0];
    expect(closed).toMatchObject({ outcome: "TARGET_HIT", exitReason: "TARGET_HIT" });
    expect(closed.netPnl).toBeCloseTo(closed.grossPnl! - closed.charges!, 2);
  });

  it("price still below PDL → no entry; never trades on the breach", async () => {
    vi.setSystemTime(ist(DAY, "09:30") + 6_000);
    const runner = await harness([[110, 112, 103, 104], [103, 104, 97, 99], [99, 100, 96, 99.5]], 99);
    const result = await runner.runPdlBf("NIFTY");
    expect(result).toMatchObject({ placed: false, waiting: true });
  });

  it("market data disconnects → new entries suspended", async () => {
    vi.setSystemTime(ist(DAY, "09:30") + 6_000);
    const runner = await harness(BREAK_AND_RECOVER, 105, { chainAge: 10 * 60_000 });
    const result = await runner.runPdlBf("NIFTY");
    expect(result.placed).toBe(false);
    expect(result.error).toMatch(/suspended/);
    expect((await runner.pdlBfDashboard()).alerts[0].type).toBe("DATA_DISCONNECTED");
  });

  it("kill switch / broker refusal → no open position assumed, nothing journaled", async () => {
    vi.setSystemTime(ist(DAY, "09:30") + 6_000);
    const runner = await harness(BREAK_AND_RECOVER, 105, { blocked: "KILL_SWITCH_ACTIVE: test" });
    expect((await runner.runPdlBf("NIFTY")).placed).toBe(false);
    expect((await runner.pdlBfDashboard()).journal).toHaveLength(0);
  });
});

// ---- previous 4-hour candle low breakdown failure (1:1.5) -----------------------------------------
// previousSession(): PDL 100 at 12:35 (morning 4H candle); its 13:15-15:30 4H candle's low is 118.
// Today: breaks 118 at 09:20 (low 116), the 09:25 candle closes 122 > 118 (low 116.5); entry candle 09:30.
const FOUR_H_BREAK_AND_RECOVER: Array<[number, number, number, number]> = [[125, 126, 120, 121], [121, 122, 116, 117], [117, 123, 116.5, 122]];
/** Today 09:15-13:10 (48 candles) whose lowest low is `low` (at 11:00), then the given rows from 13:15. */
function morningThen(low: number, rows: Array<[number, number, number, number]>): PdlBfCandle[] {
  const morning = Array.from({ length: 48 }, (_, index) => ({ time: sec(ist(DAY, "09:15") + index * MIN5), open: 140, high: 144, low: index === 21 ? low : 136, close: 141, volume: 1000 }));
  const after = rows.map(([open, high, low2, close], index) => ({ time: sec(ist(DAY, "13:15") + index * MIN5), open, high, low: low2, close, volume: 2000 }));
  return [...morning, ...after];
}

describe("previous 4H candle low breakdown failure", () => {
  const levels = () => levelsOf(previousSession());
  it("before 13:15 the previous 4H candle is the previous session's 13:15-15:30 candle; from 13:15 it is today's 09:15-13:15", () => {
    const morning = fourHourReferences(previousSession(), levels(), ist(DAY, "10:00"), config);
    expect(morning).toHaveLength(1);
    expect(morning[0]).toMatchObject({ kind: "P4HL", level: 118, riskReward: 1.5, from: ist(DAY, "09:15"), until: ist(DAY, "13:15") });
    const afternoon = fourHourReferences([...previousSession(), ...morningThen(131, [])], levels(), ist(DAY, "13:20"), config);
    expect(afternoon.map((item) => item.level)).toEqual([118, 131]);
    expect(afternoon[1]).toMatchObject({ from: ist(DAY, "13:15"), until: ist(DAY, "15:30"), source: `4H ${DAY} 09:15-13:15` });
    expect(fourHourReferences(previousSession(), levels(), ist(DAY, "10:00"), pdlBfConfig({ fourHourEnabled: false }))).toEqual([]);
  });

  it("a break below the previous 4H low and a completed close back above it confirms, with a 1:1.5 target", () => {
    const setups = evaluateAllLevels({ contract, levels: levels(), candles: [...previousSession(), ...today(FOUR_H_BREAK_AND_RECOVER)], now: ist(DAY, "09:30"), config });
    const pdl = setups.find((setup) => setup.reference.kind === "PDL")!;
    const fourH = setups.find((setup) => setup.reference.kind === "P4HL")!;
    expect(pdl.state).toBe("SCANNING"); // 100 was never touched
    expect(fourH).toMatchObject({ state: "ENTRY_PENDING", stopLoss: 116.5, breakdownPrice: 116 });
    expect(fourH.setupId).toMatch(/^P4HBF:/);
    const decision = validateEntry(fourH, quote(123, ist(DAY, "09:30")), ist(DAY, "09:30"), config, limits);
    // risk 6.5 → target 123 + 1.5 × 6.5 = 132.75
    expect(decision.plan).toMatchObject({ entryReference: 123, stopLoss: 116.5, riskPerUnit: 6.5, riskReward: 1.5, target: 132.75 });
  });

  it("the afternoon 4H level: today's 09:15-13:15 low, only breakdowns from 13:15", () => {
    const candles = [...previousSession(), ...morningThen(131, [[133, 134, 129, 130], [130, 135, 129.5, 134]])];
    const setups = evaluateAllLevels({ contract, levels: levels(), candles, now: ist(DAY, "13:25"), config });
    const afternoon = setups.find((setup) => setup.reference.kind === "P4HL" && setup.reference.level === 131)!;
    expect(afternoon).toMatchObject({ state: "ENTRY_PENDING", stopLoss: 129.5, entryWindowStart: ist(DAY, "13:25") });
    // The morning 4H level (118) was never broken, and its window closed at 13:15.
    expect(setups.find((setup) => setup.reference.level === 118)?.state).toBe("SCANNING");
  });

  it("backtest takes a previous-4H-low trade at 1:1.5", () => {
    const rows: Array<[number, number, number, number]> = [...FOUR_H_BREAK_AND_RECOVER, [123, 124, 122, 123], [123, 140, 122, 139]];
    const result = backtestPdlBf({ contracts: [{ contract, candles: [...previousSession(), ...today(rows)] }], config });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({ levelKind: "P4HL", referenceLevel: 118, outcome: "TARGET_HIT" });
    expect(result.trades[0].riskReward).toBeCloseTo(1.5, 1);
  });
});

describe("previous 4H low → live runner → Smart Scalper (paper)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
    (await import("../../apps/web/lib/pdl-bf/runner")).resetPdlBfRunner();
  });
  afterEach(() => vi.useRealTimers());

  function deps(candles: PdlBfCandle[], ltp: number) {
    return {
      chain: async () => ({ spot: 24800, expiry: contract.expiry, updatedAt: Date.now(), contracts: [{ ...live(ltp), volume: 100_000, openInterest: 10_000, freezeQuantity: 1800 }] }),
      candles: async (_symbol: string, timeframe?: number) => (timeframe === 1 ? [] : candles), now: () => Date.now(), safety: () => ({ blocked: null }), availableFunds: () => 1_000_000,
    };
  }

  it("places a previous-4H-low breakdown failure on the scalper with a 1:1.5 target and journals it", async () => {
    vi.setSystemTime(ist(DAY, "09:30") + 6_000);
    const runner = await import("../../apps/web/lib/pdl-bf/runner");
    runner.configurePdlBfRunner({ origin: "http://test", deps: deps([...previousSession(), ...today(FOUR_H_BREAK_AND_RECOVER)], 123) });
    await runner.setPdlBfConfig({ minVolume: 0, strikesAroundAtm: 0, optionTypes: ["CE"] });
    const result = await runner.runPdlBf("NIFTY");
    expect(result.placed).toBe(true);
    const position = result.position!;
    expect(position).toMatchObject({ stop: 116.5, trail: { rule: "PDL_BF" } });
    expect(position.target).toBeCloseTo(position.entry + 1.5 * (position.entry - 116.5), 1);
    expect(result.summary).toMatch(/4H low ₹118/);
    // It is on the scalper's book.
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    expect((await getScalper().currentEngineTrade())?.label).toMatch(contract.symbol);
    const dashboard = await runner.pdlBfDashboard();
    expect(dashboard.journal[0]).toMatchObject({ status: "OPEN", levelKind: "P4HL", referenceLevel: 118, stopLoss: 116.5 });
    expect(dashboard.signals[0]).toMatchObject({ levelKind: "P4HL", level: 118, riskReward: 1.5 });
    expect(dashboard.journal[0].riskReward).toBeCloseTo(1.5, 1); // planned, from the actual fill
    // The premium reaches the target → TARGET_HIT; realised R is just under 1.5 after exit slippage.
    vi.setSystemTime(ist(DAY, "09:50"));
    await getScalper().manage({ symbol: "NIFTY", spot: 24900, bars: [], contracts: [live(position.target!)] });
    await vi.waitFor(async () => expect((await runner.pdlBfDashboard()).journal[0].status).toBe("CLOSED"));
    const closed = (await runner.pdlBfDashboard()).journal[0];
    expect(closed).toMatchObject({ outcome: "TARGET_HIT", exitReason: "TARGET_HIT", levelKind: "P4HL" });
    expect(closed.rMultiple!).toBeGreaterThan(1.35);
    expect(closed.rMultiple!).toBeLessThanOrEqual(1.5);
  });

  it("a contract confirming on both levels in the same candle is placed once", async () => {
    // Previous session: PDL 100 and afternoon 4H low 100 too (one shared low at 14:00).
    const prev = previousSession().map((candle, index) => (index >= 48 ? { ...candle, low: index === 57 ? 100 : candle.low } : candle));
    vi.setSystemTime(ist(DAY, "09:30") + 6_000);
    const runner = await import("../../apps/web/lib/pdl-bf/runner");
    runner.configurePdlBfRunner({ origin: "http://test", deps: deps([...prev, ...today(BREAK_AND_RECOVER)], 105) });
    await runner.setPdlBfConfig({ minVolume: 0, strikesAroundAtm: 0, optionTypes: ["CE"] });
    const result = await runner.runPdlBf("NIFTY");
    expect(result.placed).toBe(true);
    expect(result.summary).toMatch(/PDL ₹100/); // the previous-day-low setup (1:2) is the one kept
    expect((await runner.runPdlBf("NIFTY")).placed).toBe(false);
    expect((await runner.pdlBfDashboard()).journal).toHaveLength(1);
  });

  it("auto-trader tick → /api/algo-trading PLACE_ON_SCALPER → runner → Smart Scalper, for PDL and for the previous 4H low", async () => {
    const auto = await import("../../apps/web/lib/vwap-auto-trader");
    const route = await import("../../apps/web/app/api/algo-trading/route");
    const runner = await import("../../apps/web/lib/pdl-bf/runner");
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    for (const [rows, ltp, stop, rr] of [[BREAK_AND_RECOVER, 105, 98, 2], [FOUR_H_BREAK_AND_RECOVER, 123, 116.5, 1.5]] as const) {
      delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
      runner.resetPdlBfRunner();
      auto.resetVwapAutoTrader();
      vi.setSystemTime(ist(DAY, "09:30") + 6_000);
      // The route hands PDL_BF to the runner; the runner's market data is the only stub.
      runner.configurePdlBfRunner({ origin: "http://test", deps: deps([...previousSession(), ...today(rows as Array<[number, number, number, number]>)], ltp) });
      await runner.setPdlBfConfig({ minVolume: 0, strikesAroundAtm: 0, optionTypes: ["CE"] });
      const place = async (input: { underlying: string; riskReward: string; settings: unknown; strategy: string }) => {
        const response = await route.POST(new Request("http://test/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "PLACE_ON_SCALPER", origin: "AUTO_TRADER", ...input }) }));
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      };
      auto.ensureVwapAutoTrader("http://test", { place: place as never, openTrade: () => getScalper().currentEngineTrade(), now: () => Date.now(), load: async () => ({ enabled: true, strategy: "PDL_BF", indices: ["NIFTY"], riskReward: "1:2", settings: {}, defaultsVersion: 99 }) as never, save: async () => undefined });
      await auto.setVwapAutoTrader({ index: "NIFTY", enabled: true, strategy: "PDL_BF" });
      const tick = await auto.vwapAutoTraderTick();
      expect(tick, JSON.stringify(auto.vwapAutoTraderStatus().lastByIndex)).toMatchObject({ placed: "NIFTY" });
      const open = await getScalper().currentEngineTrade();
      expect(open).toMatchObject({ stop });
      expect(open!.target!).toBeCloseTo(open!.entry + rr * (open!.entry - stop), 1);
      expect(auto.vwapAutoTraderStatus().lastByIndex.NIFTY).toMatchObject({ status: "PLACED" });
      // One trade at a time: the scalper exits it at its target before the next setup is taken.
      vi.setSystemTime(ist(DAY, "09:50"));
      const exit = await getScalper().manage({ symbol: "NIFTY", spot: 24900, bars: [], contracts: [live(open!.target!)] });
      expect(exit.exited[0]).toMatchObject({ exitReason: "TARGET_HIT" });
      expect(await getScalper().currentEngineTrade()).toBeNull();
    }
    auto.resetVwapAutoTrader();
  });
});

describe("activated auto-execute → the Smart Scalper engine places and manages the trade on its own", () => {
  afterEach(async () => {
    (await import("../../apps/web/lib/vwap-auto-trader")).resetVwapAutoTrader();
    (await import("../../apps/web/lib/scalper-monitor")).stopScalperMonitor();
    vi.useRealTimers();
  });

  it("with PDL-BF switched on, the scheduled 1-minute tick places the setup on the scalper and the scalper's exit monitor closes it, with no page and no manual call", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ist(DAY, "09:29") + 30_000); // before the 09:30 entry candle
    delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
    const auto = await import("../../apps/web/lib/vwap-auto-trader");
    const route = await import("../../apps/web/app/api/algo-trading/route");
    const runner = await import("../../apps/web/lib/pdl-bf/runner");
    const monitor = await import("../../apps/web/lib/scalper-monitor");
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    runner.resetPdlBfRunner();
    auto.resetVwapAutoTrader();
    let premium = 123;
    runner.configurePdlBfRunner({ origin: "http://test", deps: {
      chain: async () => ({ spot: 24800, expiry: contract.expiry, updatedAt: Date.now(), contracts: [{ ...live(premium), volume: 100_000, openInterest: 10_000, freezeQuantity: 1800 }] }),
      candles: async (_symbol: string, timeframe?: number) => (timeframe === 1 ? [] : [...previousSession(), ...today(FOUR_H_BREAK_AND_RECOVER)]), now: () => Date.now(), safety: () => ({ blocked: null }), availableFunds: () => 1_000_000,
    } });
    await runner.setPdlBfConfig({ minVolume: 0, strikesAroundAtm: 0, optionTypes: ["CE"] });
    // The server's own wiring: the auto-trader posts PLACE_ON_SCALPER to the route on its timer.
    const place = async (input: Record<string, unknown>) => {
      const response = await route.POST(new Request("http://test/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "PLACE_ON_SCALPER", origin: "AUTO_TRADER", ...input }) }));
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    auto.ensureVwapAutoTrader("http://test", { place: place as never, openTrade: () => getScalper().currentEngineTrade(), now: () => Date.now(), load: async () => null, save: async () => undefined });
    // The scalper's server-side exit monitor reads live premiums on its own timer.
    monitor.ensureScalperMonitor("http://test", { optionQuote: async () => premium, spot: async () => 24800, bars: async () => [], now: () => Date.now() });
    // Activate: Trade: Automatic on the Scalper with PDL-BF selected = this call (via /api/algo-trading AUTO_TRADER).
    await auto.setVwapAutoTrader({ index: "NIFTY", enabled: true, strategy: "PDL_BF" });
    expect(await getScalper().currentEngineTrade()).toBeNull();

    // 09:30:06, the first tick after the 09:30 candle opens: placed on the scalper by the timer alone.
    await vi.advanceTimersByTimeAsync(40_000);
    const open = await getScalper().currentEngineTrade();
    expect(open).toMatchObject({ stop: 116.5, underlying: "NIFTY" });
    expect(open!.label).toContain(contract.symbol);
    expect(auto.vwapAutoTraderStatus().lastByIndex.NIFTY).toMatchObject({ status: "PLACED" });
    const snapshot = await getScalper().snapshot();
    expect(snapshot.positions.find((position) => position.trail?.rule === "PDL_BF")).toBeTruthy();

    // The next ticks see the open trade and place nothing else (one trade at a time).
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await getScalper().snapshot()).positions).toHaveLength(1);

    // The premium falls through the stop: the scalper's monitor exits it within one 5 s pass.
    premium = 116;
    await vi.advanceTimersByTimeAsync(monitor.SCALPER_MONITOR_MS + 100);
    expect(await getScalper().currentEngineTrade()).toBeNull();
    expect((await getScalper().snapshot()).closed[0]).toMatchObject({ exitReason: "STOPLOSS_HIT" });
    await vi.waitFor(async () => expect((await runner.pdlBfDashboard()).journal[0]).toMatchObject({ status: "CLOSED", outcome: "STOPLOSS_HIT", levelKind: "P4HL" }));
  });
});

describe("auto-trader default strategy", () => {
  it("PDL-BF is the default and older saved configs are moved onto it once", async () => {
    const auto = await import("../../apps/web/lib/vwap-auto-trader");
    auto.resetVwapAutoTrader();
    let saved: Record<string, unknown> | null = { enabled: true, strategy: "VWAP_EMA_SCALP", indices: ["NIFTY", "CRUDEOIL"], riskReward: "1:2", settings: {} };
    const place = vi.fn(async () => ({ status: 200, body: { placed: false, waiting: true, summary: "waiting" } as Record<string, unknown> }));
    auto.ensureVwapAutoTrader("http://test", { place, openTrade: async () => null, now: () => ist(DAY, "10:00"), load: async () => saved as never, save: async (config) => { saved = config as never; } });
    await auto.vwapAutoTraderTick();
    expect(auto.vwapAutoTraderStatus()).toMatchObject({ strategy: "PDL_BF", indices: ["NIFTY"], enabled: true });
    expect(place).toHaveBeenCalledWith(expect.objectContaining({ strategy: "PDL_BF", underlying: "NIFTY" }));
    // An explicit later choice is kept.
    await auto.setVwapAutoTrader({ index: "NIFTY", enabled: true, strategy: "NIFTY_SNIPER" });
    expect(auto.vwapAutoTraderStatus().strategy).toBe("NIFTY_SNIPER");
    auto.resetVwapAutoTrader();
  });
});
