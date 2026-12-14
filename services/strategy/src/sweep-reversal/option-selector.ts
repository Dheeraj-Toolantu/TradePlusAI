/**
 * SWEEP_REV option selector (v5.0 addenda "Automated Options Strike Selection" and "India VIX and Dynamic
 * Greeks-Based Strike Selection"). Runs only after an underlying CALL / PUT signal passed every gate.
 *
 *   1. India VIX regime (LOW < 12 <= MODERATE < 18 <= HIGH < 25 <= VERY_HIGH), from a fresh reading.
 *   2. Regime- and expiry-aware |delta| band (delta is a rough ITM-probability PROXY, never a win probability).
 *   3. Greeks from the chain (delta, gamma, theta per day, IV); missing ones, and vega (per 1 vol point),
 *      from Black-Scholes on the contract's own IV. Every candidate records each Greek's source.
 *   4. Scenario repricing (full Black-Scholes, anchored to the market mid): the underlying at the setup's
 *      target / stop after the expected holding time, with an IV-contraction and a slower-move stress.
 *      Buy at the ask, exit at the bid, NSE charges included.
 *   5. Stage A hard filters (type, freshness, non-crossed quote, spread, volume, OI, delta band, Greeks,
 *      abnormal IV, theta cost, expected net value, stress value, rupee risk). A failed hard filter is never
 *      rescued by a score.
 *   6. Stage B ranking (net value 30, delta 20, spread 15, theta 10, gamma 10, vega stress 10, liquidity 5).
 *   7. The LOWEST-PREMIUM contract among those passing everything with a score >= minScore (default
 *      objective), or the highest score. Nothing passes = NO TRADE; never an OTM / illiquid fallback.
 */
import { optionCharges } from "../pdl-bf/pdl-bf-engine";
import type { Direction } from "./sweep-reversal-engine";

export type VixRegime = "LOW" | "MODERATE" | "HIGH" | "VERY_HIGH";
export type OptionRow = {
  symbol: string; optionType: "CE" | "PE"; strike: number; expiry: string; premium: number; bid: number; ask: number;
  volume: number; openInterest: number; iv: number; delta: number; gamma?: number; theta: number; vega?: number; lotSize: number; tickSize: number;
};
export type VixReading = { value: number; change: number | null; at: number };
export type SelectorConfig = {
  strikesEachSide: number;
  deltaBands: Record<VixRegime, [number, number]>;
  deltaTarget: number;
  /** Upper bounds of LOW, MODERATE and HIGH. */
  vixBands: [number, number, number];
  requireVix: boolean;
  maxVixAgeSeconds: number;
  veryHighVixPolicy: "REDUCE" | "SKIP";
  /** Share of the ₹ risk budget used in each regime (risk is cut as IV rises). */
  riskFactor: Record<VixRegime, number>;
  /** Spread ceiling, % of mid; tightened by 20% in HIGH / VERY_HIGH. */
  maxSpreadPct: number;
  maxQuoteAgeSeconds: number;
  minVolume: number;
  minOpenInterest: number;
  /** Theta over the holding time as % of the expected gross gain. */
  maxThetaCostPct: number;
  /** IV contraction (vol points) of the stress scenario, by regime. */
  ivCrushPoints: Record<VixRegime, number>;
  /** Option IV above this is abnormal (excluded). */
  maxIv: number;
  minNetRewardRisk: number;
  minStressNetRewardRisk: number;
  minScore: number;
  objective: "LOWEST_PREMIUM" | "HIGHEST_SCORE";
  /** On expiry day: the delta band's floor moves up and the theta limit is scaled down. */
  expiryDayDeltaShift: number;
  expiryDayThetaFactor: number;
  /** Paper / backtest slippage per side, % of price. */
  slippagePct: number;
};

export const DEFAULT_SELECTOR_CONFIG: SelectorConfig = {
  strikesEachSide: 6,
  deltaBands: { LOW: [0.6, 0.75], MODERATE: [0.55, 0.7], HIGH: [0.55, 0.7], VERY_HIGH: [0.6, 0.75] },
  deltaTarget: 0.65,
  vixBands: [12, 18, 25],
  requireVix: true,
  maxVixAgeSeconds: 600,
  veryHighVixPolicy: "REDUCE",
  riskFactor: { LOW: 1, MODERATE: 1, HIGH: 0.75, VERY_HIGH: 0.5 },
  maxSpreadPct: 2.5,
  maxQuoteAgeSeconds: 30,
  minVolume: 20_000,
  minOpenInterest: 20_000,
  maxThetaCostPct: 35,
  ivCrushPoints: { LOW: 1, MODERATE: 2, HIGH: 3, VERY_HIGH: 4 },
  maxIv: 60,
  minNetRewardRisk: 1.2,
  minStressNetRewardRisk: 0.8,
  minScore: 50,
  objective: "LOWEST_PREMIUM",
  expiryDayDeltaShift: 0.05,
  expiryDayThetaFactor: 0.5,
  slippagePct: 0.3,
};

const REGIMES: VixRegime[] = ["LOW", "MODERATE", "HIGH", "VERY_HIGH"];
const round2 = (value: number) => Math.round(value * 100) / 100;
const round4 = (value: number) => Math.round(value * 1e4) / 1e4;
const clampNum = (value: unknown, low: number, high: number, fallback: number) => {
  const parsed = Number(value);
  return value === "" || value === null || value === undefined || !Number.isFinite(parsed) ? fallback : Math.min(high, Math.max(low, parsed));
};

export function selectorConfig(input: Partial<Record<keyof SelectorConfig, unknown>> = {}): SelectorConfig {
  const d = DEFAULT_SELECTOR_CONFIG;
  const raw = input ?? {};
  const bands = (raw.deltaBands && typeof raw.deltaBands === "object" ? raw.deltaBands : {}) as Record<string, unknown>;
  const band = (regime: VixRegime): [number, number] => {
    const value = Array.isArray(bands[regime]) ? bands[regime] as unknown[] : [];
    const low = clampNum(value[0], 0.05, 0.99, d.deltaBands[regime][0]);
    return [low, Math.max(low, clampNum(value[1], 0.05, 0.99, d.deltaBands[regime][1]))];
  };
  const perRegime = (key: "riskFactor" | "ivCrushPoints", low: number, high: number) => {
    const source = (raw[key] && typeof raw[key] === "object" ? raw[key] : {}) as Record<string, unknown>;
    return Object.fromEntries(REGIMES.map((regime) => [regime, clampNum(source[regime], low, high, d[key][regime])])) as Record<VixRegime, number>;
  };
  const vix = Array.isArray(raw.vixBands) ? raw.vixBands.map(Number) : [];
  const vixBands: [number, number, number] = vix.length === 3 && vix.every((value, index) => Number.isFinite(value) && value > 0 && (index === 0 || value > vix[index - 1])) ? [vix[0], vix[1], vix[2]] : d.vixBands;
  const num = (key: keyof SelectorConfig, low: number, high: number) => clampNum(raw[key], low, high, d[key] as number);
  return {
    strikesEachSide: Math.round(num("strikesEachSide", 1, 20)),
    deltaBands: { LOW: band("LOW"), MODERATE: band("MODERATE"), HIGH: band("HIGH"), VERY_HIGH: band("VERY_HIGH") },
    deltaTarget: num("deltaTarget", 0.05, 0.99),
    vixBands,
    requireVix: raw.requireVix === undefined ? d.requireVix : raw.requireVix === true || raw.requireVix === "true",
    maxVixAgeSeconds: num("maxVixAgeSeconds", 5, 86_400),
    veryHighVixPolicy: raw.veryHighVixPolicy === "SKIP" ? "SKIP" : raw.veryHighVixPolicy === "REDUCE" ? "REDUCE" : d.veryHighVixPolicy,
    riskFactor: perRegime("riskFactor", 0, 1),
    maxSpreadPct: num("maxSpreadPct", 0.1, 50),
    maxQuoteAgeSeconds: num("maxQuoteAgeSeconds", 1, 3600),
    minVolume: num("minVolume", 0, 1e12),
    minOpenInterest: num("minOpenInterest", 0, 1e12),
    maxThetaCostPct: num("maxThetaCostPct", 1, 100),
    ivCrushPoints: perRegime("ivCrushPoints", 0, 30),
    maxIv: num("maxIv", 5, 300),
    minNetRewardRisk: num("minNetRewardRisk", 0, 20),
    minStressNetRewardRisk: num("minStressNetRewardRisk", 0, 20),
    minScore: num("minScore", 0, 100),
    objective: raw.objective === "HIGHEST_SCORE" ? "HIGHEST_SCORE" : raw.objective === "LOWEST_PREMIUM" ? "LOWEST_PREMIUM" : d.objective,
    expiryDayDeltaShift: num("expiryDayDeltaShift", 0, 0.5),
    expiryDayThetaFactor: num("expiryDayThetaFactor", 0.05, 1),
    slippagePct: num("slippagePct", 0, 10),
  };
}

// ---- Black-Scholes (r = 6.5%, no dividend; IV in percent, time in years) ----------------------------
const RATE = 0.065;
const normPdf = (x: number) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
export function normCdf(x: number) {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}
export function bs(type: "CE" | "PE", spot: number, strike: number, years: number, ivPct: number) {
  const sigma = Math.max(ivPct, 0.5) / 100;
  const t = Math.max(years, 1 / (365 * 24 * 60));
  const sq = sigma * Math.sqrt(t);
  const d1 = (Math.log(spot / strike) + (RATE + 0.5 * sigma * sigma) * t) / sq;
  const d2 = d1 - sq;
  const disc = Math.exp(-RATE * t);
  const price = type === "CE" ? spot * normCdf(d1) - strike * disc * normCdf(d2) : strike * disc * normCdf(-d2) - spot * normCdf(-d1);
  const delta = type === "CE" ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = normPdf(d1) / (spot * sq);
  const vega = (spot * normPdf(d1) * Math.sqrt(t)) / 100;
  const thetaYear = type === "CE"
    ? -(spot * normPdf(d1) * sigma) / (2 * Math.sqrt(t)) - RATE * strike * disc * normCdf(d2)
    : -(spot * normPdf(d1) * sigma) / (2 * Math.sqrt(t)) + RATE * strike * disc * normCdf(-d2);
  return { price: Math.max(price, 0), delta, gamma, vega, theta: thetaYear / 365 };
}

/** Years to expiry: the contract expires at 15:30 IST on its expiry date. */
export function yearsToExpiry(expiry: string, now: number) {
  const end = Date.parse(`${expiry}T10:00:00Z`); // 15:30 IST
  return Number.isFinite(end) ? Math.max(end - now, 5 * 60_000) / (365 * 86_400_000) : 3 / 365;
}

export function vixRegime(value: number, bands: [number, number, number]): VixRegime {
  return value < bands[0] ? "LOW" : value < bands[1] ? "MODERATE" : value < bands[2] ? "HIGH" : "VERY_HIGH";
}

export type CandidateReport = {
  symbol: string; strike: number; optionType: "CE" | "PE"; expiry: string; moneyness: string; eligible: boolean; qualified: boolean; reasons: string[];
  bid: number; ask: number; mid: number; spreadPct: number; volume: number; openInterest: number; iv: number;
  greeks: { delta: number; gamma: number; theta: number; vega: number; source: Record<"delta" | "gamma" | "theta" | "vega", "CHAIN" | "MODEL">; units: string };
  scenario: { premiumAtTarget: number; premiumAtStop: number; baseNetPerLot: number; ivStressNetPerLot: number; timeStressNetPerLot: number; lossPerLot: number; chargesPerLot: number; netRewardRisk: number; stressNetRewardRisk: number; thetaCostPct: number; deltaChangeOverMove: number } | null;
  score: number | null; components: Record<string, number> | null;
};
export type SelectionResult = {
  ok: boolean; code: "SELECTED" | "NO_TRADE_OPTION_SELECTION_FAILED" | "NO_TRADE_OPTION_VALUE_INSUFFICIENT" | "NO_TRADE_VIX_UNAVAILABLE" | "NO_TRADE_VIX_EXTREME";
  reason: string; regime: VixRegime | null; vix: VixReading | null; deltaBand: [number, number] | null; expiryDay: boolean;
  riskBudget: number; selected: (CandidateReport & { lots: number; quantity: number; premiumStop: number; premiumTarget: number; maxLoss: number }) | null;
  candidates: CandidateReport[]; objective: SelectorConfig["objective"]; chainAt: number; at: number; model: string;
};

export type SelectInput = {
  direction: Direction; rows: OptionRow[]; spot: number; chainAt: number; now: number; vix: VixReading | null;
  /** The underlying plan: entry, stop and target in index points, and the holding time. */
  plan: { entry: number; stop: number; target: number; holdMinutes: number };
  riskBudget: number; maxLots: number; minRewardToCost: number; config: SelectorConfig; exchange?: "NSE" | "BSE";
};

export function selectOption(input: SelectInput): SelectionResult {
  const { config, plan, now } = input;
  const optionType = input.direction === "CALL" ? "CE" : "PE";
  const base = { regime: null, vix: input.vix, deltaBand: null, expiryDay: false, riskBudget: input.riskBudget, selected: null, candidates: [], objective: config.objective, chainAt: input.chainAt, at: now, model: "Black-Scholes r=6.5% (vega per 1 vol pt, theta per calendar day), anchored to the market mid" };
  const vixFresh = input.vix && input.vix.value > 0 && now - input.vix.at <= config.maxVixAgeSeconds * 1000;
  if (!vixFresh && config.requireVix) return { ...base, ok: false, code: "NO_TRADE_VIX_UNAVAILABLE", reason: "India VIX unavailable or stale: strike selection blocked (FR-35)" };
  const regime = vixFresh ? vixRegime(input.vix!.value, config.vixBands) : "MODERATE";
  if (regime === "VERY_HIGH" && config.veryHighVixPolicy === "SKIP") return { ...base, regime, ok: false, code: "NO_TRADE_VIX_EXTREME", reason: `India VIX ${input.vix?.value} is very high: skip policy` };
  const budget = round2(input.riskBudget * config.riskFactor[regime]);
  const today = new Date(now + 330 * 60_000).toISOString().slice(0, 10);
  const sameType = input.rows.filter((row) => row.optionType === optionType && row.strike > 0 && row.symbol);
  const strikes = [...new Set(sameType.map((row) => row.strike))].sort((a, b) => Math.abs(a - input.spot) - Math.abs(b - input.spot) || a - b).slice(0, config.strikesEachSide * 2 + 1);
  const scan = sameType.filter((row) => strikes.includes(row.strike)).sort((a, b) => a.strike - b.strike);
  const expiryDay = scan.some((row) => row.expiry === today);
  const band: [number, number] = [round2(config.deltaBands[regime][0] + (expiryDay ? config.expiryDayDeltaShift : 0)), config.deltaBands[regime][1]];
  const thetaLimit = config.maxThetaCostPct * (expiryDay ? config.expiryDayThetaFactor : 1);
  const spreadLimit = config.maxSpreadPct * (regime === "HIGH" || regime === "VERY_HIGH" ? 0.8 : 1);
  const crush = config.ivCrushPoints[regime];
  const hold = plan.holdMinutes;
  const quoteAge = (now - input.chainAt) / 1000;
  const slip = config.slippagePct / 100;

  const reports: CandidateReport[] = scan.map((row) => {
    const reasons: string[] = [];
    const valueReasons: string[] = [];
    const years = yearsToExpiry(row.expiry, now);
    const itm = optionType === "CE" ? input.spot - row.strike : row.strike - input.spot;
    const moneyness = Math.abs(itm) < 25 ? "ATM" : itm > 0 ? `ITM ${Math.round(itm)}` : `OTM ${Math.round(-itm)}`;
    const mid = row.bid > 0 && row.ask > 0 ? (row.bid + row.ask) / 2 : row.premium;
    const spreadPct = mid > 0 ? ((row.ask - row.bid) / mid) * 100 : 100;
    const ivOk = row.iv > 0 && Number.isFinite(row.iv);
    const model = ivOk ? bs(optionType, input.spot, row.strike, years, row.iv) : null;
    const chainDelta = Math.abs(row.delta) > 0.01;
    const delta = chainDelta ? Math.abs(row.delta) : model ? Math.abs(model.delta) : 0;
    const gamma = row.gamma && row.gamma > 0 ? row.gamma : model?.gamma ?? 0;
    const theta = row.theta && row.theta !== 0 ? -Math.abs(row.theta) : model?.theta ?? 0;
    const vega = row.vega && row.vega > 0 ? row.vega : model?.vega ?? 0;
    const greeks = { delta: round4(delta), gamma: round4(gamma * 1e3) / 1e3, theta: round2(theta), vega: round2(vega), source: { delta: chainDelta ? "CHAIN" : "MODEL", gamma: row.gamma && row.gamma > 0 ? "CHAIN" : "MODEL", theta: row.theta ? "CHAIN" : "MODEL", vega: row.vega && row.vega > 0 ? "CHAIN" : "MODEL" } as CandidateReport["greeks"]["source"], units: "delta per 1 pt, theta ₹/unit per day, vega ₹/unit per 1 IV pt" };
    // Stage A hard filters.
    if (quoteAge > config.maxQuoteAgeSeconds) reasons.push(`quote ${Math.round(quoteAge)}s old (max ${config.maxQuoteAgeSeconds}s)`);
    if (!(row.bid > 0) || !(row.ask > 0) || row.ask <= row.bid) reasons.push("invalid or crossed bid/ask");
    if (spreadPct > spreadLimit) reasons.push(`spread ${round2(spreadPct)}% (max ${round2(spreadLimit)}%)`);
    if (row.volume < config.minVolume) reasons.push(`volume ${row.volume} (min ${config.minVolume})`);
    if (row.openInterest < config.minOpenInterest) reasons.push(`OI ${row.openInterest} (min ${config.minOpenInterest})`);
    if (!(row.lotSize > 0)) reasons.push("invalid lot size");
    if (!ivOk || !model) reasons.push("Greeks / IV unavailable");
    else if (Math.abs(theta) > mid) reasons.push("theta units unknown (|theta| above the premium)");
    if (ivOk && row.iv > config.maxIv) reasons.push(`abnormal IV ${row.iv}% (max ${config.maxIv}%)`);
    if (delta < band[0] || delta > band[1]) reasons.push(`|delta| ${round2(delta)} outside ${band[0]}-${band[1]} (${regime} VIX${expiryDay ? ", expiry day" : ""})`);
    let scenario: CandidateReport["scenario"] = null;
    if (model && row.lotSize > 0 && mid > 0) {
      const lot = row.lotSize;
      const value = (spot: number, minutes: number, dIv: number) => {
        const later = bs(optionType, spot, row.strike, Math.max(years - minutes / (365 * 24 * 60), 1 / (365 * 24 * 60)), Math.max(row.iv + dIv, 0.5)).price;
        return Math.max(mid + (later - model.price), 0.05);
      };
      const half = Math.max((row.ask - row.bid) / 2, 0);
      const buy = row.ask * (1 + slip);
      const exitAt = (premium: number) => Math.max((premium - half) * (1 - slip), 0.05);
      const atTarget = exitAt(value(plan.target, hold, 0));
      const atTargetIv = exitAt(value(plan.target, hold, -crush));
      const atTargetSlow = exitAt(value(plan.target, hold * 2, 0));
      const atStop = exitAt(Math.min(value(plan.stop, hold, 0), value(plan.stop, hold * 2, 0)));
      const exchange = input.exchange ?? "NSE";
      const net = (exit: number) => (exit - buy) * lot - optionCharges(buy, exit, lot, exchange);
      const baseNet = net(atTarget);
      const ivNet = net(atTargetIv);
      const slowNet = net(atTargetSlow);
      const lossPerLot = (buy - atStop) * lot + optionCharges(buy, atStop, lot, exchange);
      const charges = optionCharges(buy, atTarget, lot, exchange);
      const gross = (atTarget - buy) * lot;
      const thetaCost = Math.abs(theta) * (hold / 375) * lot;
      const thetaPct = gross > 0 ? (thetaCost / gross) * 100 : 100;
      const nrr = lossPerLot > 0 ? baseNet / lossPerLot : 0;
      const stress = Math.min(ivNet, slowNet);
      const srr = lossPerLot > 0 ? stress / lossPerLot : 0;
      scenario = {
        premiumAtTarget: round2(atTarget), premiumAtStop: round2(atStop), baseNetPerLot: round2(baseNet), ivStressNetPerLot: round2(ivNet), timeStressNetPerLot: round2(slowNet), lossPerLot: round2(lossPerLot),
        chargesPerLot: round2(charges), netRewardRisk: round2(nrr), stressNetRewardRisk: round2(srr), thetaCostPct: round2(thetaPct), deltaChangeOverMove: round4(gamma * Math.abs(plan.target - plan.entry)),
      };
      if (thetaPct > thetaLimit) valueReasons.push(`theta cost ${round2(thetaPct)}% of the expected gain (max ${round2(thetaLimit)}%)`);
      if (!(baseNet > 0) || nrr < config.minNetRewardRisk) valueReasons.push(`expected net ₹${round2(baseNet)}/lot = ${round2(nrr)}R after costs (needs ${config.minNetRewardRisk}R)`);
      if (gross < charges * input.minRewardToCost) valueReasons.push(`expected gain ₹${round2(gross)}/lot is under ${input.minRewardToCost}x the charges ₹${round2(charges)}`);
      if (!(stress > 0) || srr < config.minStressNetRewardRisk) valueReasons.push(`stress (IV -${crush} pts / slower move) net ₹${round2(stress)}/lot = ${round2(srr)}R (needs ${config.minStressNetRewardRisk}R)`);
      if (lossPerLot > budget) valueReasons.push(`one lot risks ₹${round2(lossPerLot)} at the stop, over the ₹${budget} budget (${regime} VIX)`);
    }
    return { symbol: row.symbol, strike: row.strike, optionType, expiry: row.expiry, moneyness, eligible: reasons.length === 0 && valueReasons.length === 0, qualified: false, reasons: [...reasons, ...valueReasons.map((text) => `value: ${text}`)], bid: row.bid, ask: row.ask, mid: round2(mid), spreadPct: round2(spreadPct), volume: row.volume, openInterest: row.openInterest, iv: row.iv, greeks, scenario, score: null, components: null };
  });

  // Stage B: rank the eligible only.
  const eligible = reports.filter((report) => report.eligible && report.scenario);
  const maxLiquidity = Math.max(...eligible.map((report) => Math.log10(1 + report.volume) + Math.log10(1 + report.openInterest)), 1);
  for (const report of eligible) {
    const s = report.scenario!;
    const components = {
      netValue: Math.min(1, Math.max(0, s.netRewardRisk / 3)) * 100,
      delta: Math.max(0, 1 - Math.abs(report.greeks.delta - config.deltaTarget) / 0.15) * 100,
      spread: Math.max(0, 1 - report.spreadPct / spreadLimit) * 100,
      theta: Math.max(0, 1 - s.thetaCostPct / thetaLimit) * 100,
      // Useful convexity: delta gaining 0.05-0.25 over the expected move; less is inert, more is expiry gamma risk.
      gamma: s.deltaChangeOverMove < 0.05 ? (s.deltaChangeOverMove / 0.05) * 100 : s.deltaChangeOverMove <= 0.25 ? 100 : Math.max(0, 100 - (s.deltaChangeOverMove - 0.25) * 400),
      vegaStress: s.baseNetPerLot > 0 ? Math.max(0, Math.min(1, s.ivStressNetPerLot / s.baseNetPerLot)) * 100 : 0,
      liquidity: ((Math.log10(1 + report.volume) + Math.log10(1 + report.openInterest)) / maxLiquidity) * 100,
    };
    report.components = Object.fromEntries(Object.entries(components).map(([key, value]) => [key, round2(value)]));
    report.score = round2(0.3 * components.netValue + 0.2 * components.delta + 0.15 * components.spread + 0.1 * components.theta + 0.1 * components.gamma + 0.1 * components.vegaStress + 0.05 * components.liquidity);
    report.qualified = report.score >= config.minScore;
    if (!report.qualified) report.reasons.push(`score ${report.score} below ${config.minScore}`);
  }
  const qualified = eligible.filter((report) => report.qualified);
  const result = { ...base, regime, deltaBand: band, expiryDay, riskBudget: budget, candidates: reports };
  if (!qualified.length) {
    const hardOk = reports.some((report) => report.reasons.length && report.reasons.every((reason) => reason.startsWith("value:") || reason.startsWith("score")));
    return { ...result, ok: false, code: hardOk ? "NO_TRADE_OPTION_VALUE_INSUFFICIENT" : "NO_TRADE_OPTION_SELECTION_FAILED", reason: hardOk ? "No contract has adequate expected net value after costs and stress scenarios" : `No ${optionType} passes the hard filters (${reports.length} scanned)` };
  }
  const pick = config.objective === "LOWEST_PREMIUM" ? [...qualified].sort((a, b) => a.ask - b.ask || (b.score ?? 0) - (a.score ?? 0))[0] : [...qualified].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.ask - b.ask)[0];
  const row = scan.find((item) => item.symbol === pick.symbol)!;
  const s = pick.scenario!;
  const lots = Math.max(1, Math.min(input.maxLots, Math.floor(budget / s.lossPerLot)));
  const tick = row.tickSize || 0.05;
  // Broker-side protective premium stop, beyond the premium expected at the underlying stop (the
  // underlying invalidation normally exits first); the premium target is the base-scenario estimate.
  const premiumStop = Math.max(tick, Math.floor((s.premiumAtStop - 0.25 * Math.max(row.ask - s.premiumAtStop, 0)) / tick) * tick);
  const premiumTarget = Math.ceil(s.premiumAtTarget / tick) * tick;
  return {
    ...result, ok: true, code: "SELECTED",
    reason: `${pick.symbol} (${pick.moneyness}, |delta| ${pick.greeks.delta}, score ${pick.score}) ${config.objective === "LOWEST_PREMIUM" ? `is the lowest premium of ${qualified.length} qualified` : `has the best score of ${qualified.length} qualified`}; ${regime} VIX ${input.vix?.value ?? "n/a"}, band ${band[0]}-${band[1]}`,
    selected: { ...pick, lots, quantity: lots * row.lotSize, premiumStop: round2(premiumStop), premiumTarget: round2(premiumTarget), maxLoss: round2(lots * s.lossPerLot) },
  };
}
