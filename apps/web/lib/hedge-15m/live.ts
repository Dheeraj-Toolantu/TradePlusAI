import type { FeedTick } from "../../../../adapters/groww/src/groww-feed";
import type { ScalperContract } from "../../../../services/paper-trading/src/smart-scalper";
import { getScalper } from "../scalper-instance";
import { istClock } from "../underlyings";
import { hedgeIndices, hedgeWindowTick, warmHedgeRoute } from "../vwap-auto-trader";
import { hedgeChainPrepared, hedgeFeed, hedgeInstruments, liveHedgeChain, prepareHedgeChain, releaseHedgeChain } from "./live-chain";
import { hedge15Settings, readHedgeChain } from "./runner";

/**
 * Drives the 15-Min Hedge from Groww's WebSocket:
 *   from 5 minutes before the entry window   contracts read and subscribed, socket open
 *   inside the window                        entry as soon as the first strikes have traded (checked 4x a second)
 *   while a leg is open                      stop and target checked on every price that arrives
 * Without a working feed nothing here trades: the auto-trader's timed passes and the Scalper monitor go on
 * with REST prices as before.
 */
const PREPARE_MINUTES = 5;
const FAST_MS = 250;
const SLOW_MS = 1_000;
const PREPARE_RETRY_MS = 10_000;
const ENTRY_RETRY_MS = 1_000;
const LEGS = "hedge-legs";
const RULE = "HEDGE_15M";
type State = { timer: ReturnType<typeof setTimeout> | null; preparing: Set<string>; tried: Record<string, number>; entered: Record<string, number>; warmedOn: string; legs: Map<string, string>; legsKey: string; stopTicks: (() => void) | null; lastError: string | null };
const fresh = (): State => ({ timer: null, preparing: new Set(), tried: {}, entered: {}, warmedOn: "", legs: new Map(), legsKey: "", stopTicks: null, lastError: null });
const holder = globalThis as typeof globalThis & { __tradepulseHedgeLive?: State };
const state = (holder.__tradepulseHedgeLive ??= fresh());

const legContract = (tick: FeedTick): ScalperContract => ({ symbol: tick.symbol, contract: /PE$/.test(tick.symbol) ? "PUT" : "CALL", expiry: "", strike: 0, premium: tick.price, bid: tick.price, ask: tick.price, openInterest: 0, volume: 0, iv: 0, delta: 0, theta: 0, lotSize: 0, tickSize: 0.05 });

/** A pushed price of an open leg: its stop and target are checked at once. */
function onTick(tick: FeedTick) {
  const underlying = state.legs.get(tick.symbol);
  if (!underlying) return;
  // Spot 0 and no bars = "not quoted": rules of other strategies that need them are left to the monitor.
  void getScalper().manage({ symbol: underlying, spot: 0, bars: [], contracts: [legContract(tick)] }).catch((error: unknown) => { state.lastError = error instanceof Error ? error.message : String(error); });
}

/** Keep the open legs subscribed (also after a restart, or once the entry chain has been released). */
async function followLegs() {
  const legs = new Map<string, string>();
  for (const position of (await getScalper().snapshot()).positions) if (position.trail?.rule === RULE) for (const leg of position.legs) legs.set(leg.symbol.toUpperCase(), position.underlying);
  state.legs = legs;
  const key = [...legs.keys()].sort().join();
  if (key === state.legsKey) return;
  const wanted = (await Promise.all([...new Set(legs.values())].map((underlying) => hedgeInstruments(underlying, [...legs].filter(([, owner]) => owner === underlying).map(([symbol]) => symbol))))).flat();
  hedgeFeed().want(LEGS, wanted);
  state.legsKey = key;
}

async function prepare(underlying: string, now: number) {
  if (state.preparing.has(underlying) || now - (state.tried[underlying] ?? 0) < PREPARE_RETRY_MS) return;
  state.preparing.add(underlying); state.tried[underlying] = now;
  try {
    const chain = await readHedgeChain(underlying);
    if (!chain?.contracts.length) throw new Error(`${underlying}: option chain unavailable`);
    await prepareHedgeChain(underlying, chain, now);
    state.lastError = null;
  } catch (error) { state.lastError = error instanceof Error ? error.message : String(error); } finally { state.preparing.delete(underlying); }
}

/** One pass; returns the wait until the next. Public for tests. */
export async function hedgeLiveTick(now = Date.now()): Promise<number> {
  // First, so that the socket stays open when the entry chain is released right after a fill.
  await followLegs().catch((error: unknown) => { state.lastError = error instanceof Error ? error.message : String(error); });
  const { config, done, open } = await hedge15Settings(now);
  const { weekday, minutes } = istClock(now);
  const active = await hedgeIndices();
  const near = weekday >= 1 && weekday <= 5 && minutes >= config.entryStartMinutes - PREPARE_MINUTES && minutes < config.entryEndMinutes;
  const wanted = near ? active.filter((index) => config.indices.includes(index) && !done.includes(index)) : [];
  for (const index of ["NIFTY", "BANKNIFTY", "SENSEX"]) if (!wanted.includes(index)) releaseHedgeChain(index);
  for (const index of wanted) if (!hedgeChainPrepared(index, now)) void prepare(index, now);
  const inside = minutes >= config.entryStartMinutes;
  if (wanted.length && !inside) {
    const today = new Date(now + 330 * 60_000).toISOString().slice(0, 10);
    // Load the order route and its saved state now, not at the bell.
    if (state.warmedOn !== today) { state.warmedOn = today; void warmHedgeRoute(); }
  }
  if (inside) for (const index of wanted) {
    if (open.includes(index) || now - (state.entered[index] ?? 0) < ENTRY_RETRY_MS || !liveHedgeChain(index, now)?.ready) continue;
    state.entered[index] = now;
    void hedgeWindowTick([index]).catch(() => undefined);
  }
  return wanted.length ? FAST_MS : SLOW_MS;
}

/** Start once per server process (idempotent). */
export function ensureHedgeLive() {
  if (state.timer || process.env.VITEST) return;
  startTicks();
  const loop = () => { void hedgeLiveTick().catch((error: unknown) => { state.lastError = error instanceof Error ? error.message : String(error); return SLOW_MS; }).then((wait) => { state.timer = setTimeout(loop, wait); state.timer.unref?.(); }); };
  state.timer = setTimeout(loop, 0);
}
export function startTicks() { state.stopTicks?.(); state.stopTicks = hedgeFeed().onTick(onTick); }

export function hedgeLiveStatus() {
  const feed = hedgeFeed();
  return { ...feed.status(), alive: feed.alive(), problem: state.lastError, spot: Object.fromEntries(["NIFTY", "BANKNIFTY", "SENSEX"].map((index) => [index, feed.price(index)?.price ?? null])) };
}
/** Tests only. */
export function resetHedgeLive() { if (state.timer) clearTimeout(state.timer); state.stopTicks?.(); Object.assign(state, fresh()); }
