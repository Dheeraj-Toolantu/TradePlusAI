import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pdlBfConfig, scoreStrikes, type PdlBfCandle } from "../../services/strategy/src/pdl-bf/pdl-bf-engine";
import { SmartScalper, valueOption, type ScalperContract, type ScalperPlan } from "../../services/paper-trading/src/smart-scalper";
import type { ChainRow } from "../../apps/web/lib/pdl-bf/runner";

/**
 * PDL-BF two trades on one strike:
 *   trade 1: 1 lot on the 5-minute close back above the level (fixed stop / R:R target);
 *   trade 2: 3 lots on the 1-minute close back above it, scaled out in points (NIFTY 15 / 25, SENSEX 20 / 40):
 *            T1 lot, then the stop to breakeven; T2 lot (or breakeven); the last lot trailed, never below breakeven.
 * The strike is the confirmed one with the best delta / gamma / theta; one strike per index; FIRST_CONFIRMED
 * trades only the first index to confirm, ALL trades every index.
 */

const PREV = "2026-11-02";
const DAY = "2026-11-03";
const ist = (date: string, hhmm: string, seconds = 0) => Date.parse(`${date}T${hhmm}:00+05:30`) + seconds * 1000;
const sec = (ms: number) => Math.floor(ms / 1000);
const MIN5 = 5 * 60_000;
const MIN1 = 60_000;

/** Previous session (75 five-minute candles): PDL 100, afternoon 4H low 118. */
function previousSession(): PdlBfCandle[] {
  return Array.from({ length: 75 }, (_, index) => {
    const base = 130 - (index % 10);
    return { time: sec(ist(PREV, "09:15") + index * MIN5), open: base, high: base + 4, low: index === 40 ? 100 : base - 3, close: index === 74 ? 125 : base + 1, volume: 1000 };
  });
}
const rows = (start: string, step: number, items: Array<[number, number, number, number]>) => items.map(([open, high, low, close], index) => ({ time: sec(ist(DAY, start) + index * step), open, high, low, close, volume: 1000 }));
// 1-minute: breakdown at 09:16 (low 97), close back above 100 at 09:17 (low 98.5) → entry candle 09:18.
const ONE_MIN = rows("09:15", MIN1, [[110, 111, 103, 104], [104, 104, 97, 99], [99, 103, 98.5, 102], [102, 104, 101, 103], [103, 104, 102, 103]]);
// 5-minute: the 09:15 candle dips to 97 and closes 103 > 100 (same-candle confirmation) → entry candle 09:20.
const FIVE_MIN = rows("09:15", MIN5, [[110, 112, 97, 103]]);

const row = (symbol: string, premium: number, extra: Partial<ChainRow> = {}): ChainRow => ({
  symbol, contract: "CALL", expiry: "2026-11-10", strike: Number(symbol.match(/(\d{5})CE$/)?.[1] ?? 24800), premium, bid: premium - 0.5, ask: premium,
  openInterest: 50_000, volume: 100_000, iv: 13, delta: 0.5, theta: -6, gamma: 0.0012, lotSize: 65, tickSize: 0.05, freezeQuantity: 1800, ...extra,
});

// ---- scale-out on the Smart Scalper -------------------------------------------------------------
describe("trade 2 scale-out on the Smart Scalper (3 lots)", () => {
  const contract: ScalperContract = { symbol: "NIFTY26N1024800CE", contract: "CALL", expiry: "2026-11-10", strike: 24800, premium: 102, bid: 101.5, ask: 102, openInterest: 1, volume: 1, iv: 13, delta: 0.5, theta: -5, lotSize: 65, tickSize: 0.05 };
  const quote = (premium: number) => [{ ...contract, premium, bid: premium - 0.5, ask: premium }];
  const plan = (): ScalperPlan => ({
    kind: "SCALP", side: "CE", legs: [{ symbol: contract.symbol, contract: "CALL", strike: 24800, side: "BUY", price: 102, valuation: valueOption(contract, 24800) }],
    lots: 3, quantity: 195, entry: 102, stop: 98.5, target: 127, riskPerLot: 227.5, rewardPerLot: 1625, riskReward: 7.14, spot: { entry: 24800, stop: 0, target: 0 }, reason: "PDL-BF trade 2",
    trail: { rule: "PDL_BF", costPerUnit: 0.5 },
    risk: { maxEntry: 107, maxTarget: 0, minRiskReward: 0, stopGap: 0.1, feesAtStopPerLot: 60, lotSize: 65, fixedLots: 3, ladder: { t1Points: 15, t2Points: 25, trailPoints: 15, t1Lots: 1, t2Lots: 1 } },
  });
  const book = async (clock: { now: Date }) => {
    const scalper = new SmartScalper({ now: () => clock.now, hydrate: false });
    const placed = await scalper.place("NIFTY", plan(), [contract], { setupId: "PDLBF1M:test", settings: { maxLossPerTrade: 1500 } });
    expect(placed.placed).toBe(true);
    return { scalper, position: (placed as { position: { entry: number; quantity: number; target: number; stop: number; ladder: { t1: { price: number; quantity: number }; t2: { price: number; quantity: number }; breakeven: number } } }).position };
  };
  const manage = (scalper: SmartScalper, premium: number) => scalper.manage({ symbol: "NIFTY", spot: 24800, bars: [], contracts: quote(premium) });

  it("books 1 lot at +15, moves the stop to breakeven, books 1 lot at +25, then trails the last lot (never below breakeven)", async () => {
    const clock = { now: new Date(ist(DAY, "09:18", 10)) };
    const { scalper, position } = await book(clock);
    expect(position).toMatchObject({ entry: 102, quantity: 195, stop: 98.5, target: 127, ladder: { t1: { price: 117, quantity: 65 }, t2: { price: 127, quantity: 65 }, breakeven: 102.5 } });
    const t1 = await manage(scalper, 117.5);
    expect(t1.exited.map((item) => [item.exitReason, item.quantity])).toEqual([["SCALE_OUT_T1", 65]]);
    expect(t1.positions[0]).toMatchObject({ quantity: 130, stop: 102.5 }); // breakeven covers the charges
    const t2 = await manage(scalper, 127.5);
    expect(t2.exited.map((item) => [item.exitReason, item.quantity])).toEqual([["SCALE_OUT_T2", 65]]);
    expect(t2.positions[0]).toMatchObject({ quantity: 65, target: null, stop: 112.5 }); // 127.5 − 15
    await manage(scalper, 140);
    expect((await scalper.snapshot()).positions[0].stop).toBe(125); // trails 15 under the best premium
    const last = await manage(scalper, 124.5);
    expect(last.exited.map((item) => [item.exitReason, item.quantity])).toEqual([["TRAILING_STOP", 65]]);
    expect(last.positions).toHaveLength(0);
  });

  it("a gap through T1 and T2 books both lots on one tick", async () => {
    const { scalper } = await book({ now: new Date(ist(DAY, "09:18", 10)) });
    const result = await manage(scalper, 130);
    expect(result.exited.map((item) => item.exitReason)).toEqual(["SCALE_OUT_T1", "SCALE_OUT_T2"]);
    expect(result.positions[0]).toMatchObject({ quantity: 65, stop: 115 });
  });

  it("after T1 the second lot exits at breakeven, with the third", async () => {
    const { scalper } = await book({ now: new Date(ist(DAY, "09:18", 10)) });
    await manage(scalper, 118);
    const result = await manage(scalper, 102.4);
    expect(result.exited.map((item) => [item.exitReason, item.quantity])).toEqual([["BREAKEVEN_STOP", 130]]);
  });

  it("before T1 the stop closes all 3 lots", async () => {
    const { scalper } = await book({ now: new Date(ist(DAY, "09:18", 10)) });
    const result = await manage(scalper, 98.4);
    expect(result.exited.map((item) => [item.exitReason, item.quantity])).toEqual([["STOPLOSS_HIT", 195]]);
  });
});

// ---- strike selection ----------------------------------------------------------------------------
describe("strike selection by delta, gamma and theta", () => {
  const config = pdlBfConfig();
  const candidate = (symbol: string, strike: number, premium: number, delta: number, gamma: number, theta: number) => ({ symbol, optionType: "CE" as const, strike, premium, delta, gamma, theta, iv: 13, expiry: "2026-11-10" });
  it("prefers the near-the-money strike (delta ~0.5, high gamma, modest theta) over deep OTM and deep ITM", () => {
    const scores = scoreStrikes([
      candidate("OTM", 25200, 20, 0.15, 0.0006, -4),
      candidate("ATM", 24800, 110, 0.52, 0.0012, -7),
      candidate("ITM", 24400, 420, 0.85, 0.0005, -8),
    ], 24800, DAY, config);
    expect(scores[0]).toMatchObject({ symbol: "ATM", eligible: true });
    expect(scores.find((score) => score.symbol === "OTM")!.eligible).toBe(false); // |delta| outside 0.3-0.7
    expect(scores.find((score) => score.symbol === "ITM")!.eligible).toBe(false);
  });
  it("between two eligible strikes, heavy time decay loses", () => {
    const scores = scoreStrikes([candidate("DECAYING", 24850, 60, 0.45, 0.0012, -15), candidate("STEADY", 24800, 90, 0.5, 0.0012, -6)], 24800, DAY, config);
    expect(scores.map((score) => score.symbol)).toEqual(["STEADY", "DECAYING"]);
    expect(scores[0].note).toMatch(/Δ 0.5 · Γ/);
  });
  it("works without chain gamma (Black-Scholes from IV)", () => {
    const scores = scoreStrikes([candidate("A", 24800, 100, 0.5, 0, -6), candidate("B", 25000, 50, 0.35, 0, -6)], 24800, DAY, config);
    expect(scores.every((score) => score.gamma > 0)).toBe(true);
    expect(scores[0].symbol).toBe("A");
  });
});

// ---- live runner: both trades through the Smart Scalper ----------------------------------------
describe("live runner: trade 2 (1m, 3 lots) and trade 1 (5m, 1 lot) on the same strike", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
    (await import("../../apps/web/lib/pdl-bf/runner")).resetPdlBfRunner();
  });
  afterEach(() => vi.useRealTimers());

  /** chains: per underlying, the rows and each row's 5m / 1m candles (by symbol). */
  async function runnerWith(chains: Record<string, () => ChainRow[]>, candles: Record<string, { five: PdlBfCandle[]; one: PdlBfCandle[] }>, settings: Record<string, unknown> = {}) {
    const runner = await import("../../apps/web/lib/pdl-bf/runner");
    runner.configurePdlBfRunner({
      origin: "http://test",
      deps: {
        chain: async (underlying) => ({ spot: underlying === "SENSEX" ? 80000 : 24800, expiry: "2026-11-10", updatedAt: Date.now(), contracts: chains[underlying]?.() ?? [] }),
        candles: async (symbol, timeframe) => (timeframe === 1 ? candles[symbol]?.one ?? [] : candles[symbol]?.five ?? []),
        now: () => Date.now(),
        safety: () => ({ blocked: null }),
        availableFunds: () => 1_000_000,
      },
    });
    await runner.setPdlBfConfig({ minVolume: 0, strikesAroundAtm: 2, optionTypes: ["CE"], ...settings });
    return runner;
  }
  const NIFTY = "NIFTY26N1024800CE";
  const day = (one = ONE_MIN, five = FIVE_MIN) => ({ five: [...previousSession(), ...five], one });

  it("places trade 2 at the 1-minute confirmation, trade 1 at the 5-minute one, and journals the scale-out", async () => {
    let premium = 102;
    const runner = await runnerWith({ NIFTY: () => [row(NIFTY, premium)] }, { [NIFTY]: day() });
    vi.setSystemTime(ist(DAY, "09:18", 6));
    const first = await runner.runPdlBf("NIFTY");
    expect(first.placed).toBe(true);
    expect(first.summary).toMatch(/trade 2 \(1m, 3 lots\)/);
    expect(first.position).toMatchObject({ quantity: 195, stop: 98.5, trail: { rule: "PDL_BF" }, ladder: { t1: { quantity: 65 }, t2: { quantity: 65 } } });
    const fill = first.position!.entry;
    expect(first.position!.ladder!.t1.price).toBeCloseTo(fill + 15, 1);
    expect(first.position!.target).toBeCloseTo(fill + 25, 1);

    // 09:20: the 5-minute candle closed back above the PDL → trade 1, 1 lot, same strike, R:R 1:2 target.
    premium = 103;
    vi.setSystemTime(ist(DAY, "09:20", 6));
    const second = await runner.runPdlBf("NIFTY");
    expect(second.placed).toBe(true);
    expect(second.summary).toMatch(/trade 1 \(5m, 1 lot\)/);
    expect(second.position).toMatchObject({ quantity: 65, stop: 97 });
    expect(second.position!.ladder).toBeUndefined();
    expect(second.position!.target).toBeCloseTo(second.position!.entry + 2 * (second.position!.entry - 97), 1);
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    expect((await getScalper().snapshot()).positions.filter((position) => position.trail?.rule === "PDL_BF").map((position) => position.legs[0].symbol)).toEqual([NIFTY, NIFTY]);

    // Scale out trade 2; trade 1 keeps its own fixed stop / target.
    vi.setSystemTime(ist(DAY, "09:30"));
    await getScalper().manage({ symbol: "NIFTY", spot: 24900, bars: [], contracts: [row(NIFTY, fill + 16)] });
    await getScalper().manage({ symbol: "NIFTY", spot: 24900, bars: [], contracts: [row(NIFTY, fill + 26)] });
    await getScalper().manage({ symbol: "NIFTY", spot: 24900, bars: [], contracts: [row(NIFTY, fill + 35)] });
    await getScalper().manage({ symbol: "NIFTY", spot: 24900, bars: [], contracts: [row(NIFTY, fill + 19.5)] }); // trail 20 under 35 → the last lot exits
    await vi.waitFor(async () => expect((await runner.pdlBfDashboard()).journal.find((entry) => entry.tradeType === "1M")?.status).toBe("CLOSED"));
    const journal = (await runner.pdlBfDashboard()).journal;
    const two = journal.find((entry) => entry.tradeType === "1M")!;
    expect(two).toMatchObject({ quantity: 195, outcome: "TARGET_HIT", lots: 3 });
    expect(two.scaleOuts!.map((item) => [item.exitReason, item.quantity])).toEqual([["SCALE_OUT_T1", 65], ["SCALE_OUT_T2", 65]]);
    expect(two.exitReason).toBe("SCALE_OUT_T1 + SCALE_OUT_T2 + TRAILING_STOP");
    // Totals over the three exits (each exit fill carries the paper slippage).
    expect(two.grossPnl!).toBeCloseTo(two.scaleOuts!.reduce((sum, item) => sum + item.grossPnl, 0) + 65 * (two.exitPrice! * 3 - two.scaleOuts!.reduce((sum, item) => sum + item.exitPrice, 0) - two.entryPrice), 0);
    expect(two.grossPnl!).toBeGreaterThan(65 * (16 + 26 + 19.5) * 0.95);
    expect(two.netPnl!).toBeLessThan(two.grossPnl!);
    expect(journal.find((entry) => entry.tradeType === "5M")).toMatchObject({ quantity: 65, status: "CLOSED", outcome: "TARGET_HIT" }); // fill + 35 passed its 1:2 target
  });

  it("armed LIVE for PDL-BF: trade 1 goes to Groww at the armed lots (target 1:2 net), trade 2 stays on paper", async () => {
    let premium = 102;
    const runner = await runnerWith({ NIFTY: () => [row(NIFTY, premium)] }, { [NIFTY]: day() });
    const sent: Array<Record<string, unknown>> = [];
    const { configurePdlBfRunner } = runner;
    const base = (globalThis as { __tradepulsePdlBf?: { deps: Record<string, unknown> } }).__tradepulsePdlBf!.deps;
    configurePdlBfRunner({ deps: { ...base, liveArm: () => ({ lots: 2 }), placeLive: async (input) => { sent.push(input as unknown as Record<string, unknown>); return { ok: true, order: { id: "live-T1", price: 103.5, quantity: 130, stopLoss: 97, target: 117, createdAt: new Date().toISOString() } }; } } as never });
    vi.setSystemTime(ist(DAY, "09:18", 6));
    const first = await runner.runPdlBf("NIFTY");
    expect(first.summary).toMatch(/trade 2 \(1m, 3 lots\)/);
    expect(first.position).toMatchObject({ quantity: 195, trail: { rule: "PDL_BF" } }); // paper
    expect(sent).toHaveLength(0);

    premium = 103;
    vi.setSystemTime(ist(DAY, "09:20", 6));
    const second = await runner.runPdlBf("NIFTY");
    expect(second.placed).toBe(true);
    expect(second.summary).toMatch(/^LIVE PDL-BF NIFTY trade 1 \(5m, 2 lots, LIVE\)/);
    expect(sent).toEqual([expect.objectContaining({ symbol: NIFTY, lots: 2, stopLoss: 97, strategy: "PDL_BF", netRewardRisk: 2 })]);
    expect(String(sent[0].setupId)).toMatch(/^PDLBF/);
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    expect((await getScalper().snapshot()).positions.filter((position) => position.trail?.rule === "PDL_BF")).toHaveLength(1); // only trade 2 on paper
    const live = (await runner.pdlBfDashboard()).journal.find((entry) => entry.tradeType === "5M");
    expect(live).toMatchObject({ mode: "LIVE", tradeId: "live-T1", quantity: 130, lots: 2, status: "OPEN" });

    // The same setup is never sent twice.
    await runner.runPdlBf("NIFTY");
    expect(sent).toHaveLength(1);
  });

  it("armed LIVE but Groww refuses: nothing is assumed and the setup is not placed on paper instead", async () => {
    let premium = 102;
    const runner = await runnerWith({ NIFTY: () => [row(NIFTY, premium)] }, { [NIFTY]: day() }, { trade2Enabled: false });
    const base = (globalThis as { __tradepulsePdlBf?: { deps: Record<string, unknown> } }).__tradepulsePdlBf!.deps;
    runner.configurePdlBfRunner({ deps: { ...base, liveArm: () => ({ lots: 1 }), placeLive: async () => ({ ok: false, error: "Live checks failed at 1 lot(s): Daily loss budget" }) } as never });
    premium = 103;
    vi.setSystemTime(ist(DAY, "09:20", 6));
    const result = await runner.runPdlBf("NIFTY");
    expect(result.placed).toBe(false);
    expect(result.error).toMatch(/Daily loss budget/);
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    expect((await getScalper().snapshot()).positions).toHaveLength(0);
  });

  it("several strikes confirm: the best delta / gamma / theta strike is traded; then the strike is locked", async () => {
    const OTHER = "NIFTY26N1024900CE";
    const contracts = () => [row(OTHER, 102, { delta: 0.42, theta: -16, gamma: 0.0009 }), row(NIFTY, 102)];
    const runner = await runnerWith({ NIFTY: contracts }, { [NIFTY]: day(), [OTHER]: day() });
    vi.setSystemTime(ist(DAY, "09:18", 6));
    const result = await runner.runPdlBf("NIFTY");
    expect(result.placed).toBe(true);
    expect(result.position!.legs[0].symbol).toBe(NIFTY);
    expect((await runner.pdlBfDashboard()).strikeSelection.NIFTY).toMatch(new RegExp(`^${NIFTY}: Δ 0.5`));
    // 09:20: both strikes confirm on 5 minutes; only the locked strike's trade 1 is placed.
    vi.setSystemTime(ist(DAY, "09:20", 6));
    const second = await runner.runPdlBf("NIFTY");
    expect(second.placed).toBe(true);
    expect(second.summary).not.toMatch(OTHER);
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    expect((await getScalper().snapshot()).positions.map((position) => position.legs[0].symbol)).toEqual([NIFTY, NIFTY]);
    expect((await runner.pdlBfDashboard()).alerts.some((alert) => alert.symbol === OTHER && /One strike per index/.test(alert.text) || alert.symbol === OTHER && /better strike score/.test(alert.text))).toBe(true);
  });

  it("the locked strike keeps the second trade even when a better strike confirms later", async () => {
    const BETTER = "NIFTY26N1024750CE";
    // NIFTY 24800 confirms on 1 minute first (slightly worse Greeks); 24750 only confirms on 5 minutes.
    const contracts = () => [row(BETTER, 102, { delta: 0.5, theta: -4, gamma: 0.0013 }), row(NIFTY, 102, { delta: 0.4, theta: -9, gamma: 0.001 })];
    const runner = await runnerWith({ NIFTY: contracts }, { [NIFTY]: day(), [BETTER]: day([]) });
    vi.setSystemTime(ist(DAY, "09:18", 6));
    expect((await runner.runPdlBf("NIFTY")).position!.legs[0].symbol).toBe(NIFTY);
    vi.setSystemTime(ist(DAY, "09:20", 6));
    const second = await runner.runPdlBf("NIFTY");
    expect(second.placed).toBe(true);
    expect(second.position!.legs[0].symbol).toBe(NIFTY); // not the better-scored 24750: one strike per index
    expect((await runner.pdlBfDashboard()).alerts.some((alert) => alert.symbol === BETTER && /One strike per index/.test(alert.text))).toBe(true);
  });

  it("a strike outside the delta band is never traded", async () => {
    const runner = await runnerWith({ NIFTY: () => [row(NIFTY, 102, { delta: 0.12 })] }, { [NIFTY]: day() });
    vi.setSystemTime(ist(DAY, "09:18", 6));
    const result = await runner.runPdlBf("NIFTY");
    expect(result).toMatchObject({ placed: false, error: expect.stringContaining("delta band") });
  });

  it("FIRST_CONFIRMED: SENSEX waits while NIFTY trades; ALL: both indices trade, one strike each", async () => {
    const SENSEX = "SENSEX26N1380000CE";
    const sensexRow = () => [row(SENSEX, 102, { strike: 80000, lotSize: 20 })];
    const candles = { [NIFTY]: day(), [SENSEX]: day() };
    const runner = await runnerWith({ NIFTY: () => [row(NIFTY, 102)], SENSEX: sensexRow }, candles);
    vi.setSystemTime(ist(DAY, "09:18", 6));
    expect((await runner.runPdlBf("NIFTY")).placed).toBe(true);
    const blocked = await runner.runPdlBf("SENSEX");
    expect(blocked).toMatchObject({ placed: false, error: expect.stringContaining("First-confirmed mode: PDL-BF is trading NIFTY") });

    await runner.setPdlBfConfig({ indexMode: "ALL" });
    const sensex = await runner.runPdlBf("SENSEX");
    expect(sensex.placed).toBe(true);
    // SENSEX scale-out: 20 / 40 points, 3 lots of 20.
    expect(sensex.position).toMatchObject({ quantity: 60, ladder: { t1: { quantity: 20 }, t2: { quantity: 20 } } });
    expect(sensex.position!.ladder!.t1.price).toBeCloseTo(sensex.position!.entry + 20, 1);
    expect(sensex.position!.target).toBeCloseTo(sensex.position!.entry + 40, 1);
  });

  it("the auto-trader keeps scanning the other indices after a PDL-BF placement, and one switch covers all three", async () => {
    const auto = await import("../../apps/web/lib/vwap-auto-trader");
    auto.resetVwapAutoTrader();
    const place = vi.fn(async (input: { underlying: string }) => ({ status: 200, body: { placed: input.underlying !== "BANKNIFTY", waiting: input.underlying === "BANKNIFTY", summary: `placed ${input.underlying}` } as Record<string, unknown> }));
    vi.setSystemTime(ist(DAY, "10:00", 6));
    auto.ensureVwapAutoTrader("http://test", { place, openTrade: async () => null, now: () => Date.now(), load: async () => null, save: async () => undefined });
    const status = await auto.setVwapAutoTrader({ index: "NIFTY", enabled: true, strategy: "PDL_BF" });
    expect(status.indices).toEqual(["NIFTY", "BANKNIFTY", "SENSEX"]);
    expect(await auto.vwapAutoTraderTick()).toEqual({ placed: "NIFTY" });
    expect(place.mock.calls.map((call) => call[0].underlying)).toEqual(["NIFTY", "BANKNIFTY", "SENSEX"]);
    expect((await auto.setVwapAutoTrader({ index: "SENSEX", enabled: false, strategy: "PDL_BF" })).indices).toEqual([]);
    auto.resetVwapAutoTrader();
  });
});
