/**
 * 15-Min Opening Hedge (HEDGE_15M): the smart strike picker. Pure functions, no I/O.
 *
 * The strategy BUYS one call and one put on the same index and expiry, the same lots on both, and gives each
 * leg its own fixed stop and target in premium POINTS from the actual fill (default 5 / 10). With so small a
 * stop, the strike decides the trade, so every ATM / OTM call-put pair is scored on:
 *   entry cost   ask + slippage − LTP: the part of the stop already used up at the fill (dear premiums cost
 *                more). A leg that would use more than `maxEntryCostShare` of the stop is not tradable.
 *   reach        the index points needed for the target (points + entry cost, divided by delta), against the
 *                index's expected move over the holding time.
 *   liquidity    open interest as a share of the busiest strike on that side.
 *   balance      the two legs should cost about the same and react about the same (a real hedge).
 *   OI wall      a strike beyond the heaviest OI level (writers defend it) loses points.
 */
import { bs, yearsToExpiry } from "../sweep-reversal/option-selector";

export type Hedge15Config = {
  indices: string[]; lots: number; stopPoints: number; targetPoints: number;
  /** IST minutes since midnight; the end is exclusive. */
  entryStartMinutes: number; entryEndMinutes: number;
  /** Legs still open this long after entry are closed. */
  holdMinutes: number;
  /** Hedges per index per day; the next one is bought once both legs of the last are closed, inside the entry window. */
  maxTrades: number;
  minPremium: number; minOiShare: number; maxEntryCostShare: number;
};
export const HEDGE_15M_INDICES = ["NIFTY", "BANKNIFTY", "SENSEX"] as const;
export const MAX_HEDGES_A_DAY = 5;
/** No new hedge once the day's realised loss reaches this (all indices together). */
export const HEDGE_DAILY_LOSS = 10_000;
export const DEFAULT_HEDGE_15M: Hedge15Config = {
  indices: [...HEDGE_15M_INDICES], lots: 3, stopPoints: 5, targetPoints: 10, entryStartMinutes: 9 * 60 + 15, entryEndMinutes: 9 * 60 + 20, holdMinutes: 15, maxTrades: MAX_HEDGES_A_DAY,
  minPremium: 20, minOiShare: 0.05, maxEntryCostShare: 0.6,
};

const round2 = (value: number) => Math.round(value * 100) / 100;
/** Merge stored / submitted values over the defaults, clamped to sane ranges. */
export function hedge15Config(raw: Record<string, unknown> = {}): Hedge15Config {
  const num = (key: keyof Hedge15Config, low: number, high: number, whole = false) => {
    const value = raw[key] === undefined || raw[key] === null || raw[key] === "" ? NaN : Number(raw[key]);
    const safe = Math.min(high, Math.max(low, Number.isFinite(value) ? value : DEFAULT_HEDGE_15M[key] as number));
    return whole ? Math.round(safe) : safe;
  };
  const indices = Array.isArray(raw.indices) ? HEDGE_15M_INDICES.filter((item) => (raw.indices as unknown[]).map(String).includes(item)) : [...DEFAULT_HEDGE_15M.indices];
  const start = num("entryStartMinutes", 555, 915, true);
  return {
    indices, lots: num("lots", 1, 20, true), stopPoints: round2(num("stopPoints", 1, 200)), targetPoints: round2(num("targetPoints", 1, 500)),
    entryStartMinutes: start, entryEndMinutes: Math.max(start + 1, num("entryEndMinutes", 556, 920, true)), holdMinutes: num("holdMinutes", 1, 120, true), maxTrades: num("maxTrades", 1, MAX_HEDGES_A_DAY, true),
    minPremium: num("minPremium", 1, 500), minOiShare: num("minOiShare", 0, 1), maxEntryCostShare: num("maxEntryCostShare", 0.1, 0.95),
  };
}

export type HedgeRow = { symbol: string; contract: "CALL" | "PUT"; expiry: string; strike: number; premium: number; ask: number; openInterest: number; volume: number; iv: number; delta: number; lotSize: number; tickSize: number };
export type HedgeLegPick = {
  symbol: string; type: "CE" | "PE"; strike: number; premium: number; ask: number; lotSize: number; delta: number; iv: number;
  /** Premium points lost at the fill (ask + slippage − LTP). */
  entryCost: number; oiShare: number;
  /** Index points needed for the target, and for the stop, at this delta. */
  pointsToTarget: number; pointsToStop: number;
};
export type HedgePair = { call: HedgeLegPick; put: HedgeLegPick; score: number; beyondWall: string[] };
export type HedgeSelection = {
  ok: boolean; reason: string; spot: number; atm: number | null; expectedMove: number | null;
  walls: { call: number | null; put: number | null }; best: HedgePair | null; alternatives: HedgePair[];
};

/** NSE / BSE trading minutes in a year. */
const YEAR_MINUTES = 252 * 375;
const FALLBACK_IV = 14;

export function selectHedge(input: { spot: number; rows: HedgeRow[]; now: number; config: Hedge15Config; slippagePct: number }): HedgeSelection {
  const { spot, config, now, slippagePct } = input;
  const none = (reason: string, extra: Partial<HedgeSelection> = {}): HedgeSelection => ({ ok: false, reason, spot, atm: null, expectedMove: null, walls: { call: null, put: null }, best: null, alternatives: [], ...extra });
  if (!(spot > 0) || !input.rows.length) return none("No option chain");
  // One expiry only (the nearest), so both legs decay together.
  const expiry = input.rows.map((row) => row.expiry).filter(Boolean).sort()[0] ?? "";
  const rows = input.rows.filter((row) => row.expiry === expiry && row.strike > 0 && row.premium > 0);
  if (!rows.length) return none("No option chain");
  const atm = rows.reduce((best, row) => (Math.abs(row.strike - spot) < Math.abs(best - spot) ? row.strike : best), rows[0].strike);
  const years = yearsToExpiry(expiry, now);
  const atmIvs = rows.filter((row) => row.strike === atm && row.iv > 0).map((row) => row.iv);
  const atmIv = atmIvs.length ? atmIvs.reduce((sum, iv) => sum + iv, 0) / atmIvs.length : FALLBACK_IV;
  const expectedMove = round2(spot * (atmIv / 100) * Math.sqrt(config.holdMinutes / YEAR_MINUTES));

  const sideOf = (contract: "CALL" | "PUT") => {
    const all = rows.filter((row) => row.contract === contract);
    const maxOi = Math.max(1, ...all.map((row) => row.openInterest));
    const wall = all.filter((row) => (contract === "CALL" ? row.strike > spot : row.strike < spot) && row.openInterest > 0).sort((a, b) => b.openInterest - a.openInterest)[0]?.strike ?? null;
    const rejected = { untraded: 0, cheap: 0, thin: 0, costly: 0 };
    const picks: HedgeLegPick[] = [];
    for (const row of all) {
      if (contract === "CALL" ? row.strike < atm : row.strike > atm) continue; // no intrinsic value is bought
      // Before a contract's first trade of the day its LTP is still yesterday's close.
      if (!(row.volume > 0) || !(row.lotSize > 0)) { rejected.untraded += 1; continue; }
      if (row.premium < Math.max(config.minPremium, config.stopPoints * 2)) { rejected.cheap += 1; continue; }
      const oiShare = row.openInterest / maxOi;
      if (oiShare < config.minOiShare) { rejected.thin += 1; continue; }
      const type = contract === "CALL" ? "CE" as const : "PE" as const;
      const ask = row.ask > 0 ? row.ask : row.premium;
      const entryCost = round2(ask * (1 + slippagePct) - row.premium);
      if (entryCost > config.stopPoints * config.maxEntryCostShare) { rejected.costly += 1; continue; }
      const iv = row.iv > 0 ? row.iv : atmIv;
      const delta = Math.abs(row.delta) > 0 ? Math.abs(row.delta) : Math.abs(bs(type, spot, row.strike, years, iv).delta);
      if (!(delta > 0.02)) { rejected.cheap += 1; continue; }
      picks.push({ symbol: row.symbol, type, strike: row.strike, premium: row.premium, ask, lotSize: row.lotSize, delta: round2(delta), iv: round2(iv), entryCost, oiShare: round2(oiShare), pointsToTarget: round2((config.targetPoints + entryCost) / delta), pointsToStop: round2((config.stopPoints - entryCost) / delta) });
    }
    return { picks, wall, rejected };
  };
  const calls = sideOf("CALL"); const puts = sideOf("PUT");
  const walls = { call: calls.wall, put: puts.wall };
  const why = (name: string, side: typeof calls) => `no tradable ${name} (${[
    side.rejected.untraded ? `${side.rejected.untraded} not traded yet today` : "", side.rejected.costly ? `${side.rejected.costly} where spread + slippage uses over ${Math.round(config.maxEntryCostShare * 100)}% of the ${config.stopPoints}-point stop` : "",
    side.rejected.thin ? `${side.rejected.thin} with thin OI` : "", side.rejected.cheap ? `${side.rejected.cheap} too cheap` : "",
  ].filter(Boolean).join(", ") || "none listed"})`;
  if (!calls.picks.length || !puts.picks.length) return none([!calls.picks.length ? why("call", calls) : "", !puts.picks.length ? why("put", puts) : ""].filter(Boolean).join("; "), { atm, expectedMove, walls });

  const legScore = (leg: HedgeLegPick) => 40 * (1 - leg.entryCost / config.stopPoints) + 30 * Math.min(1, expectedMove / leg.pointsToTarget) + 10 * Math.min(1, leg.oiShare / 0.5);
  const even = (a: number, b: number) => 1 - Math.abs(a - b) / Math.max(a + b, 0.0001);
  const pairs: HedgePair[] = [];
  for (const call of calls.picks) for (const put of puts.picks) {
    const beyondWall = [walls.call !== null && call.strike > walls.call ? `${call.strike} CE is above the ${walls.call} call wall` : "", walls.put !== null && put.strike < walls.put ? `${put.strike} PE is below the ${walls.put} put wall` : ""].filter(Boolean);
    pairs.push({ call, put, beyondWall, score: round2((legScore(call) + legScore(put)) / 2 + 10 * even(call.premium, put.premium) + 10 * even(call.delta, put.delta) - 10 * beyondWall.length) });
  }
  pairs.sort((a, b) => b.score - a.score || a.call.strike - b.call.strike || b.put.strike - a.put.strike);
  const best = pairs[0];
  return { ok: true, reason: `${best.call.strike} CE + ${best.put.strike} PE: best of ${pairs.length} pairs (score ${best.score})`, spot, atm, expectedMove, walls, best, alternatives: pairs.slice(1, 6) };
}
