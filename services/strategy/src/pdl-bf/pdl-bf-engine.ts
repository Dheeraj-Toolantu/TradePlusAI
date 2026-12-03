/**
 * PDL-BF: Previous Day Low Breakdown Failure (specs/008-pdl-bf-strategy/PDL_BF_Strategy_Requirements.txt).
 *
 * Pure, deterministic rules shared by the live runner and the backtester:
 *
 *   IDENTIFY  -> each option contract's own previous-session low (never the index's)
 *   BREAKDOWN -> the premium trades below its PDL (a 5-minute candle low < PDL, or the live LTP < PDL)
 *   WAIT      -> no entry on the breach; monitor the same contract
 *   CONFIRM   -> a fully COMPLETED 5-minute candle closes STRICTLY above PDL
 *   ENTRY     -> on the NEXT 5-minute candle at the first executable price (never the confirmation close)
 *   STOP      -> the confirmation candle's low
 *   TARGET    -> entry + 2 x (entry - stop), re-derived from the actual fill
 *
 * The same breakdown-failure rules also run against the PREVIOUS 4-HOUR CANDLE's low (P4HL), with a
 * 1:1.5 target. 4-hour candles are anchored at the 09:15 open (09:15-13:15, 13:15-15:30), so before
 * 13:15 the previous 4H candle is the previous session's 13:15-15:30 candle, and from 13:15 it is
 * today's 09:15-13:15 candle. Each level is its own setup (own id, own R:R); both go to the scalper.
 *
 * TWO TRADES per confirmed level, on the same strike:
 *   trade 1 (5m)  -> 1 lot (trade1Lots) on the 5-minute confirmation above; fixed stop / R:R target.
 *   trade 2 (1m)  -> 3 lots (trade2Lots) when a 1-MINUTE candle closes back above the level; stop = that
 *                    candle's low; scale-out in premium points per index: T1 lot at +t1 (stop to breakeven),
 *                    T2 lot at +t2 (or breakeven), the last lot trailed, never below breakeven.
 * The 1-minute setups replay the same state machine on 1-minute candles (setup ids carry "1M").
 * One strike per index (the best by delta / gamma / theta, strikeScore), and either every index or only
 * the one that confirms first (indexMode).
 *
 * The evaluation replays today's completed candles from scratch on every call, so a restart rebuilds
 * exactly the same setup state from market data (nothing has to be remembered between calls except
 * which setups were traded).
 */

export type PdlBfCandle = { time: number; open: number; high: number; low: number; close: number; volume: number };

export type PdlBfState =
  | "SCANNING" | "BREAKDOWN_DETECTED" | "WAITING_FOR_RECOVERY" | "CONFIRMED" | "ENTRY_PENDING"
  | "POSITION_OPEN" | "TARGET_HIT" | "STOPLOSS_HIT" | "INVALIDATED" | "EXPIRED";

export type PdlBfRanking = "VOLUME" | "RELATIVE_VOLUME" | "SPREAD" | "RECOVERY_STRENGTH" | "BREAKDOWN_DEPTH" | "RECOVERY_SPEED" | "OPEN_INTEREST";

export type PdlBfConfig = {
  /** Candle timeframe in minutes (the strategy is defined on 5). */
  timeframeMinutes: number;
  /** Target = entry + riskReward x (entry - stop) for a previous-DAY-low setup. */
  riskReward: number;
  /** Also trade breakdown failures of the previous 4-hour candle's low. */
  fourHourEnabled: boolean;
  /** Target multiple for a previous-4H-low setup. */
  fourHourRiskReward: number;
  /** New PDL-BF entries per day. */
  maxTradesPerDay: number;
  /** Disabled by default: one setup per contract per day. */
  reEntry: boolean;
  /** When re-entry is on: setups per contract per day. */
  maxSetupsPerContract: number;
  /** ₹ maximum risk per trade (stop distance x quantity, plus charges and slippage at the stop). */
  maxRiskPerTrade: number;
  /** ₹ realised loss after which no new entries are taken today. */
  maxDailyLoss: number;
  /** Most lots per trade (risk can size it down, never up). */
  maxLots: number;
  /** Underlyings scanned. */
  underlyings: string[];
  /** CE and PE are scanned independently. */
  optionTypes: Array<"CE" | "PE">;
  /** Strikes scanned each side of the ATM strike (nearest weekly / monthly expiry). */
  strikesAroundAtm: number;
  minPremium: number;
  maxPremium: number;
  /** Units traded today (0 = off). */
  minVolume: number;
  /** Open interest (0 = off). */
  minOpenInterest: number;
  /** (ask - bid) / premium, percent. */
  maxSpreadPct: number;
  /** Skip when the entry price is more than this percent above the confirmation close. */
  maxEntryGapPct: number;
  /** Record-only by default (0): a minimum breach of PDL, percent of PDL. */
  minBreakdownDepthPct: number;
  /** A breakdown deeper than this percent of PDL invalidates the setup (large adverse move). */
  maxBreakdownDepthPct: number;
  /** Completed candles after the breakdown candle within which a recovery close must come. */
  setupTimeoutCandles: number;
  /** Entry window (IST minutes from midnight). Breakdowns are recorded all session. */
  entryStartMinutes: number;
  entryEndMinutes: number;
  /** Minimum candles in the previous session for its low to be trusted (75 in a full NSE session at 5m). */
  minPreviousSessionCandles: number;
  /** A candle that dips below PDL and closes back above it confirms itself (the breach came first, intrabar). */
  allowSameCandleConfirmation: boolean;
  /** Quotes older than this suspend new entries. */
  maxQuoteAgeSeconds: number;
  ranking: PdlBfRanking;
  /** Backtest: slippage per side, percent of price. */
  slippagePct: number;
  /** Trade 1 (5-minute confirmation): lots. */
  trade1Lots: number;
  /** Trade 2 (1-minute confirmation, same strike): on / off and lots. */
  trade2Enabled: boolean;
  trade2Lots: number;
  /** Trade 2 scale-out per index, in premium points from the fill: T1 (1 lot), T2 (1 lot), the trail gap for the last lot. */
  scaleOut: Record<"NIFTY" | "BANKNIFTY" | "SENSEX", ScaleOut>;
  /** FIRST_CONFIRMED: the index whose setup confirms first trades, the others wait until its trades exit. ALL: every index, one strike each. */
  indexMode: "FIRST_CONFIRMED" | "ALL";
  /** Strike selection: |delta| band a strike must sit in (when the chain has Greeks). */
  minDelta: number;
  maxDelta: number;
};
export type ScaleOut = { t1Points: number; t2Points: number; trailPoints: number };

export const DEFAULT_PDL_BF_CONFIG: PdlBfConfig = {
  timeframeMinutes: 5,
  riskReward: 2,
  fourHourEnabled: true,
  fourHourRiskReward: 1.5,
  // Two trades per setup (5m + 1m), up to three indices.
  maxTradesPerDay: 6,
  reEntry: false,
  maxSetupsPerContract: 2,
  maxRiskPerTrade: 1500,
  maxDailyLoss: 4000,
  maxLots: 5,
  underlyings: ["NIFTY", "BANKNIFTY", "SENSEX"],
  optionTypes: ["CE", "PE"],
  strikesAroundAtm: 3,
  minPremium: 20,
  maxPremium: 600,
  minVolume: 25_000,
  minOpenInterest: 0,
  maxSpreadPct: 5,
  maxEntryGapPct: 5,
  minBreakdownDepthPct: 0,
  maxBreakdownDepthPct: 45,
  // 0 = no timeout: a breakdown stays valid for the whole trading day, waiting for its recovery close.
  setupTimeoutCandles: 0,
  // The whole session (the first possible entry is 09:20: the 09:15 candle must complete first).
  entryStartMinutes: 9 * 60 + 15,
  entryEndMinutes: 15 * 60 + 30,
  minPreviousSessionCandles: 60,
  allowSameCandleConfirmation: true,
  maxQuoteAgeSeconds: 90,
  ranking: "RELATIVE_VOLUME",
  slippagePct: 0.3,
  trade1Lots: 1,
  trade2Enabled: true,
  trade2Lots: 3,
  scaleOut: {
    NIFTY: { t1Points: 15, t2Points: 25, trailPoints: 15 },
    SENSEX: { t1Points: 20, t2Points: 40, trailPoints: 20 },
    BANKNIFTY: { t1Points: 20, t2Points: 40, trailPoints: 20 },
  },
  indexMode: "FIRST_CONFIRMED",
  minDelta: 0.3,
  maxDelta: 0.7,
};

const RANKINGS: PdlBfRanking[] = ["VOLUME", "RELATIVE_VOLUME", "SPREAD", "RECOVERY_STRENGTH", "BREAKDOWN_DEPTH", "RECOVERY_SPEED", "OPEN_INTEREST"];
const PDL_BF_UNDERLYINGS = ["NIFTY", "BANKNIFTY", "SENSEX"];

const round2 = (value: number) => Math.round(value * 100) / 100;
const clampNum = (value: unknown, low: number, high: number, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(high, Math.max(low, parsed)) : fallback;
};
const hhmmToMinutes = (value: unknown, fallback: number) => {
  if (typeof value === "number" && Number.isFinite(value)) return Math.min(24 * 60, Math.max(0, Math.round(value)));
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ""));
  return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
};
export const minutesToHhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Every parameter configurable without code changes (spec section 6); bad values fall back to the defaults. */
export function pdlBfConfig(input: Partial<Record<keyof PdlBfConfig, unknown>> = {}): PdlBfConfig {
  const d = DEFAULT_PDL_BF_CONFIG;
  const raw = input ?? {};
  const bool = (value: unknown, fallback: boolean) => (value === undefined || value === null || value === "" ? fallback : value === true || value === "true" || value === 1);
  const underlyings = Array.isArray(raw.underlyings) ? [...new Set(raw.underlyings.map((item) => String(item).toUpperCase()).filter((item) => PDL_BF_UNDERLYINGS.includes(item)))] : d.underlyings;
  const optionTypes = Array.isArray(raw.optionTypes) ? [...new Set(raw.optionTypes.map((item) => String(item).toUpperCase()).filter((item): item is "CE" | "PE" => item === "CE" || item === "PE"))] : d.optionTypes;
  const entryStartMinutes = hhmmToMinutes(raw.entryStartMinutes, d.entryStartMinutes);
  const entryEndMinutes = hhmmToMinutes(raw.entryEndMinutes, d.entryEndMinutes);
  return {
    timeframeMinutes: [1, 3, 5, 15].includes(Number(raw.timeframeMinutes)) ? Number(raw.timeframeMinutes) : d.timeframeMinutes,
    riskReward: clampNum(raw.riskReward, 0.5, 10, d.riskReward),
    fourHourEnabled: bool(raw.fourHourEnabled, d.fourHourEnabled),
    fourHourRiskReward: clampNum(raw.fourHourRiskReward, 0.5, 10, d.fourHourRiskReward),
    maxTradesPerDay: Math.floor(clampNum(raw.maxTradesPerDay, 1, 20, d.maxTradesPerDay)),
    reEntry: bool(raw.reEntry, d.reEntry),
    maxSetupsPerContract: Math.floor(clampNum(raw.maxSetupsPerContract, 1, 10, d.maxSetupsPerContract)),
    maxRiskPerTrade: clampNum(raw.maxRiskPerTrade, 100, 100_000, d.maxRiskPerTrade),
    maxDailyLoss: clampNum(raw.maxDailyLoss, 100, 500_000, d.maxDailyLoss),
    maxLots: Math.floor(clampNum(raw.maxLots, 1, 50, d.maxLots)),
    underlyings: underlyings.length ? underlyings : d.underlyings,
    optionTypes: optionTypes.length ? optionTypes : d.optionTypes,
    strikesAroundAtm: Math.floor(clampNum(raw.strikesAroundAtm, 0, 15, d.strikesAroundAtm)),
    minPremium: clampNum(raw.minPremium, 0, 100_000, d.minPremium),
    maxPremium: clampNum(raw.maxPremium, 1, 100_000, d.maxPremium),
    minVolume: clampNum(raw.minVolume, 0, 1e12, d.minVolume),
    minOpenInterest: clampNum(raw.minOpenInterest, 0, 1e12, d.minOpenInterest),
    maxSpreadPct: clampNum(raw.maxSpreadPct, 0.1, 100, d.maxSpreadPct),
    maxEntryGapPct: clampNum(raw.maxEntryGapPct, 0, 100, d.maxEntryGapPct),
    minBreakdownDepthPct: clampNum(raw.minBreakdownDepthPct, 0, 100, d.minBreakdownDepthPct),
    maxBreakdownDepthPct: clampNum(raw.maxBreakdownDepthPct, 0.1, 100, d.maxBreakdownDepthPct),
    setupTimeoutCandles: Math.floor(clampNum(raw.setupTimeoutCandles, 0, 100, d.setupTimeoutCandles)),
    entryStartMinutes: Math.min(entryStartMinutes, entryEndMinutes),
    entryEndMinutes: Math.max(entryStartMinutes, entryEndMinutes),
    minPreviousSessionCandles: Math.floor(clampNum(raw.minPreviousSessionCandles, 1, 400, d.minPreviousSessionCandles)),
    allowSameCandleConfirmation: bool(raw.allowSameCandleConfirmation, d.allowSameCandleConfirmation),
    maxQuoteAgeSeconds: clampNum(raw.maxQuoteAgeSeconds, 5, 3600, d.maxQuoteAgeSeconds),
    ranking: RANKINGS.includes(raw.ranking as PdlBfRanking) ? (raw.ranking as PdlBfRanking) : d.ranking,
    slippagePct: clampNum(raw.slippagePct, 0, 10, d.slippagePct),
    trade1Lots: Math.floor(clampNum(raw.trade1Lots, 1, 50, d.trade1Lots)),
    trade2Enabled: bool(raw.trade2Enabled, d.trade2Enabled),
    trade2Lots: Math.floor(clampNum(raw.trade2Lots, 1, 50, d.trade2Lots)),
    scaleOut: Object.fromEntries((["NIFTY", "BANKNIFTY", "SENSEX"] as const).map((index) => {
      const saved = (raw.scaleOut && typeof raw.scaleOut === "object" ? (raw.scaleOut as Record<string, Partial<ScaleOut>>)[index] : undefined) ?? {};
      const fallback = d.scaleOut[index];
      const t1Points = clampNum(saved.t1Points, 0.5, 1000, fallback.t1Points);
      return [index, { t1Points, t2Points: Math.max(t1Points, clampNum(saved.t2Points, 0.5, 1000, fallback.t2Points)), trailPoints: clampNum(saved.trailPoints, 0.5, 1000, fallback.trailPoints) }];
    })) as PdlBfConfig["scaleOut"],
    indexMode: raw.indexMode === "ALL" ? "ALL" : raw.indexMode === "FIRST_CONFIRMED" ? "FIRST_CONFIRMED" : d.indexMode,
    minDelta: clampNum(raw.minDelta, 0, 1, d.minDelta),
    maxDelta: Math.max(clampNum(raw.minDelta, 0, 1, d.minDelta), clampNum(raw.maxDelta, 0, 1, d.maxDelta)),
  };
}

// ---- time ------------------------------------------------------------------------------------
const IST_OFFSET_MS = 330 * 60_000;
/** Candle timestamps arrive as epoch seconds or epoch milliseconds; this returns milliseconds. */
export const candleMs = (time: number) => (time > 1e12 ? time : time * 1000);
export const istDateOf = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
export const istMinutesOf = (ms: number) => { const ist = new Date(ms + IST_OFFSET_MS); return ist.getUTCHours() * 60 + ist.getUTCMinutes(); };
export const istTimeLabel = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(11, 16);

/** Clean, ordered, de-duplicated candles (bad rows dropped; times normalised to epoch ms). */
export function normaliseCandles(candles: PdlBfCandle[]): PdlBfCandle[] {
  const byTime = new Map<number, PdlBfCandle>();
  for (const candle of candles ?? []) {
    const time = candleMs(Number(candle.time));
    const [open, high, low, close] = [candle.open, candle.high, candle.low, candle.close].map(Number);
    if (![time, open, high, low, close].every(Number.isFinite) || time <= 0 || low <= 0 || high < low) continue;
    byTime.set(time, { time, open, high, low, close, volume: Number.isFinite(Number(candle.volume)) ? Number(candle.volume) : 0 });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

// ---- FR-02: previous day levels ---------------------------------------------------------------
export type PreviousDayLevels = {
  tradingDate: string;
  previousSessionDate: string;
  previousDayHigh: number;
  previousDayLow: number;
  previousDayClose: number;
  previousDayVolume: number;
  candles: number;
};
export type LevelsResult = { ok: true; levels: PreviousDayLevels; reason?: undefined } | { ok: false; reason: string; levels?: undefined };

/**
 * The previous valid session is the most recent IST date before `tradingDate` that has candles for
 * THIS contract: weekends and exchange holidays have no candles, so they are skipped by construction.
 * A session with too few candles (missing data, a special / truncated session) is not trusted and
 * the contract is excluded. `referenceSessionDate` (the session the liquid contracts traded) guards
 * against an illiquid contract whose last traded day is older than the real previous session.
 */
export function previousDayLevels(rawCandles: PdlBfCandle[], tradingDate: string, config: Pick<PdlBfConfig, "minPreviousSessionCandles">, referenceSessionDate?: string): LevelsResult {
  const candles = normaliseCandles(rawCandles);
  const dates = [...new Set(candles.map((candle) => istDateOf(candle.time)))].filter((date) => date < tradingDate).sort();
  const previous = dates.at(-1);
  if (!previous) return { ok: false, reason: "NO_PREVIOUS_SESSION_DATA" };
  if (referenceSessionDate && previous !== referenceSessionDate) return { ok: false, reason: `PREVIOUS_SESSION_MISMATCH: contract last traded ${previous}, previous session was ${referenceSessionDate}` };
  const session = candles.filter((candle) => istDateOf(candle.time) === previous);
  if (session.length < config.minPreviousSessionCandles) return { ok: false, reason: `INCOMPLETE_PREVIOUS_SESSION: ${session.length} candles on ${previous} (need ${config.minPreviousSessionCandles})` };
  return {
    ok: true,
    levels: {
      tradingDate,
      previousSessionDate: previous,
      previousDayHigh: round2(Math.max(...session.map((candle) => candle.high))),
      previousDayLow: round2(Math.min(...session.map((candle) => candle.low))),
      previousDayClose: round2(session.at(-1)!.close),
      previousDayVolume: session.reduce((sum, candle) => sum + candle.volume, 0),
      candles: session.length,
    },
  };
}

// ---- reference levels: previous day low and previous 4-hour candle low --------------------------
export type LevelKind = "PDL" | "P4HL";
export const LEVEL_NAMES: Record<LevelKind, string> = { PDL: "PDL", P4HL: "4H low" };
export type ReferenceLevel = {
  kind: LevelKind;
  /** The low being watched. */
  level: number;
  /** Where it came from, e.g. "2026-11-02" or "4H 2026-11-03 09:15-13:15". */
  source: string;
  /** Breakdowns may start only on candles in [from, until); a started setup may run past `until`. */
  from: number;
  until: number;
  riskReward: number;
};

/** 4-hour candles anchored at the session open. */
const SESSION_OPEN_MIN = 9 * 60 + 15;
const SESSION_CLOSE_MIN = 15 * 60 + 30;
const FOUR_HOURS_MIN = 240;
const istAt = (date: string, minutes: number) => Date.parse(`${date}T00:00:00Z`) - IST_OFFSET_MS + minutes * 60_000;

export function pdlReference(levels: PreviousDayLevels, config: Pick<PdlBfConfig, "riskReward">): ReferenceLevel {
  return { kind: "PDL", level: levels.previousDayLow, source: levels.previousSessionDate, from: -Infinity, until: Infinity, riskReward: config.riskReward };
}

/**
 * The previous-4H-candle lows in force today, one per 4H window that has started by `now`:
 *  - 09:15-13:15 today watches the low of the previous session's 13:15-15:30 candle;
 *  - 13:15-15:30 today watches the low of today's 09:15-13:15 candle (complete at 13:15).
 * A 4H candle with too few underlying candles (missing data) is not trusted and is skipped.
 */
export function fourHourReferences(rawCandles: PdlBfCandle[], levels: PreviousDayLevels, now: number, config: Pick<PdlBfConfig, "timeframeMinutes" | "fourHourEnabled" | "fourHourRiskReward">): ReferenceLevel[] {
  if (!config.fourHourEnabled) return [];
  const candles = normaliseCandles(rawCandles);
  const today = levels.tradingDate;
  const secondStart = SESSION_OPEN_MIN + FOUR_HOURS_MIN;
  const lowOf = (date: string, fromMin: number, toMin: number) => {
    const inside = candles.filter((candle) => istDateOf(candle.time) === date && istMinutesOf(candle.time) >= fromMin && istMinutesOf(candle.time) < toMin);
    const expected = Math.floor((toMin - fromMin) / config.timeframeMinutes);
    return inside.length >= Math.ceil(expected * 0.6) ? round2(Math.min(...inside.map((candle) => candle.low))) : null;
  };
  const out: ReferenceLevel[] = [];
  const morning = lowOf(levels.previousSessionDate, secondStart, SESSION_CLOSE_MIN);
  if (morning !== null) out.push({ kind: "P4HL", level: morning, source: `4H ${levels.previousSessionDate} ${minutesToHhmm(secondStart)}-${minutesToHhmm(SESSION_CLOSE_MIN)}`, from: istAt(today, SESSION_OPEN_MIN), until: istAt(today, secondStart), riskReward: config.fourHourRiskReward });
  if (now >= istAt(today, secondStart)) {
    const afternoon = lowOf(today, SESSION_OPEN_MIN, secondStart);
    if (afternoon !== null) out.push({ kind: "P4HL", level: afternoon, source: `4H ${today} ${minutesToHhmm(SESSION_OPEN_MIN)}-${minutesToHhmm(secondStart)}`, from: istAt(today, secondStart), until: istAt(today, SESSION_CLOSE_MIN), riskReward: config.fourHourRiskReward });
  }
  return out;
}

// ---- recovery-candle analytics (spec 17 B, recorded, not filters) ------------------------------
export type RecoveryMetrics = { bodyPct: number; lowerWickPct: number; closePositionPct: number; relativeVolume: number | null; bullish: boolean };
export function recoveryMetrics(candle: PdlBfCandle, previous: PdlBfCandle[]): RecoveryMetrics {
  const range = candle.high - candle.low;
  const body = Math.abs(candle.close - candle.open);
  const lowerWick = Math.min(candle.open, candle.close) - candle.low;
  const prior = previous.slice(-5);
  const avg = prior.length ? prior.reduce((sum, item) => sum + item.volume, 0) / prior.length : 0;
  return {
    bodyPct: range > 0 ? round2((body / range) * 100) : 0,
    lowerWickPct: range > 0 ? round2((lowerWick / range) * 100) : 0,
    closePositionPct: range > 0 ? round2(((candle.close - candle.low) / range) * 100) : 100,
    relativeVolume: avg > 0 ? round2(candle.volume / avg) : null,
    bullish: candle.close > candle.open,
  };
}

// ---- FR-03 / FR-04: the per-contract state machine ---------------------------------------------
export type PdlBfContractInfo = {
  symbol: string;
  underlying: string;
  optionType: "CE" | "PE";
  strike: number;
  expiry: string;
  lotSize: number;
  tickSize: number;
  freezeQuantity?: number;
};

export type PdlBfSetup = {
  setupId: string;
  contract: PdlBfContractInfo;
  levels: PreviousDayLevels;
  /** The low this setup trades around (previous day low or previous 4H candle low) and its R:R. */
  reference: ReferenceLevel;
  state: PdlBfState;
  /** Breakdown (FR-03). */
  breakdownTime: number | null;
  breakdownPrice: number | null;
  breakdownSource: "CANDLE" | "LTP" | null;
  lowestAfterBreakdown: number | null;
  breakdownDepth: number | null;
  breakdownDepthPct: number | null;
  /** Confirmation (FR-04). */
  confirmation: (PdlBfCandle & { completedAt: number }) | null;
  recovery: RecoveryMetrics | null;
  /** Completed candles from the breakdown candle to the confirmation candle (0 = same candle). */
  recoveryCandles: number | null;
  stopLoss: number | null;
  /** The next candle: entry is allowed only in [entryWindowStart, entryWindowEnd). */
  entryWindowStart: number | null;
  entryWindowEnd: number | null;
  invalidationReason: string | null;
  /** Human readable trail of what happened, oldest first. */
  events: Array<{ at: number; state: PdlBfState; text: string }>;
};

export type TradeStatus = { state: "POSITION_OPEN" | "TARGET_HIT" | "STOPLOSS_HIT" | "CLOSED"; exitAt?: number | null };

export type EvaluateInput = {
  contract: PdlBfContractInfo;
  levels: PreviousDayLevels;
  /** This contract's candles (any days; only today's are used). */
  candles: PdlBfCandle[];
  now: number;
  /** Live LTP and its time: a breach below PDL is detected intrabar, before the candle completes. */
  ltp?: { price: number; at: number } | null;
  config: PdlBfConfig;
  /** Setups of this contract that were placed, by setup id (from the scalper / journal). */
  trades?: Record<string, TradeStatus>;
  /** The level to trade around; the previous day low when omitted. */
  reference?: ReferenceLevel;
  /** Appended to the setup-id prefix, e.g. "1M" for the 1-minute trade (PDLBF1M:...), so both trades have their own ids. */
  idSuffix?: string;
};

const tickDown = (value: number, tick: number) => round2(Math.floor(value / tick + 1e-9) * tick);

const ID_PREFIX: Record<LevelKind, string> = { PDL: "PDLBF", P4HL: "P4HBF" };
function blankSetup(contract: PdlBfContractInfo, levels: PreviousDayLevels, reference: ReferenceLevel, cycle: number, suffix = ""): PdlBfSetup {
  return {
    setupId: `${ID_PREFIX[reference.kind]}${suffix}:${contract.symbol}:${levels.tradingDate}:${reference.kind === "PDL" ? "" : `${istTimeLabel(Math.max(reference.from, 0)).replace(":", "")}-`}${cycle}`,
    contract, levels, reference, state: "SCANNING",
    breakdownTime: null, breakdownPrice: null, breakdownSource: null, lowestAfterBreakdown: null, breakdownDepth: null, breakdownDepthPct: null,
    confirmation: null, recovery: null, recoveryCandles: null, stopLoss: null, entryWindowStart: null, entryWindowEnd: null, invalidationReason: null, events: [],
  };
}

function note(setup: PdlBfSetup, at: number, state: PdlBfState, text: string) {
  setup.state = state;
  setup.events.push({ at, state, text });
}

function setDepth(setup: PdlBfSetup) {
  const pdl = setup.reference.level;
  if (setup.lowestAfterBreakdown === null) return;
  setup.breakdownDepth = round2(pdl - setup.lowestAfterBreakdown);
  setup.breakdownDepthPct = round2(((pdl - setup.lowestAfterBreakdown) / pdl) * 100);
}

/**
 * Replays today's completed candles (and the live LTP) for one contract and returns every setup
 * cycle of the day, the current one last. With re-entry off (the default) there is at most one
 * setup per contract per day; a terminal setup (traded, invalidated, expired) ends the contract's day.
 */
export function evaluateContract(input: EvaluateInput): PdlBfSetup[] {
  const { contract, levels, now, config } = input;
  const reference = input.reference ?? pdlReference(levels, config);
  const pdl = reference.level;
  const name = LEVEL_NAMES[reference.kind];
  const suffix = input.idSuffix ?? "";
  const prefix = `${ID_PREFIX[reference.kind]}${suffix}`;
  const intervalMs = config.timeframeMinutes * 60_000;
  const today = levels.tradingDate;
  // A 4H level is watched from the start of its own 4H window.
  const candles = normaliseCandles(input.candles).filter((candle) => istDateOf(candle.time) === today && candle.time >= reference.from);
  // FR-04: only fully completed candles. A candle is complete once its interval has ended.
  const completed = candles.filter((candle) => candle.time + intervalMs <= now);
  const setups: PdlBfSetup[] = [];
  let cycle = 1;
  let setup = blankSetup(contract, levels, reference, cycle, suffix);
  setups.push(setup);
  note(setup, completed[0]?.time ?? Math.max(now, Number.isFinite(reference.from) ? reference.from : now), "SCANNING", reference.kind === "PDL" ? `PDL ₹${pdl} from ${levels.previousSessionDate} (${levels.candles} candles); monitoring` : `4H low ₹${pdl} (${reference.source}); monitoring until ${istTimeLabel(reference.until)}, target 1:${reference.riskReward}`);
  const maxSetups = config.reEntry ? config.maxSetupsPerContract : 1;
  /** A traded setup blocks a new cycle until its position has closed. */
  let resumeAfter = -Infinity;

  const finish = (at: number) => {
    // Re-entry: a fresh cycle may start after a candle closes back above PDL.
    if (!config.reEntry || setups.length >= maxSetups) return false;
    cycle += 1;
    setup = blankSetup(contract, levels, reference, cycle, suffix);
    setups.push(setup);
    note(setup, at, "SCANNING", `Re-entry enabled: new setup cycle ${cycle}`);
    return true;
  };
  let armed = true; // a new breakdown needs the premium to have been at/above PDL since the last cycle

  for (let index = 0; index < completed.length; index += 1) {
    const candle = completed[index];
    const end = candle.time + intervalMs;
    if (candle.time < resumeAfter) continue;
    if (setup.state === "SCANNING") {
      // A new breakdown of a 4H level must start inside that level's own 4H window.
      if (candle.time >= reference.until) break;
      if (!armed) { if (candle.close > pdl) armed = true; continue; }
      if (candle.low < pdl) {
        setup.breakdownTime = candle.time;
        setup.breakdownPrice = round2(candle.open < pdl ? candle.open : Math.min(pdl, candle.low));
        setup.breakdownSource = "CANDLE";
        setup.lowestAfterBreakdown = candle.low;
        setDepth(setup);
        // The breakdown candle's own id makes the setup id unique and stable across restarts.
        setup.setupId = `${prefix}:${contract.symbol}:${today}:${istTimeLabel(candle.time).replace(":", "")}`;
        note(setup, candle.time, "BREAKDOWN_DETECTED", `Premium traded ₹${round2(candle.low)} below ${name} ₹${pdl} at ${istTimeLabel(candle.time)}; no entry on the breach`);
        if ((setup.breakdownDepthPct ?? 0) > config.maxBreakdownDepthPct) {
          setup.invalidationReason = `BREAKDOWN_TOO_DEEP: premium fell ${setup.breakdownDepthPct}% below ${name} (max ${config.maxBreakdownDepthPct}%)`;
          note(setup, end, "INVALIDATED", setup.invalidationReason);
          armed = candle.close > pdl;
          if (!finish(end)) break;
        } else if (config.allowSameCandleConfirmation && candle.close > pdl) {
          // The breach happened intrabar, earlier than this candle's completed close above PDL.
          confirm(setup, candle, completed.slice(0, index), 0, end, intervalMs, config);
        } else {
          note(setup, end, "WAITING_FOR_RECOVERY", `Waiting for a completed ${config.timeframeMinutes}-minute close above ₹${pdl}`);
        }
        continue;
      }
      continue;
    }
    if (setup.state === "WAITING_FOR_RECOVERY" || setup.state === "BREAKDOWN_DETECTED") {
      setup.lowestAfterBreakdown = Math.min(setup.lowestAfterBreakdown ?? candle.low, candle.low);
      setDepth(setup);
      const elapsed = Math.round((candle.time - (setup.breakdownTime ?? candle.time)) / intervalMs);
      if ((setup.breakdownDepthPct ?? 0) > config.maxBreakdownDepthPct) {
        setup.invalidationReason = `BREAKDOWN_TOO_DEEP: premium fell ${setup.breakdownDepthPct}% below ${name} (max ${config.maxBreakdownDepthPct}%)`;
        note(setup, end, "INVALIDATED", setup.invalidationReason);
      } else if (candle.close > pdl) {
        confirm(setup, candle, completed.slice(0, index), elapsed, end, intervalMs, config);
      } else if (config.setupTimeoutCandles > 0 && elapsed >= config.setupTimeoutCandles) {
        setup.invalidationReason = `SETUP_TIMEOUT: no close above ${name} within ${config.setupTimeoutCandles} candles of the breakdown`;
        note(setup, end, "INVALIDATED", setup.invalidationReason);
      }
      if ((setup.state as PdlBfState) === "INVALIDATED") { armed = false; if (!finish(end)) break; }
      continue;
    }
    if (setup.state === "CONFIRMED" || setup.state === "ENTRY_PENDING") {
      // This completed candle IS the entry candle; it is over now.
      const trade = input.trades?.[setup.setupId];
      if (trade) {
        applyTrade(setup, trade, end);
        if (trade.state === "POSITION_OPEN") break;
        resumeAfter = trade.exitAt ?? end;
        armed = false;
        if (!finish(resumeAfter)) break;
        continue;
      }
      setup.invalidationReason = "ENTRY_WINDOW_MISSED: no executable entry during the next candle";
      note(setup, end, "EXPIRED", setup.invalidationReason);
      // A new cycle needs the premium back above PDL first (this candle counts).
      armed = candle.close > pdl;
      if (!finish(end)) break;
      continue;
    }
  }

  // Live: the LTP shows a breach before the candle completes (alert + recovery monitoring start).
  const ltp = input.ltp;
  if (setup.state === "SCANNING" && armed && ltp && ltp.price > 0 && ltp.price < pdl && istDateOf(ltp.at) === today && now - ltp.at < 5 * 60_000 && ltp.at >= reference.from && ltp.at < reference.until) {
    const bucket = Math.floor((ltp.at + IST_OFFSET_MS) / intervalMs) * intervalMs - IST_OFFSET_MS;
    setup.breakdownTime = bucket;
    setup.breakdownPrice = round2(ltp.price);
    setup.breakdownSource = "LTP";
    setup.lowestAfterBreakdown = ltp.price;
    setDepth(setup);
    setup.setupId = `${prefix}:${contract.symbol}:${today}:${istTimeLabel(bucket).replace(":", "")}`;
    note(setup, ltp.at, "BREAKDOWN_DETECTED", `LTP ₹${round2(ltp.price)} broke below ${name} ₹${pdl}; recovery monitoring started (no entry on the breach)`);
  } else if ((setup.state === "WAITING_FOR_RECOVERY" || setup.state === "BREAKDOWN_DETECTED") && ltp && ltp.price > 0 && istDateOf(ltp.at) === today) {
    setup.lowestAfterBreakdown = Math.min(setup.lowestAfterBreakdown ?? ltp.price, ltp.price);
    setDepth(setup);
  }

  // The confirmation candle completed: the next candle is the entry candle.
  if (setup.state === "CONFIRMED" && setup.entryWindowStart !== null && setup.entryWindowEnd !== null) {
    const trade = input.trades?.[setup.setupId];
    if (trade) applyTrade(setup, trade, now);
    else if (now >= setup.entryWindowStart && now < setup.entryWindowEnd) note(setup, now, "ENTRY_PENDING", `Entry candle ${istTimeLabel(setup.entryWindowStart)} has begun: validating entry`);
  } else if (setup.state === "CONFIRMED" && input.trades?.[setup.setupId]) {
    applyTrade(setup, input.trades[setup.setupId], now);
  }
  // Contract expiry: nothing is traded after its expiry date.
  if (contract.expiry && contract.expiry < today && !["POSITION_OPEN", "TARGET_HIT", "STOPLOSS_HIT"].includes(setup.state)) {
    setup.invalidationReason = "CONTRACT_EXPIRED";
    note(setup, now, "EXPIRED", "Contract has expired");
  }
  return setups;
}

/** Every reference level in force today for this contract: the previous day low plus the previous-4H-candle lows. */
export function referencesFor(candles: PdlBfCandle[], levels: PreviousDayLevels, now: number, config: PdlBfConfig): ReferenceLevel[] {
  return [pdlReference(levels, config), ...fourHourReferences(candles, levels, now, config)];
}

/** Setups for every reference level (PDL at 1:riskReward, previous 4H low at 1:fourHourRiskReward). */
export function evaluateAllLevels(input: Omit<EvaluateInput, "reference">): PdlBfSetup[] {
  return referencesFor(input.candles, input.levels, input.now, input.config).flatMap((reference) => evaluateContract({ ...input, reference }));
}

function confirm(setup: PdlBfSetup, candle: PdlBfCandle, before: PdlBfCandle[], recoveryCandles: number, end: number, intervalMs: number, config: PdlBfConfig) {
  const pdl = setup.reference.level;
  const name = LEVEL_NAMES[setup.reference.kind];
  if ((setup.breakdownDepthPct ?? 0) < config.minBreakdownDepthPct) {
    setup.invalidationReason = `BREAKDOWN_TOO_SHALLOW: ${setup.breakdownDepthPct}% below ${name} (min ${config.minBreakdownDepthPct}%)`;
    note(setup, end, "INVALIDATED", setup.invalidationReason);
    return;
  }
  setup.confirmation = { ...candle, completedAt: end };
  setup.recovery = recoveryMetrics(candle, before);
  setup.recoveryCandles = recoveryCandles;
  setup.stopLoss = tickDown(candle.low, setup.contract.tickSize || 0.05);
  setup.entryWindowStart = end;
  setup.entryWindowEnd = end + intervalMs;
  note(setup, end, "CONFIRMED", `Breakdown failure confirmed: ${istTimeLabel(candle.time)} candle closed ₹${round2(candle.close)} > ${name} ₹${pdl} (O ${candle.open} H ${candle.high} L ${candle.low}); SL = candle low ₹${setup.stopLoss}`);
}

function applyTrade(setup: PdlBfSetup, trade: TradeStatus, at: number) {
  if (trade.state === "POSITION_OPEN") note(setup, at, "POSITION_OPEN", "Entry filled: position open");
  else if (trade.state === "TARGET_HIT") note(setup, trade.exitAt ?? at, "TARGET_HIT", "Target exit filled");
  else if (trade.state === "STOPLOSS_HIT") note(setup, trade.exitAt ?? at, "STOPLOSS_HIT", "Stop-loss exit filled");
  else note(setup, trade.exitAt ?? at, "EXPIRED", "Position closed (square-off / manual / max loss)");
}

// ---- FR-05 .. FR-08: entry validation, SL, target, sizing --------------------------------------
export type EntryQuote = { ltp: number; bid: number; ask: number; volume: number; openInterest: number; at: number };
export type EntryCheck = { label: string; passed: boolean };
export type EntryPlan = {
  setupId: string;
  entryReference: number;
  stopLoss: number;
  target: number;
  riskPerUnit: number;
  riskReward: number;
  lots: number;
  quantity: number;
  plannedRisk: number;
  entryGapPct: number;
  /** The highest fill accepted (max entry gap); above it the trade is skipped. */
  maxEntry: number;
};
export type EntryDecision = { ok: true; plan: EntryPlan; checks: EntryCheck[]; reason?: undefined } | { ok: false; reason: string; checks: EntryCheck[]; plan?: undefined };

/** Round-trip charges of an intraday option buy (₹20 + ₹20 brokerage, STT 0.1% sell, exchange, SEBI, stamp, GST). */
export function optionCharges(entry: number, exit: number, quantity: number, exchange: "NSE" | "BSE" = "NSE") {
  if (!(quantity > 0)) return 0;
  const buy = entry * quantity;
  const sell = exit * quantity;
  const brokerage = 40;
  const stt = sell * 0.001;
  const transaction = (buy + sell) * (exchange === "BSE" ? 0.000325 : 0.000353);
  const sebi = (buy + sell) * 10 / 1e7;
  const stamp = buy * 0.00003;
  const gst = (brokerage + transaction + sebi) * 0.18;
  return round2(brokerage + stt + transaction + sebi + stamp + gst);
}

/**
 * FR-05 .. FR-08 on the entry candle, with the live quote. Every check is reported so a skipped
 * trade says exactly why. The scalper re-prices on the actual fill afterwards (FR-07).
 */
/**
 * `trade`: fixed lots (trade 1: 1 lot, trade 2: 3 lots) instead of sizing from the ₹ risk budget, and for
 * trade 2 a target `pointTarget` premium points above the entry (its T2) instead of the R:R target.
 */
export function validateEntry(setup: PdlBfSetup, quote: EntryQuote | null, now: number, config: PdlBfConfig, limits: { tradesToday: number; realizedToday: number; availableFunds: number }, trade: { lots?: number; pointTarget?: number } = {}): EntryDecision {
  const checks: EntryCheck[] = [];
  const add = (label: string, passed: boolean) => { checks.push({ label, passed }); return passed; };
  const fail = (reason: string) => ({ ok: false as const, reason, checks });
  const pdl = setup.reference.level;
  const riskReward = setup.reference.riskReward;
  const minutes = istMinutesOf(now);
  if (!add(`Setup confirmed by a completed candle close > ${LEVEL_NAMES[setup.reference.kind]}`, (setup.state === "ENTRY_PENDING" || setup.state === "CONFIRMED") && setup.confirmation !== null && setup.confirmation.close > pdl)) return fail("NOT_CONFIRMED");
  if (!add("Entry on the next candle (not the confirmation close)", setup.entryWindowStart !== null && setup.entryWindowEnd !== null && now >= setup.entryWindowStart && now < setup.entryWindowEnd)) return fail("OUTSIDE_ENTRY_CANDLE");
  if (!add(`Inside the entry window ${minutesToHhmm(config.entryStartMinutes)}-${minutesToHhmm(config.entryEndMinutes)} IST`, minutes >= config.entryStartMinutes && minutes < config.entryEndMinutes)) return fail("OUTSIDE_TRADING_WINDOW");
  if (!add(`Daily trade cap (${limits.tradesToday}/${config.maxTradesPerDay})`, limits.tradesToday < config.maxTradesPerDay)) return fail("MAX_TRADES_PER_DAY");
  if (!add(`Daily loss limit (₹${Math.round(-Math.min(0, limits.realizedToday))} of ₹${config.maxDailyLoss})`, limits.realizedToday > -config.maxDailyLoss)) return fail("MAX_DAILY_LOSS");
  if (!add("Live quote available", Boolean(quote && quote.ltp > 0))) return fail("NO_LIVE_QUOTE");
  const q = quote!;
  if (!add(`Market data fresh (< ${config.maxQuoteAgeSeconds}s)`, now - q.at <= config.maxQuoteAgeSeconds * 1000)) return fail("STALE_MARKET_DATA");
  if (!add(`Premium ₹${q.ltp} within ₹${config.minPremium}-₹${config.maxPremium}`, q.ltp >= config.minPremium && q.ltp <= config.maxPremium)) return fail("PREMIUM_OUT_OF_RANGE");
  if (!add(`Volume ${q.volume} ≥ ${config.minVolume}`, q.volume >= config.minVolume)) return fail("LOW_VOLUME");
  if (!add(`Open interest ${q.openInterest} ≥ ${config.minOpenInterest}`, q.openInterest >= config.minOpenInterest)) return fail("LOW_OPEN_INTEREST");
  const spreadPct = q.ask > 0 && q.bid > 0 ? ((q.ask - q.bid) / q.ltp) * 100 : 0;
  if (!add(`Bid-ask spread ${round2(spreadPct)}% ≤ ${config.maxSpreadPct}%`, spreadPct <= config.maxSpreadPct)) return fail("SPREAD_TOO_WIDE");
  const tick = setup.contract.tickSize || 0.05;
  // First executable price for a buy: the ask.
  const entry = round2(q.ask > 0 ? q.ask : q.ltp);
  const stop = setup.stopLoss!;
  const confirmClose = setup.confirmation!.close;
  const entryGapPct = round2(((entry - confirmClose) / confirmClose) * 100);
  if (!add(`Entry gap ${entryGapPct}% ≤ ${config.maxEntryGapPct}% above the confirmation close ₹${confirmClose}`, entryGapPct <= config.maxEntryGapPct)) return fail("ENTRY_GAP_TOO_LARGE");
  if (!add(`Entry ₹${entry} > stop-loss ₹${stop}`, entry > stop)) return fail("ENTRY_NOT_ABOVE_STOP");
  const riskPerUnit = round2(entry - stop);
  const target = round2(Math.ceil((entry + (trade.pointTarget ?? riskPerUnit * riskReward)) / tick - 1e-9) * tick);
  const lot = setup.contract.lotSize;
  if (!add("Lot size known", lot > 0)) return fail("NO_LOT_SIZE");
  // FR-08: quantity from the ₹ risk budget, rounded down to whole lots, capped by max lots and freeze qty.
  const rawQuantity = Math.floor(config.maxRiskPerTrade / riskPerUnit);
  let lots = trade.lots ? (riskPerUnit * lot <= config.maxRiskPerTrade ? trade.lots : 0) : Math.min(Math.floor(rawQuantity / lot), config.maxLots);
  if (setup.contract.freezeQuantity && setup.contract.freezeQuantity > 0) lots = Math.min(lots, Math.floor(setup.contract.freezeQuantity / lot));
  if (!add(`One lot risks ₹${round2(riskPerUnit * lot)} ≤ max risk ₹${config.maxRiskPerTrade}`, lots >= 1)) return fail("RISK_EXCEEDS_LIMIT");
  // Funds: the premium outlay must fit the available funds; size down if needed.
  const affordable = Math.floor(limits.availableFunds / (entry * lot));
  lots = Math.min(lots, affordable);
  if (!add(`Funds ₹${Math.round(limits.availableFunds)} cover the premium`, lots >= 1 && (!trade.lots || lots === trade.lots))) return fail("INSUFFICIENT_FUNDS");
  const quantity = lots * lot;
  return {
    ok: true,
    checks,
    plan: {
      setupId: setup.setupId, entryReference: entry, stopLoss: stop, target, riskPerUnit, riskReward: trade.pointTarget ? round2((target - entry) / riskPerUnit) : riskReward, lots, quantity,
      plannedRisk: round2(riskPerUnit * quantity), entryGapPct,
      maxEntry: round2(Math.floor(confirmClose * (1 + config.maxEntryGapPct / 100) / tick + 1e-9) * tick),
    },
  };
}

// ---- section 7: ranking ------------------------------------------------------------------------
export type RankCandidate = { setup: PdlBfSetup; quote: EntryQuote };
/** Higher is better for every key (spread and recovery time are inverted). */
export function rankScore(candidate: RankCandidate, ranking: PdlBfRanking) {
  const { setup, quote } = candidate;
  switch (ranking) {
    case "VOLUME": return quote.volume;
    case "OPEN_INTEREST": return quote.openInterest;
    case "SPREAD": return quote.ltp > 0 ? -((quote.ask - quote.bid) / quote.ltp) : -Infinity;
    case "RECOVERY_STRENGTH": return (setup.recovery?.closePositionPct ?? 0) + (setup.recovery?.bodyPct ?? 0);
    case "BREAKDOWN_DEPTH": return setup.breakdownDepthPct ?? 0;
    case "RECOVERY_SPEED": return -(setup.recoveryCandles ?? Infinity);
    case "RELATIVE_VOLUME": default: return setup.recovery?.relativeVolume ?? 0;
  }
}
export function rankCandidates(candidates: RankCandidate[], ranking: PdlBfRanking) {
  return [...candidates].map((candidate) => ({ ...candidate, score: rankScore(candidate, ranking) })).sort((a, b) => b.score - a.score || a.setup.contract.symbol.localeCompare(b.setup.contract.symbol));
}

/** ATM ± N strikes of the requested option types (the scanner universe). */
export function selectStrikes<T extends { strike: number; optionType: "CE" | "PE" }>(contracts: T[], spot: number, config: Pick<PdlBfConfig, "strikesAroundAtm" | "optionTypes">): T[] {
  const strikes = [...new Set(contracts.map((item) => item.strike))].sort((a, b) => a - b);
  if (!strikes.length || !(spot > 0)) return [];
  const atmIndex = strikes.reduce((best, strike, index) => (Math.abs(strike - spot) < Math.abs(strikes[best] - spot) ? index : best), 0);
  const keep = new Set(strikes.slice(Math.max(0, atmIndex - config.strikesAroundAtm), atmIndex + config.strikesAroundAtm + 1));
  return contracts.filter((item) => keep.has(item.strike) && config.optionTypes.includes(item.optionType));
}

// ---- strike selection: delta, gamma, theta -----------------------------------------------------
export type StrikeCandidate = { symbol: string; optionType: "CE" | "PE"; strike: number; premium: number; delta: number; gamma?: number; theta: number; iv: number; expiry: string };
export type StrikeScore = { symbol: string; score: number; eligible: boolean; delta: number; gamma: number; thetaPct: number; movePoints: number; note: string };

/** Black-Scholes gamma (per 1 point of the index), for chains that do not send gamma. */
export function bsGamma(spot: number, strike: number, ivPct: number, daysToExpiry: number) {
  const sigma = (ivPct > 0 ? ivPct : 15) / 100;
  const t = Math.max(daysToExpiry, 0.25) / 365;
  if (!(spot > 0) || !(strike > 0)) return 0;
  const d1 = (Math.log(spot / strike) + 0.5 * sigma * sigma * t) / (sigma * Math.sqrt(t));
  return Math.exp(-0.5 * d1 * d1) / Math.sqrt(2 * Math.PI) / (spot * sigma * Math.sqrt(t));
}

/**
 * Scores the strikes that confirmed so the one that can move best is traded (0-100, higher is better):
 *   35% delta fit   |delta| near 0.5 (0 at 0.25 / 0.75): the premium follows the index, with room to accelerate;
 *   25% gamma       the delta grows as the index moves (relative to the best candidate);
 *   25% move        premium POINTS for a 0.5% index move (delta + gamma), relative to the best; the
 *                   scale-out targets are in points;
 *   15% theta       time decay per day as a share of the premium (0 at 25%/day).
 * A strike outside the |delta| band [minDelta, maxDelta] is not eligible (when the chain has deltas).
 */
export function scoreStrikes(candidates: StrikeCandidate[], spot: number, today: string, config: Pick<PdlBfConfig, "minDelta" | "maxDelta">): StrikeScore[] {
  const rows = candidates.map((c) => {
    const days = c.expiry ? Math.max(0, (Date.parse(`${c.expiry}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) : 3;
    const itm = c.optionType === "CE" ? spot - c.strike : c.strike - spot;
    const known = Math.abs(c.delta) > 0.01;
    const delta = known ? Math.abs(c.delta) : Math.min(0.95, Math.max(0.05, 0.5 + itm / Math.max(spot * 0.02, 1)));
    const gamma = c.gamma && c.gamma > 0 ? c.gamma : bsGamma(spot, c.strike, c.iv, days);
    const step = spot * 0.005;
    const movePoints = delta * step + 0.5 * gamma * step * step;
    const thetaPct = c.premium > 0 ? Math.abs(c.theta) / c.premium : 1;
    return { c, delta, gamma, movePoints, thetaPct, eligible: !known || (delta >= config.minDelta && delta <= config.maxDelta) };
  });
  const maxGamma = Math.max(...rows.map((row) => row.gamma), 1e-12);
  const maxMove = Math.max(...rows.map((row) => row.movePoints), 1e-12);
  return rows.map((row) => {
    const deltaFit = Math.max(0, 1 - Math.abs(row.delta - 0.5) / 0.25);
    const thetaScore = 1 - Math.min(1, row.thetaPct / 0.25);
    const score = round2(100 * (0.35 * deltaFit + 0.25 * (row.gamma / maxGamma) + 0.25 * (row.movePoints / maxMove) + 0.15 * thetaScore));
    return {
      symbol: row.c.symbol, score, eligible: row.eligible, delta: round2(row.delta), gamma: Math.round(row.gamma * 1e6) / 1e6, thetaPct: round2(row.thetaPct * 100), movePoints: round2(row.movePoints),
      note: `Δ ${round2(row.delta)} · Γ ${(row.gamma * 1e4).toFixed(2)}e-4 · θ ${round2(row.thetaPct * 100)}%/day · ~${round2(row.movePoints)} pts per 0.5% index move · score ${score}${row.eligible ? "" : ` (outside Δ ${config.minDelta}-${config.maxDelta})`}`,
    };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.score - a.score || a.symbol.localeCompare(b.symbol));
}
