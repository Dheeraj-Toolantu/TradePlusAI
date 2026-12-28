"use client";

import { useCallback, useEffect, useState } from "react";
import type { HedgeBacktestJob } from "../../lib/hedge-15m/backtest";

/** Backtest tab of the 15-Min Hedge desk: replays the current settings on past sessions with real option candles. */
const SESSIONS = [10, 20, 40, 60];
const REASONS = { TARGET: "target", STOP: "stop", TIME: "time exit" } as const;
const n = (value: number | null | undefined, digits = 2) => (value === null || value === undefined || !Number.isFinite(value) ? "--" : value.toLocaleString("en-IN", { maximumFractionDigits: digits }));
const rupees = (value: number | null | undefined) => (value === null || value === undefined ? "--" : `${value < 0 ? "−" : ""}₹${n(Math.abs(value), 0)}`);
const ist = (epochS: number) => new Date((epochS + 330 * 60) * 1000).toISOString().slice(11, 16);
const tone = (value: number | null | undefined) => ((value ?? 0) > 0 ? "gain" : (value ?? 0) < 0 ? "loss" : "");

export function Hedge15Backtest({ slippageNote }: { slippageNote: string }) {
  const [job, setJob] = useState<HedgeBacktestJob | null>(null);
  const [sessions, setSessions] = useState(20);
  const [error, setError] = useState<string | null>(null);

  const read = useCallback(async (init?: RequestInit) => {
    try {
      const response = await fetch("/api/hedge-15m/backtest", { cache: "no-store", ...init });
      const body = await response.json();
      if (!response.ok) { setError(body.error ?? "Backtest unavailable"); return; }
      setError(null); setJob(body.job ?? null);
    } catch { setError("Backtest unavailable"); }
  }, []);
  const running = job?.status === "RUNNING";
  useEffect(() => { void read(); }, [read]);
  useEffect(() => { if (!running) return; const timer = window.setInterval(() => void read(), 2_000); return () => window.clearInterval(timer); }, [read, running]);

  const result = job?.result;
  const rows = result ? [...Object.entries(result.byIndex), ["All", result.total] as const] : [];
  const legs = result ? result.total.hedges * 2 : 0;
  return (
    <div className="hedge15-backtest">
      <div className="hedge15-run">
        <label>Trading days <select value={sessions} disabled={running} onChange={(event) => setSessions(Number(event.target.value))}>{SESSIONS.map((item) => <option key={item} value={item}>Last {item}</option>)}</select></label>
        <button type="button" disabled={running} onClick={() => void read({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessions }) })}>{running ? "Running…" : "Run backtest"}</button>
        <small>Uses the saved Settings and Groww&apos;s 1-minute option history. Places no orders.</small>
      </div>
      {error ? <p className="loss" role="alert">{error}</p> : null}
      {running ? <p role="status">{job.step} {job.total ? `${job.done} / ${job.total}` : ""}</p> : null}
      {job?.status === "FAILED" ? <p className="loss" role="alert">Backtest failed: {job.error}</p> : null}
      {result && job ? <>
        <p>Last {job.sessions} trading days · SL {n(job.config.stopPoints)} / target {n(job.config.targetPoints)} points · {job.config.lots} lots a leg · up to {job.config.maxTrades} trades a day per index. Net after charges: <b className={tone(result.total.net)}>{rupees(result.total.net)}</b> if the stop came first in unclear candles, <b className={tone(result.total.netIfTargetFirst)}>{rupees(result.total.netIfTargetFirst)}</b> if the target did.</p>
        {result.total.ambiguousLegs ? <p className="warning">{result.total.ambiguousLegs} of {legs} legs touched the stop and the target within one minute, so the real result lies between those two figures.</p> : null}
        <table className="pdlbf-table"><thead><tr><th>Index</th><th>Hedges</th><th>Win rate</th><th>Net</th><th>Net if target first</th><th>Average</th><th>Charges</th><th>Max drawdown</th><th>Legs: target / stop / time</th></tr></thead>
          <tbody>{rows.map(([name, stats]) => <tr key={name}><td>{name}</td><td>{stats.hedges}</td><td>{stats.winRate === null ? "--" : `${n(stats.winRate, 0)}%`}</td><td className={tone(stats.net)}>{rupees(stats.net)}</td><td className={tone(stats.netIfTargetFirst)}>{rupees(stats.netIfTargetFirst)}</td><td className={tone(stats.average)}>{rupees(stats.average)}</td><td>{rupees(stats.charges)}</td><td>{rupees(stats.maxDrawdown)}</td><td>{stats.exits.target} / {stats.exits.stop} / {stats.exits.time}</td></tr>)}</tbody></table>
        <p><small>Entries by minute (IST): {Object.entries(result.entryMinutes).map(([minute, count]) => `${minute} × ${count}`).join(" · ")}</small></p>
        <div className="hedge15-trades"><table className="pdlbf-table"><thead><tr><th>Entry</th><th>Index</th><th>Legs</th><th>Net</th></tr></thead>
          <tbody>{[...result.trades].reverse().map((trade) => <tr key={`${trade.entryTime}-${trade.underlying}`}><td>{trade.date} {ist(trade.entryTime)}</td><td>{trade.underlying}</td><td>{trade.legs.map((leg) => <div key={leg.symbol}>{n(leg.strike)} {leg.type} × {leg.quantity} · ₹{n(leg.entry)} → ₹{n(leg.exit)} <small>{REASONS[leg.reason]} {ist(leg.exitTime)}{leg.ambiguous ? " (unclear)" : ""}</small></div>)}</td><td className={tone(trade.net)}>{rupees(trade.net)}</td></tr>)}</tbody></table></div>
        {result.skipped.length ? <details><summary>{result.skipped.length} days or entries without a trade</summary><ul>{result.skipped.map((item) => <li key={`${item.date}-${item.underlying}-${item.reason}`}>{item.date} {item.underlying}: {item.reason}</li>)}</ul></details> : null}
        {job.issues.length ? <details open><summary className="warning">{job.issues.length} data problems</summary><ul>{job.issues.map((item) => <li key={item}>{item}</li>)}</ul></details> : null}
        <details><summary>How it is calculated</summary><ul>
          <li>Entry at the open of the first minute in the window where the live strike picker finds a pair; it uses nothing from later in that minute.</li>
          <li>The next trade on an index starts at the first minute after both legs have closed, inside the entry window. Live it can start within the same minute. No new trade after a ₹10,000 loss that day.</li>
          <li>{slippageNote}</li>
          <li>Groww has no past bid / ask, so the spread is the same estimate the live paper trades use. Real spreads just after 09:15 can be wider.</li>
          <li>Stops fill at the stop price. Live exits fill at the price that reaches the stop, which can be lower.</li>
          <li>Today&apos;s lot sizes are used for every past day.</li>
        </ul></details>
      </> : null}
    </div>
  );
}
