import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrowwFeed, decodeFeedMessage, feedTopics, indexInstrument, optionInstrument, type FeedConnection, type FeedInstrument } from "../../adapters/groww/src/groww-feed";
import { GrowwInstrumentCatalog, type GrowwInstrument } from "../../adapters/groww/src/groww-instruments";
import { QuoteHub } from "../../apps/api/src/quote-hub";
import { configureHedgeLiveChain, resetHedgeLiveChain } from "../../apps/web/lib/hedge-15m/live-chain";
import { hedgeLiveTick, resetHedgeLive, startTicks } from "../../apps/web/lib/hedge-15m/live";
import { configureHedge15Runner, hedge15Dashboard, resetHedge15Runner, runHedge15 } from "../../apps/web/lib/hedge-15m/runner";
import { ensureVwapAutoTrader, hedgeWindowTick, resetVwapAutoTrader, vwapAutoTraderStatus } from "../../apps/web/lib/vwap-auto-trader";
import { getScalper } from "../../apps/web/lib/scalper-instance";
import { bs, yearsToExpiry } from "../../services/strategy/src/sweep-reversal/option-selector";

/** 15-Min Hedge on Groww's WebSocket: entry on the first trades after 09:15, exits on every price. */
const DAY = "2026-11-04";
const EXPIRY = "2026-11-10";
const at = (clock: string) => Date.parse(`${DAY}T${clock}+05:30`);
const STRIKES = Array.from({ length: 21 }, (_, k) => 25_500 + k * 50);
const optionPrice = (strike: number, type: "CE" | "PE", spot: number) => Math.round(bs(type, spot, strike, yearsToExpiry(EXPIRY, at("09:15:00")), 13).price * 20) / 20;
const rows = (spot: number) => STRIKES.flatMap((strike) => (["CE", "PE"] as const).map((type) => ({ symbol: `NIFTY${strike}${type}`, contract: type === "CE" ? "CALL" as const : "PUT" as const, expiry: EXPIRY, strike, premium: optionPrice(strike, type, spot), bid: 0, ask: 0, openInterest: 400_000, volume: 90_000, iv: 13, delta: 0, theta: -8, lotSize: 65, tickSize: 0.05 })));

// Messages in Groww's protobuf layout.
const double = (id: number, value: number) => { const bytes = new Uint8Array(9); bytes[0] = id * 8 + 1; new DataView(bytes.buffer).setFloat64(1, value, true); return [...bytes]; };
const part = (id: number, bytes: number[]) => [id * 8 + 2, bytes.length, ...bytes];
const message = (kind: "INDEX" | "OPTION", price: number, time: number, volume = 0) => Uint8Array.from(kind === "INDEX" ? part(6, [...double(1, time), ...double(2, price)]) : part(4, [...double(1, time), ...double(6, volume), ...double(13, price)]));

function fakeSocket() {
  const topics = new Map<string, (data: Uint8Array) => void>();
  let drop: (error: Error | null) => void = () => undefined;
  const connect = vi.fn(async (): Promise<FeedConnection> => {
    const closed = new Promise<Error | null>((resolve) => { drop = resolve; });
    return { subscribe: (topic, onMessage) => { topics.set(topic, onMessage); return { unsubscribe: () => { topics.delete(topic); } }; }, closed: () => closed, close: async () => { topics.clear(); drop(null); } };
  });
  return { connect, topics, drop: (error: Error) => { topics.clear(); drop(error); }, send: (topic: string, data: Uint8Array) => topics.get(topic)?.(data) };
}
const NIFTY: FeedInstrument = { symbol: "NIFTY", kind: "INDEX", exchange: "NSE", tokens: ["NIFTY"] };
const option = (symbol: string): FeedInstrument => ({ symbol, kind: "OPTION", exchange: "NSE", tokens: [symbol] });
const settle = async () => { for (let k = 0; k < 30; k += 1) await Promise.resolve(); };

describe("Groww live feed", () => {
  it("reads index and option prices, and ignores everything else", () => {
    // Encoded with Groww's own message definitions (growwapi 1.5.0).
    const hex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));
    expect(decodeFeedMessage(hex("0a054e494654591801321209000026f2381c7a4211cdcccccc9c66d940"))).toEqual({ kind: "INDEX", price: 26_010.45, at: 1_794_282_300_000, volume: 0 });
    expect(decodeFeedMessage(hex("0a04343731311001180122240900b02df2381c7a42110000000000a0624031000000000064b940693333333333eb6240"))).toEqual({ kind: "OPTION", price: 151.35, at: 1_794_282_300_123, volume: 6_500 });
    for (const other of ["0a04343731312a1809000000000000f03f120d08011209090000000000000840", "ff01", "", "0a05"]) expect(decodeFeedMessage(hex(other))).toBeNull();
  });
  it("names the topics as Groww does", () => {
    const item = (over: Partial<GrowwInstrument>) => ({ exchange: "BSE", exchangeToken: "1", tradingSymbol: "SENSEX", growwSymbol: "BSE-SENSEX", segment: "CASH", ...over });
    const catalog = new GrowwInstrumentCatalog([item({}), item({ exchangeToken: "861234", tradingSymbol: "SENSEX26NOV85000CE", growwSymbol: "x", segment: "FNO" })]);
    expect(feedTopics(indexInstrument(catalog, "SENSEX")!)).toEqual(["/ld/indices/bse/price.1"]);
    expect(feedTopics(indexInstrument(null, "NIFTY")!)).toEqual(["/ld/indices/nse/price.NIFTY"]);
    expect(feedTopics(optionInstrument(catalog.getByTradingSymbol("BSE", "SENSEX26NOV85000CE"))!)).toEqual(["/ld/fo/bse/price.861234"]);
  });
  it("reconnects after a drop, forgets old prices and answers nothing once silent", async () => {
    vi.useFakeTimers({ now: at("09:15:00") });
    try {
      const socket = fakeSocket();
      const feed = new GrowwFeed({ connect: socket.connect, now: () => Date.now() });
      feed.want("a", [NIFTY]); feed.want("b", [NIFTY, option("X")]);
      await settle();
      expect([...socket.topics.keys()]).toHaveLength(2);
      const send = () => socket.send("/ld/indices/nse/price.NIFTY", message("INDEX", 26_010, Date.now()));
      send();
      expect(feed.price("nifty")?.price).toBe(26_010);
      vi.advanceTimersByTime(11_000);
      expect(feed.price("NIFTY")).toBeNull(); // connected but silent: callers use REST
      send(); socket.drop(new Error("gone")); await settle();
      expect(feed.status()).toMatchObject({ state: "error", detail: "gone" });
      expect(feed.price("NIFTY")).toBeNull();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(socket.connect).toHaveBeenCalledTimes(2);
      expect(socket.topics.size).toBe(2);
      feed.want("b", []); expect(socket.topics.size).toBe(1);
      feed.want("a", []); await settle();
      expect(feed.status().state).toBe("idle");
    } finally { vi.useRealTimers(); }
  });
  it("pushes prices to the pages at once, and an older polled price does not replace them", async () => {
    const hub = new QuoteHub(async () => new Map([["NIFTY", 26_000]]), { setTimer: (() => 1) as never, clearTimer: (() => undefined) as never });
    const sent: number[] = [];
    hub.subscribe((changed) => { const tick = changed.cash.get("NIFTY"); if (tick) sent.push(tick.price); });
    hub.setSubscription("a", { cash: ["NIFTY"], fno: [] });
    hub.ingest({ cash: new Map([["NIFTY", 26_012]]), fno: new Map() });
    await hub.poll();
    expect(sent).toEqual([26_012]);
  });
});

describe("15-Min Hedge at the opening bell", () => {
  let socket: ReturnType<typeof fakeSocket>;
  let rest: ReturnType<typeof vi.fn>;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("09:10:00") });
    vi.stubEnv("SCALPER_SLIPPAGE_PCT", "0.3");
    delete (globalThis as { __tradepulseScalper?: unknown }).__tradepulseScalper;
    for (const reset of [resetHedgeLive, resetHedgeLiveChain, resetHedge15Runner, resetVwapAutoTrader]) reset();
    socket = fakeSocket();
    rest = vi.fn(async (index: string) => (index === "NIFTY" ? { spot: 25_950, updatedAt: Date.now(), contracts: rows(25_950) } : null));
    configureHedge15Runner({ origin: "http://test", deps: { chain: rest as never, tradedToday: async () => false, now: () => Date.now(), safety: () => null, slippagePct: 0.003, store: { loadConfig: async () => ({ indices: ["NIFTY"], maxTrades: 2 }), saveConfig: async () => undefined, listJournal: async () => [], saveJournal: async () => undefined } } });
    ensureVwapAutoTrader("http://test", {
      place: async ({ underlying }) => { const result = await runHedge15(underlying); return { status: 200, body: result as unknown as Record<string, unknown> }; },
      openTrade: async () => null, now: () => Date.now(), save: async () => undefined,
      load: async () => ({ enabled: true, strategy: "HEDGE_15M", indices: ["NIFTY", "BANKNIFTY", "SENSEX"], defaultsVersion: vwapAutoTraderStatus().defaultsVersion }),
    });
    configureHedgeLiveChain({ feed: new GrowwFeed({ connect: socket.connect, now: () => Date.now() }), instruments: async (_index, symbols) => [NIFTY, ...symbols.map(option)] });
    startTicks();
  });
  afterEach(() => { for (const reset of [resetHedgeLive, resetHedgeLiveChain, resetHedge15Runner, resetVwapAutoTrader]) reset(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  const pass = async (clock: string) => { vi.setSystemTime(at(clock)); const wait = await hedgeLiveTick(Date.now()); await new Promise((resolve) => setTimeout(resolve, 5)); return wait; };
  const index = (price: number, time = Date.now()) => socket.send("/ld/indices/nse/price.NIFTY", message("INDEX", price, time));
  const trade = (symbol: string, price: number, time = Date.now(), volume = 65) => socket.send(`/ld/fo/nse/price.${symbol}`, message("OPTION", price, time, volume));
  const all = (spot: number, time = Date.now(), only: (strike: number) => boolean = () => true) => { for (const strike of STRIKES.filter(only)) for (const type of ["CE", "PE"] as const) trade(`NIFTY${strike}${type}`, optionPrice(strike, type, spot), time); };
  const open = async () => (await getScalper().snapshot()).positions;

  it("subscribes at 09:10 and buys on the first trades after 09:15, at the live prices", async () => {
    expect(await pass("09:09:59")).toBe(1_000);
    expect(socket.connect).not.toHaveBeenCalled();
    expect(await pass("09:10:00")).toBe(250);
    await pass("09:10:01");
    expect(socket.topics.size).toBe(1 + STRIKES.length * 2);
    // Pre-open: the index moves and old closes are repeated. Nothing may trade.
    vi.setSystemTime(at("09:14:59")); index(26_010); all(25_950);
    await pass("09:14:59");
    await pass("09:15:00");
    expect(await open()).toEqual([]);
    const requests = rest.mock.calls.length;
    vi.setSystemTime(at("09:15:00") + 400); index(26_010); all(26_010);
    await hedgeLiveTick(Date.now()); await new Promise((resolve) => setTimeout(resolve, 5));
    const legs = await open();
    expect(legs.map((leg) => leg.side).sort()).toEqual(["CE", "PE"]);
    expect(rest.mock.calls.length).toBe(requests); // no request at the bell
    for (const leg of legs) {
      const type = leg.side as "CE" | "PE";
      const live = optionPrice(Number(leg.legs[0].strike), type, 26_010);
      expect(leg.entry).toBeGreaterThan(live); expect(leg.entry).toBeLessThan(live * 1.03);
      expect(leg.quantity).toBe(195);
      expect([leg.target! - leg.entry, leg.entry - leg.stop!].map((points) => Math.round(points * 100) / 100)).toEqual([10, 5]);
    }
    expect(Date.parse((await hedge15Dashboard()).journal[0].entryTime) - at("09:15:00")).toBeLessThan(1_000);
  });
  it("closes a leg on the very tick that touches its stop or target, with the socket kept open", async () => {
    await pass("09:14:00"); await pass("09:14:01");
    vi.setSystemTime(at("09:15:00") + 400); index(26_010); all(26_010); await hedgeLiveTick(Date.now()); await new Promise((resolve) => setTimeout(resolve, 5));
    await pass("09:15:02"); await pass("09:15:03");
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(socket.topics.size).toBe(1 + STRIKES.length * 2); // the chain stays ready for the next trade
    const [first, second] = await open();
    trade(first.legs[0].symbol, first.target! + 0.05);
    trade(first.legs[0].symbol, first.entry); // back again at once: the target tick counted
    trade(second.legs[0].symbol, second.stop! + 0.05);
    trade(second.legs[0].symbol, second.stop!);
    const closed = (await getScalper().snapshot("NIFTY")).closed;
    expect(closed.map((leg) => leg.exitReason).sort()).toEqual(["STOPLOSS_HIT", "TARGET_HIT"]);
    // Both legs closed: the second trade follows from live prices; it is the last one here (maxTrades 2).
    vi.setSystemTime(at("09:15:05")); index(26_010); all(26_010); await pass("09:15:05");
    expect(await open()).toHaveLength(2);
    await getScalper().exit("NIFTY", "ALL");
    vi.setSystemTime(at("09:15:08")); index(26_010); all(26_010); await pass("09:15:08");
    expect(await open()).toEqual([]);
    expect((await hedge15Dashboard()).journal.map((item) => item.id)).toEqual([`HEDGE15-${DAY}-NIFTY-2`, `HEDGE15-${DAY}-NIFTY`]);
    expect(socket.topics.size).toBe(0);
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });
  it("waits up to 3 seconds for the strikes near the money, then picks from those that traded", async () => {
    await pass("09:14:00"); await pass("09:14:01");
    const some = (strike: number) => strike !== 26_100;
    vi.setSystemTime(at("09:15:01")); index(26_010); all(26_010, Date.now(), some); await pass("09:15:01");
    expect(await open()).toEqual([]);
    vi.setSystemTime(at("09:15:04")); index(26_010); await pass("09:15:04");
    expect((await open()).map((leg) => leg.legs[0].strike)).not.toContain(26_100);
    expect(await open()).toHaveLength(2);
  });
  it("goes back to REST prices when the feed is silent or down", async () => {
    await pass("09:14:00"); await pass("09:14:01");
    const requests = rest.mock.calls.length;
    vi.setSystemTime(at("09:15:02")); await hedgeWindowTick();
    expect(rest.mock.calls.length).toBe(requests); // connected: the first trades get 10 seconds
    vi.setSystemTime(at("09:15:17")); await hedgeWindowTick();
    expect(rest.mock.calls.length).toBe(requests + 1);
    socket.drop(new Error("gone")); await settle();
    vi.setSystemTime(at("09:15:32")); await hedgeWindowTick();
    expect(rest.mock.calls.length).toBe(requests + 2);
  });
  it("does nothing on a weekend or when the hedge is off", async () => {
    vi.setSystemTime(Date.parse("2026-11-07T09:15:01+05:30"));
    expect(await hedgeLiveTick(Date.now())).toBe(1_000);
    resetVwapAutoTrader();
    ensureVwapAutoTrader("http://test", { place: async () => ({ status: 200, body: {} }), openTrade: async () => null, now: () => Date.now(), save: async () => undefined, load: async () => null });
    expect(await pass("09:15:01")).toBe(1_000);
    expect(socket.connect).not.toHaveBeenCalled();
  });
});
