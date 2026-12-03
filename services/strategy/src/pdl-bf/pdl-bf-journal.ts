import { istDateOf, istTimeLabel, optionCharges, type PdlBfSetup } from "./pdl-bf-engine";

/**
 * The PDL-BF trade journal: one row per trade with the premium values, times, the setup that
 * produced it, and the outcome (gross P&L, charges, net P&L, R multiple, holding time, MAE / MFE).
 * The same rows feed the performance dashboard (spec 9 D) and the backtest report (spec 14).
 */
export type PdlBfJournalEntry = {
  tradeId: string;
  setupId: string;
  strategy: "PDL_BF";
  mode: "PAPER" | "BACKTEST" | "LIVE";
  status: "OPEN" | "CLOSED";
  tradingDate: string;
  weekday: string;
  underlying: string;
  symbol: string;
  optionType: "CE" | "PE";
  strike: number;
  expiry: string;
  lotSize: number;
  /** Previous session levels of THIS contract. */
  previousSessionDate: string;
  previousDayHigh: number;
  previousDayLow: number;
  previousDayClose: number;
  /** The level the setup traded around: PDL (previous day low) or P4HL (previous 4H candle low). Older rows lack it (= PDL). */
  levelKind?: "PDL" | "P4HL";
  referenceLevel?: number;
  referenceSource?: string;
  /** Breakdown. */
  breakdownTime: string | null;
  breakdownPrice: number | null;
  lowestAfterBreakdown: number | null;
  breakdownDepth: number | null;
  breakdownDepthPct: number | null;
  /** Confirmation candle. */
  confirmationTime: string | null;
  confirmationOpen: number | null;
  confirmationHigh: number | null;
  confirmationLow: number | null;
  confirmationClose: number | null;
  confirmationVolume: number | null;
  recoveryCandles: number | null;
  recoveryBodyPct: number | null;
  recoveryLowerWickPct: number | null;
  recoveryClosePositionPct: number | null;
  recoveryRelativeVolume: number | null;
  /** Entry. */
  entryReferencePrice: number;
  entryTime: string;
  entryPrice: number;
  entrySlippage: number;
  lots: number;
  quantity: number;
  stopLoss: number;
  target: number;
  riskPerUnit: number;
  riskReward: number;
  plannedRisk: number;
  /** Exit. */
  exitTime: string | null;
  exitPrice: number | null;
  exitReason: string | null;
  outcome: "TARGET_HIT" | "STOPLOSS_HIT" | "SQUARE_OFF" | "MANUAL_EXIT" | "MAX_LOSS" | "OTHER" | null;
  highestPremium: number | null;
  lowestPremium: number | null;
  holdingMinutes: number | null;
  grossPnl: number | null;
  charges: number | null;
  netPnl: number | null;
  rMultiple: number | null;
  /** Which of the two trades: 5M (trade 1, fixed stop / R:R target) or 1M (trade 2, scale-out). Older rows lack it (= 5M). */
  tradeType?: "5M" | "1M";
  /** Trade 2's booked slices (T1, T2) before the last lot closed; the row totals include them. */
  scaleOuts?: Array<{ exitTime: string; exitPrice: number; exitReason: string; quantity: number; grossPnl: number; charges: number; netPnl: number }>;
  /** Free text: ranking, checks passed, notes. */
  notes: string;
  updatedAt: string;
};

const round2 = (value: number) => Math.round(value * 100) / 100;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const iso = (ms: number | null | undefined) => (ms === null || ms === undefined || !Number.isFinite(ms) ? null : new Date(ms).toISOString());

export function outcomeOf(reason: string | null | undefined): PdlBfJournalEntry["outcome"] {
  const value = String(reason ?? "");
  if (!value) return null;
  if (/TARGET/.test(value)) return "TARGET_HIT";
  if (/STOP/.test(value)) return "STOPLOSS_HIT";
  if (/SQUARE_OFF/.test(value)) return "SQUARE_OFF";
  if (/MAX_LOSS/.test(value)) return "MAX_LOSS";
  if (/MANUAL/.test(value)) return "MANUAL_EXIT";
  return "OTHER";
}

export type EntryFill = { tradeId: string; entryTime: number; entryPrice: number; quantity: number; lots: number; stopLoss: number; target: number; entryReference: number; mode: PdlBfJournalEntry["mode"]; notes?: string };

/** The journal row written the moment the entry fills. */
export function journalEntryOnFill(setup: PdlBfSetup, fill: EntryFill, now = Date.now()): PdlBfJournalEntry {
  const c = setup.confirmation;
  const riskPerUnit = round2(fill.entryPrice - fill.stopLoss);
  return {
    tradeId: fill.tradeId, setupId: setup.setupId, strategy: "PDL_BF", mode: fill.mode, status: "OPEN",
    tradingDate: setup.levels.tradingDate, weekday: WEEKDAYS[new Date(`${setup.levels.tradingDate}T00:00:00Z`).getUTCDay()],
    underlying: setup.contract.underlying, symbol: setup.contract.symbol, optionType: setup.contract.optionType, strike: setup.contract.strike, expiry: setup.contract.expiry, lotSize: setup.contract.lotSize,
    previousSessionDate: setup.levels.previousSessionDate, previousDayHigh: setup.levels.previousDayHigh, previousDayLow: setup.levels.previousDayLow, previousDayClose: setup.levels.previousDayClose,
    levelKind: setup.reference.kind, referenceLevel: setup.reference.level, referenceSource: setup.reference.source,
    breakdownTime: iso(setup.breakdownTime), breakdownPrice: setup.breakdownPrice, lowestAfterBreakdown: setup.lowestAfterBreakdown === null ? null : round2(setup.lowestAfterBreakdown),
    breakdownDepth: setup.breakdownDepth, breakdownDepthPct: setup.breakdownDepthPct,
    confirmationTime: iso(c?.time), confirmationOpen: c?.open ?? null, confirmationHigh: c?.high ?? null, confirmationLow: c?.low ?? null, confirmationClose: c?.close ?? null, confirmationVolume: c?.volume ?? null,
    recoveryCandles: setup.recoveryCandles, recoveryBodyPct: setup.recovery?.bodyPct ?? null, recoveryLowerWickPct: setup.recovery?.lowerWickPct ?? null,
    recoveryClosePositionPct: setup.recovery?.closePositionPct ?? null, recoveryRelativeVolume: setup.recovery?.relativeVolume ?? null,
    entryReferencePrice: fill.entryReference, entryTime: new Date(fill.entryTime).toISOString(), entryPrice: fill.entryPrice, entrySlippage: round2(fill.entryPrice - fill.entryReference),
    lots: fill.lots, quantity: fill.quantity, stopLoss: fill.stopLoss, target: fill.target, riskPerUnit,
    riskReward: riskPerUnit > 0 ? round2((fill.target - fill.entryPrice) / riskPerUnit) : 0, plannedRisk: round2(riskPerUnit * fill.quantity),
    exitTime: null, exitPrice: null, exitReason: null, outcome: null, highestPremium: fill.entryPrice, lowestPremium: fill.entryPrice, holdingMinutes: null,
    grossPnl: null, charges: null, netPnl: null, rMultiple: null, notes: fill.notes ?? "", updatedAt: new Date(now).toISOString(),
  };
}

export type ExitFill = { exitTime: number; exitPrice: number; exitReason: string; quantity?: number; highestPremium?: number | null; lowestPremium?: number | null; exchange?: "NSE" | "BSE" };

/** The fields updated when the exit fills (gross, charges, net, R, holding time). */
export function journalExitUpdate(entry: Pick<PdlBfJournalEntry, "entryPrice" | "entryTime" | "quantity" | "riskPerUnit" | "highestPremium" | "lowestPremium">, exit: ExitFill, now = Date.now()): Partial<PdlBfJournalEntry> {
  const quantity = exit.quantity ?? entry.quantity;
  const gross = round2((exit.exitPrice - entry.entryPrice) * quantity);
  const charges = optionCharges(entry.entryPrice, exit.exitPrice, quantity, exit.exchange ?? "NSE");
  const net = round2(gross - charges);
  return {
    status: "CLOSED", exitTime: new Date(exit.exitTime).toISOString(), exitPrice: round2(exit.exitPrice), exitReason: exit.exitReason, outcome: outcomeOf(exit.exitReason),
    highestPremium: round2(Math.max(entry.highestPremium ?? entry.entryPrice, exit.highestPremium ?? 0, exit.exitPrice)),
    lowestPremium: round2(Math.min(entry.lowestPremium ?? entry.entryPrice, exit.lowestPremium ?? Infinity, exit.exitPrice)),
    holdingMinutes: round2((exit.exitTime - Date.parse(entry.entryTime)) / 60_000),
    grossPnl: gross, charges, netPnl: net,
    rMultiple: entry.riskPerUnit > 0 ? round2((exit.exitPrice - entry.entryPrice) / entry.riskPerUnit) : null,
    quantity, updatedAt: new Date(now).toISOString(),
  };
}

/**
 * Trade 2 (scale-out): a booked slice is added to `scaleOuts` (the row stays OPEN); the final exit closes
 * the row with totals over every slice: quantity, volume-weighted exit price, gross / charges / net, R.
 * A trade that booked its T1 counts as TARGET_HIT whatever closed the last lot.
 */
export function journalScaledExit(entry: Pick<PdlBfJournalEntry, "entryPrice" | "entryTime" | "quantity" | "riskPerUnit" | "highestPremium" | "lowestPremium" | "scaleOuts">, exit: ExitFill & { quantity: number }, slice: boolean, now = Date.now()): Partial<PdlBfJournalEntry> {
  const gross = round2((exit.exitPrice - entry.entryPrice) * exit.quantity);
  const charges = optionCharges(entry.entryPrice, exit.exitPrice, exit.quantity, exit.exchange ?? "NSE");
  const leg = { exitTime: new Date(exit.exitTime).toISOString(), exitPrice: round2(exit.exitPrice), exitReason: exit.exitReason, quantity: exit.quantity, grossPnl: gross, charges, netPnl: round2(gross - charges) };
  const highest = round2(Math.max(entry.highestPremium ?? entry.entryPrice, exit.highestPremium ?? 0, exit.exitPrice));
  const lowest = round2(Math.min(entry.lowestPremium ?? entry.entryPrice, exit.lowestPremium ?? Infinity, exit.exitPrice));
  if (slice) return { scaleOuts: [...(entry.scaleOuts ?? []), leg], highestPremium: highest, lowestPremium: lowest, updatedAt: new Date(now).toISOString() };
  const legs = [...(entry.scaleOuts ?? []), leg];
  const quantity = legs.reduce((sum, item) => sum + item.quantity, 0);
  const exitPrice = round2(legs.reduce((sum, item) => sum + item.exitPrice * item.quantity, 0) / Math.max(quantity, 1));
  const grossPnl = round2(legs.reduce((sum, item) => sum + item.grossPnl, 0));
  const totalCharges = round2(legs.reduce((sum, item) => sum + item.charges, 0));
  return {
    status: "CLOSED", exitTime: leg.exitTime, exitPrice, exitReason: legs.map((item) => item.exitReason).join(" + "),
    outcome: (entry.scaleOuts ?? []).length ? "TARGET_HIT" : outcomeOf(exit.exitReason),
    highestPremium: highest, lowestPremium: lowest, holdingMinutes: round2((exit.exitTime - Date.parse(entry.entryTime)) / 60_000),
    grossPnl, charges: totalCharges, netPnl: round2(grossPnl - totalCharges),
    rMultiple: entry.riskPerUnit > 0 ? round2((exitPrice - entry.entryPrice) / entry.riskPerUnit) : null,
    quantity, scaleOuts: entry.scaleOuts ?? [], updatedAt: new Date(now).toISOString(),
  };
}

// ---- performance (spec 9 D / 14) -------------------------------------------------------------
export type GroupStats = { trades: number; wins: number; netPnl: number; winRate: number };
export type PdlBfPerformance = {
  executedTrades: number;
  openTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRate: number;
  averageWin: number;
  averageLoss: number;
  profitFactor: number | null;
  grossPnl: number;
  charges: number;
  netPnl: number;
  maxDrawdown: number;
  maxConsecutiveLosses: number;
  averageHoldingMinutes: number;
  averageR: number;
  byOptionType: Record<string, GroupStats>;
  byExpiry: Record<string, GroupStats>;
  byWeekday: Record<string, GroupStats>;
  byPremiumBucket: Record<string, GroupStats>;
  byOutcome: Record<string, number>;
  /** PDL vs previous-4H-low trades. */
  byLevel: Record<string, GroupStats>;
  /** Trade 1 (5-minute, fixed target) vs trade 2 (1-minute, scale-out). */
  byTrade: Record<string, GroupStats>;
};

const premiumBucket = (price: number) => (price < 50 ? "<50" : price < 100 ? "50-100" : price < 200 ? "100-200" : price < 400 ? "200-400" : "400+");

export function performanceStats(entries: PdlBfJournalEntry[]): PdlBfPerformance {
  const closed = entries.filter((entry) => entry.status === "CLOSED" && entry.netPnl !== null).sort((a, b) => Date.parse(a.exitTime ?? a.entryTime) - Date.parse(b.exitTime ?? b.entryTime));
  const wins = closed.filter((entry) => (entry.netPnl ?? 0) > 0);
  const losses = closed.filter((entry) => (entry.netPnl ?? 0) <= 0);
  const sum = (items: PdlBfJournalEntry[], key: "netPnl" | "grossPnl" | "charges" | "holdingMinutes" | "rMultiple") => items.reduce((total, entry) => total + Number(entry[key] ?? 0), 0);
  const grossWin = sum(wins, "netPnl");
  const grossLoss = -sum(losses, "netPnl");
  let equity = 0; let peak = 0; let maxDrawdown = 0; let streak = 0; let maxStreak = 0;
  for (const entry of closed) {
    equity += entry.netPnl ?? 0;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
    streak = (entry.netPnl ?? 0) <= 0 ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
  }
  const group = (keyOf: (entry: PdlBfJournalEntry) => string) => {
    const out: Record<string, GroupStats> = {};
    for (const entry of closed) {
      const key = keyOf(entry);
      const item = (out[key] ??= { trades: 0, wins: 0, netPnl: 0, winRate: 0 });
      item.trades += 1;
      if ((entry.netPnl ?? 0) > 0) item.wins += 1;
      item.netPnl = round2(item.netPnl + (entry.netPnl ?? 0));
      item.winRate = round2((item.wins / item.trades) * 100);
    }
    return out;
  };
  const byOutcome: Record<string, number> = {};
  for (const entry of closed) byOutcome[entry.outcome ?? "OTHER"] = (byOutcome[entry.outcome ?? "OTHER"] ?? 0) + 1;
  return {
    executedTrades: entries.length,
    openTrades: entries.filter((entry) => entry.status === "OPEN").length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRate: closed.length ? round2((wins.length / closed.length) * 100) : 0,
    averageWin: wins.length ? round2(grossWin / wins.length) : 0,
    averageLoss: losses.length ? round2(-grossLoss / losses.length) : 0,
    profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : wins.length ? null : 0,
    grossPnl: round2(sum(closed, "grossPnl")),
    charges: round2(sum(closed, "charges")),
    netPnl: round2(sum(closed, "netPnl")),
    maxDrawdown: round2(maxDrawdown),
    maxConsecutiveLosses: maxStreak,
    averageHoldingMinutes: closed.length ? round2(sum(closed, "holdingMinutes") / closed.length) : 0,
    averageR: closed.length ? round2(sum(closed, "rMultiple") / closed.length) : 0,
    byOptionType: group((entry) => entry.optionType),
    byExpiry: group((entry) => entry.expiry || "unknown"),
    byWeekday: group((entry) => entry.weekday),
    byPremiumBucket: group((entry) => premiumBucket(entry.entryPrice)),
    byOutcome,
    byLevel: group((entry) => entry.levelKind ?? "PDL"),
    byTrade: group((entry) => (entry.tradeType === "1M" ? "1M" : "5M")),
  };
}

export const JOURNAL_COLUMNS: Array<keyof PdlBfJournalEntry> = [
  "tradingDate", "weekday", "underlying", "symbol", "optionType", "strike", "expiry", "lotSize",
  "previousSessionDate", "previousDayHigh", "previousDayLow", "previousDayClose", "levelKind", "referenceLevel", "referenceSource",
  "breakdownTime", "breakdownPrice", "lowestAfterBreakdown", "breakdownDepth", "breakdownDepthPct",
  "confirmationTime", "confirmationOpen", "confirmationHigh", "confirmationLow", "confirmationClose", "confirmationVolume",
  "recoveryCandles", "recoveryBodyPct", "recoveryLowerWickPct", "recoveryClosePositionPct", "recoveryRelativeVolume",
  "entryReferencePrice", "entryTime", "entryPrice", "entrySlippage", "lots", "quantity", "stopLoss", "target", "riskPerUnit", "riskReward", "plannedRisk",
  "exitTime", "exitPrice", "exitReason", "outcome", "highestPremium", "lowestPremium", "holdingMinutes",
  "grossPnl", "charges", "netPnl", "rMultiple", "status", "mode", "tradeType", "tradeId", "setupId", "notes",
];

/** Times in the CSV are IST wall-clock (YYYY-MM-DD HH:MM) so the file reads naturally in a spreadsheet. */
export function journalCsv(entries: PdlBfJournalEntry[]) {
  const istText = (value: string) => { const ms = Date.parse(value); return Number.isFinite(ms) ? `${istDateOf(ms)} ${istTimeLabel(ms)}` : value; };
  const cell = (key: keyof PdlBfJournalEntry, value: unknown) => {
    if (value === null || value === undefined) return "";
    const text = /Time$/.test(key) && typeof value === "string" ? istText(value) : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [JOURNAL_COLUMNS.join(","), ...entries.map((entry) => JOURNAL_COLUMNS.map((key) => cell(key, entry[key])).join(","))].join("\n");
}
