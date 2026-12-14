/**
 * NIFTY Sweep Reversal (SWEEP_REV): the bidirectional failed-breakout / failed-breakdown strategy of
 * "NIFTY Bidirectional PDL 4H VIX Greeks Dynamic Strike Selection Requirements v5.0".
 *
 * Pure, deterministic rules on the UNDERLYING (NIFTY spot 5-minute candles, futures volume), shared by
 * the live runner and tests. Four setup families, each evaluated independently:
 *
 *   CALL-PDL   price trades below the Previous Day Low, a completed 5m candle closes back above it   -> BUY CALL
 *   CALL-4H-L  the same at the previous completed 4-hour candle's low                                -> BUY CALL
 *   PUT-PDH    price trades above the Previous Day High, a completed 5m candle closes back below it  -> BUY PUT
 *   PUT-4H-H   the same at the previous completed 4-hour candle's high                               -> BUY PUT
 *
 * Per reference, replayed over today's COMPLETED 5-minute candles (a restart rebuilds the same state):
 *   IDLE -> SWEEP_WATCH (price crosses the level) -> RECLAIM_PENDING (a completed close back across it,
 *   other gates still pending) -> CONFIRMATION (signal candle passed sweep band, SMA50, VWAP, candle body,
 *   relative volume; waiting for the break of its high / low) -> FEASIBILITY_CHECK (trigger) ->
 *   ENTRY_READY (stop, target, available move >= 1.5 ATR, RR >= 2) -> POSITION_OPEN -> COOLDOWN.
 * Rejections carry the spec's reason codes (section 15). No indicator uses the forming candle.
 *
 * Indicator conventions (one implementation for live and tests): ATR(14) Wilder / RMA on 5m true range;
 * SMA(50) and EMA(9) of 5m closes across sessions; session VWAP on typical price x volume; relative volume
 * = candle volume / mean of the prior 20 candles; ADX(14) Wilder on 15m candles built from the 5m ones.
 * 4-hour candles are anchored at the 09:15 open (09:15-13:15 and a shortened 13:15-15:30).
 */

export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };
export type Direction = "CALL" | "PUT";
export type RefKind = "PDL" | "PDH" | "P4HL" | "P4HH";
export type SetupState =
  | "IDLE" | "SWEEP_WATCH" | "RECLAIM_PENDING" | "CONFIRMATION" | "FEASIBILITY_CHECK" | "ENTRY_READY"
  | "POSITION_OPEN" | "COOLDOWN" | "INVALIDATED" | "EXPIRED" | "REJECTED";
export type ReasonCode =
  | "REJ_NO_PDL" | "REJ_DATA_STALE" | "REJ_SWEEP_DEPTH" | "WAIT_NO_RECLAIM" | "REJ_BELOW_SMA50" | "REJ_ABOVE_SMA50" | "WAIT_BELOW_VWAP" | "WAIT_ABOVE_VWAP"
  | "REJ_WEAK_CANDLE" | "REJ_LOW_VOLUME" | "WAIT_NO_TRIGGER" | "REJ_CHASE" | "REJ_MOVE_TOO_SMALL" | "REJ_RR_LOW" | "REJ_RESISTANCE_NEAR" | "REJ_NO_TARGET"
  | "REJ_RISK_TOO_HIGH" | "REJ_OPTION_ILLIQUID" | "REJ_DAILY_LIMIT" | "REJ_REGIME" | "REJ_INVALIDATED" | "REJ_EXPIRED" | "REJ_OUTSIDE_WINDOW";

export const SETUP_FAMILY: Record<RefKind, string> = { PDL: "CALL-PDL", P4HL: "CALL-4H-L", PDH: "PUT-PDH", P4HH: "PUT-4H-H" };
export const REF_NAMES: Record<RefKind, string> = { PDL: "PDL", PDH: "PDH", P4HL: "4H low", P4HH: "4H high" };
export const DIRECTION_OF: Record<RefKind, Direction> = { PDL: "CALL", P4HL: "CALL", PDH: "PUT", P4HH: "PUT" };

export type SweepConfig = {
  /** Version tag recorded with every decision (Appendix B). */
  version: string;
  underlying: "NIFTY";
  references: RefKind[];
  atrPeriod: number;
  smaPeriod: number;
  emaPeriod: number;
  volumeMaPeriod: number;
  adxPeriod: number;
  minSweepAtr: number;
  maxSweepAtr: number;
  /** A candle that trades through the level and closes back across it is its own reclaim candle. */
  allowSameCandleReclaim: boolean;
  minRelativeVolume: number;
  /** REQUIRED: a reclaim candle under the threshold is rejected (when volume is reliable). OFF: recorded only. */
  volumeFilter: "REQUIRED" | "OFF";
  minCandleBodyRatio: number;
  /** Baseline: price must be on the trade's side of the session VWAP (configurable for research). */
  vwapRequired: boolean;
  /** Index points added beyond the reclaim candle's high / low for the trigger. */
  triggerBufferPoints: number;
  maxChaseAtr: number;
  setupExpiryCandles: number;
  minAvailableMoveAtr: number;
  minRewardRisk: number;
  /** Target sits this many ATR before the obstacle (front-running buffer). */
  targetBufferAtr: number;
  /** Below this much room (ATR) after the buffer the obstacle is "too near" (REJ_RESISTANCE_NEAR). */
  minRoomAtr: number;
  initialSlBufferAtr: number;
  /** Largest allowed initial risk in index points and in ATR. */
  maxRiskPoints: number;
  maxRiskAtr: number;
  breakevenTriggerR: number;
  /** Index points beyond the entry the breakeven stop sits (covers charges and slippage). */
  breakevenBufferPoints: number;
  trailingActivationR: number;
  trailingAtrMultiplier: number;
  /** Close at the underlying target (true) or let the ATR trail run (false). */
  exitAtTarget: boolean;
  confluenceToleranceAtr: number;
  /** 15m ADX at or above this with the DIs against the trade blocks it (0 = record only). */
  adxBlockAbove: number;
  /** Entry window and the strategy's own end-of-day exit (IST minutes). */
  entryStartMinutes: number;
  entryEndMinutes: number;
  exitMinutes: number;
  cooldownMinutes: number;
  maxTradesPerDay: number;
  maxConsecutiveLosses: number;
  /** ₹ risk per trade (premium loss at the stop incl. charges) and ₹ daily loss stop. */
  maxRiskPerTrade: number;
  maxDailyLoss: number;
  maxLots: number;
  /** Expected net premium reward must be at least this multiple of the round-trip charges. */
  minRewardToCost: number;
  /** Minutes the trade is expected to need (theta cost and scenario repricing). */
  expectedHoldMinutes: number;
  /** Previous session must have at least this many 5m candles. */
  minPreviousSessionCandles: number;
  /** Latest completed candle older than this (minutes past its close) = stale feed. */
  maxCandleDelayMinutes: number;
};

export const DEFAULT_SWEEP_CONFIG: SweepConfig = {
  version: "5.0.0",
  underlying: "NIFTY",
  references: ["PDL", "PDH", "P4HL", "P4HH"],
  atrPeriod: 14,
  smaPeriod: 50,
  emaPeriod: 9,
  volumeMaPeriod: 20,
  adxPeriod: 14,
  minSweepAtr: 0.15,
  maxSweepAtr: 0.75,
  allowSameCandleReclaim: true,
  minRelativeVolume: 1.2,
  volumeFilter: "REQUIRED",
  minCandleBodyRatio: 0.5,
  vwapRequired: true,
  triggerBufferPoints: 0.5,
  maxChaseAtr: 0.15,
  setupExpiryCandles: 3,
  minAvailableMoveAtr: 1.5,
  minRewardRisk: 2,
  targetBufferAtr: 0.1,
  minRoomAtr: 0.5,
  initialSlBufferAtr: 0.15,
  maxRiskPoints: 80,
  maxRiskAtr: 3,
  breakevenTriggerR: 1,
  breakevenBufferPoints: 2,
  trailingActivationR: 1.5,
  trailingAtrMultiplier: 2,
  exitAtTarget: true,
  confluenceToleranceAtr: 0.1,
  adxBlockAbove: 0,
  entryStartMinutes: 9 * 60 + 30,
  entryEndMinutes: 14 * 60 + 30,
  exitMinutes: 15 * 60 + 15,
  cooldownMinutes: 15,
  maxTradesPerDay: 3,
  maxConsecutiveLosses: 2,
  maxRiskPerTrade: 2500,
  maxDailyLoss: 5000,
  maxLots: 4,
  minRewardToCost: 3,
  expectedHoldMinutes: 45,
  minPreviousSessionCandles: 60,
  maxCandleDelayMinutes: 3,
};

const REF_KINDS: RefKind[] = ["PDL", "PDH", "P4HL", "P4HH"];
const IST_OFFSET_MS = 330 * 60_000;
const SESSION_OPEN_MIN = 9 * 60 + 15;
const SESSION_CLOSE_MIN = 15 * 60 + 30;
const FOUR_HOUR_SPLIT_MIN = SESSION_OPEN_MIN + 240;
const FIVE_MIN_MS = 5 * 60_000;

export const round2 = (value: number) => Math.round(value * 100) / 100;
export const candleMs = (time: number) => (time > 1e12 ? time : time * 1000);
export const istDateOf = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
export const istMinutesOf = (ms: number) => { const ist = new Date(ms + IST_OFFSET_MS); return ist.getUTCHours() * 60 + ist.getUTCMinutes(); };
export const istTimeLabel = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(11, 16);
export const istAt = (date: string, minutes: number) => Date.parse(`${date}T00:00:00Z`) - IST_OFFSET_MS + minutes * 60_000;
export const minutesToHhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const hhmmToMinutes = (value: unknown, fallback: number) => {
  if (typeof value === "number" && Number.isFinite(value)) return Math.min(24 * 60, Math.max(0, Math.round(value)));
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ""));
  return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
};
const clampNum = (value: unknown, low: number, high: number, fallback: number) => {
  const parsed = Number(value);
  return value === "" || value === null || value === undefined || !Number.isFinite(parsed) ? fallback : Math.min(high, Math.max(low, parsed));
};
const bool = (value: unknown, fallback: boolean) => (value === undefined || value === null || value === "" ? fallback : value === true || value === "true" || value === 1);

/** Every parameter configurable without code changes (section 20); bad values fall back to the defaults. */
export function sweepConfig(input: Partial<Record<keyof SweepConfig, unknown>> = {}): SweepConfig {
  const d = DEFAULT_SWEEP_CONFIG;
  const raw = input ?? {};
  const refs = Array.isArray(raw.references) ? [...new Set(raw.references.map((item) => String(item).toUpperCase()).filter((item): item is RefKind => REF_KINDS.includes(item as RefKind)))] : d.references;
  const int = (key: keyof SweepConfig, low: number, high: number) => Math.round(clampNum(raw[key], low, high, d[key] as number));
  const num = (key: keyof SweepConfig, low: number, high: number) => clampNum(raw[key], low, high, d[key] as number);
  const minSweepAtr = num("minSweepAtr", 0, 5);
  return {
    version: typeof raw.version === "string" && raw.version.trim() ? raw.version.trim().slice(0, 20) : d.version,
    underlying: "NIFTY",
    references: refs.length ? refs : d.references,
    atrPeriod: int("atrPeriod", 2, 100),
    smaPeriod: int("smaPeriod", 2, 200),
    emaPeriod: int("emaPeriod", 2, 100),
    volumeMaPeriod: int("volumeMaPeriod", 2, 100),
    adxPeriod: int("adxPeriod", 2, 100),
    minSweepAtr,
    maxSweepAtr: Math.max(minSweepAtr, num("maxSweepAtr", 0, 10)),
    allowSameCandleReclaim: bool(raw.allowSameCandleReclaim, d.allowSameCandleReclaim),
    minRelativeVolume: num("minRelativeVolume", 0, 10),
    volumeFilter: raw.volumeFilter === "OFF" ? "OFF" : raw.volumeFilter === "REQUIRED" ? "REQUIRED" : d.volumeFilter,
    minCandleBodyRatio: num("minCandleBodyRatio", 0, 1),
    vwapRequired: bool(raw.vwapRequired, d.vwapRequired),
    triggerBufferPoints: num("triggerBufferPoints", 0, 50),
    maxChaseAtr: num("maxChaseAtr", 0, 5),
    setupExpiryCandles: int("setupExpiryCandles", 1, 50),
    minAvailableMoveAtr: num("minAvailableMoveAtr", 0, 20),
    minRewardRisk: num("minRewardRisk", 0.5, 20),
    targetBufferAtr: num("targetBufferAtr", 0, 5),
    minRoomAtr: num("minRoomAtr", 0, 10),
    initialSlBufferAtr: num("initialSlBufferAtr", 0, 5),
    maxRiskPoints: num("maxRiskPoints", 1, 2000),
    maxRiskAtr: num("maxRiskAtr", 0.1, 20),
    breakevenTriggerR: num("breakevenTriggerR", 0.1, 20),
    breakevenBufferPoints: num("breakevenBufferPoints", 0, 50),
    trailingActivationR: num("trailingActivationR", 0.1, 20),
    trailingAtrMultiplier: num("trailingAtrMultiplier", 0.1, 20),
    exitAtTarget: bool(raw.exitAtTarget, d.exitAtTarget),
    confluenceToleranceAtr: num("confluenceToleranceAtr", 0, 5),
    adxBlockAbove: num("adxBlockAbove", 0, 100),
    entryStartMinutes: hhmmToMinutes(raw.entryStartMinutes, d.entryStartMinutes),
    entryEndMinutes: hhmmToMinutes(raw.entryEndMinutes, d.entryEndMinutes),
    exitMinutes: hhmmToMinutes(raw.exitMinutes, d.exitMinutes),
    cooldownMinutes: int("cooldownMinutes", 0, 375),
    maxTradesPerDay: int("maxTradesPerDay", 1, 20),
    maxConsecutiveLosses: int("maxConsecutiveLosses", 1, 20),
    maxRiskPerTrade: num("maxRiskPerTrade", 100, 500_000),
    maxDailyLoss: num("maxDailyLoss", 100, 1_000_000),
    maxLots: int("maxLots", 1, 50),
    minRewardToCost: num("minRewardToCost", 0, 50),
    expectedHoldMinutes: int("expectedHoldMinutes", 5, 375),
    minPreviousSessionCandles: int("minPreviousSessionCandles", 10, 400),
    maxCandleDelayMinutes: int("maxCandleDelayMinutes", 1, 60),
  };
}

// ---- candles -------------------------------------------------------------------------------------
/** Clean, ordered, de-duplicated regular-session candles (times in epoch ms; pre-open / after-hours dropped). */
export function normaliseCandles(candles: Array<Partial<Candle>>): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const candle of candles ?? []) {
    const time = candleMs(Number(candle.time));
    const [open, high, low, close] = [candle.open, candle.high, candle.low, candle.close].map(Number);
    if (![time, open, high, low, close].every(Number.isFinite) || time <= 0 || low <= 0 || high < low) continue;
    const minutes = istMinutesOf(time);
    if (minutes < SESSION_OPEN_MIN || minutes >= SESSION_CLOSE_MIN) continue;
    const volume = Number(candle.volume);
    byTime.set(time, { time, open, high, low, close, volume: Number.isFinite(volume) && volume > 0 ? volume : 0 });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/** Start time of the last 5m candle that has fully closed at `now`. */
export const lastCompletedStart = (now: number, intervalMs = FIVE_MIN_MS) => Math.floor((now + IST_OFFSET_MS) / intervalMs) * intervalMs - IST_OFFSET_MS - intervalMs;

/** Aggregate session-anchored candles (09:15 anchor) of `minutes` length; the last bucket of a session may be short. */
export function aggregate(candles: Candle[], minutes: number): Candle[] {
  const out: Candle[] = [];
  let current: Candle | null = null;
  let key = "";
  for (const candle of candles) {
    const date = istDateOf(candle.time);
    const bucket = Math.floor((istMinutesOf(candle.time) - SESSION_OPEN_MIN) / minutes);
    const next = `${date}:${bucket}`;
    if (next !== key) {
      if (current) out.push(current);
      key = next;
      current = { time: istAt(date, SESSION_OPEN_MIN + bucket * minutes), open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume };
    } else if (current) {
      current.high = Math.max(current.high, candle.high);
      current.low = Math.min(current.low, candle.low);
      current.close = candle.close;
      current.volume += candle.volume;
    }
  }
  if (current) out.push(current);
  return out;
}

// ---- indicators ------------------------------------------------------------------------------------
/** Wilder (RMA) ATR, aligned with the candles (null during warm-up). */
export function atrSeries(candles: Candle[], period: number): Array<number | null> {
  const out: Array<number | null> = [];
  let atr: number | null = null;
  const trs: number[] = [];
  candles.forEach((candle, index) => {
    const prev = candles[index - 1];
    const tr = prev ? Math.max(candle.high - candle.low, Math.abs(candle.high - prev.close), Math.abs(candle.low - prev.close)) : candle.high - candle.low;
    trs.push(tr);
    if (atr === null) {
      if (trs.length === period) atr = trs.reduce((sum, value) => sum + value, 0) / period;
    } else atr = (atr * (period - 1) + tr) / period;
    out.push(atr);
  });
  return out;
}

export function smaSeries(values: number[], period: number): Array<number | null> {
  let sum = 0;
  return values.map((value, index) => {
    sum += value;
    if (index >= period) sum -= values[index - period];
    return index >= period - 1 ? sum / period : null;
  });
}

export function emaSeries(values: number[], period: number): Array<number | null> {
  const k = 2 / (period + 1);
  let ema: number | null = null;
  return values.map((value, index) => {
    if (ema === null) { if (index === period - 1) ema = values.slice(0, period).reduce((sum, item) => sum + item, 0) / period; }
    else ema = value * k + ema * (1 - k);
    return ema;
  });
}

/** Session VWAP (typical price x volume, reset each IST session); null while the session has no volume. */
export function vwapSeries(candles: Candle[]): Array<number | null> {
  let date = "";
  let pv = 0;
  let vol = 0;
  return candles.map((candle) => {
    const day = istDateOf(candle.time);
    if (day !== date) { date = day; pv = 0; vol = 0; }
    pv += ((candle.high + candle.low + candle.close) / 3) * candle.volume;
    vol += candle.volume;
    return vol > 0 ? pv / vol : null;
  });
}

/** Relative volume: this candle / mean of the prior `period` candles (null without reliable volume). */
export function relativeVolumeSeries(candles: Candle[], period: number): Array<number | null> {
  return candles.map((candle, index) => {
    if (index < period || !(candle.volume > 0)) return null;
    const prior = candles.slice(index - period, index).map((item) => item.volume);
    if (prior.some((value) => !(value > 0))) return null;
    const mean = prior.reduce((sum, value) => sum + value, 0) / period;
    return mean > 0 ? candle.volume / mean : null;
  });
}

/** Wilder ADX with +DI / -DI (null during warm-up). */
export function adxSeries(candles: Candle[], period: number): Array<{ adx: number; plusDi: number; minusDi: number } | null> {
  const out: Array<{ adx: number; plusDi: number; minusDi: number } | null> = [];
  let tr = 0, plus = 0, minus = 0, adx: number | null = null;
  const dxs: number[] = [];
  candles.forEach((candle, index) => {
    if (index === 0) { out.push(null); return; }
    const prev = candles[index - 1];
    const up = candle.high - prev.high;
    const down = prev.low - candle.low;
    const pdm = up > down && up > 0 ? up : 0;
    const mdm = down > up && down > 0 ? down : 0;
    const trNow = Math.max(candle.high - candle.low, Math.abs(candle.high - prev.close), Math.abs(candle.low - prev.close));
    if (index <= period) { tr += trNow; plus += pdm; minus += mdm; if (index < period) { out.push(null); return; } }
    else { tr = tr - tr / period + trNow; plus = plus - plus / period + pdm; minus = minus - minus / period + mdm; }
    const plusDi = tr > 0 ? (100 * plus) / tr : 0;
    const minusDi = tr > 0 ? (100 * minus) / tr : 0;
    const dx = plusDi + minusDi > 0 ? (100 * Math.abs(plusDi - minusDi)) / (plusDi + minusDi) : 0;
    if (adx === null) { dxs.push(dx); if (dxs.length === period) adx = dxs.reduce((sum, value) => sum + value, 0) / period; }
    else adx = (adx * (period - 1) + dx) / period;
    out.push(adx === null ? null : { adx: round2(adx), plusDi: round2(plusDi), minusDi: round2(minusDi) });
  });
  return out;
}

export type IndicatorRow = { atr: number | null; sma: number | null; ema: number | null; emaRising: boolean | null; vwap: number | null; relVolume: number | null };
export function indicators(candles: Candle[], config: SweepConfig): IndicatorRow[] {
  const closes = candles.map((candle) => candle.close);
  const atr = atrSeries(candles, config.atrPeriod);
  const sma = smaSeries(closes, config.smaPeriod);
  const ema = emaSeries(closes, config.emaPeriod);
  const vwap = vwapSeries(candles);
  const rv = relativeVolumeSeries(candles, config.volumeMaPeriod);
  return candles.map((_, index) => ({
    atr: atr[index], sma: sma[index], ema: ema[index], emaRising: ema[index] !== null && ema[index - 1] !== null && index > 0 ? ema[index]! > ema[index - 1]! : null, vwap: vwap[index], relVolume: rv[index],
  }));
}

// ---- reference levels ------------------------------------------------------------------------------
export type SessionLevels = { tradingDate: string; previousSessionDate: string; pdh: number; pdl: number; pdc: number; candles: number };
export type LevelsResult = { ok: true; levels: SessionLevels } | { ok: false; reason: string };

/** PDH / PDL / PDC of the most recent completed session before today (holidays skipped by using the data's own dates). */
export function sessionLevels(candles: Candle[], tradingDate: string, config: Pick<SweepConfig, "minPreviousSessionCandles">): LevelsResult {
  const prior = [...new Set(candles.map((candle) => istDateOf(candle.time)))].filter((date) => date < tradingDate).sort();
  const previous = prior.at(-1);
  if (!previous) return { ok: false, reason: "REJ_NO_PDL: no previous session in the data" };
  const session = candles.filter((candle) => istDateOf(candle.time) === previous);
  if (session.length < config.minPreviousSessionCandles) return { ok: false, reason: `REJ_NO_PDL: previous session ${previous} has ${session.length} candles (needs ${config.minPreviousSessionCandles})` };
  return { ok: true, levels: { tradingDate, previousSessionDate: previous, pdh: round2(Math.max(...session.map((c) => c.high))), pdl: round2(Math.min(...session.map((c) => c.low))), pdc: round2(session.at(-1)!.close), candles: session.length } };
}

export type Reference = {
  kind: RefKind; direction: Direction; level: number; source: string;
  /** Source 4H candle start / end (ms) for a 4H reference (FR-23). */
  sourceStart: number | null; sourceEnd: number | null;
  /** The reference is watched for candles starting in [from, until). */
  from: number; until: number;
};

/**
 * Previous completed 4H candle levels in force today: 09:15-13:15 watches the previous session's
 * 13:15-15:30 candle; 13:15-15:30 watches today's 09:15-13:15 candle (complete at 13:15). A 4H candle
 * with missing 5m data (< 80% of its candles) is not trusted: only the 4H setups are disabled (AC-4H-07).
 */
export function fourHourCandles(candles: Candle[], levels: SessionLevels, now: number): { refs: Array<{ high: number; low: number; start: number; end: number; from: number; until: number }>; disabled: string | null } {
  const today = levels.tradingDate;
  const block = (date: string, fromMin: number, toMin: number) => {
    const inside = candles.filter((candle) => istDateOf(candle.time) === date && istMinutesOf(candle.time) >= fromMin && istMinutesOf(candle.time) < toMin);
    const expected = (toMin - fromMin) / 5;
    if (inside.length < Math.ceil(expected * 0.8)) return null;
    return { high: round2(Math.max(...inside.map((c) => c.high))), low: round2(Math.min(...inside.map((c) => c.low))), start: istAt(date, fromMin), end: istAt(date, toMin) };
  };
  const refs: Array<{ high: number; low: number; start: number; end: number; from: number; until: number }> = [];
  let disabled: string | null = null;
  const morning = block(levels.previousSessionDate, FOUR_HOUR_SPLIT_MIN, SESSION_CLOSE_MIN);
  if (morning) refs.push({ ...morning, from: istAt(today, SESSION_OPEN_MIN), until: istAt(today, FOUR_HOUR_SPLIT_MIN) });
  else disabled = `previous session's 13:15-15:30 4H candle incomplete`;
  // Only once the 09:15-13:15 candle has COMPLETED (AC-4H-05: never a forming 4H candle).
  if (now >= istAt(today, FOUR_HOUR_SPLIT_MIN)) {
    const afternoon = block(today, SESSION_OPEN_MIN, FOUR_HOUR_SPLIT_MIN);
    if (afternoon) refs.push({ ...afternoon, from: istAt(today, FOUR_HOUR_SPLIT_MIN), until: istAt(today, SESSION_CLOSE_MIN) });
    else disabled = `today's 09:15-13:15 4H candle incomplete`;
  }
  return { refs, disabled };
}

export function referencesFor(candles: Candle[], levels: SessionLevels, now: number, config: Pick<SweepConfig, "references">): { refs: Reference[]; fourHourDisabled: string | null } {
  const refs: Reference[] = [];
  const all = { from: -Infinity, until: Infinity, sourceStart: null, sourceEnd: null };
  if (config.references.includes("PDL")) refs.push({ kind: "PDL", direction: "CALL", level: levels.pdl, source: `PDL ${levels.previousSessionDate}`, ...all });
  if (config.references.includes("PDH")) refs.push({ kind: "PDH", direction: "PUT", level: levels.pdh, source: `PDH ${levels.previousSessionDate}`, ...all });
  const wants4h = config.references.includes("P4HL") || config.references.includes("P4HH");
  const four = wants4h ? fourHourCandles(candles, levels, now) : { refs: [], disabled: null };
  for (const block of four.refs) {
    const label = `4H ${istDateOf(block.start)} ${istTimeLabel(block.start)}-${istTimeLabel(block.end)}`;
    const meta = { source: label, sourceStart: block.start, sourceEnd: block.end, from: block.from, until: block.until };
    if (config.references.includes("P4HL")) refs.push({ kind: "P4HL", direction: "CALL", level: block.low, ...meta });
    if (config.references.includes("P4HH")) refs.push({ kind: "P4HH", direction: "PUT", level: block.high, ...meta });
  }
  return { refs, fourHourDisabled: wants4h ? four.disabled : null };
}

// ---- obstacles (targets) -------------------------------------------------------------------------
export type Obstacle = { price: number; label: string };
/**
 * Upside obstacles (CALL) or downside supports (PUT) KNOWN at `at` (no future candles): previous session
 * high / low / close, the previous 4H candles' highs / lows, today's opening range (09:15-09:30, once complete),
 * and confirmed swing pivots (2 candles each side, all completed before `at`) from the previous session and today.
 */
export function obstaclesAt(candles: Candle[], levels: SessionLevels, refs: Reference[], at: number): Obstacle[] {
  const out: Obstacle[] = [
    { price: levels.pdh, label: "PDH" }, { price: levels.pdl, label: "PDL" }, { price: levels.pdc, label: "PDC" },
  ];
  for (const ref of refs) if (ref.kind === "P4HH" || ref.kind === "P4HL") out.push({ price: ref.level, label: ref.source });
  const today = levels.tradingDate;
  const orEnd = istAt(today, SESSION_OPEN_MIN + 15);
  const known = candles.filter((candle) => candle.time + FIVE_MIN_MS <= at && istDateOf(candle.time) >= levels.previousSessionDate);
  if (at >= orEnd) {
    const opening = known.filter((candle) => istDateOf(candle.time) === today && candle.time < orEnd);
    if (opening.length) { out.push({ price: round2(Math.max(...opening.map((c) => c.high))), label: "OR high" }, { price: round2(Math.min(...opening.map((c) => c.low))), label: "OR low" }); }
  }
  for (let index = 2; index < known.length - 2; index += 1) {
    const c = known[index];
    const window = known.slice(index - 2, index + 3);
    if (window.some((item) => istDateOf(item.time) !== istDateOf(c.time))) continue;
    if (window.every((item) => item === c || item.high < c.high)) out.push({ price: round2(c.high), label: `swing high ${istDateOf(c.time) === today ? "" : `${istDateOf(c.time)} `}${istTimeLabel(c.time)}` });
    if (window.every((item) => item === c || item.low > c.low)) out.push({ price: round2(c.low), label: `swing low ${istDateOf(c.time) === today ? "" : `${istDateOf(c.time)} `}${istTimeLabel(c.time)}` });
  }
  return out;
}

// ---- feasibility (section 8) -----------------------------------------------------------------------
export type Feasibility = {
  ok: boolean; code: ReasonCode | null; reason: string;
  entry: number; stop: number; risk: number; obstacle: Obstacle | null; target: number | null; availableMove: number | null; availableMoveAtr: number | null; rewardRisk: number | null; atr: number;
};
export function feasibility(input: { direction: Direction; entry: number; sweepExtreme: number; atr: number; obstacles: Obstacle[]; config: SweepConfig }): Feasibility {
  const { direction, entry, sweepExtreme, atr, config } = input;
  const call = direction === "CALL";
  const stop = round2(call ? sweepExtreme - config.initialSlBufferAtr * atr : sweepExtreme + config.initialSlBufferAtr * atr);
  const risk = round2(call ? entry - stop : stop - entry);
  const base = { entry: round2(entry), stop, risk, atr: round2(atr), obstacle: null, target: null, availableMove: null, availableMoveAtr: null, rewardRisk: null };
  if (!(risk > 0) || risk > config.maxRiskPoints || risk > config.maxRiskAtr * atr) return { ...base, ok: false, code: "REJ_RISK_TOO_HIGH", reason: `Initial risk ${risk} pts (max ${config.maxRiskPoints} pts / ${config.maxRiskAtr} ATR = ${round2(config.maxRiskAtr * atr)})` };
  const ahead = input.obstacles.filter((item) => (call ? item.price > entry : item.price < entry)).sort((a, b) => (call ? a.price - b.price : b.price - a.price));
  const obstacle = ahead[0] ?? null;
  if (!obstacle) return { ...base, ok: false, code: "REJ_NO_TARGET", reason: `No valid ${call ? "resistance above" : "support below"} the entry known now: not feasible (no unlimited-room assumption)` };
  const target = round2(call ? obstacle.price - config.targetBufferAtr * atr : obstacle.price + config.targetBufferAtr * atr);
  const move = round2(call ? target - entry : entry - target);
  const moveAtr = round2(move / atr);
  const rr = round2(move / risk);
  const full = { ...base, obstacle, target, availableMove: move, availableMoveAtr: moveAtr, rewardRisk: rr };
  if (move <= config.minRoomAtr * atr) return { ...full, ok: false, code: "REJ_RESISTANCE_NEAR", reason: `${obstacle.label} ${obstacle.price} leaves ${move} pts after the ${config.targetBufferAtr} ATR buffer (needs > ${round2(config.minRoomAtr * atr)})` };
  if (move < config.minAvailableMoveAtr * atr) return { ...full, ok: false, code: "REJ_MOVE_TOO_SMALL", reason: `Available move ${move} pts = ${moveAtr} ATR (needs ${config.minAvailableMoveAtr} ATR)` };
  if (rr < config.minRewardRisk) return { ...full, ok: false, code: "REJ_RR_LOW", reason: `Reward/risk ${move}/${risk} = ${rr}R (needs ${config.minRewardRisk}R)` };
  return { ...full, ok: true, code: null, reason: `Feasible: ${move} pts to ${obstacle.label} (${moveAtr} ATR), risk ${risk} pts, ${rr}R` };
}

// ---- setup state machine ---------------------------------------------------------------------------
export type SetupEvent = { at: number; state: SetupState; code?: ReasonCode; text: string };
export type SignalCandleInfo = { time: number; open: number; high: number; low: number; close: number; volume: number; atr: number; sma: number; vwap: number | null; relVolume: number | null; bodyRatio: number; ema: number | null; emaRising: boolean | null };
export type Setup = {
  setupId: string; family: string; kind: RefKind; direction: Direction; reference: Reference; tradingDate: string;
  state: SetupState; code: ReasonCode | null; reason: string;
  sweepStart: number | null; sweepExtreme: number | null; sweepDepth: number | null; sweepRatio: number | null;
  signal: SignalCandleInfo | null; trigger: number | null; triggeredAt: number | null; candlesWaited: number;
  events: SetupEvent[];
};

export type EvaluateInput = {
  candles: Candle[]; now: number; config: SweepConfig;
  /** Live underlying price (for the trigger on the forming candle and the chase check), or null. */
  ltp: { price: number; at: number } | null;
  /** Setup ids already traded today, and the exit time when closed (cooldown / one trade per sweep event). */
  traded: Record<string, { exitAt: number | null }>;
};
export type IndicatorSnapshot = { time: number | null; close: number | null; atr: number | null; sma: number | null; ema: number | null; vwap: number | null; relVolume: number | null; adx15: { adx: number; plusDi: number; minusDi: number } | null; regime: string };
export type Candidate = {
  /** Merged setup id (several references swept by the same event = one candidate, FR-22). */
  candidateId: string; setupIds: string[]; tags: RefKind[]; families: string[]; confluence: boolean; direction: Direction;
  setup: Setup; feasibility: Feasibility; regimeNote: string;
};
export type Evaluation = {
  ok: boolean; reason: string | null; tradingDate: string; levels: SessionLevels | null; references: Reference[]; fourHourDisabled: string | null;
  snapshot: IndicatorSnapshot; setups: Setup[]; candidates: Candidate[]; dataIssue: string | null;
};

const blank = (ref: Reference, tradingDate: string, cycle: number): Setup => ({
  setupId: `SWR:${tradingDate}:${SETUP_FAMILY[ref.kind]}:${ref.sourceStart ? istTimeLabel(ref.sourceStart).replace(":", "") : "D"}:${cycle}`,
  family: SETUP_FAMILY[ref.kind], kind: ref.kind, direction: ref.direction, reference: ref, tradingDate, state: "IDLE", code: null, reason: "",
  sweepStart: null, sweepExtreme: null, sweepDepth: null, sweepRatio: null, signal: null, trigger: null, triggeredAt: null, candlesWaited: 0, events: [],
});
const mark = (setup: Setup, at: number, state: SetupState, text: string, code?: ReasonCode) => {
  setup.state = state; setup.reason = text; setup.code = code ?? null;
  const last = setup.events.at(-1);
  if (!last || last.text !== text || last.state !== state) setup.events.push({ at, state, ...(code ? { code } : {}), text });
};

/** Feed-integrity check (FR-02 / ENT-06): the latest completed candle must be present and in order. */
export function feedIssue(candles: Candle[], now: number, config: SweepConfig): string | null {
  const minutes = istMinutesOf(now);
  if (minutes < SESSION_OPEN_MIN + 5 + config.maxCandleDelayMinutes || minutes >= SESSION_CLOSE_MIN) return null;
  const expected = lastCompletedStart(now);
  const today = candles.filter((candle) => istDateOf(candle.time) === istDateOf(now) && candle.time <= expected);
  const latest = today.at(-1);
  if (!latest) return "REJ_DATA_STALE: no completed 5m candle for today";
  // Time since the latest candle closed: up to one candle plus the provider's delay is normal.
  const lag = now - (latest.time + FIVE_MIN_MS);
  if (lag > FIVE_MIN_MS + config.maxCandleDelayMinutes * 60_000) return `REJ_DATA_STALE: latest completed 5m candle is ${istTimeLabel(latest.time)} (expected ${istTimeLabel(expected)})`;
  for (let index = 1; index < today.length; index += 1) {
    if (today[index].time - today[index - 1].time > 3 * FIVE_MIN_MS) return `REJ_DATA_STALE: missing candles between ${istTimeLabel(today[index - 1].time)} and ${istTimeLabel(today[index].time)}`;
  }
  return null;
}

/**
 * Replays today's completed 5m candles for every reference and returns each reference's setups plus the
 * candidates that are ENTRY_READY right now (trigger broken on the latest completed candle or by the live
 * price, every gate passed, feasibility passed). Deterministic for the same candles, time and config.
 */
export function evaluate(input: EvaluateInput): Evaluation {
  const { now, config } = input;
  const all = normaliseCandles(input.candles);
  const tradingDate = istDateOf(now);
  const cutoff = lastCompletedStart(now);
  const completed = all.filter((candle) => candle.time <= cutoff);
  const rows = indicators(completed, config);
  const fifteen = aggregate(completed, 15);
  const adx = adxSeries(fifteen, config.adxPeriod);
  const lastIndex = completed.length - 1;
  const lastRow = rows[lastIndex];
  const adxNow = adx.filter(Boolean).at(-1) ?? null;
  const regime = adxNow ? `${adxNow.adx >= 25 ? "trending" : "ranging"} (15m ADX ${adxNow.adx}, +DI ${adxNow.plusDi} / -DI ${adxNow.minusDi})` : "unknown (15m ADX warming up)";
  const snapshot: IndicatorSnapshot = {
    time: completed[lastIndex]?.time ?? null, close: completed[lastIndex]?.close ?? null, atr: lastRow?.atr === null || !lastRow ? null : round2(lastRow.atr!),
    sma: lastRow?.sma == null ? null : round2(lastRow.sma), ema: lastRow?.ema == null ? null : round2(lastRow.ema), vwap: lastRow?.vwap == null ? null : round2(lastRow.vwap), relVolume: lastRow?.relVolume == null ? null : round2(lastRow.relVolume), adx15: adxNow, regime,
  };
  const levelsResult = sessionLevels(completed, tradingDate, config);
  const base: Evaluation = { ok: false, reason: null, tradingDate, levels: null, references: [], fourHourDisabled: null, snapshot, setups: [], candidates: [], dataIssue: feedIssue(all, now, config) };
  if (!levelsResult.ok) return { ...base, reason: (levelsResult as { reason: string }).reason };
  const levels = levelsResult.levels;
  const { refs, fourHourDisabled } = referencesFor(completed, levels, now, config);
  const todayIdx = completed.map((candle, index) => ({ candle, index })).filter(({ candle }) => istDateOf(candle.time) === tradingDate);
  const setups: Setup[] = [];
  const ready: Array<{ setup: Setup; feasibility: Feasibility; at: number }> = [];

  for (const ref of refs) {
    const call = ref.direction === "CALL";
    const name = REF_NAMES[ref.kind];
    const crossed = (candle: Candle) => (call ? candle.low < ref.level : candle.high > ref.level);
    const reclaimed = (candle: Candle) => (call ? candle.close > ref.level : candle.close < ref.level);
    let cycle = 1;
    let setup = blank(ref, tradingDate, cycle);
    // A new sweep event needs price back on the near side first (after a reject / expiry / trade).
    let armed = true;
    const list: Setup[] = [setup];
    const restart = (at: number) => { cycle += 1; setup = blank(ref, tradingDate, cycle); setup.events.push({ at, state: "IDLE", text: `New ${name} sweep watch` }); list.push(setup); };
    for (const { candle, index } of todayIdx) {
      if (candle.time < ref.from || candle.time >= ref.until) continue;
      const row = rows[index];
      const atr = row.atr;
      const traded = input.traded[setup.setupId];
      if (setup.state === "POSITION_OPEN" || setup.state === "COOLDOWN") {
        if (traded?.exitAt && candle.time >= traded.exitAt + config.cooldownMinutes * 60_000) { armed = reclaimed(candle); restart(candle.time); }
        continue;
      }
      if (setup.state === "IDLE") {
        if (!armed) { if (reclaimed(candle)) armed = true; else continue; }
        if (!crossed(candle)) continue;
        setup.sweepStart = candle.time;
        setup.sweepExtreme = call ? candle.low : candle.high;
        setup.setupId = `SWR:${tradingDate}:${SETUP_FAMILY[ref.kind]}:${istTimeLabel(candle.time).replace(":", "")}`;
        mark(setup, candle.time, "SWEEP_WATCH", `Price traded ${call ? "below" : "above"} ${name} ${ref.level} at ${istTimeLabel(candle.time)} (${call ? "low" : "high"} ${round2(setup.sweepExtreme)}); no entry on the breach`);
        // The breach candle itself goes through the depth check; a same-candle reclaim counts only when allowed.
        if (!config.allowSameCandleReclaim && reclaimed(candle)) { mark(setup, candle.time, "SWEEP_WATCH", `Same-candle reclaim of ${name} ignored; waiting for the next completed close`, "WAIT_NO_RECLAIM"); continue; }
      } else if (setup.state === "SWEEP_WATCH" || setup.state === "RECLAIM_PENDING") {
        setup.sweepExtreme = call ? Math.min(setup.sweepExtreme!, candle.low) : Math.max(setup.sweepExtreme!, candle.high);
      }
      if (setup.state === "SWEEP_WATCH" || setup.state === "RECLAIM_PENDING") {
        if (atr === null) { mark(setup, candle.time, setup.state, "Indicators warming up (ATR)", "REJ_DATA_STALE"); continue; }
        const depth = call ? ref.level - setup.sweepExtreme! : setup.sweepExtreme! - ref.level;
        setup.sweepDepth = round2(depth);
        setup.sweepRatio = round2(depth / atr);
        if (setup.sweepRatio > config.maxSweepAtr) {
          mark(setup, candle.time, "INVALIDATED", `Sweep ${setup.sweepDepth} pts = ${setup.sweepRatio} ATR beyond ${name}: deeper than ${config.maxSweepAtr} ATR (breakdown accepted, not a sweep)`, "REJ_SWEEP_DEPTH");
          armed = false; restart(candle.time); continue;
        }
        if (!reclaimed(candle)) { mark(setup, candle.time, "SWEEP_WATCH", `Waiting for a completed close back ${call ? "above" : "below"} ${name} ${ref.level} (sweep ${setup.sweepRatio} ATR)`, "WAIT_NO_RECLAIM"); continue; }
        // Signal-candle gates (ENT-01 .. ENT-04, 7.3), on this completed candle only.
        const body = Math.abs(candle.close - candle.open);
        const range = candle.high - candle.low;
        const bodyRatio = range > 0 ? body / range : 0;
        const fail = (code: ReasonCode, text: string) => mark(setup, candle.time, "RECLAIM_PENDING", text, code);
        if (setup.sweepRatio < config.minSweepAtr) { fail("REJ_SWEEP_DEPTH", `Reclaim at ${istTimeLabel(candle.time)} but sweep only ${setup.sweepRatio} ATR (needs ${config.minSweepAtr}-${config.maxSweepAtr})`); continue; }
        if (row.sma === null) { fail("REJ_DATA_STALE", "SMA50 warming up (needs 50 completed 5m closes)"); continue; }
        if (call ? !(candle.close > row.sma) : !(candle.close < row.sma)) { fail(call ? "REJ_BELOW_SMA50" : "REJ_ABOVE_SMA50", `Reclaim close ${candle.close} is ${call ? "not above" : "not below"} SMA50 ${round2(row.sma)} (mandatory)`); continue; }
        if (config.vwapRequired) {
          if (row.vwap === null) { fail("REJ_DATA_STALE", "Session VWAP unavailable (no reliable volume): VWAP gate cannot pass"); continue; }
          if (call ? !(candle.close > row.vwap) : !(candle.close < row.vwap)) { fail(call ? "WAIT_BELOW_VWAP" : "WAIT_ABOVE_VWAP", `Close ${candle.close} is ${call ? "below" : "above"} session VWAP ${round2(row.vwap)}`); continue; }
        }
        if ((call ? !(candle.close > candle.open) : !(candle.close < candle.open)) || bodyRatio < config.minCandleBodyRatio) { fail("REJ_WEAK_CANDLE", `Reclaim candle ${call ? "not bullish" : "not bearish"} enough: body/range ${round2(bodyRatio * 100)}% (needs ${round2(config.minCandleBodyRatio * 100)}%, ${call ? "close > open" : "close < open"})`); continue; }
        if (config.volumeFilter === "REQUIRED" && row.relVolume !== null && row.relVolume < config.minRelativeVolume) { fail("REJ_LOW_VOLUME", `Relative volume ${round2(row.relVolume)}x (needs ${config.minRelativeVolume}x)`); continue; }
        setup.signal = { time: candle.time, open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume, atr: round2(atr), sma: round2(row.sma), vwap: row.vwap === null ? null : round2(row.vwap), relVolume: row.relVolume === null ? null : round2(row.relVolume), bodyRatio: round2(bodyRatio), ema: row.ema === null ? null : round2(row.ema), emaRising: row.emaRising };
        setup.trigger = round2(call ? candle.high + config.triggerBufferPoints : candle.low - config.triggerBufferPoints);
        setup.candlesWaited = 0;
        mark(setup, candle.time, "CONFIRMATION", `Reclaim confirmed at ${istTimeLabel(candle.time)}: close ${candle.close} ${call ? ">" : "<"} ${name} ${ref.level}, ${call ? ">" : "<"} SMA50 ${round2(row.sma)}${row.vwap !== null ? `, VWAP ${round2(row.vwap)}` : ""}; body ${round2(bodyRatio * 100)}%${row.relVolume !== null ? `, RVOL ${round2(row.relVolume)}x` : ", volume n/a"}; sweep ${setup.sweepRatio} ATR. Entry on a break ${call ? "above" : "below"} ${setup.trigger}`);
        continue;
      }
      if (setup.state === "CONFIRMATION") {
        // Re-check before entry (7.4, AC-P06): back across the level / SMA50, or beyond the sweep extreme.
        const failedLevel = call ? candle.close < ref.level : candle.close > ref.level;
        const failedSma = row.sma !== null && (call ? candle.close < row.sma : candle.close > row.sma);
        const beyondSweep = call ? candle.low < setup.sweepExtreme! : candle.high > setup.sweepExtreme!;
        const broke = call ? candle.high >= setup.trigger! : candle.low <= setup.trigger!;
        if (broke && traded) {
          setup.triggeredAt = candle.time;
          mark(setup, candle.time, traded.exitAt ? "COOLDOWN" : "POSITION_OPEN", traded.exitAt ? `Traded; closed at ${istTimeLabel(traded.exitAt)}` : "Traded; position open");
          continue;
        }
        if (broke) {
          setup.triggeredAt = candle.time;
          const entry = call ? Math.max(setup.trigger!, candle.open) : Math.min(setup.trigger!, candle.open);
          if (candle.time === completed[lastIndex].time) {
            ready.push({ setup, feasibility: feasibility({ direction: ref.direction, entry, sweepExtreme: setup.sweepExtreme!, atr: rows[index].atr ?? setup.signal!.atr, obstacles: obstaclesAt(completed, levels, refs, setup.signal!.time + FIVE_MIN_MS), config }), at: candle.time });
            mark(setup, candle.time, "FEASIBILITY_CHECK", `Trigger ${setup.trigger} broken by the ${istTimeLabel(candle.time)} candle`);
          } else {
            mark(setup, candle.time, "EXPIRED", `Trigger ${setup.trigger} broke at ${istTimeLabel(candle.time)} but no entry was taken in time (no late entry)`, "REJ_EXPIRED");
            armed = false; restart(candle.time);
          }
          continue;
        }
        if (failedLevel || failedSma || beyondSweep) {
          mark(setup, candle.time, "INVALIDATED", failedLevel ? `Closed back ${call ? "below" : "above"} ${name} before entry` : failedSma ? `Closed back ${call ? "below" : "above"} SMA50 before entry` : `Price went beyond the sweep ${call ? "low" : "high"} ${round2(setup.sweepExtreme!)} before entry`, "REJ_INVALIDATED");
          armed = false; restart(candle.time); continue;
        }
        setup.candlesWaited += 1;
        if (setup.candlesWaited >= config.setupExpiryCandles) { mark(setup, candle.time, "EXPIRED", `No break of ${setup.trigger} within ${config.setupExpiryCandles} candles`, "REJ_EXPIRED"); armed = false; restart(candle.time); continue; }
        mark(setup, candle.time, "CONFIRMATION", `Waiting for a break ${call ? "above" : "below"} ${setup.trigger} (${setup.candlesWaited}/${config.setupExpiryCandles} candles)`, "WAIT_NO_TRIGGER");
        continue;
      }
      if (setup.state === "FEASIBILITY_CHECK" || setup.state === "ENTRY_READY") {
        // A trigger from an earlier candle that was not traded: the setup is spent (no late entry).
        if (traded) mark(setup, candle.time, traded.exitAt ? "COOLDOWN" : "POSITION_OPEN", "Traded");
        else { mark(setup, candle.time, "EXPIRED", "Trigger candle passed without an entry", "REJ_EXPIRED"); armed = false; restart(candle.time); }
      }
    }
    // A traded setup shows its position state.
    for (const item of list) {
      const traded = input.traded[item.setupId];
      if (traded && item.state !== "IDLE") mark(item, traded.exitAt ?? now, traded.exitAt ? "COOLDOWN" : "POSITION_OPEN", traded.exitAt ? `Traded; closed at ${istTimeLabel(traded.exitAt)}, cooldown ${config.cooldownMinutes} min` : "Traded; position open");
    }
    // Live trigger on the forming candle (7.4: a real-time price event), for a setup still in CONFIRMATION.
    if (setup.state === "CONFIRMATION" && input.ltp && input.ltp.price > 0 && now - input.ltp.at < 60_000) {
      const price = input.ltp.price;
      if (call ? price >= setup.trigger! : price <= setup.trigger!) {
        const atr = lastRow?.atr ?? setup.signal!.atr;
        ready.push({ setup, feasibility: feasibility({ direction: ref.direction, entry: price, sweepExtreme: setup.sweepExtreme!, atr, obstacles: obstaclesAt(completed, levels, refs, setup.signal!.time + FIVE_MIN_MS), config }), at: now });
        mark(setup, now, "FEASIBILITY_CHECK", `Live price ${price} broke the trigger ${setup.trigger}`);
      }
    }
    setups.push(...list);
  }

  // Feasibility + chase on every triggered setup, then merge confluent ones (FR-22 / AC-4H-06).
  const candidates: Candidate[] = [];
  const atrNow = lastRow?.atr ?? null;
  for (const item of ready) {
    const { setup } = item;
    const call = setup.direction === "CALL";
    const entry = input.ltp && now - input.ltp.at < 60_000 && input.ltp.price > 0 ? input.ltp.price : item.feasibility.entry;
    const atr = atrNow ?? item.feasibility.atr;
    const chase = round2(call ? entry - setup.trigger! : setup.trigger! - entry);
    // Re-check at execution: still across the level and SMA50 (7.2).
    const lastClose = completed[lastIndex].close;
    const sma = lastRow?.sma ?? null;
    const across = call ? entry > setup.reference.level && (sma === null || entry > sma) : entry < setup.reference.level && (sma === null || entry < sma);
    let feas = feasibility({ direction: setup.direction, entry, sweepExtreme: setup.sweepExtreme!, atr, obstacles: obstaclesAt(completed, levels, refs, setup.signal!.time + FIVE_MIN_MS), config });
    if (chase > config.maxChaseAtr * atr) feas = { ...feas, ok: false, code: "REJ_CHASE", reason: `Entry ${round2(entry)} is ${chase} pts past the trigger ${setup.trigger} (max ${config.maxChaseAtr} ATR = ${round2(config.maxChaseAtr * atr)}): cancelled, no chase` };
    else if (!across) feas = { ...feas, ok: false, code: call ? "REJ_BELOW_SMA50" : "REJ_ABOVE_SMA50", reason: `At execution the price ${round2(entry)} is back across the ${REF_NAMES[setup.kind]} / SMA50 (last close ${lastClose})` };
    else if (config.vwapRequired && lastRow?.vwap != null && (call ? entry <= lastRow.vwap : entry >= lastRow.vwap)) feas = { ...feas, ok: false, code: call ? "WAIT_BELOW_VWAP" : "WAIT_ABOVE_VWAP", reason: `At the planned entry ${round2(entry)} the price is ${call ? "below" : "above"} VWAP ${round2(lastRow.vwap)}` };
    let regimeNote = regime;
    if (feas.ok && config.adxBlockAbove > 0 && adxNow && adxNow.adx >= config.adxBlockAbove && (call ? adxNow.minusDi > adxNow.plusDi : adxNow.plusDi > adxNow.minusDi)) {
      feas = { ...feas, ok: false, code: "REJ_REGIME", reason: `15m ADX ${adxNow.adx} >= ${config.adxBlockAbove} with the trend against a ${call ? "long" : "short"} reversal` };
      regimeNote = `${regime}: blocks`;
    }
    if (feas.ok) mark(setup, item.at, "ENTRY_READY", feas.reason);
    else mark(setup, item.at, "REJECTED", `${feas.code}: ${feas.reason}`, feas.code ?? undefined);
    const tolerance = config.confluenceToleranceAtr * atr;
    const twin = candidates.find((candidate) => candidate.direction === setup.direction && candidate.setup.signal?.time === setup.signal?.time);
    if (twin) {
      twin.setupIds.push(setup.setupId); twin.tags.push(setup.kind); twin.families.push(setup.family);
      twin.confluence = twin.confluence || Math.abs(twin.setup.reference.level - setup.reference.level) <= tolerance;
      // Keep the better (feasible) one as the trade's plan.
      if (!twin.feasibility.ok && feas.ok) { twin.setup = setup; twin.feasibility = feas; }
      twin.candidateId = `${twin.setupIds.slice().sort().join("+")}`;
      continue;
    }
    candidates.push({ candidateId: setup.setupId, setupIds: [setup.setupId], tags: [setup.kind], families: [setup.family], confluence: false, direction: setup.direction, setup, feasibility: feas, regimeNote });
  }
  return { ok: true, reason: null, tradingDate, levels, references: refs, fourHourDisabled, snapshot, setups, candidates, dataIssue: base.dataIssue };
}

// ---- position management on the underlying (section 9) ---------------------------------------------
export type ManagedStop = { stop: number; stage: "INITIAL" | "BREAKEVEN" | "TRAILING"; bestClose: number; note: string };
/**
 * The underlying stop from completed candles since entry: structural stop until +1R; at +1R (completed close)
 * a cost-covered breakeven; from +1.5R the ATR trail (best close -/+ k x ATR). It only ever tightens
 * (AC-10 / AC-11 / AC-12 / AC-P07).
 */
export function manageUnderlyingStop(input: { direction: Direction; entry: number; initialStop: number; currentStop: number; candlesSinceEntry: Candle[]; atr: number | null; config: SweepConfig }): ManagedStop {
  const { direction, entry, initialStop, config } = input;
  const call = direction === "CALL";
  const risk = Math.abs(entry - initialStop);
  const closes = input.candlesSinceEntry.map((candle) => candle.close);
  const bestClose = closes.length ? (call ? Math.max(...closes) : Math.min(...closes)) : entry;
  const progress = risk > 0 ? (call ? bestClose - entry : entry - bestClose) / risk : 0;
  const tighter = (a: number, b: number) => (call ? Math.max(a, b) : Math.min(a, b));
  let stop = input.currentStop;
  let stage: ManagedStop["stage"] = "INITIAL";
  const notes: string[] = [];
  if (progress >= config.breakevenTriggerR) {
    stop = tighter(stop, round2(call ? entry + config.breakevenBufferPoints : entry - config.breakevenBufferPoints));
    stage = "BREAKEVEN";
    notes.push(`+${round2(progress)}R on a completed close: stop to breakeven + costs`);
  }
  if (progress >= config.trailingActivationR && input.atr !== null && input.atr > 0) {
    const trail = round2(call ? bestClose - config.trailingAtrMultiplier * input.atr : bestClose + config.trailingAtrMultiplier * input.atr);
    stop = tighter(stop, trail);
    stage = "TRAILING";
    notes.push(`ATR trail ${trail} (best close ${round2(bestClose)} ${call ? "-" : "+"} ${config.trailingAtrMultiplier} x ATR ${round2(input.atr)})`);
  }
  return { stop: round2(stop), stage, bestClose: round2(bestClose), note: notes.join("; ") || `Structural stop ${round2(stop)} (${round2(progress)}R so far)` };
}
