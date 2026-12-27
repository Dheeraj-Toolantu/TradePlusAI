import { growwFeed, indexInstrument, optionInstrument, type FeedInstrument, type GrowwFeed } from "../../../../adapters/groww/src/groww-feed";
import { loadGrowwInstrumentCatalog } from "../../../../adapters/groww/src/groww-instruments";
import type { ScalperContract } from "../../../../services/paper-trading/src/smart-scalper";
import { impliedVol } from "../../../../services/strategy/src/hedge-15m/hedge-backtest";
import { estimateHalfSpread } from "../../../../services/strategy/src/option-spread";
import { yearsToExpiry } from "../../../../services/strategy/src/sweep-reversal/option-selector";
import { contractBySymbol } from "../underlying-catalog";

/**
 * The option chain at the opening bell, built from Groww's WebSocket prices. The contract list (strikes, OI, lot
 * sizes) is read a few minutes before the entry window and every contract is subscribed; from the first trades
 * on, the chain is priced from pushed ticks, so the hedge needs no slow request at 09:15:00.
 * Only trades stamped by the exchange at or after 09:15 today count: yesterday's closes never price an entry.
 */
export type BaseChain = { spot: number; contracts: ScalperContract[] };
export type LiveHedgeChain = { spot: number; contracts: ScalperContract[]; updatedAt: number };
export type LiveChainDeps = { feed: GrowwFeed; instruments(underlying: string, symbols: string[]): Promise<FeedInstrument[]> };
type Prepared = BaseChain & { day: string; at: number; firstLiveAt: number | null };
type State = { deps: LiveChainDeps | null; prepared: Map<string, Prepared> };

const holder = globalThis as typeof globalThis & { __tradepulseHedgeLiveChain?: State };
const state = (holder.__tradepulseHedgeLiveChain ??= { deps: null, prepared: new Map() });
const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const OPEN_MS = (9 * 60 + 15) * 60_000;
/** Strikes each side of the money that should have traded before the pair is picked ... */
const NEAR_STRIKES = 4;
/** ... or this long after the first index price of the session. */
const SETTLE_MS = 3_000;
const TICK_AGE_MS = 15_000;
const round2 = (value: number) => Math.round(value * 100) / 100;
const dayOf = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const sessionOpen = (ms: number) => Math.floor((ms + IST_MS) / DAY_MS) * DAY_MS - IST_MS + OPEN_MS;

const deps = () => (state.deps ??= {
  feed: growwFeed(),
  instruments: async (underlying, symbols) => {
    const catalog = await loadGrowwInstrumentCatalog();
    return [indexInstrument(catalog, underlying), ...symbols.map((symbol) => optionInstrument(contractBySymbol(catalog, symbol)))].filter((item): item is FeedInstrument => Boolean(item));
  },
});

export const hedgeChainPrepared = (underlying: string, now: number) => state.prepared.get(underlying)?.day === dayOf(now);

/** Read the contract list and subscribe the index and all its listed strikes. */
export async function prepareHedgeChain(underlying: string, base: BaseChain, now: number) {
  const instruments = await deps().instruments(underlying, base.contracts.map((row) => row.symbol));
  if (!instruments.some((item) => item.kind === "INDEX") || !instruments.some((item) => item.kind === "OPTION")) throw new Error(`${underlying} is not in Groww's instrument list`);
  deps().feed.want(`hedge:${underlying}`, instruments);
  state.prepared.set(underlying, { ...base, day: dayOf(now), at: now, firstLiveAt: null });
}
export function releaseHedgeChain(underlying: string) {
  if (state.prepared.delete(underlying)) deps().feed.want(`hedge:${underlying}`, []);
}
export const hedgeFeed = () => deps().feed;
export const hedgeInstruments = (underlying: string, symbols: string[]) => deps().instruments(underlying, symbols);

/** Null: use the REST chain. `ready` is false until the strikes around the money have traded. */
export function liveHedgeChain(underlying: string, now: number): { ready: false } | { ready: true; chain: LiveHedgeChain } | null {
  const base = state.prepared.get(underlying);
  const { feed } = deps();
  if (!base || base.day !== dayOf(now) || feed.status().state !== "connected") return null;
  const open = sessionOpen(now);
  const index = feed.price(underlying);
  if (!index || index.at < open || now - index.receivedAt > TICK_AGE_MS) return { ready: false };
  // A wrong instrument would show up as an impossible move.
  if (Math.abs(index.price / base.spot - 1) > 0.1) return null;
  base.firstLiveAt ??= now;
  const spot = index.price;
  const contracts = base.contracts.map((row): ScalperContract => {
    const tick = feed.price(row.symbol);
    // The feed may first repeat the last known price: it is a trade of today with volume, or once it has moved.
    const traded = tick !== null && tick.at >= open && now - tick.receivedAt <= TICK_AGE_MS && (tick.volume > 0 || tick.price !== row.premium || (base.at > open && row.volume > 0));
    if (!traded) return { ...row, volume: 0 }; // the strike picker skips contracts that have not traded today
    const type = row.contract === "CALL" ? "CE" as const : "PE" as const;
    const iv = impliedVol(type, spot, row.strike, yearsToExpiry(row.expiry, now), tick.price) || row.iv;
    const half = estimateHalfSpread(tick.price, iv, row.tickSize);
    return { ...row, premium: tick.price, bid: round2(Math.max(row.tickSize || 0.05, tick.price - half)), ask: round2(tick.price + half), volume: Math.max(1, tick.volume), iv, delta: 0 };
  });
  const near = (contract: "CALL" | "PUT") => contracts.filter((row) => row.contract === contract && (contract === "CALL" ? row.strike >= spot : row.strike <= spot)).sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, NEAR_STRIKES);
  const settled = [...near("CALL"), ...near("PUT")].every((row) => row.volume > 0);
  if (!settled && now - base.firstLiveAt < SETTLE_MS) return { ready: false };
  return { ready: true, chain: { spot, contracts, updatedAt: now } };
}

export function configureHedgeLiveChain(input: LiveChainDeps) { state.deps = input; }
/** Tests only. */
export function resetHedgeLiveChain() { state.deps = null; state.prepared.clear(); }
