import { afterEach, describe, expect, it, vi } from "vitest";
import type { GrowwTransport } from "../../adapters/groww/src/groww-adapter";
import { parseGrowwOption, startHedgeBacktest, type HedgeBacktestDeps } from "../../apps/web/lib/hedge-15m/backtest";
import { ensureVwapAutoTrader, hedgeWindowTick, resetVwapAutoTrader, setVwapAutoTrader, vwapAutoTraderStatus, type AutoTraderDeps } from "../../apps/web/lib/vwap-auto-trader";
import { backtestHedge15, impliedVol, replayHedgeDay, type HedgeBacktestDay, type HedgeBar } from "../../services/strategy/src/hedge-15m/hedge-backtest";
import { hedge15Config } from "../../services/strategy/src/hedge-15m/hedge-selector";
import { bs, yearsToExpiry } from "../../services/strategy/src/sweep-reversal/option-selector";

const DAY = "2026-11-03"; // Tuesday
const EXPIRY = "2026-11-10";
const at = (hhmm: string, day = DAY) => Date.parse(`${day}T${hhmm}:00+05:30`) / 1000;
const config = hedge15Config();
const SLIP = 0.003;
const STRIKES = Array.from({ length: 21 }, (_, k) => 25_500 + k * 50);
const premium = (type: "CE" | "PE", strike: number, time: number, spot = 26_010) => Math.round(bs(type, spot, strike, yearsToExpiry(EXPIRY, time * 1000), 13).price * 20) / 20;
const flat = (time: number, price: number, volume = 500): HedgeBar => ({ time, open: price, high: price, low: price, close: price, volume, oi: 400_000 });
/** 09:15 to 09:40 with constant premiums; `change` edits any contract's bars. */
function day(change: (type: "CE" | "PE", bars: HedgeBar[]) => HedgeBar[] = (_type, bars) => bars): HedgeBacktestDay {
  const times = Array.from({ length: 26 }, (_, k) => at("09:15") + k * 60);
  return {
    date: DAY, underlying: "NIFTY", spot: times.map((time) => flat(time, 26_010)),
    contracts: STRIKES.flatMap((strike) => (["CE", "PE"] as const).map((type) => ({ symbol: `NSE-NIFTY-10Nov26-${strike}-${type}`, type, strike, expiry: EXPIRY, lotSize: 65, bars: change(type, times.map((time) => flat(time, premium(type, strike, at("09:15"))))) }))),
  };
}
const trade = (input: HedgeBacktestDay, over = {}) => { const result = replayHedgeDay(input, { ...config, ...over }, SLIP); if (!("trades" in result)) throw new Error(result.skipped); return result.trades[0]; };
/** Move the price inside one candle, `up` / `down` points from the candle's open. */
const swing = (hhmm: string, up: number, down: number) => (bars: HedgeBar[]) => bars.map((bar) => (bar.time === at(hhmm) ? { ...bar, high: bar.open + up, low: bar.open - down } : bar));

describe("15-Min Hedge backtest engine", () => {
  it("enters 3 lots of a call and a put at 09:15 with SL 5 / target 10 from the fill, and exits a flat market at the time limit", () => {
    const { legs, entryTime, net, charges } = trade(day());
    expect(entryTime).toBe(at("09:15"));
    expect(legs.map((leg) => leg.type)).toEqual(["CE", "PE"]);
    for (const leg of legs) {
      expect(leg.quantity).toBe(195);
      expect(leg.entry - leg.stop).toBeCloseTo(5, 5);
      expect(leg.target - leg.entry).toBeCloseTo(10, 5);
      expect(leg).toMatchObject({ reason: "TIME", exitTime: at("09:30") });
      expect(leg.exit).toBeLessThan(leg.entry); // spread and slippage are paid
    }
    expect(net).toBeCloseTo((legs[0].exit - legs[0].entry + legs[1].exit - legs[1].entry) * 195 - charges, 1);
  });
  it("books a target on one leg and a stop on the other", () => {
    const { legs } = trade(day((type, bars) => (type === "CE" ? swing("09:18", 15, 0)(bars) : swing("09:18", 0, 8)(bars))));
    expect(legs.map((leg) => leg.reason)).toEqual(["TARGET", "STOP"]);
    expect(legs[0].exit).toBeCloseTo(legs[0].target * (1 - SLIP), 0);
    expect(legs[0].exit).toBeLessThan(legs[0].target);
  });
  it("assumes the stop when one candle touches both levels, and reports the other outcome too", () => {
    const result = trade(day((_type, bars) => swing("09:17", 20, 20)(bars)));
    for (const leg of result.legs) { expect(leg).toMatchObject({ reason: "STOP", ambiguous: true }); expect(leg.netIfTargetFirst).toBeGreaterThan(0); }
    expect(result.net).toBeLessThan(0);
    expect(result.netIfTargetFirst).toBeGreaterThan(0);
  });
  it("fills a gap through the stop at the open, not at the stop", () => {
    const { legs } = trade(day((_type, bars) => bars.map((bar) => (bar.time >= at("09:20") ? flat(bar.time, bar.open - 12) : bar))));
    for (const leg of legs) { expect(leg.reason).toBe("STOP"); expect(leg.exit).toBeLessThan(leg.stop - 3); }
  });
  it("tries every minute of the window and never enters at 09:20 or later", () => {
    const from = (hhmm: string) => day((_type, bars) => bars.filter((bar) => bar.time >= at(hhmm)));
    expect(trade(from("09:17")).entryTime).toBe(at("09:17"));
    expect(trade(from("09:19")).entryTime).toBe(at("09:19"));
    expect(replayHedgeDay(from("09:20"), config, SLIP)).toEqual({ skipped: "no option candles for this day" });
  });
  it("trades again after both legs have closed, up to the maximum, only inside the window", () => {
    const wild = day((_type, bars) => bars.map((bar) => ({ ...bar, low: bar.open - 8 }))); // every candle stops both legs
    const entries = (over = {}) => { const result = replayHedgeDay(wild, { ...config, ...over }, SLIP); return "trades" in result ? result.trades.map((item) => item.entryTime) : []; };
    expect(entries()).toEqual(["09:15", "09:16", "09:17", "09:18", "09:19"].map((clock) => at(clock)));
    expect(entries({ maxTrades: 2 })).toEqual([at("09:15"), at("09:16")]);
    const one = replayHedgeDay(day(), config, SLIP); // still open when the window ends
    expect("trades" in one && one.trades).toHaveLength(1);
    // Live, the day's loss limit stops new entries: 3 lots lose over ₹2,000 a hedge, 10 lots over ₹7,000.
    const big = backtestHedge15([wild], { ...config, lots: 10 }, SLIP);
    expect(big.trades).toHaveLength(2);
    expect(big.skipped[0].reason).toMatch(/09:17: the day's ₹10,000 loss limit/);
  });
  it("picks the strikes without looking ahead: later prices do not change the entry", () => {
    const calm = trade(day());
    const wild = trade(day((_type, bars) => bars.map((bar) => ({ ...bar, high: bar.high + 30, low: bar.low - 30, close: bar.close + 9 }))));
    expect(wild.legs.map((leg) => [leg.symbol, leg.entry])).toEqual(calm.legs.map((leg) => [leg.symbol, leg.entry]));
  });
  it("solves the IV that prices the premium", () => {
    const years = yearsToExpiry(EXPIRY, at("09:15") * 1000);
    expect(impliedVol("CE", 26_010, 26_200, years, bs("CE", 26_010, 26_200, years, 13).price)).toBeCloseTo(13, 1);
    expect(impliedVol("CE", 26_010, 25_000, years, 1)).toBe(0);
  });
});

describe("15-Min Hedge backtest job", () => {
  const clockOf = (time: number) => new Date((time + 330 * 60) * 1000).toISOString().slice(0, 19);
  /** Groww's history API for NIFTY: expired contracts come from /expiries and /contracts only. */
  function fakeGroww(failCandles = false) {
    const paths: string[] = [];
    const transport: GrowwTransport = { async request(path) {
      paths.push(path);
      const [route, query] = path.split("?"); const params = new URLSearchParams(query);
      if (route.endsWith("/expiries")) return { status: "SUCCESS", payload: { expiries: params.get("month") === "11" ? ["2026-11-03", EXPIRY, "2026-11-17"] : [] } };
      if (route.endsWith("/contracts")) return { status: "SUCCESS", payload: { contracts: STRIKES.flatMap((strike) => ["CE", "PE"].map((type) => `NSE-NIFTY-${params.get("expiry_date")!.slice(8)}Nov26-${strike}-${type}`)) } };
      const option = parseGrowwOption(params.get("groww_symbol")!);
      if (option && failCandles) return { status: "FAILURE", error: { code: "GA001", message: "no access" } };
      const candles: unknown[] = [];
      for (let date = params.get("start_time")!.slice(0, 10); date <= params.get("end_time")!.slice(0, 10); date = new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10)) {
        if ([0, 6].includes(new Date(date).getUTCDay())) continue;
        for (let k = 0; k < 30; k += 1) {
          const time = at("09:15", date) + k * 60;
          const price = option ? Math.round(bs(option.type, 26_010, option.strike, yearsToExpiry(option.expiry, time * 1000), 13).price * 20) / 20 : 26_010;
          candles.push([clockOf(time), price, price, price, price, 900, option ? 400_000 : null]);
        }
      }
      return { status: "SUCCESS", payload: { candles } };
    } };
    return { transport, paths };
  }
  const deps = (transport: GrowwTransport, now = Date.parse("2026-11-12T12:00:00+05:30")): HedgeBacktestDeps => ({ transport, now: () => now, listed: async () => ({ options: [], lotSize: 65 }) });
  const input = { sessions: 10, config: hedge15Config({ indices: ["NIFTY"] }), slippagePct: SLIP };

  it("replays the last sessions with each day's own nearest expiry", async () => {
    const { transport, paths } = fakeGroww();
    const { job, finished } = startHedgeBacktest(input, deps(transport));
    expect(() => startHedgeBacktest(input, deps(transport))).toThrow(/already running/);
    await finished;
    expect(job).toMatchObject({ status: "DONE", error: null, issues: [] });
    expect(job.result!.trades).toHaveLength(10);
    const expiryOn = (date: string) => parseGrowwOption(job.result!.trades.find((item) => item.date === date)!.legs[0].symbol)!.expiry;
    expect(["2026-11-03", "2026-11-04", "2026-11-10", "2026-11-11"].map(expiryOn)).toEqual(["2026-11-03", EXPIRY, EXPIRY, "2026-11-17"]);
    expect(job.result!.entryMinutes).toMatchObject({ "09:15": 10 });
    expect(paths.some((path) => path.includes("segment=FNO") && path.includes("candle_interval=1minute"))).toBe(true);
  });
  it("says what is missing instead of inventing a result", async () => {
    const { job, finished } = startHedgeBacktest(input, deps(fakeGroww(true).transport));
    await finished;
    expect(job.result!.trades).toHaveLength(0);
    expect(job.result!.skipped[0].reason).toBe("no option candles for this day");
    expect(job.issues.join()).toMatch(/option requests failed \(Groww GA001: no access\)/);
  });
  it("does not run while the live hedge may be trading", () => {
    expect(() => startHedgeBacktest(input, deps(fakeGroww().transport, Date.parse("2026-11-12T09:16:00+05:30")))).toThrow(/paused from 09:00 to 09:45/);
  });
});

describe("live entry window 09:15-09:20", () => {
  afterEach(() => { resetVwapAutoTrader(); vi.useRealTimers(); });
  const start = (clock: string, over: Partial<AutoTraderDeps> = {}) => {
    vi.useFakeTimers({ now: Date.parse(`${DAY}T${clock}+05:30`) });
    const seen: string[] = [];
    const stamp = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(11, 19);
    const place = vi.fn(async (request: { underlying: string }) => { seen.push(`${stamp()} ${request.underlying}`); return { status: 200, body: { waiting: true, summary: "waiting" } as Record<string, unknown> }; });
    ensureVwapAutoTrader("http://test", { place, openTrade: async () => null, now: () => Date.now(), load: async () => ({ enabled: true, strategy: "HEDGE_15M", indices: ["NIFTY", "BANKNIFTY", "SENSEX"], defaultsVersion: vwapAutoTraderStatus().defaultsVersion }), save: async () => undefined, ...over });
    return { seen, times: () => [...new Set(seen.map((item) => item.slice(0, 8)))] };
  };
  it("first tries within seconds of 09:15, then about every 15 seconds on all three indices", async () => {
    const run = start("09:13:30");
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    const inside = run.times().filter((time) => time < "09:20:00");
    expect(inside[0]).toBe("09:15:02");
    expect(inside.slice(0, 5)).toEqual(["09:15:02", "09:15:06", "09:15:17", "09:15:32", "09:15:47"]);
    expect(inside.at(-1)).toBe("09:19:47");
    expect(run.seen.slice(0, 3).map((item) => item.slice(9))).toEqual(["NIFTY", "BANKNIFTY", "SENSEX"]);
  });
  it("retries when the saved switch could not be read at first", async () => {
    let reads = 0;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const run = start("09:14:50", { load: async () => { reads += 1; if (reads === 1) return new Promise<never>(() => undefined); if (reads === 2) throw new Error("client is offline"); return { enabled: true, strategy: "HEDGE_15M", indices: ["NIFTY", "BANKNIFTY", "SENSEX"], defaultsVersion: vwapAutoTraderStatus().defaultsVersion } as never; } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vwapAutoTraderStatus().enabled).toBe(true);
    expect(run.seen.length).toBeGreaterThan(0);
  });
  it("does nothing in the window when the hedge is off", async () => {
    const run = start("09:15:30", { load: async () => null });
    await hedgeWindowTick();
    expect(run.seen).toEqual([]);
    await setVwapAutoTrader({ index: "NIFTY", enabled: true, strategy: "HEDGE_15M" });
    await hedgeWindowTick();
    expect(run.seen).toHaveLength(3);
  });
});
