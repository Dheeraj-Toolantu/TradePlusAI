"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * NIFTY Sweep Reversal (v5.0) desk: CALL on a failed breakdown of PDL / previous 4H low, PUT on a failed
 * breakout of PDH / previous 4H high, with 50 SMA + VWAP + candle + volume gates, a next-candle trigger,
 * 1.5 ATR / 2R feasibility and India VIX + Greeks strike selection. Trades go to the Smart Scalper (paper), or to
 * Groww when the trader armed Sweep Reversal for live auto-trading today (PIN, exact lots).
 */

type Setup = { setupId: string; family: string; direction: string; state: string; code: string | null; reason: string; reference: { level: number; source: string }; sweepExtreme: number | null; sweepRatio: number | null; trigger: number | null; events: Array<{ at: number; state: string; text: string }> };
type Feas = { ok: boolean; code: string | null; reason: string; entry: number; stop: number; risk: number; target: number | null; availableMove: number | null; availableMoveAtr: number | null; rewardRisk: number | null; obstacle: { price: number; label: string } | null };
type Candidate = { candidateId: string; direction: string; tags: string[]; confluence: boolean; feasibility: Feas; regimeNote: string };
type Report = { symbol: string; strike: number; optionType: string; moneyness: string; qualified: boolean; reasons: string[]; ask: number; spreadPct: number; greeks: { delta: number; gamma: number; theta: number; vega: number; source: Record<string, string> }; scenario: { baseNetPerLot: number; ivStressNetPerLot: number; timeStressNetPerLot: number; lossPerLot: number; netRewardRisk: number; thetaCostPct: number } | null; score: number | null };
type Selection = { ok: boolean; code: string; reason: string; regime: string | null; vix: { value: number } | null; deltaBand: [number, number] | null; riskBudget: number; selected: (Report & { lots: number; quantity: number; premiumStop: number; premiumTarget: number; maxLoss: number }) | null; candidates: Report[] };
type Position = { id: string; label: string; entry: number; stop: number | null; target: number | null; quantity: number; status: string; spot?: { entry: number; stop: number; target: number } | null; trail?: { stage?: string } | null };
type Journal = { tradeId: string; entryTime: string; direction: string; tags: string[]; status: string; option: { symbol: string; lots: number; entryPrice: number }; underlying: { entry: number; stop: number; target: number; rewardRisk: number | null }; exitReason?: string; netPnl?: number; selection: { regime: string | null; vix: number | null } };
type Stats = { trades: number; winRate: number | null; net: number; profitFactor: number | null; expectancy: number | null };
type Decision = { at: string; id: string; direction?: string; status: string; code: string | null; text: string };
type AutoTrader = { enabled: boolean; strategy: string; indices: string[]; parallelStrategy?: string | null; parallelEnabled?: boolean; parallelIndices?: string[] };
type Dashboard = {
  settings: { strategy: Record<string, unknown> & { version: string }; selector: Record<string, unknown> };
  lastScanAt: string | null; dataIssue: string | null; vix: { value: number; at: number } | null;
  levels: { pdh: number; pdl: number; pdc: number; previousSessionDate: string } | null;
  references: Array<{ kind: string; level: number; source: string }>; fourHourDisabled: string | null;
  indicators: { close: number | null; atr: number | null; sma: number | null; vwap: number | null; relVolume: number | null; regime: string } | null;
  setups: Setup[]; candidates: Candidate[]; lastSelection: Selection | null; positions: Position[]; journal: Journal[];
  performance: { all: Stats; byFamily: Record<string, Stats>; byDirection: Record<string, Stats> }; decisions: Decision[]; entryWindow: string;
  autoTrader: AutoTrader; running: boolean; error?: string;
};

const TABS = ["Setups", "Strike selection", "Positions", "Performance", "Decisions", "Settings"] as const;
const n = (value: unknown, digits = 2) => { const num = Number(value); return value === null || value === undefined || !Number.isFinite(num) ? "--" : num.toLocaleString("en-IN", { maximumFractionDigits: digits }); };
const ist = (value: unknown) => { const ms = typeof value === "number" ? value : Date.parse(String(value ?? "")); return Number.isFinite(ms) ? new Date(ms + 330 * 60_000).toISOString().slice(11, 16) : "--"; };
const tone = (value: unknown) => (Number(value) > 0 ? "gain" : Number(value) < 0 ? "loss" : "");
const STATE_TONE: Record<string, string> = { SWEEP_WATCH: "warning", RECLAIM_PENDING: "warning", CONFIRMATION: "warning", ENTRY_READY: "gain", POSITION_OPEN: "gain", REJECTED: "loss", INVALIDATED: "loss", EXPIRED: "" };
const STRATEGY_FIELDS: Array<{ key: string; label: string; step: number }> = [
  { key: "minSweepAtr", label: "Min sweep (ATR)", step: 0.05 }, { key: "maxSweepAtr", label: "Max sweep (ATR)", step: 0.05 },
  { key: "minRelativeVolume", label: "Min relative volume", step: 0.1 }, { key: "minCandleBodyRatio", label: "Min body / range", step: 0.05 },
  { key: "minAvailableMoveAtr", label: "Min move (ATR)", step: 0.1 }, { key: "minRewardRisk", label: "Min reward:risk", step: 0.1 },
  { key: "maxChaseAtr", label: "Max chase (ATR)", step: 0.05 }, { key: "setupExpiryCandles", label: "Setup expiry (candles)", step: 1 },
  { key: "maxRiskPerTrade", label: "Max risk / trade ₹", step: 100 }, { key: "maxDailyLoss", label: "Max daily loss ₹", step: 500 },
  { key: "maxTradesPerDay", label: "Max trades / day", step: 1 }, { key: "maxLots", label: "Max lots", step: 1 },
];
const SELECTOR_FIELDS: Array<{ key: string; label: string; step: number }> = [
  { key: "deltaTarget", label: "Delta target", step: 0.01 }, { key: "maxSpreadPct", label: "Max spread %", step: 0.5 },
  { key: "minVolume", label: "Min volume", step: 1000 }, { key: "minOpenInterest", label: "Min OI", step: 1000 },
  { key: "maxThetaCostPct", label: "Max theta cost %", step: 1 }, { key: "minNetRewardRisk", label: "Min net R:R (option)", step: 0.1 },
];

export function SweepReversalPanel({ symbol, onAutoTrader, onMessage }: { symbol: string; onAutoTrader?: (status: unknown) => void; onMessage?: (text: string) => void }) {
  const [data, setData] = useState<Dashboard | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]>("Setups");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ strategy: Record<string, string>; selector: Record<string, string> }>({ strategy: {}, selector: {} });
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/sweep-reversal", { cache: "no-store" });
      const body = await response.json();
      if (!response.ok) { setError(body.error ?? "Load failed"); return; }
      setData(body as Dashboard);
      setError(null);
    } catch { setError("Load failed"); }
  }, []);
  useEffect(() => { void load(); const timer = window.setInterval(() => void load(), 15_000); return () => window.clearInterval(timer); }, [load]);

  const auto = data?.autoTrader;
  const primaryOn = Boolean(auto?.enabled && auto.strategy === "SWEEP_REV");
  const parallelOn = Boolean(auto?.parallelEnabled && auto.parallelStrategy === "SWEEP_REV");
  const autoOn = primaryOn || parallelOn;
  const toggleAuto = useCallback(async (enabled: boolean) => {
    setBusy(true);
    try {
      // As the parallel strategy when it is set as one; otherwise as the auto-trader's primary strategy.
      const body = auto?.parallelStrategy === "SWEEP_REV"
        ? { action: "AUTO_TRADER_PARALLEL", strategy: "SWEEP_REV", enabled, underlying: "NIFTY" }
        : { action: "AUTO_TRADER", strategy: "SWEEP_REV", enabled, underlying: "NIFTY" };
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) { onMessage?.(result.error ?? "Auto-execute update failed"); return; }
      if (result.autoTrader) onAutoTrader?.(result.autoTrader);
      onMessage?.(enabled ? "Sweep Reversal auto-execute ON (NIFTY): confirmed setups go to the Smart Scalper (paper), or to Groww if Sweep Reversal is armed LIVE today, with the VIX / Greeks strike." : "Sweep Reversal auto-execute OFF. An open position is still managed (NIFTY stop, trail, 15:15 exit).");
      await load();
    } finally { setBusy(false); }
  }, [auto?.parallelStrategy, load, onAutoTrader, onMessage]);

  const scan = useCallback(async () => {
    setBusy(true);
    try { const response = await fetch("/api/sweep-reversal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "scan" }) }); const body = await response.json(); if (!response.ok) setError(body.error ?? "Scan failed"); else setData((current) => ({ ...(current ?? {} as Dashboard), ...body })); }
    finally { setBusy(false); }
  }, []);
  const saveConfig = useCallback(async () => {
    const pick = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== "" && Number.isFinite(Number(value))).map(([key, value]) => [key, Number(value)]));
    setBusy(true);
    try {
      const response = await fetch("/api/sweep-reversal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "config", strategy: pick(draft.strategy), selector: pick(draft.selector) }) });
      const body = await response.json();
      if (!response.ok) { setError(body.error ?? "Save failed"); return; }
      setDraft({ strategy: {}, selector: {} });
      onMessage?.(`Sweep Reversal configuration ${body.settings?.strategy?.version ?? ""} saved`);
      await load();
    } finally { setBusy(false); }
  }, [draft, load, onMessage]);

  const sel = data?.lastSelection ?? null;
  const ind = data?.indicators;
  return (
    <div className="pdlbf sweeprev">
      <p className="mi-note">NIFTY only · 5-minute candles · CALL after a sweep below <b>PDL</b> or the <b>previous 4H low</b> reclaims it; PUT after a sweep above <b>PDH</b> or the <b>previous 4H high</b> rejects it. The reclaim candle must close beyond the level, the 50 SMA and VWAP with a strong body and ≥ {n(data?.settings.strategy.minRelativeVolume)}× volume; entry only when the next candle breaks it, with ≥ {n(data?.settings.strategy.minAvailableMoveAtr)} ATR of room to the nearest obstacle and ≥ {n(data?.settings.strategy.minRewardRisk)}R. Stop beyond the sweep, breakeven at +1R, 2× ATR trail from +1.5R, exit {data?.entryWindow.split("exit ")[1] ?? "15:15"}. Strike: India VIX picks the delta band, then the lowest-premium contract passing liquidity, Greeks, theta and IV-stress checks. Paper on the Smart Scalper; <b>live on Groww only when armed</b> (Money → Live, PIN, exact lots) with a Groww stop on the premium and exits on the NIFTY level.</p>
      {symbol !== "NIFTY" ? <p className="warning">Sweep Reversal trades NIFTY only; it keeps watching NIFTY while this page shows {symbol}.</p> : null}
      {error ? <p className="loss">{error}</p> : null}
      <div className={`exec-auto${autoOn ? " on" : ""}`} role="group" aria-label="Sweep Reversal auto-execute">
        <label className="exec-auto-switch"><input type="checkbox" checked={autoOn} disabled={busy || !data} onChange={(event) => void toggleAuto(event.target.checked)} /><span /> <b>Auto-execute on Scalper</b> <small>NIFTY Sweep Reversal · paper unless armed live{parallelOn ? " · running in parallel" : ""}</small></label>
        <span className="exec-auto-status">{data?.dataIssue ? `Data: ${data.dataIssue}` : autoOn ? `Watching NIFTY · last scan ${ist(data?.lastScanAt)} IST · entries ${data?.entryWindow}` : "Off: the read below is informational; nothing is placed."}</span>
        {auto?.enabled && !primaryOn && !parallelOn ? <small className="mi-note">The auto-trader&apos;s primary strategy is {auto.strategy}. Turning this on replaces it; use “Run in parallel” above to keep both.</small> : null}
        <button type="button" onClick={() => void scan()} disabled={busy}>{busy ? "…" : "Scan now"}</button>
      </div>
      <div className="pdlbf-levels">
        <span>PDH <b>{n(data?.levels?.pdh)}</b></span><span>PDL <b>{n(data?.levels?.pdl)}</b></span><span>PDC {n(data?.levels?.pdc)}</span>
        {(data?.references ?? []).filter((ref) => ref.kind === "P4HL" || ref.kind === "P4HH").map((ref) => <span key={`${ref.kind}${ref.source}`}>{ref.kind === "P4HL" ? "4H low" : "4H high"} <b>{n(ref.level)}</b> <small>{ref.source}</small></span>)}
        {data?.fourHourDisabled ? <span className="warning">4H setups off: {data.fourHourDisabled}</span> : null}
        <span>NIFTY {n(ind?.close)} · ATR {n(ind?.atr)} · SMA50 {n(ind?.sma)} · VWAP {n(ind?.vwap)} · RVol {n(ind?.relVolume)} · {ind?.regime ?? "--"}</span>
        <span>India VIX <b>{n(data?.vix?.value)}</b>{sel?.regime ? ` (${sel.regime})` : ""}</span>
      </div>
      <div className="pdlbf-tabs" role="tablist">{TABS.map((item) => <button key={item} type="button" role="tab" aria-selected={tab === item} className={tab === item ? "active" : ""} onClick={() => setTab(item)}>{item}</button>)}</div>

      {tab === "Setups" ? <>
        {(data?.candidates ?? []).map((candidate) => (
          <div key={candidate.candidateId} className="exec-setup">
            <b className={candidate.direction === "PUT" ? "loss" : "gain"}>{candidate.direction} · {candidate.tags.join(" + ")}{candidate.confluence ? " (confluence)" : ""}</b>
            <span>{candidate.feasibility.ok ? "ENTRY READY" : candidate.feasibility.code} · entry {n(candidate.feasibility.entry)} · SL {n(candidate.feasibility.stop)} ({n(candidate.feasibility.risk)} pts) · target {n(candidate.feasibility.target)} {candidate.feasibility.obstacle ? `before ${candidate.feasibility.obstacle.label} ${n(candidate.feasibility.obstacle.price)}` : ""} · move {n(candidate.feasibility.availableMoveAtr)} ATR · {n(candidate.feasibility.rewardRisk)}R · {candidate.feasibility.reason}</span>
          </div>
        ))}
        <table className="pdlbf-table"><thead><tr><th>Setup</th><th>Level</th><th>State</th><th>Sweep</th><th>Trigger</th><th>Last event</th></tr></thead>
          <tbody>{(data?.setups ?? []).length ? data!.setups.map((setup) => (
            <tr key={setup.setupId}><td>{setup.family}</td><td>{n(setup.reference.level)} <small>{setup.reference.source}</small></td><td className={STATE_TONE[setup.state] ?? ""}>{setup.state}{setup.code ? <small> {setup.code}</small> : null}</td><td>{n(setup.sweepExtreme)}{setup.sweepRatio !== null ? ` (${n(setup.sweepRatio)} ATR)` : ""}</td><td>{n(setup.trigger)}</td><td><small>{ist(setup.events.at(-1)?.at)} {setup.events.at(-1)?.text ?? setup.reason}</small></td></tr>
          )) : <tr><td colSpan={6}>No sweep of PDL / PDH / previous 4H levels yet today.</td></tr>}</tbody></table>
      </> : null}

      {tab === "Strike selection" ? (sel ? <>
        <p className={sel.ok ? "gain" : "warning"}>{sel.code}: {sel.reason} · VIX {n(sel.vix?.value)} ({sel.regime ?? "--"}) · delta band {sel.deltaBand ? `${sel.deltaBand[0]}-${sel.deltaBand[1]}` : "--"} · risk budget ₹{n(sel.riskBudget, 0)}</p>
        {sel.selected ? <div className="exec-setup"><b>{sel.selected.symbol} × {sel.selected.lots} lot(s)</b><span>ask ₹{n(sel.selected.ask)} · Δ {n(sel.selected.greeks.delta, 3)} · Γ {n(sel.selected.greeks.gamma, 4)} · Θ {n(sel.selected.greeks.theta)} · V {n(sel.selected.greeks.vega)} · premium SL ₹{n(sel.selected.premiumStop)} · target ₹{n(sel.selected.premiumTarget)} · max loss ₹{n(sel.selected.maxLoss, 0)}</span></div> : null}
        <table className="pdlbf-table"><thead><tr><th>Contract</th><th>Ask</th><th>Spread</th><th>Δ</th><th>Θ</th><th>Net/lot (base · IV · time)</th><th>Loss/lot</th><th>Score</th><th>Why</th></tr></thead>
          <tbody>{sel.candidates.map((item) => <tr key={item.symbol} className={item.qualified ? "" : "muted"}><td>{item.strike} {item.optionType} <small>{item.moneyness}</small></td><td>{n(item.ask)}</td><td>{n(item.spreadPct)}%</td><td>{n(item.greeks.delta, 3)}{item.greeks.source.delta === "MODEL" ? "*" : ""}</td><td>{n(item.greeks.theta)}</td><td>{item.scenario ? `${n(item.scenario.baseNetPerLot, 0)} · ${n(item.scenario.ivStressNetPerLot, 0)} · ${n(item.scenario.timeStressNetPerLot, 0)}` : "--"}</td><td>{n(item.scenario?.lossPerLot, 0)}</td><td>{n(item.score, 0)}</td><td><small>{item.qualified ? "qualified" : item.reasons.join("; ")}</small></td></tr>)}</tbody></table>
        <small className="mi-note">* Greek computed by the Black-Scholes model where the chain does not supply it.</small>
      </> : <p className="mi-note">No strike selection yet: it runs when a setup is entry-ready.</p>) : null}

      {tab === "Positions" ? <table className="pdlbf-table"><thead><tr><th>Position</th><th>Qty</th><th>Entry</th><th>Premium SL</th><th>NIFTY stop</th><th>NIFTY target</th><th>Stage</th><th>Status</th></tr></thead>
        <tbody>{(data?.positions ?? []).length ? data!.positions.map((position) => <tr key={position.id}><td>{position.label}</td><td>{position.quantity}</td><td>{n(position.entry)}</td><td>{n(position.stop)}</td><td>{n(position.spot?.stop)}</td><td>{n(position.spot?.target)}</td><td>{position.trail?.stage ?? "INITIAL"}</td><td>{position.status}</td></tr>) : <tr><td colSpan={8}>No Sweep Reversal position.</td></tr>}</tbody></table> : null}

      {tab === "Performance" ? <>
        <table className="pdlbf-table"><thead><tr><th>Group</th><th>Trades</th><th>Win %</th><th>Net ₹</th><th>Profit factor</th><th>Expectancy ₹</th></tr></thead>
          <tbody>{data ? [["All", data.performance.all], ...Object.entries(data.performance.byDirection), ...Object.entries(data.performance.byFamily)].map(([name, stats]) => { const s = stats as Stats; return <tr key={String(name)}><td>{String(name)}</td><td>{s.trades}</td><td>{n(s.winRate)}</td><td className={tone(s.net)}>{n(s.net)}</td><td>{n(s.profitFactor)}</td><td>{n(s.expectancy)}</td></tr>; }) : null}</tbody></table>
        <table className="pdlbf-table"><thead><tr><th>Time</th><th>Trade</th><th>Option</th><th>NIFTY entry / SL / target</th><th>VIX</th><th>Exit</th><th>Net ₹</th></tr></thead>
          <tbody>{(data?.journal ?? []).map((row) => <tr key={row.tradeId}><td>{row.entryTime.slice(5, 10)} {ist(row.entryTime)}</td><td className={row.direction === "PUT" ? "loss" : "gain"}>{row.direction} {row.tags.join("+")}</td><td>{row.option.symbol} × {row.option.lots} @ {n(row.option.entryPrice)}</td><td>{n(row.underlying.entry)} / {n(row.underlying.stop)} / {n(row.underlying.target)} ({n(row.underlying.rewardRisk)}R)</td><td>{n(row.selection.vix)} {row.selection.regime ?? ""}</td><td>{row.status === "OPEN" ? "open" : row.exitReason ?? "--"}</td><td className={tone(row.netPnl)}>{n(row.netPnl)}</td></tr>)}</tbody></table>
      </> : null}

      {tab === "Decisions" ? <table className="pdlbf-table"><thead><tr><th>Time</th><th>Status</th><th>Code</th><th>Detail</th></tr></thead>
        <tbody>{(data?.decisions ?? []).map((item, index) => <tr key={`${item.at}${index}`}><td>{ist(item.at)}</td><td className={item.status === "ACCEPTED" ? "gain" : item.status === "REJECTED" || item.status === "BLOCKED" ? "loss" : ""}>{item.status}</td><td>{item.code ?? ""}</td><td><small>{item.direction ? `${item.direction} · ` : ""}{item.text}</small></td></tr>)}</tbody></table> : null}

      {tab === "Settings" && data ? <div className="pdlbf-config">
        <p className="mi-note">Configuration version <b>{data.settings.strategy.version}</b>. Any change saves a new version (refused while a position is open).</p>
        <div className="pdlbf-fields">
          {STRATEGY_FIELDS.map((field) => <label key={field.key}>{field.label}<input type="number" step={field.step} value={draft.strategy[field.key] ?? String(data.settings.strategy[field.key] ?? "")} onChange={(event) => setDraft((current) => ({ ...current, strategy: { ...current.strategy, [field.key]: event.target.value } }))} /></label>)}
          {SELECTOR_FIELDS.map((field) => <label key={field.key}>{field.label}<input type="number" step={field.step} value={draft.selector[field.key] ?? String(data.settings.selector[field.key] ?? "")} onChange={(event) => setDraft((current) => ({ ...current, selector: { ...current.selector, [field.key]: event.target.value } }))} /></label>)}
        </div>
        <button type="button" onClick={() => void saveConfig()} disabled={busy || (!Object.keys(draft.strategy).length && !Object.keys(draft.selector).length)}>Save configuration</button>
      </div> : null}
    </div>
  );
}

const STRATEGY_NAMES: Record<string, string> = { PDL_BF: "PDL-BF", VWAP_EMA_SCALP: "VWAP-EMA Scalper", NIFTY_SNIPER: "NIFTY Sniper AI", SWEEP_REV: "NIFTY Sweep Reversal", HEDGE_15M: "15-Min Hedge" };
type ParallelStatus = { enabled: boolean; strategy: string; indices: string[]; parallelStrategy?: string | null; parallelEnabled?: boolean; parallelIndices?: string[]; parallelOpenTrade?: { label: string } | null };

/**
 * Run a second strategy alongside the auto-trader's primary one. Each strategy keeps its own one-trade-at-a-time
 * rule, limits and exits; the Smart Scalper lets the two hold one position each at the same time.
 */
export function ParallelStrategyControl({ autoTrader, symbol, onChange, onMessage }: { autoTrader: ParallelStatus | null; symbol: string; onChange: (status: unknown) => void; onMessage?: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  const primary = autoTrader?.strategy ?? "PDL_BF";
  const current = autoTrader?.parallelStrategy ?? "";
  const send = useCallback(async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "AUTO_TRADER_PARALLEL", ...body }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { onMessage?.(data.error ?? "Parallel strategy update failed"); return; }
      if (data.autoTrader) onChange(data.autoTrader);
    } finally { setBusy(false); }
  }, [onChange, onMessage]);
  const index = current === "SWEEP_REV" || current === "NIFTY_SNIPER" ? "NIFTY" : symbol;
  return (
    <div className={`exec-auto exec-parallel${autoTrader?.parallelEnabled ? " on" : ""}`} role="group" aria-label="Run two strategies in parallel">
      <label>Run in parallel with <b>{STRATEGY_NAMES[primary] ?? primary}</b>{autoTrader?.enabled ? "" : " (primary off)"}:{" "}
        <select value={current} disabled={busy || !autoTrader} onChange={(event) => void send({ strategy: event.target.value || null, enabled: false })}>
          <option value="">Off (one strategy)</option>
          {Object.keys(STRATEGY_NAMES).filter((id) => id !== primary).map((id) => <option key={id} value={id}>{STRATEGY_NAMES[id]}</option>)}
        </select>
      </label>
      {current ? <label className="exec-auto-switch"><input type="checkbox" checked={Boolean(autoTrader?.parallelEnabled)} disabled={busy} onChange={(event) => void send({ strategy: current, enabled: event.target.checked, underlying: index })} /><span /> <b>Auto-execute {STRATEGY_NAMES[current]}</b> <small>{(autoTrader?.parallelIndices ?? []).join(", ") || index} · paper</small></label> : null}
      <span className="exec-auto-status">{current ? autoTrader?.parallelOpenTrade ? `Parallel trade open: ${autoTrader.parallelOpenTrade.label}` : "Both strategies scan every candle; each may hold one Scalper position at a time." : "Pick a second strategy to run alongside the primary one."}</span>
    </div>
  );
}
