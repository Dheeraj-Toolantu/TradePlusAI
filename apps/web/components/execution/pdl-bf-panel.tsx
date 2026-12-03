"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

/**
 * PDL-BF (Previous Day Low Breakdown Failure) desk: the default strategy of the auto-trader.
 * Auto-execute per index, configuration, and the spec section 9 views: active scanner, confirmed
 * signals, open positions, strategy performance, the trade journal (CSV export) and alerts.
 */

type Row = { underlying: string; symbol: string; optionType: string; strike: number; expiry: string; pdl: number | null; ltp: number | null; breakdownLow: number | null; state: string; note: string; updatedAt: string; previousSessionDate: string | null; p4hl?: number | null; levelKind?: string | null };
type Signal = { setupId: string; symbol: string; optionType: string; strike: number; expiry: string; pdl: number; levelKind?: string; level?: number; breakdownTime: string | null; breakdownPrice: number | null; lowestAfterBreakdown: number | null; breakdownDepthPct: number | null; confirmation: { time: string; open: number; high: number; low: number; close: number; volume: number } | null; entryReference: number | null; stopLoss: number | null; target: number | null; riskReward: number; validation: string; state: string };
type Position = { id: string; label: string; entry: number; value: number; stop: number | null; target: number | null; quantity: number; pnl: number; status: string; state: string; openedAt: string; underlying: string };
type Journal = Record<string, string | number | null> & { tradeId: string; status: string; symbol: string };
type Group = { trades: number; wins: number; netPnl: number; winRate: number };
type Performance = {
  totalBreakdowns: number; confirmedSignals: number; today: { breakdowns: number; confirmed: number }; executedTrades: number; openTrades: number; winningTrades: number; losingTrades: number;
  winRate: number; averageWin: number; averageLoss: number; profitFactor: number | null; grossPnl: number; charges: number; netPnl: number; maxDrawdown: number; maxConsecutiveLosses: number;
  averageHoldingMinutes: number; averageR: number; byOptionType: Record<string, Group>; byExpiry: Record<string, Group>; byWeekday: Record<string, Group>; byOutcome: Record<string, number>; byLevel?: Record<string, Group>; byTrade?: Record<string, Group>;
};
type Alert = { at: string; level: string; type: string; text: string };
type Config = Record<string, unknown> & { underlyings: string[]; optionTypes: string[]; entryStartMinutes: number; entryEndMinutes: number };
type AutoTrader = { enabled: boolean; strategy: string; indices: string[]; lastByIndex: Record<string, { status: string; text: string; at: string }>; openTrade: { label: string; stop: number | null; target: number | null } | null };
type ScaleOut = { t1Points: number; t2Points: number; trailPoints: number };
type Dashboard = { strikeSelection?: Record<string, string>; config: Config; scanner: Record<string, Row[]>; signals: Signal[]; positions: Position[]; journal: Journal[]; performance: Performance; alerts: Alert[]; autoTrader: AutoTrader; entryWindow: string; lastScanAt: Record<string, string> };
type Backtest = { underlying: string; contracts: number; days: string[]; breakdowns: number; confirmedSetups: number; trades: Journal[]; performance: Performance; assumptions: string[]; skipped: Array<{ reason: string }>; error?: string };

const INDICES = ["NIFTY", "BANKNIFTY", "SENSEX"];
const TABS = ["Scanner", "Signals", "Positions", "Performance", "Journal", "Alerts"] as const;
const n = (value: unknown, digits = 2) => { const num = Number(value); return value === null || value === undefined || value === "" || !Number.isFinite(num) ? "--" : num.toLocaleString("en-IN", { maximumFractionDigits: digits }); };
const ist = (iso: unknown, withDate = false) => { const ms = Date.parse(String(iso ?? "")); if (!Number.isFinite(ms)) return "--"; const text = new Date(ms + 330 * 60_000).toISOString(); return withDate ? `${text.slice(5, 10)} ${text.slice(11, 16)}` : text.slice(11, 16); };
const tone = (value: unknown) => (Number(value) > 0 ? "gain" : Number(value) < 0 ? "loss" : "");
const hhmm = (minutes: unknown) => { if (typeof minutes === "string" && minutes.includes(":")) return minutes; const m = Number(minutes); return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
const DEFAULT_SCALE: Record<string, ScaleOut> = { NIFTY: { t1Points: 15, t2Points: 25, trailPoints: 15 }, SENSEX: { t1Points: 20, t2Points: 40, trailPoints: 20 }, BANKNIFTY: { t1Points: 20, t2Points: 40, trailPoints: 20 } };
const scaleOf = (config: Config | null | undefined, underlying: string): ScaleOut => ({ ...DEFAULT_SCALE[underlying], ...((config?.scaleOut as Record<string, ScaleOut> | undefined)?.[underlying] ?? {}) });
/** Which level a setup / trade came from (older rows predate the 4H level and are PDL). */
const LEVEL_LABEL = (kind: unknown) => (kind === "P4HL" ? "4H low" : "PDL");
const STATE_TONE: Record<string, string> = { WAITING_FOR_RECOVERY: "warning", BREAKDOWN_DETECTED: "warning", CONFIRMED: "gain", ENTRY_PENDING: "gain", POSITION_OPEN: "gain", TARGET_HIT: "gain", STOPLOSS_HIT: "loss", INVALIDATED: "loss", EXPIRED: "", EXCLUDED: "" };

const FIELDS: Array<{ key: string; label: string; step?: number; hint: string }> = [
  { key: "maxRiskPerTrade", label: "Max risk / trade ₹", step: 100, hint: "Quantity = floor(max risk ÷ (entry − SL)), rounded down to whole lots (charges and slippage at the stop included)." },
  { key: "maxTradesPerDay", label: "Max trades / day", step: 1, hint: "New PDL-BF entries per day." },
  { key: "maxDailyLoss", label: "Max daily loss ₹", step: 500, hint: "No new entries after this realised loss today." },
  { key: "maxLots", label: "Max lots", step: 1, hint: "Upper bound on lots (risk sizes down, never up)." },
  { key: "strikesAroundAtm", label: "Strikes ± ATM", step: 1, hint: "Contracts scanned each side of the ATM strike (nearest expiry)." },
  { key: "minPremium", label: "Min premium ₹", step: 5, hint: "" },
  { key: "maxPremium", label: "Max premium ₹", step: 10, hint: "" },
  { key: "minVolume", label: "Min volume", step: 1000, hint: "Units traded today." },
  { key: "minOpenInterest", label: "Min OI", step: 1000, hint: "0 = off." },
  { key: "maxSpreadPct", label: "Max spread %", step: 0.5, hint: "Bid-ask spread / premium." },
  { key: "maxEntryGapPct", label: "Max entry gap %", step: 0.5, hint: "Skip when the next candle's price is this far above the confirmation close." },
  { key: "setupTimeoutCandles", label: "Setup timeout (candles)", step: 1, hint: "0 = valid all day (default): a breakdown waits for its recovery close until the session ends. Otherwise it must recover within this many 5-minute candles." },
  { key: "maxBreakdownDepthPct", label: "Invalidate if deeper than %", step: 5, hint: "A collapse this far below PDL invalidates the setup." },
  { key: "minBreakdownDepthPct", label: "Min breakdown depth %", step: 0.5, hint: "0 = record only (spec 17 A)." },
];

/** `embedded`: rendered inside the execution page's strategy card (which supplies the title). */
export function PdlBfPanel({ embedded = false }: { embedded?: boolean } = {}) {
  const [data, setData] = useState<Dashboard | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]>("Scanner");
  const [index, setIndex] = useState("NIFTY");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [draft, setDraft] = useState<Config | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  const [backtest, setBacktest] = useState<Backtest | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/pdl-bf", { cache: "no-store" });
      if (response.ok) setData(await response.json() as Dashboard);
    } catch { /* keep the last view */ }
  }, []);
  useEffect(() => { void load(); const timer = setInterval(() => void load(), 15_000); return () => clearInterval(timer); }, [load]);
  useEffect(() => { if (data && !draft) setDraft(data.config); }, [data, draft]);

  const auto = data?.autoTrader;
  const scaleText = (underlying: string) => { const scale = scaleOf(data?.config, underlying); return `+${scale.t1Points} / +${scale.t2Points}, trail ${scale.trailPoints}`; };
  const autoOn = (underlying: string) => Boolean(auto?.enabled && auto.strategy === "PDL_BF" && auto.indices.includes(underlying));
  const toggle = useCallback(async (underlying: string, enabled: boolean) => {
    setBusy(true);
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "AUTO_TRADER", underlying, enabled, strategy: "PDL_BF" }) });
      const body = await response.json();
      setMessage(response.ok ? (enabled ? "Auto-execute ON (NIFTY, BANKNIFTY, SENSEX, as the PDL-BF index list allows): after every 1-minute close the server places trade 2 (3 lots) on a 1-minute close back above the level and trade 1 (1 lot) on the 5-minute close, on the best strike, through the Smart Scalper (paper)." : "Auto-execute off for PDL-BF.") : String(body.error ?? "Update failed"));
      await load();
    } finally { setBusy(false); }
  }, [load]);

  const saveConfig = useCallback(async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const response = await fetch("/api/pdl-bf", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "config", config: draft }) });
      const body = await response.json();
      if (response.ok) { setDraft(body.config); setMessage("PDL-BF configuration saved (applies to the next scan)."); await load(); } else setMessage(String(body.error ?? "Save failed"));
    } finally { setBusy(false); }
  }, [draft, load]);

  const runBacktest = useCallback(async () => {
    setBusy(true); setBacktest(null); setMessage(`Replaying recent days of ${index} ATM contracts…`);
    try {
      const response = await fetch("/api/pdl-bf", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "backtest", underlying: index }) });
      const body = await response.json() as Backtest;
      if (response.ok) { setBacktest(body); setMessage(""); } else setMessage(String(body.error ?? "Backtest failed"));
    } finally { setBusy(false); }
  }, [index]);

  const rows = data?.scanner?.[index] ?? [];
  const perf = data?.performance;
  const counts = useMemo(() => rows.reduce<Record<string, number>>((acc, row) => { acc[row.state] = (acc[row.state] ?? 0) + 1; return acc; }, {}), [rows]);

  return (
    <article className={embedded ? "pdl-bf pdl-bf-embedded" : "mi-card pdl-bf"}>
      <header className="pdl-bf-head">
        <div>
          {embedded ? null : <><span className="algo-kicker">DEFAULT STRATEGY · PAPER · 5-MINUTE · PDL 1:{String(data?.config?.riskReward ?? 2)} · 4H 1:{String(data?.config?.fourHourRiskReward ?? 1.5)}</span>
          <h2>PDL-BF · Previous Day Low Breakdown Failure</h2></>}
          <p className="mi-note">Each option contract&apos;s own lows: the previous-day low (PDL, target 1:{String(data?.config?.riskReward ?? 2)}){data?.config?.fourHourEnabled === false ? "" : <> and the previous 4-hour candle&apos;s low (4H candles 09:15-13:15 and 13:15-15:30, target 1:{String(data?.config?.fourHourRiskReward ?? 1.5)})</>}. Breach below the level → wait (no entry) → BUY on the next candle via the Smart Scalper, SL = the confirmation candle&apos;s low. <b>Two trades on one strike:</b> trade 1 = {String(data?.config?.trade1Lots ?? 1)} lot on a 5m close back above the level (R:R target); {data?.config?.trade2Enabled === false ? "trade 2 is off" : <>trade 2 = {String(data?.config?.trade2Lots ?? 3)} lots on a 1m close back above it: 1 lot at +T1 points (stop → breakeven), 1 lot at +T2 points or breakeven, the last lot trailed, never below breakeven (NIFTY {scaleText("NIFTY")}, SENSEX {scaleText("SENSEX")}, BANKNIFTY {scaleText("BANKNIFTY")})</>}. Strike = the confirmed one with the best delta / gamma / theta, one per index; {data?.config?.indexMode === "ALL" ? "every index trades" : "only the index that confirms first trades until its trades exit"}. Entries {data?.entryWindow ?? "--"}; square-off 15:30.</p>
          {data?.strikeSelection && Object.keys(data.strikeSelection).length ? <p className="mi-note">Strike choice: {Object.entries(data.strikeSelection).map(([underlying, text]) => `${underlying}: ${text}`).join(" · ")}</p> : null}
        </div>
        <div className="pdl-bf-auto">
          <label className="exec-auto-switch" title="One switch for NIFTY, BANKNIFTY and SENSEX; Settings → Indices and Index mode choose which trade">
            <input type="checkbox" disabled={busy} checked={INDICES.some(autoOn)} onChange={(event) => void toggle(index, event.target.checked)} /><span /> <b>Auto-execute</b>
          </label>
          <small className="mi-note">{auto?.enabled && auto.strategy !== "PDL_BF" ? `The auto-trader is running ${auto.strategy} on ${auto.indices.join(", ")}; switching an index on here moves it to PDL-BF.` : auto?.openTrade ? `Open: ${auto.openTrade.label} · SL ₹${n(auto.openTrade.stop)} · T ₹${n(auto.openTrade.target)}` : INDICES.filter(autoOn).map((underlying) => `${underlying}: ${auto?.lastByIndex?.[underlying]?.text ?? "watching"}`).join(" · ") || "Auto-execute is off: setups are scanned and shown, not placed."}</small>
        </div>
      </header>

      {message ? <p className="mi-note">{message}</p> : null}

      <div className="pdl-bf-tabs" role="tablist">
        {TABS.map((item) => <button key={item} type="button" role="tab" aria-selected={tab === item} className={tab === item ? "on" : ""} onClick={() => setTab(item)}>{item}{item === "Signals" && data?.signals.length ? ` (${data.signals.length})` : item === "Positions" && data?.positions.length ? ` (${data.positions.length})` : item === "Journal" && data?.journal.length ? ` (${data.journal.length})` : ""}</button>)}
        <span className="pdl-bf-spacer" />
        <select aria-label="Index" value={index} onChange={(event) => setIndex(event.target.value)}>{INDICES.map((item) => <option key={item}>{item}</option>)}</select>
        <button type="button" onClick={() => setShowConfig((value) => !value)}>{showConfig ? "Hide settings" : "Settings"}</button>
        <button type="button" disabled={busy} onClick={() => void runBacktest()} title="Replay the last trading days of the current ATM contracts (a quick check, not the 6-12 month evaluation)">Replay recent days</button>
      </div>

      {showConfig && draft ? (
        <div className="pdl-bf-config">
          {FIELDS.map((field) => (
            <label key={field.key} title={field.hint}>{field.label}<input type="number" step={field.step} value={String(draft[field.key] ?? "")} onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value === "" ? "" : Number(event.target.value) })} /></label>
          ))}
          <label>Entry from<input type="time" value={hhmm(draft.entryStartMinutes)} onChange={(event) => setDraft({ ...draft, entryStartMinutes: event.target.value as unknown as number })} /></label>
          <label>Entry until<input type="time" value={hhmm(draft.entryEndMinutes)} onChange={(event) => setDraft({ ...draft, entryEndMinutes: event.target.value as unknown as number })} /></label>
          <label title="When several contracts confirm together">Ranking<select value={String(draft.ranking)} onChange={(event) => setDraft({ ...draft, ranking: event.target.value })}>{["RELATIVE_VOLUME", "VOLUME", "SPREAD", "RECOVERY_STRENGTH", "BREAKDOWN_DEPTH", "RECOVERY_SPEED", "OPEN_INTEREST"].map((item) => <option key={item}>{item}</option>)}</select></label>
          <label>Option types<select value={draft.optionTypes.join("+")} onChange={(event) => setDraft({ ...draft, optionTypes: event.target.value.split("+") })}><option value="CE+PE">CE and PE</option><option value="CE">CE only</option><option value="PE">PE only</option></select></label>
          <label title="Also trade breakdown failures of the previous 4-hour candle's low">Previous 4H low<select value={draft.fourHourEnabled === false ? "0" : "1"} onChange={(event) => setDraft({ ...draft, fourHourEnabled: event.target.value === "1" })}><option value="1">Traded</option><option value="0">Off</option></select></label>
          <label title="Target = entry + this × risk, for previous-4H-low setups">4H target R:R<input type="number" step={0.25} value={String(draft.fourHourRiskReward ?? 1.5)} onChange={(event) => setDraft({ ...draft, fourHourRiskReward: event.target.value === "" ? "" : Number(event.target.value) })} /></label>
          <label title="Disabled by default: one setup per contract per day">Re-entry<select value={draft.reEntry ? "1" : "0"} onChange={(event) => setDraft({ ...draft, reEntry: event.target.value === "1" })}><option value="0">Disabled</option><option value="1">Enabled</option></select></label>
          <label title="A candle that dips below PDL and closes back above it confirms itself (the breach came first, intrabar)">Same-candle sweep<select value={draft.allowSameCandleConfirmation ? "1" : "0"} onChange={(event) => setDraft({ ...draft, allowSameCandleConfirmation: event.target.value === "1" })}><option value="1">Confirms</option><option value="0">Needs a later candle</option></select></label>
          <label title="FIRST_CONFIRMED: the index whose setup confirms first trades, the others wait until its trades exit. ALL: every index at the same time, one strike each">Index mode<select value={String(draft.indexMode ?? "FIRST_CONFIRMED")} onChange={(event) => setDraft({ ...draft, indexMode: event.target.value })}><option value="FIRST_CONFIRMED">First to confirm</option><option value="ALL">All indices together</option></select></label>
          <label title="Trade 1: lots on the 5-minute confirmation">Trade 1 lots (5m)<input type="number" step={1} min={1} value={String(draft.trade1Lots ?? 1)} onChange={(event) => setDraft({ ...draft, trade1Lots: Number(event.target.value) })} /></label>
          <label title="Trade 2: lots on the 1-minute confirmation (scale-out)">Trade 2 (1m)<select value={draft.trade2Enabled === false ? "0" : "1"} onChange={(event) => setDraft({ ...draft, trade2Enabled: event.target.value === "1" })}><option value="1">On</option><option value="0">Off</option></select></label>
          <label title="Trade 2 lots: 1 at T1, 1 at T2, the rest trailed">Trade 2 lots<input type="number" step={1} min={1} value={String(draft.trade2Lots ?? 3)} onChange={(event) => setDraft({ ...draft, trade2Lots: Number(event.target.value) })} /></label>
          {INDICES.map((underlying) => (["t1Points", "t2Points", "trailPoints"] as const).map((key) => (
            <label key={`${underlying}-${key}`} title={key === "t1Points" ? "Trade 2: book 1 lot this many premium points above the fill, then the stop goes to breakeven" : key === "t2Points" ? "Trade 2: book the second lot this many points above the fill (or it exits at breakeven)" : "Trade 2: the last lot trails this many points under its best premium, never below breakeven"}>{underlying} {key === "t1Points" ? "T1 pts" : key === "t2Points" ? "T2 pts" : "trail pts"}<input type="number" step={1} value={String(scaleOf(draft, underlying)[key])} onChange={(event) => setDraft({ ...draft, scaleOut: { ...(draft.scaleOut as Record<string, ScaleOut> ?? {}), [underlying]: { ...scaleOf(draft, underlying), [key]: Number(event.target.value) } } })} /></label>
          )))}
          <label title="Strike selection: |delta| a confirmed strike must have">Min |delta|<input type="number" step={0.05} value={String(draft.minDelta ?? 0.3)} onChange={(event) => setDraft({ ...draft, minDelta: Number(event.target.value) })} /></label>
          <label title="Strike selection: |delta| a confirmed strike must have">Max |delta|<input type="number" step={0.05} value={String(draft.maxDelta ?? 0.7)} onChange={(event) => setDraft({ ...draft, maxDelta: Number(event.target.value) })} /></label>
          <label title="Indices PDL-BF scans and trades">Indices<select value={draft.underlyings.join("+")} onChange={(event) => setDraft({ ...draft, underlyings: event.target.value.split("+") })}>{["NIFTY", "BANKNIFTY", "SENSEX", "NIFTY+BANKNIFTY", "NIFTY+BANKNIFTY+SENSEX"].map((item) => <option key={item} value={item}>{item.replaceAll("+", ", ")}</option>)}</select></label>
          <button type="button" disabled={busy} onClick={() => void saveConfig()}>Save settings</button>
        </div>
      ) : null}

      {backtest ? (
        <div className="pdl-bf-backtest mi-note">
          <b>Replay {backtest.underlying}</b> · {backtest.days.join(", ") || "no days"} · {backtest.contracts} contracts · breakdowns {backtest.breakdowns} · confirmed {backtest.confirmedSetups} · trades {backtest.performance.executedTrades} · win {n(backtest.performance.winRate)}% · net <span className={tone(backtest.performance.netPnl)}>₹{n(backtest.performance.netPnl)}</span> · PF {n(backtest.performance.profitFactor)} · max DD ₹{n(backtest.performance.maxDrawdown)}
          <ul>{backtest.assumptions.map((item) => <li key={item}>{item}</li>)}</ul>
        </div>
      ) : null}

      {tab === "Scanner" ? (
        <>
          <p className="mi-note">{rows.length ? `${rows.length} contracts · ${Object.entries(counts).map(([state, count]) => `${state.replaceAll("_", " ").toLowerCase()} ${count}`).join(" · ")} · scanned ${ist(data?.lastScanAt?.[index])} IST` : "No scan yet for this index (needs market hours and the Groww feed)."}</p>
          <div className="mi-table-wrap"><table className="pdl-bf-table"><thead><tr><th>Type</th><th>Strike</th><th>Expiry</th><th>PDL</th><th>4H low</th><th>LTP</th><th>Breakdown low</th><th>State</th><th>Updated</th><th>Note</th></tr></thead>
            <tbody>{rows.map((row) => <tr key={row.symbol}><td>{row.optionType}</td><td>{row.strike}</td><td>{row.expiry}</td><td>{n(row.pdl)}</td><td>{n(row.p4hl)}</td><td className={row.ltp && ((row.pdl && row.ltp < row.pdl) || (row.p4hl && row.ltp < row.p4hl)) ? "loss" : ""}>{n(row.ltp)}</td><td>{n(row.breakdownLow)}</td><td className={STATE_TONE[row.state] ?? ""}>{row.state.replaceAll("_", " ")}{row.levelKind && row.state !== "SCANNING" && row.state !== "EXCLUDED" ? <small> ({LEVEL_LABEL(row.levelKind)})</small> : null}</td><td>{ist(row.updatedAt)}</td><td className="pdl-bf-note">{row.note}</td></tr>)}</tbody></table></div>
        </>
      ) : null}

      {tab === "Signals" ? (
        <div className="mi-table-wrap"><table className="pdl-bf-table"><thead><tr><th>Contract</th><th>Level</th><th>Breakdown</th><th>Low after</th><th>Confirmation (O/H/L/C)</th><th>At</th><th>Entry ref</th><th>SL</th><th>Target</th><th>R:R</th><th>State</th><th>Validation</th></tr></thead>
          <tbody>{(data?.signals ?? []).map((signal) => <tr key={signal.setupId}><td>{signal.symbol}</td><td>{LEVEL_LABEL(signal.levelKind)} {n(signal.level ?? signal.pdl)}</td><td>{ist(signal.breakdownTime)} @ {n(signal.breakdownPrice)}</td><td>{n(signal.lowestAfterBreakdown)} <small>({n(signal.breakdownDepthPct)}%)</small></td><td>{signal.confirmation ? `${n(signal.confirmation.open)} / ${n(signal.confirmation.high)} / ${n(signal.confirmation.low)} / ${n(signal.confirmation.close)}` : "--"}</td><td>{ist(signal.confirmation?.time)}</td><td>{n(signal.entryReference)}</td><td className="loss">{n(signal.stopLoss)}</td><td className="gain">{n(signal.target)}</td><td>1:{signal.riskReward}</td><td className={STATE_TONE[signal.state] ?? ""}>{signal.state.replaceAll("_", " ")}</td><td className="pdl-bf-note">{signal.validation}</td></tr>)}</tbody></table>
          {!data?.signals.length ? <p className="mi-note">No confirmed breakdown failures today.</p> : null}</div>
      ) : null}

      {tab === "Positions" ? (
        <div className="mi-table-wrap"><table className="pdl-bf-table"><thead><tr><th>Contract</th><th>Entry</th><th>LTP</th><th>SL</th><th>Target</th><th>Qty</th><th>Unrealised P&amp;L</th><th>Opened</th><th>Status</th></tr></thead>
          <tbody>{(data?.positions ?? []).map((position) => <tr key={position.id}><td>{position.label}</td><td>{n(position.entry)}</td><td>{n(position.value)}</td><td className="loss">{n(position.stop)}</td><td className="gain">{n(position.target)}</td><td>{position.quantity}</td><td className={tone(position.pnl)}>₹{n(position.pnl)}</td><td>{ist(position.openedAt)}</td><td>{position.state.replaceAll("_", " ")}</td></tr>)}</tbody></table>
          {!data?.positions.length ? <p className="mi-note">No open PDL-BF position. Paper fills are complete and immediate; exits are managed on the server (SL / target / 15:30 square-off), also with this page closed.</p> : null}</div>
      ) : null}

      {tab === "Performance" && perf ? (
        <div className="pdl-bf-perf">
          <div className="exec-calcs">
            <span>Breakdowns <b>{perf.totalBreakdowns}</b> <small>today {perf.today.breakdowns}</small></span>
            <span>Confirmed signals <b>{perf.confirmedSignals}</b> <small>today {perf.today.confirmed}</small></span>
            <span>Executed trades <b>{perf.executedTrades}</b> <small>{perf.openTrades} open</small></span>
            <span>Win / loss <b>{perf.winningTrades} / {perf.losingTrades}</b> <small>{n(perf.winRate)}%</small></span>
            <span>Avg win / loss <b><span className="gain">₹{n(perf.averageWin)}</span> / <span className="loss">₹{n(perf.averageLoss)}</span></b></span>
            <span>Profit factor <b>{perf.profitFactor === null ? "∞" : n(perf.profitFactor)}</b> <small>avg {n(perf.averageR)}R</small></span>
            <span>Net P&amp;L after costs <b className={tone(perf.netPnl)}>₹{n(perf.netPnl)}</b> <small>gross ₹{n(perf.grossPnl)} · charges ₹{n(perf.charges)}</small></span>
            <span>Max drawdown <b className="loss">₹{n(perf.maxDrawdown)}</b> <small>{perf.maxConsecutiveLosses} losses in a row max</small></span>
            <span>Avg holding <b>{n(perf.averageHoldingMinutes, 1)} min</b></span>
          </div>
          {[["Trade 1 (5m) vs trade 2 (1m)", perf.byTrade ?? {}], ["PDL vs 4H low", perf.byLevel ?? {}], ["CE vs PE", perf.byOptionType], ["By weekday", perf.byWeekday], ["By expiry", perf.byExpiry]].map(([label, groups]) => (
            <p key={String(label)} className="mi-note"><b>{String(label)}:</b> {Object.entries(groups as Record<string, Group>).map(([key, group]) => `${key} ${group.trades} trades, ${group.winRate}% win, ₹${n(group.netPnl)}`).join(" · ") || "no closed trades yet"}</p>
          ))}
        </div>
      ) : null}

      {tab === "Journal" ? (
        <>
          <p className="mi-note">Every PDL-BF trade: premiums, times (IST), P&amp;L and charges. <a href="/api/pdl-bf?format=csv" download>Download CSV</a></p>
          <div className="mi-table-wrap"><table className="pdl-bf-table"><thead><tr><th>Date</th><th>Contract</th><th>Level</th><th>Breakdown</th><th>Confirm O/H/L/C</th><th>Entry</th><th>Qty</th><th>SL</th><th>Target</th><th>Exit</th><th>Reason</th><th>High / low</th><th>Gross</th><th>Charges</th><th>Net</th><th>R</th><th>Hold</th></tr></thead>
            <tbody>{(data?.journal ?? []).map((row) => (
              <tr key={row.tradeId}>
                <td>{String(row.tradingDate ?? "")}</td><td>{row.symbol} <small>{row.tradeType === "1M" ? "trade 2 · 1m" : "trade 1 · 5m"}</small></td><td>{LEVEL_LABEL(row.levelKind)} {n(row.referenceLevel ?? row.previousDayLow)}</td>
                <td>{ist(row.breakdownTime)} @ {n(row.breakdownPrice)} <small>low {n(row.lowestAfterBreakdown)}</small></td>
                <td>{ist(row.confirmationTime)} · {n(row.confirmationOpen)}/{n(row.confirmationHigh)}/{n(row.confirmationLow)}/{n(row.confirmationClose)}</td>
                <td>{ist(row.entryTime)} @ ₹{n(row.entryPrice)} <small>sig {n(row.entryReferencePrice)}</small></td><td>{n(row.quantity, 0)}</td>
                <td className="loss">{n(row.stopLoss)}</td><td className="gain">{n(row.target)}</td>
                <td>{row.exitTime ? `${ist(row.exitTime)} @ ₹${n(row.exitPrice)}` : "open"}</td><td>{String(row.exitReason ?? "--")}</td>
                <td>{n(row.highestPremium)} / {n(row.lowestPremium)}</td>
                <td className={tone(row.grossPnl)}>{n(row.grossPnl)}</td><td>{n(row.charges)}</td><td className={tone(row.netPnl)}><b>{n(row.netPnl)}</b></td><td>{n(row.rMultiple)}</td><td>{row.holdingMinutes === null ? "--" : `${n(row.holdingMinutes, 0)}m`}</td>
              </tr>
            ))}</tbody></table>
            {!data?.journal.length ? <p className="mi-note">No PDL-BF trades yet. Each trade is journaled the moment it fills and completed when it exits.</p> : null}</div>
        </>
      ) : null}

      {tab === "Alerts" ? (
        <ul className="pdl-bf-alerts">{(data?.alerts ?? []).map((item, position) => <li key={`${item.at}-${position}`} className={item.level === "HIGH" ? "loss" : item.level === "WARN" ? "warning" : ""}><small>{ist(item.at)}</small> {item.text}</li>)}{!data?.alerts.length ? <li className="mi-note">No alerts yet.</li> : null}</ul>
      ) : null}
    </article>
  );
}
