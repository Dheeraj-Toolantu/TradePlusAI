"use client";

import { useCallback, useEffect, useState } from "react";
import { Hedge15Backtest } from "./hedge-15m-backtest";

/**
 * 15-Min Opening Hedge desk (paper): in the opening window the server buys one call and one put on NIFTY,
 * BANKNIFTY and SENSEX, on the strikes the smart hedge engine picks, each leg with its own fixed stop and target.
 */
type Leg = { symbol: string; type: "CE" | "PE"; strike: number; premium: number; ask: number; delta: number; entryCost: number; oiShare: number; pointsToTarget: number; pointsToStop: number; lotSize: number };
type Pair = { call: Leg; put: Leg; score: number; beyondWall: string[] };
type Selection = { ok: boolean; reason: string; spot: number; atm: number | null; expectedMove: number | null; best: Pair | null; alternatives: Pair[] };
type Config = { indices: string[]; lots: number; stopPoints: number; targetPoints: number; entryStartMinutes: number; entryEndMinutes: number; holdMinutes: number; maxTrades?: number };
type Position = { id: string; label: string; underlying: string; entry: number; value: number; stop: number | null; target: number | null; quantity: number; pnl: number; exitBy?: string };
type LegRecord = { positionId: string; symbol: string; quantity: number; entry: number; exitPrice?: number; exitReason?: string; netPnl?: number };
type Record15 = { id: string; tradingDate: string; underlying: string; entryTime: string; status: string; legs: LegRecord[]; netPnl: number | null };
type AutoTrader = { enabled: boolean; strategy: string; parallelStrategy?: string | null; parallelEnabled?: boolean };
type Dashboard = {
  config: Config; entryWindow: string; reads: Record<string, { at: string; status: string; text: string; selection: Selection | null }>;
  positions: Position[]; journal: Record15[]; stats: { hedges: number; winRate: number | null; net: number }; autoTrader: AutoTrader;
  live?: { state: string; detail: string | null; alive: boolean; topics: number; lastTickAt: string | null; problem: string | null; spot: Record<string, number | null> };
};

const INDICES = ["NIFTY", "BANKNIFTY", "SENSEX"] as const;
const TABS = ["Strikes", "Open legs", "History", "Backtest", "Settings"] as const;
const FIELDS = [["lots", "Lots per leg", 1], ["stopPoints", "Stop loss (points)", 0.5], ["targetPoints", "Target (points)", 0.5], ["holdMinutes", "Time exit (minutes)", 1], ["maxTrades", "Max trades a day (per index, up to 5)", 1]] as const;
const n = (value: number | null | undefined) => (value === null || value === undefined || !Number.isFinite(value) ? "--" : value.toLocaleString("en-IN", { maximumFractionDigits: 2 }));
const ist = (value: string | undefined, end = 16) => { const ms = Date.parse(value ?? ""); return Number.isFinite(ms) ? new Date(ms + 330 * 60_000).toISOString().slice(11, end) : "--"; };
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const minutesOf = (value: string) => { const [hours, minutes] = value.split(":").map(Number); return hours * 60 + minutes; };
const tone = (value: number | null | undefined) => ((value ?? 0) > 0 ? "gain" : (value ?? 0) < 0 ? "loss" : "");

/** `autoTrader` is the page's live switch state (this panel's own copy is up to 10 seconds old). */
export function Hedge15Panel({ autoTrader, onAutoTrader, onMessage }: { autoTrader: AutoTrader | null; onAutoTrader?: (status: unknown) => void; onMessage?: (text: string) => void }) {
  const [data, setData] = useState<Dashboard | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]>("Strikes");
  const [draft, setDraft] = useState<Partial<Config>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const request = useCallback(async (body?: unknown) => {
    try {
      const response = await fetch("/api/hedge-15m", body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) { setError(result.error ?? "Request failed"); return false; }
      setData(result as Dashboard); setError(null);
      return true;
    } catch { setError("Request failed"); return false; }
  }, []);
  // Legs move with every trade: refresh every 2 seconds while the live feed is in use.
  const everyMs = data?.positions.length || data?.live?.state === "connected" ? 2_000 : 10_000;
  useEffect(() => { void request(); }, [request]);
  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void request(); }, everyMs);
    return () => window.clearInterval(timer);
  }, [request, everyMs]);
  const run = async (body: unknown) => { setBusy(true); try { return await request(body); } finally { setBusy(false); } };

  const auto = autoTrader ?? data?.autoTrader;
  const asParallel = auto?.parallelStrategy === "HEDGE_15M";
  const autoOn = asParallel ? Boolean(auto?.parallelEnabled) : Boolean(auto?.enabled && auto.strategy === "HEDGE_15M");
  const toggleAuto = async (enabled: boolean) => {
    setBusy(true);
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: asParallel ? "AUTO_TRADER_PARALLEL" : "AUTO_TRADER", strategy: "HEDGE_15M", enabled, underlying: "NIFTY" }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) { onMessage?.(result.error ?? "Auto-execute update failed"); return; }
      if (result.autoTrader) onAutoTrader?.(result.autoTrader);
      onMessage?.(enabled ? "15-Min Hedge auto-execute ON (paper): the server buys the call + put hedge in the next entry window." : "15-Min Hedge auto-execute OFF. Open legs keep their stop, target and time exit.");
      await request();
    } catch { onMessage?.("Auto-execute update failed"); } finally { setBusy(false); }
  };

  const live = data?.live;
  const liveText = !live ? "" : live.alive ? `Live feed (WebSocket) connected: ${INDICES.filter((index) => live.spot[index]).map((index) => `${index} ${n(live.spot[index])}`).join(" · ")} · ${live.topics} prices streaming`
    : live.state === "connected" ? "Live feed (WebSocket) connected: waiting for prices" : live.state === "connecting" ? "Live feed (WebSocket): connecting"
      : live.state === "error" || live.problem ? `Live feed (WebSocket) not available: ${live.detail ?? live.problem}. Prices are requested every few seconds instead.`
        : autoOn && data ? `Live feed (WebSocket) opens at ${clock(data.config.entryStartMinutes - 5)} IST on trading days` : "Live feed (WebSocket) is off while the strategy is off";
  const config = data ? { ...data.config, ...draft } : null;
  const valid = config && config.indices.length > 0 && config.entryEndMinutes > config.entryStartMinutes && FIELDS.every(([key]) => Number(config[key]) > 0) && Number(config.maxTrades) <= 5;
  const saveSettings = async () => { if (await run({ action: "config", config: draft })) { setDraft({}); onMessage?.("15-Min Hedge settings saved"); } };

  return (
    <div className="pdlbf hedge15">
      <p className="mi-note">Paper only · up to <b>{n(data?.config.maxTrades ?? 5)} trades</b> a day per index, one after the other. Between <b>{data?.entryWindow ?? "09:15-09:20 IST"}</b> the smart hedge engine picks one <b>call</b> and one <b>put</b> on each index and buys <b>{n(data?.config.lots ?? 3)} lots</b> of both. Every leg has its own stop of <b>{n(data?.config.stopPoints ?? 5)} points</b> and target of <b>{n(data?.config.targetPoints ?? 10)} points</b> from its fill; a leg still open after <b>{n(data?.config.holdMinutes ?? 15)} minutes</b> is closed. The next trade on an index starts once both legs are closed, if the entry window is still open.</p>
      {error ? <p className="loss" role="alert">{error}</p> : null}
      <div className={`exec-auto${autoOn ? " on" : ""}`} role="group" aria-label="15-Min Hedge auto-execute">
        <label className="exec-auto-switch"><input type="checkbox" checked={autoOn} disabled={busy || !data} onChange={(event) => void toggleAuto(event.target.checked)} /><span /> <b>Auto-execute on Scalper</b> <small>{data?.config.indices.join(", ") ?? "NIFTY, BANKNIFTY, SENSEX"} · paper{asParallel ? " · in parallel" : ""}</small></label>
        <span className="exec-auto-status">{autoOn ? `On: the server buys on the first trades after ${data ? clock(data.config.entryStartMinutes) : "09:15"} IST (window ${data?.entryWindow}), also with this page closed.` : "Off: nothing is placed. Turn this on before 09:15."}</span>
        {auto?.enabled && auto.strategy !== "HEDGE_15M" && !asParallel ? <small className="mi-note">Turning this on replaces the current auto-trader strategy ({auto.strategy}). Use “Run in parallel” above to keep both.</small> : null}
        <small role="status" aria-label="Live feed" className={live?.alive ? "gain" : live && (live.state === "error" || live.problem) ? "warning" : ""}>{liveText}</small>
        <button type="button" onClick={() => void run({ action: "preview" })} disabled={busy}>{busy ? "…" : "Preview strikes now"}</button>
      </div>
      <div className="pdlbf-tabs" role="tablist">{TABS.map((item) => <button key={item} type="button" role="tab" aria-selected={tab === item} className={tab === item ? "active" : ""} onClick={() => setTab(item)}>{item}{item === "Open legs" && data?.positions.length ? ` (${data.positions.length})` : ""}</button>)}</div>

      {tab === "Strikes" ? INDICES.map((index) => {
        const read = data?.reads[index];
        const pair = read?.selection?.best;
        return (
          <section key={index} aria-label={`${index} hedge`}>
            <p><b>{index}</b>{" "}{read ? <><span className={read.status === "PLACED" ? "gain" : read.status === "BLOCKED" ? "loss" : "warning"}>{read.status}</span> <small>{ist(read.at)} IST · {read.text}</small></> : <small>No strikes picked yet: they are picked in the entry window, or with “Preview strikes now”.</small>}</p>
            {pair ? <table className="pdlbf-table"><thead><tr><th>Leg</th><th>Premium</th><th>Qty</th><th>Delta</th><th title="Premium points lost to spread and slippage at the fill: part of the stop is used up at once">Entry cost</th><th>{index} move to target</th><th>{index} move to stop</th><th>OI</th></tr></thead>
              <tbody>{[pair.call, pair.put].map((leg) => <tr key={leg.symbol}><td className={leg.type === "CE" ? "gain" : "loss"}>BUY {n(leg.strike)} {leg.type}</td><td>₹{n(leg.premium)}</td><td>{leg.lotSize * (data?.config.lots ?? 3)}</td><td>{n(leg.delta)}</td><td>{n(leg.entryCost)} pts</td><td>{n(leg.pointsToTarget)}</td><td>{n(leg.pointsToStop)}</td><td>{Math.round(leg.oiShare * 100)}%</td></tr>)}</tbody></table> : null}
            {pair?.beyondWall.length ? <small className="warning">{pair.beyondWall.join("; ")}</small> : null}
          </section>
        );
      }) : null}

      {tab === "Open legs" ? <table className="pdlbf-table"><thead><tr><th>Leg</th><th>Qty</th><th>Entry</th><th>LTP</th><th>Stop</th><th>Target</th><th>Time exit</th><th>P&amp;L</th></tr></thead>
        <tbody>{data?.positions.length ? data.positions.map((position) => <tr key={position.id}><td>{position.label}</td><td>{position.quantity}</td><td>₹{n(position.entry)}</td><td>₹{n(position.value)}</td><td>₹{n(position.stop)}</td><td>₹{n(position.target)}</td><td>{ist(position.exitBy)}</td><td className={tone(position.pnl)}>₹{n(position.pnl)}</td></tr>) : <tr><td colSpan={8}>No open hedge legs.</td></tr>}</tbody></table> : null}

      {tab === "History" ? <>
        <p className="mi-note">{data?.stats.hedges ?? 0} closed hedges · win rate {data?.stats.winRate === null || !data ? "--" : `${n(data.stats.winRate)}%`} · net <b className={tone(data?.stats.net)}>₹{n(data?.stats.net)}</b> after charges</p>
        <table className="pdlbf-table"><thead><tr><th>Date</th><th>Index</th><th>Legs</th><th>Net</th></tr></thead>
          <tbody>{data?.journal.length ? data.journal.map((row) => <tr key={row.id}><td>{row.tradingDate} {ist(row.entryTime, 19)}</td><td>{row.underlying}</td><td>{row.legs.length ? row.legs.map((leg) => <div key={leg.positionId}>{leg.symbol} × {leg.quantity} · ₹{n(leg.entry)} → {leg.exitPrice === undefined ? "open" : `₹${n(leg.exitPrice)}`} <small>{leg.exitReason?.replaceAll("_", " ").toLowerCase()}</small></div>) : <small>cancelled: one leg was refused</small>}</td><td className={tone(row.netPnl)}>{row.netPnl === null ? row.status.toLowerCase() : `₹${n(row.netPnl)}`}</td></tr>) : <tr><td colSpan={4}>No hedges yet.</td></tr>}</tbody></table>
      </> : null}

      {tab === "Backtest" ? <Hedge15Backtest slippageNote="Every buy and sell includes the paper slippage (0.3% unless changed on the server), brokerage, taxes and exchange charges." /> : null}

      {tab === "Settings" && config ? <div className="pdlbf-config">
        <div className="pdlbf-fields">
          {FIELDS.map(([key, label, step]) => <label key={key}>{label}<input type="number" min={step} max={key === "maxTrades" ? 5 : undefined} step={step} value={config[key] || ""} onChange={(event) => setDraft((current) => ({ ...current, [key]: Number(event.target.value) }))} /></label>)}
          {([["entryStartMinutes", "Entry from (IST)"], ["entryEndMinutes", "Entry until (IST)"]] as const).map(([key, label]) => <label key={key}>{label}<input type="time" min="09:15" max="15:20" value={clock(config[key])} onChange={(event) => { if (event.target.value) setDraft((current) => ({ ...current, [key]: minutesOf(event.target.value) })); }} /></label>)}
          {INDICES.map((index) => <label key={index}><span><input type="checkbox" checked={config.indices.includes(index)} onChange={(event) => setDraft((current) => ({ ...current, indices: INDICES.filter((item) => (item === index ? event.target.checked : config.indices.includes(item))) }))} /> {index}</span></label>)}
        </div>
        <button type="button" onClick={() => void saveSettings()} disabled={busy || !valid || !Object.keys(draft).length}>Save settings</button>
      </div> : null}
    </div>
  );
}
