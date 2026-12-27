import { createGrowwTransport, type GrowwTransport } from "../../../../adapters/groww/src/groww-adapter";
import { backtestHedge15, type HedgeBacktestDay, type HedgeBacktestResult, type HedgeBar } from "../../../../services/strategy/src/hedge-15m/hedge-backtest";
import type { Hedge15Config } from "../../../../services/strategy/src/hedge-15m/hedge-selector";
import { fetchGrowwBacktestMinutes, GROWW_INDEX_SYMBOLS, parseCandleTime, weekChunks } from "../groww-backtest-history";
import { derivativesFor } from "../underlying-catalog";
import { istClock } from "../underlyings";

/**
 * Backtest of the 15-Min Hedge on real history from Groww: 1-minute index candles plus the 1-minute candles of
 * the option contracts that were current on each day, expired ones included (/v1/historical/expiries, /contracts,
 * /candles, as Groww's own growwapi client calls them). It runs as one background job; nothing is ever ordered.
 */
type Option = { growwSymbol: string; type: "CE" | "PE"; strike: number; expiry: string };
export type HedgeBacktestDeps = {
  transport: GrowwTransport;
  /** Contracts still listed today: the history endpoints may leave out unexpired ones. */
  listed(underlying: string): Promise<{ options: Option[]; lotSize: number }>;
  now(): number;
};
export type HedgeBacktestJob = {
  status: "RUNNING" | "DONE" | "FAILED"; sessions: number; startedAt: string; finishedAt: string | null; step: string; done: number; total: number;
  error: string | null; issues: string[]; config: Hedge15Config; result: HedgeBacktestResult | null;
};

export const BACKTEST_SESSIONS = [10, 20, 40, 60] as const;
/** Strikes loaded beyond ATM on each side (the live picker normally lands within 3 to 6). */
const OTM_STRIKES = 12;
const DAY_MS = 86_400_000;
const LOTS: Record<string, number> = { NIFTY: 65, BANKNIFTY: 30, SENSEX: 20 };
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const istDay = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
const minuteOf = (epochS: number) => istClock(epochS * 1000).minutes;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** "NSE-NIFTY-04Nov26-26200-CE" */
export function parseGrowwOption(growwSymbol: string): Option | null {
  const match = /^[A-Z]+-[A-Z0-9]+-(\d{1,2})([A-Za-z]{3})(\d{2})-(\d+(?:\.\d+)?)-(CE|PE)$/.exec(growwSymbol);
  const month = match ? MONTHS.indexOf(match[2].toUpperCase()) + 1 : 0;
  if (!match || !month) return null;
  return { growwSymbol, type: match[5] as "CE" | "PE", strike: Number(match[4]), expiry: `20${match[3]}-${String(month).padStart(2, "0")}-${match[1].padStart(2, "0")}` };
}

function defaultDeps(): HedgeBacktestDeps {
  return {
    transport: createGrowwTransport(),
    listed: async (underlying) => {
      const { options } = await derivativesFor(underlying);
      return {
        options: options.flatMap((item) => (item.expiryDate && item.strikePrice && (item.instrumentType === "CE" || item.instrumentType === "PE") ? [{ growwSymbol: item.growwSymbol, type: item.instrumentType, strike: item.strikePrice, expiry: item.expiryDate }] : [])),
        lotSize: Number([...options].sort((a, b) => String(a.expiryDate).localeCompare(String(b.expiryDate)))[0]?.lotSize ?? 0),
      };
    },
    now: () => Date.now(),
  };
}

async function get<T>(transport: GrowwTransport, path: string, query: Record<string, string>): Promise<T> {
  const body = await transport.request(`${path}?${new URLSearchParams(query).toString()}`, { method: "GET" }) as { status?: string; error?: { code?: string; message?: string }; payload?: T };
  if (body?.status === "FAILURE") throw new Error(`Groww ${body.error?.code ?? "FAILURE"}: ${body.error?.message ?? "request failed"}`);
  return (body?.payload ?? body) as T;
}

async function pool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await worker(items[next++]); }));
}

/** One index: its last `sessions` completed trading days with the contracts the strategy could have picked. */
export async function loadHedgeHistory(underlying: string, sessions: number, config: Hedge15Config, deps: HedgeBacktestDeps, progress: (step: string, done: number, total: number) => void, issues: string[]): Promise<HedgeBacktestDay[]> {
  const { exchange } = GROWW_INDEX_SYMBOLS[underlying];
  const clock = istClock(deps.now());
  // Today counts only once its last possible exit is over.
  const last = clock.minutes > config.entryEndMinutes + config.holdMinutes ? istDay(deps.now()) : istDay(deps.now() - DAY_MS);
  const first = istDay(Date.parse(`${last}T00:00:00Z`) - Math.ceil(sessions * 7 / 5 + 10) * DAY_MS);
  const spotByDay = new Map<string, HedgeBar[]>();
  let shiftedBy = 0; let failure: string | null = null;
  const weeks = weekChunks(first, last); let loaded = 0;
  await pool(weeks, 2, async (week) => {
    try {
      const minutes = await fetchGrowwBacktestMinutes(deps.transport, underlying, week.from, week.to);
      if (minutes.shiftedBy) shiftedBy = minutes.shiftedBy;
      for (const bar of minutes.bars) { const day = istDay(bar.time * 1000); spotByDay.set(day, [...(spotByDay.get(day) ?? []), bar]); }
    } catch (error) { failure = message(error); issues.push(`${underlying} index candles ${week.from} to ${week.to}: ${failure}`); }
    progress(`${underlying}: index candles`, ++loaded, weeks.length);
  });
  const days = [...spotByDay.keys()].filter((day) => spotByDay.get(day)!.some((bar) => minuteOf(bar.time) >= config.entryStartMinutes && minuteOf(bar.time) < config.entryEndMinutes)).sort().slice(-sessions);
  if (!days.length) { if (!failure) issues.push(`${underlying}: Groww returned no index candles`); return []; }

  const listed = await deps.listed(underlying).catch((error: unknown) => { issues.push(`${underlying} instrument list: ${message(error)}`); return { options: [] as Option[], lotSize: 0 }; });
  const lotSize = listed.lotSize || LOTS[underlying];
  // Expiries of every month the days fall in, and the month after (a monthly contract can expire then).
  const expiries = new Set(listed.options.map((item) => item.expiry));
  const months = new Set(days.flatMap((day) => { const [year, month] = day.split("-").map(Number); return [`${year}-${month}`, month === 12 ? `${year + 1}-1` : `${year}-${month + 1}`]; }));
  for (const key of months) {
    const [year, month] = key.split("-");
    try { for (const item of (await get<{ expiries?: unknown[] }>(deps.transport, "/v1/historical/expiries", { exchange, underlying_symbol: underlying, year, month })).expiries ?? []) expiries.add(String(item).slice(0, 10)); }
    catch (error) { issues.push(`${underlying} expiries ${key}: ${message(error)}`); }
  }
  const sorted = [...expiries].sort();
  const byExpiry = new Map<string, string[]>();
  for (const day of days) {
    const expiry = sorted.find((item) => item >= day);
    if (expiry) byExpiry.set(expiry, [...(byExpiry.get(expiry) ?? []), day]); else issues.push(`${underlying} ${day}: no expiry found`);
  }

  // The contracts near the money on those days.
  const wanted: Array<{ option: Option; days: string[] }> = [];
  for (const [expiry, itsDays] of byExpiry) {
    let options = listed.options.filter((item) => item.expiry === expiry);
    if (!options.length) {
      try {
        const rows = (await get<{ contracts?: unknown[] }>(deps.transport, "/v1/historical/contracts", { exchange, underlying_symbol: underlying, expiry_date: expiry })).contracts ?? [];
        options = rows.flatMap((row) => parseGrowwOption(String(typeof row === "string" ? row : (row as { groww_symbol?: unknown })?.groww_symbol ?? "")) ?? []);
        if (!options.length) issues.push(`${underlying} ${expiry}: Groww listed no option contracts`);
      } catch (error) { issues.push(`${underlying} contracts ${expiry}: ${message(error)}`); }
    }
    const strikes = [...new Set(options.map((item) => item.strike))].sort((a, b) => a - b);
    const need = new Map<string, Set<string>>();
    for (const day of itsDays) {
      const inWindow = spotByDay.get(day)!.filter((bar) => minuteOf(bar.time) >= config.entryStartMinutes && minuteOf(bar.time) < config.entryEndMinutes).map((bar) => bar.open);
      const nearest = (price: number) => strikes.reduce((best, strike, index) => (Math.abs(strike - price) < Math.abs(strikes[best] - price) ? index : best), 0);
      const low = nearest(Math.min(...inWindow)); const high = nearest(Math.max(...inWindow));
      for (const option of options) {
        const index = strikes.indexOf(option.strike);
        if (option.type === "CE" ? index >= low && index <= high + OTM_STRIKES : index <= high && index >= low - OTM_STRIKES) need.set(option.growwSymbol, (need.get(option.growwSymbol) ?? new Set()).add(day));
      }
    }
    for (const option of options) if (need.has(option.growwSymbol)) wanted.push({ option, days: [...need.get(option.growwSymbol)!].sort() });
  }

  const barsOf = new Map<string, HedgeBar[]>();
  const requests = wanted.flatMap(({ option, days: itsDays }) => weekChunks(itsDays[0], itsDays.at(-1)!).filter((week) => itsDays.some((day) => day >= week.from && day <= week.to)).map((week) => ({ option, ...week })));
  let count = 0; let failed = 0; let lastError = "";
  await pool(requests, 4, async ({ option, from, to }) => {
    try {
      const { candles = [] } = await get<{ candles?: unknown[] }>(deps.transport, "/v1/historical/candles", { exchange, segment: "FNO", groww_symbol: option.growwSymbol, start_time: `${from} 09:15:00`, end_time: `${to} 15:30:00`, candle_interval: "1minute" });
      const bars = candles.flatMap((row): HedgeBar[] => {
        if (!Array.isArray(row)) return [];
        const time = parseCandleTime(row[0]); const [open, high, low, close] = row.slice(1, 5).map(Number);
        return time !== null && [open, high, low, close].every(Number.isFinite) ? [{ time: time + shiftedBy, open, high, low, close, volume: Number(row[5]) || 0, oi: Number(row[6]) || null }] : [];
      });
      barsOf.set(option.growwSymbol, [...(barsOf.get(option.growwSymbol) ?? []), ...bars]);
    } catch (error) { failed += 1; lastError = message(error); }
    progress(`${underlying}: option candles`, ++count, requests.length);
  });
  if (failed) issues.push(`${underlying}: ${failed} of ${requests.length} option requests failed (${lastError})`);
  return days.map((date) => ({
    date, underlying, spot: spotByDay.get(date)!.sort((a, b) => a.time - b.time),
    contracts: wanted.filter((item) => item.days.includes(date)).map(({ option }) => ({
      symbol: option.growwSymbol, type: option.type, strike: option.strike, expiry: option.expiry, lotSize,
      bars: (barsOf.get(option.growwSymbol) ?? []).filter((bar) => istDay(bar.time * 1000) === date).sort((a, b) => a.time - b.time),
    })),
  }));
}

const holder = globalThis as typeof globalThis & { __tradepulseHedge15Backtest?: { job: HedgeBacktestJob | null } };
const store = (holder.__tradepulseHedge15Backtest ??= { job: null });
export const hedgeBacktestStatus = () => store.job;

/** Start the job (one at a time) and return at once; poll hedgeBacktestStatus() for progress and the result. */
export function startHedgeBacktest(input: { sessions: number; config: Hedge15Config; slippagePct: number }, deps: HedgeBacktestDeps = defaultDeps()) {
  if (store.job?.status === "RUNNING") throw new Error("A backtest is already running.");
  const { weekday, minutes } = istClock(deps.now());
  // Its hundreds of requests share Groww's per-minute limit with the live opening trades.
  if (weekday >= 1 && weekday <= 5 && minutes >= 9 * 60 && minutes < 9 * 60 + 45) throw new Error("The backtest is paused from 09:00 to 09:45 IST so it cannot slow down the live hedge. Run it after 09:45.");
  const sessions = (BACKTEST_SESSIONS as readonly number[]).includes(input.sessions) ? input.sessions : 20;
  const config = structuredClone(input.config);
  const job: HedgeBacktestJob = { status: "RUNNING", sessions, startedAt: new Date(deps.now()).toISOString(), finishedAt: null, step: "Starting", done: 0, total: 0, error: null, issues: [], config, result: null };
  store.job = job;
  const finished = (async () => {
    try {
      const days: HedgeBacktestDay[] = [];
      for (const index of config.indices) days.push(...await loadHedgeHistory(index, sessions, config, deps, (step, done, total) => Object.assign(job, { step, done, total }), job.issues));
      if (!days.length) throw new Error(job.issues[0] ?? "Groww returned no history");
      job.result = backtestHedge15(days, config, input.slippagePct);
      job.status = "DONE";
    } catch (error) { Object.assign(job, { status: "FAILED", error: message(error) }); }
    job.finishedAt = new Date(deps.now()).toISOString();
  })();
  return { job, finished };
}
