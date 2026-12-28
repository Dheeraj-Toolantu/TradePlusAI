import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hedge15Config, selectHedge, type HedgeRow } from "../../services/strategy/src/hedge-15m/hedge-selector";
import { bs, yearsToExpiry } from "../../services/strategy/src/sweep-reversal/option-selector";
import { firestoreFake } from "../setup/firestore-fake";
import { SmartScalper, valueOption, type ScalperPlan } from "../../services/paper-trading/src/smart-scalper";

/** 15-Min Opening Hedge: BUY a call + a put, 3 lots each, SL 5 / target 10 points a leg, 09:15-09:20, 15-minute time exit. */
const DAY = "2026-11-03"; // Tuesday
const EXPIRY = "2026-11-10";
const at = (hhmmss: string, day = DAY) => Date.parse(`${day}T${hhmmss}+05:30`);
const SPECS: Record<string, { spot: number; step: number; lot: number }> = { NIFTY: { spot: 26010, step: 50, lot: 65 }, BANKNIFTY: { spot: 59020, step: 100, lot: 30 }, SENSEX: { spot: 85030, step: 100, lot: 20 } };
/** A Black-Scholes chain with the option-chain route's ask model. */
function chain(index: string, change: (row: HedgeRow) => HedgeRow = (row) => row): HedgeRow[] {
  const { spot, step, lot } = SPECS[index];
  const atm = Math.round(spot / step) * step;
  const rows: HedgeRow[] = [];
  for (let k = -25; k <= 25; k += 1) for (const type of ["CE", "PE"] as const) {
    const strike = atm + k * step;
    const g = bs(type, spot, strike, yearsToExpiry(EXPIRY, at("09:16:00")), 13);
    const premium = Math.max(0.05, Math.round(g.price * 20) / 20);
    const otm = type === "CE" ? k : -k;
    rows.push(change({ symbol: `${index}26N10${strike}${type}`, contract: type === "CE" ? "CALL" : "PUT", expiry: EXPIRY, strike, premium, ask: Math.round(premium * 1.0078 * 100) / 100, openInterest: otm === 12 ? 1_000_000 : 400_000, volume: 5000, iv: 13, delta: g.delta, lotSize: lot, tickSize: 0.05 }));
  }
  return rows;
}
const contracts = (rows: HedgeRow[]) => rows.map((row) => ({ ...row, bid: row.premium, theta: -8 }));
const config = hedge15Config();

describe("smart hedge strike picker", () => {
  const pick = (index: string, rows = chain(index)) => selectHedge({ spot: SPECS[index].spot, rows, now: at("09:16:00"), config, slippagePct: 0.003 });

  it("defaults to the requested rules", () => {
    expect(config).toMatchObject({ indices: ["NIFTY", "BANKNIFTY", "SENSEX"], lots: 3, stopPoints: 5, targetPoints: 10, entryStartMinutes: 555, entryEndMinutes: 560, holdMinutes: 15 });
    expect(hedge15Config({ lots: "x", stopPoints: -4, entryStartMinutes: 600, entryEndMinutes: 590 })).toMatchObject({ lots: 3, stopPoints: 1, entryStartMinutes: 600, entryEndMinutes: 601 });
  });
  it.each(["NIFTY", "BANKNIFTY", "SENSEX"])("picks a balanced ATM / OTM call + put on %s whose fill leaves most of the stop", (index) => {
    const result = pick(index);
    expect(result.ok).toBe(true);
    const { call, put } = result.best!;
    expect(call.strike).toBeGreaterThanOrEqual(result.atm!);
    expect(put.strike).toBeLessThanOrEqual(result.atm!);
    for (const leg of [call, put]) {
      expect(leg.entryCost).toBeLessThanOrEqual(3);
      expect(leg.pointsToTarget).toBeLessThan(result.expectedMove! * 1.5);
    }
    expect(Math.abs(call.premium - put.premium) / (call.premium + put.premium)).toBeLessThan(0.25);
  });
  it("never uses yesterday's price, and says why nothing is tradable", () => {
    const stale = pick("NIFTY", chain("NIFTY", (row) => (row.contract === "PUT" ? { ...row, volume: 0 } : row)));
    expect(stale).toMatchObject({ ok: false, best: null });
    expect(stale.reason).toMatch(/no tradable put \(.*not traded yet today/);
    const wide = pick("NIFTY", chain("NIFTY", (row) => ({ ...row, ask: row.premium + 4 })));
    expect(wide.reason).toMatch(/spread \+ slippage uses over 60% of the 5-point stop/);
  });
});

describe("Smart Scalper HEDGE_15M rule", () => {
  const rows = contracts(chain("NIFTY"));
  const plan = (row: (typeof rows)[number]): ScalperPlan => ({
    kind: "HEDGE", side: row.contract === "CALL" ? "CE" : "PE", legs: [{ symbol: row.symbol, contract: row.contract, strike: row.strike, side: "BUY", price: row.ask, valuation: valueOption(row, 26010) }],
    lots: 3, quantity: 195, entry: row.ask, stop: row.ask - 5, target: row.ask + 10, riskPerLot: 325, rewardPerLot: 650, riskReward: 2, spot: { entry: 26010, stop: 0, target: 0 }, reason: "test", maxHoldMinutes: 15,
    trail: { rule: "HEDGE_15M", costPerUnit: 0.5 }, risk: { maxEntry: row.ask * 1.02, maxTarget: 0, minRiskReward: 0, stopGap: 0.1, feesAtStopPerLot: 50, lotSize: 65, fixedLots: 3, premiumPoints: { stop: 5, target: 10 } },
  });
  const [ce, pe] = [rows.find((row) => row.strike === 26200 && row.contract === "CALL")!, rows.find((row) => row.strike === 25800 && row.contract === "PUT")!];
  const open = async () => {
    const clock = { now: new Date(at("09:16:10")) };
    const scalper = new SmartScalper({ now: () => clock.now, hydrate: false, slippagePct: 0.003 });
    const legs = [];
    for (const row of [ce, pe]) {
      const placed = await scalper.place("NIFTY", plan(row), rows, { setupId: row.symbol });
      expect(placed.placed).toBe(true);
      legs.push((placed as { position: { id: string; entry: number; stop: number; target: number; quantity: number } }).position);
    }
    const tick = (ceMove: number, peMove: number) => scalper.manage({ symbol: "NIFTY", spot: 26010, bars: [], contracts: [{ ...ce, premium: legs[0].entry + ceMove }, { ...pe, premium: legs[1].entry + peMove }] });
    return { clock, scalper, legs, tick };
  };

  it("holds both legs at once with SL 5 / target 10 measured from the actual fill", async () => {
    const { legs, tick } = await open();
    for (const leg of legs) { expect(leg.entry - leg.stop).toBeCloseTo(5, 5); expect(leg.target - leg.entry).toBeCloseTo(10, 5); expect(leg.quantity).toBe(195); }
    expect((await tick(9.9, -4.9)).exited).toHaveLength(0); // the stop does not trail and the target is not early
    expect((await tick(10, -5)).exited.map((item) => item.exitReason)).toEqual(["TARGET_HIT", "STOPLOSS_HIT"]);
  });
  it("closes what is left after 15 minutes, also without a fresh quote", async () => {
    const { clock, scalper } = await open();
    const idle = () => scalper.manage({ symbol: "NIFTY", spot: 0, bars: [], contracts: [] });
    clock.now = new Date(at("09:31:09"));
    expect((await idle()).exited).toHaveLength(0);
    clock.now = new Date(at("09:31:10"));
    expect((await idle()).exited.map((item) => item.exitReason)).toEqual(["TIME_EXIT", "TIME_EXIT"]);
  });
  it("is saved to Firestore, so both legs survive a server restart with their levels and time exit", async () => {
    const { clock, legs } = await open();
    const restarted = new SmartScalper({ now: () => clock.now, slippagePct: 0.003 });
    await vi.waitFor(async () => expect(firestoreFake.documents("openTrade")).toHaveLength(2));
    await restarted.manage({ symbol: "NIFTY", spot: 0, bars: [], contracts: [] });
    const { positions } = await restarted.snapshot("NIFTY");
    expect(positions.map((item) => [item.entry, item.stop, item.target, item.trail?.rule, item.kind]).sort()).toEqual(legs.map((leg) => [leg.entry, leg.stop, leg.target, "HEDGE_15M", "HEDGE"]).sort());
    expect(positions.every((item) => item.exitBy === new Date(at("09:31:10")).toISOString())).toBe(true);
  });
  it("does not use up the trade cap or start the loss cool-down of the other strategies", async () => {
    const { scalper, tick } = await open();
    await tick(-5, -5);
    const vwap: ScalperPlan = { ...plan(ce), kind: "SCALP", trail: { rule: "VWAP_EMA", costPerUnit: 0.5 }, risk: undefined, maxHoldMinutes: undefined };
    expect(await scalper.place("NIFTY", vwap, rows, { setupId: "VWAP:1", settings: { maxTrades: 1 } })).toMatchObject({ placed: true });
  });
});

describe("15-Min Hedge runner", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at("09:16:06"));
    delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
    (await import("../../apps/web/lib/hedge-15m/runner")).resetHedge15Runner();
  });
  afterEach(() => vi.useRealTimers());
  const setup = async (over: Record<string, unknown> = {}) => {
    const runner = await import("../../apps/web/lib/hedge-15m/runner");
    const saved = new Map<string, unknown>();
    const chainOf = vi.fn(async (index: string) => ({ spot: SPECS[index].spot, updatedAt: Date.now(), contracts: contracts(chain(index)) }));
    runner.configureHedge15Runner({ origin: "http://test", deps: {
      chain: chainOf, tradedToday: async () => true, now: () => Date.now(), safety: () => null, slippagePct: 0.003,
      store: { loadConfig: async () => null, saveConfig: async () => undefined, listJournal: async () => [], saveJournal: async (id, entry) => { saved.set(id, structuredClone(entry)); } }, ...over,
    } });
    const { getScalper } = await import("../../apps/web/lib/scalper-instance");
    return { runner, saved, chainOf, scalper: getScalper() };
  };

  it("buys 3 lots of a call and a put on each index, up to 5 times a day one after the other, and journals the result", async () => {
    const { runner, saved, scalper } = await setup();
    for (const index of Object.keys(SPECS)) expect(await runner.runHedge15(index)).toMatchObject({ placed: true });
    const { positions } = await scalper.snapshot();
    expect(positions).toHaveLength(6);
    for (const [index, spec] of Object.entries(SPECS)) {
      const legs = positions.filter((position) => position.underlying === index);
      expect(legs.map((leg) => leg.side).sort()).toEqual(["CE", "PE"]);
      expect(legs.every((leg) => leg.quantity === spec.lot * 3)).toBe(true);
    }
    vi.setSystemTime(at("09:17:06"));
    expect(await runner.runHedge15("NIFTY")).toMatchObject({ placed: false, waiting: true });
    await expect(runner.setHedge15Config({ lots: 1 })).rejects.toThrow(/is open/);
    await scalper.exit("NIFTY", "ALL");
    await vi.waitFor(() => expect(saved.get(`HEDGE15-${DAY}-NIFTY`)).toMatchObject({ status: "CLOSED", netPnl: expect.any(Number) }));
    for (let trade = 2; trade <= 5; trade += 1) {
      expect(await runner.runHedge15("NIFTY")).toMatchObject({ placed: true });
      expect((await runner.runHedge15("NIFTY")).summary).toMatch(new RegExp(`hedge ${trade} of 5 is open`));
      await scalper.exit("NIFTY", "ALL");
      await vi.waitFor(() => expect(saved.get(`HEDGE15-${DAY}-NIFTY-${trade}`)).toMatchObject({ status: "CLOSED" }));
    }
    expect(await runner.runHedge15("NIFTY")).toMatchObject({ placed: false, waiting: true });
    expect((await runner.runHedge15("NIFTY")).summary).toMatch(/5 of 5 hedges closed.*next trading day/);
    expect(saved.size).toBe(7);
  });
  it.each([["before the open", "09:14:59", DAY], ["at 09:20", "09:20:00", DAY], ["on a Saturday", "09:16:00", "2026-11-07"]])("does not trade %s", async (_name, time, day) => {
    vi.setSystemTime(at(time, day));
    const { runner, chainOf } = await setup();
    expect(await runner.runHedge15("NIFTY")).toMatchObject({ placed: false, waiting: true });
    expect(chainOf).not.toHaveBeenCalled();
  });
  it("does not enter when the chain arrives after the window has closed", async () => {
    vi.setSystemTime(at("09:19:58"));
    const { runner } = await setup({ chain: async () => { vi.setSystemTime(at("09:20:03")); return { spot: 26010, updatedAt: Date.now(), contracts: contracts(chain("NIFTY")) }; } });
    expect(await runner.runHedge15("NIFTY")).toMatchObject({ placed: false });
  });
  it("does not trade on an exchange holiday, with the kill switch on, or on a stale chain", async () => {
    expect((await (await setup({ tradedToday: async () => false })).runner.runHedge15("NIFTY")).summary).toMatch(/exchange holiday/);
    expect((await (await setup({ safety: () => "KILL_SWITCH_ACTIVE: test" })).runner.runHedge15("NIFTY")).error).toMatch(/KILL_SWITCH/);
    expect((await (await setup({ chain: async () => ({ spot: 26010, updatedAt: Date.now() - 60_000, contracts: contracts(chain("NIFTY")) }) })).runner.runHedge15("NIFTY")).summary).toMatch(/stale/);
  });
  it("sells the first leg back when the second is refused, and does not retry that day", async () => {
    const { runner, scalper } = await setup();
    const place = scalper.place.bind(scalper);
    const spy = vi.spyOn(scalper, "place").mockImplementation(((...args: Parameters<typeof place>) => (args[1].side === "PE" ? Promise.resolve({ placed: false, error: "moved" }) : place(...args))) as typeof scalper.place);
    expect((await runner.runHedge15("NIFTY")).error).toMatch(/Hedge cancelled/);
    expect((await scalper.snapshot()).positions).toHaveLength(0);
    spy.mockRestore();
    expect((await runner.runHedge15("NIFTY")).placed).toBe(false);
  });
  it("previews strikes at any time without placing", async () => {
    vi.setSystemTime(at("12:00:00"));
    const { runner, scalper } = await setup();
    expect(await runner.runHedge15("SENSEX", { place: false })).toMatchObject({ placed: false, selection: { ok: true } });
    expect((await scalper.snapshot()).positions).toHaveLength(0);
  });
});

describe("auto-trader", () => {
  afterEach(async () => (await import("../../apps/web/lib/vwap-auto-trader")).resetVwapAutoTrader());
  it("one switch covers the three indices and, in parallel, the hedge runs before the primary strategy", async () => {
    const auto = await import("../../apps/web/lib/vwap-auto-trader");
    const calls: string[] = [];
    auto.ensureVwapAutoTrader("http://test", { place: async (input) => { calls.push(`${input.strategy}:${input.underlying}`); return { status: 200, body: { waiting: true, summary: "waiting" } }; }, openTrade: async () => null, now: () => at("09:16:06"), load: async () => null, save: async () => undefined });
    await auto.setVwapAutoTrader({ index: "NIFTY", enabled: true, strategy: "PDL_BF" });
    expect(await auto.setParallelStrategy({ strategy: "HEDGE_15M", enabled: true, index: "NIFTY" })).toMatchObject({ parallelStrategy: "HEDGE_15M", parallelIndices: ["NIFTY", "BANKNIFTY", "SENSEX"] });
    await auto.vwapAutoTraderTick();
    expect(calls).toEqual(["HEDGE_15M:NIFTY", "HEDGE_15M:BANKNIFTY", "HEDGE_15M:SENSEX", "PDL_BF:NIFTY", "PDL_BF:BANKNIFTY", "PDL_BF:SENSEX"]);
  });
});
