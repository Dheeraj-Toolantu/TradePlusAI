"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PremiumChart, foldTick, regroupBars, type ChartBar, type ChartLevel, type RiskRewardBox } from "./premium-chart";
import type { ModifyRequest, PositionView, ScalperDecision, ScalperSettings } from "../../../../services/paper-trading/src/smart-scalper";
import { PositionCard } from "./position-card";
import { LivePositionCard, type LivePositionView } from "./live-position-card";
import { ALGO_UNDERLYINGS, entryWindowLabel, isCommodity, squareOffLabel, underlyingName } from "../../lib/underlyings";

export type ScalperChainRow = { symbol: string; contract: "CALL" | "PUT"; expiry: string; strike: number; premium: number; bid: number; ask: number; openInterest: number; volume: number; iv: number; delta: number; theta?: number; lotSize?: number; tickSize?: number };
type MonitorStatus = { running: boolean; intervalMs: number; lastTickAt: string | null; lastError: string | null; managedLegs: number; exits: number };
type ScalperState = { positions: PositionView[]; closed: PositionView[]; unrealizedPnl: number; realizedPnl: number; tradesToday: number; decision?: ScalperDecision; summary?: string; error?: string; signalReady?: boolean; monitor?: MonitorStatus };
type View = "CALL" | "SPOT" | "PUT";
/** The algo page's strategy read (VWAP-EMA scalper or NIFTY Sniper AI), handed to the desk so it can trade it. */
export type SignalStrategy = "VWAP_EMA_SCALP" | "NIFTY_SNIPER";
export type VwapScalpSignal = {
  /** Which algo-page strategy produced the read (VWAP-EMA when absent). */
  strategy?: SignalStrategy;
  /** Sniper: the setup family, score band and lifecycle state, for display. */
  detail?: string;
  confirmed: boolean;
  setupId: string | null;
  side: "CE" | "PE" | null;
  selected: { symbol: string; strike: number; type: "CE" | "PE" } | null;
  plan: { entry: number; stop: number; target: number; quantity?: number; rrChoice: string; riskReward?: number; netRiskReward?: number } | null;
  triggerTime: string | null;
  criteriaMet: number;
  criteriaTotal: number;
  waitingOn: string[];
  reason: string;
};
type EngineStrategy = "VWAP_EMA" | "SNIPER" | "LEVELS";
const TRAIL_TEXT: Record<string, string> = { INITIAL: "initial SL", BREAKEVEN: "breakeven (charges covered)", LOCKED: "+0.5R locked", TRAILING: "trailing 0.6R" };
const SNIPER_TRAIL_TEXT: Record<string, string> = { INITIAL: "initial SL (-25%)", BREAKEVEN: "breakeven (charges covered)", LOCKED: "1.2x locked", TRAILING: "trailing 0.2x" };
const engineFor = (strategy: SignalStrategy): EngineStrategy => (strategy === "NIFTY_SNIPER" ? "SNIPER" : "VWAP_EMA");
const epochOf = (iso: string | null | undefined) => { const value = iso ? Date.parse(iso) : NaN; return Number.isFinite(value) ? Math.floor(value / 1000) : null; };

const TIMEFRAMES = [1, 3, 5] as const;
const SETTINGS_KEY = "tradepulse.scalper.settings";
const PREFS_KEY = "tradepulse.scalper.prefs";
const DEFAULT_SETTINGS: ScalperSettings = { maxTrades: 5, maxLossPerTrade: 1500, maxDailyLoss: 4000, lots: 1, minRiskReward: 2, mode: "AUTO", maxHoldMinutes: 12, smartTrail: true, runPastTarget: true, sniperLots: 1, sniperSizing: "RISK_BUDGET", sniperSetups: "ABC", sniperEntryRule: "SCORE_ONLY", moneyTrail: { enabled: false, stopLoss: 500, trigger: 500, firstStop: -200, step: 200, target: 0 } };
const money = (value: number | null | undefined, digits = 2) => (value === null || value === undefined || !Number.isFinite(value) ? "--" : value.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits }));
const signed = (value: number) => `${value >= 0 ? "+" : "-"} ₹${money(Math.abs(value))}`;
const norm = (value: string | undefined | null) => String(value ?? "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
const istDate = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const expiryLabel = (value: string | null | undefined) => (value ? new Date(`${value}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "UTC" }) : "--");
function load<T>(key: string, fallback: T): T {
  try { const raw = window.localStorage.getItem(key); return raw ? { ...fallback, ...JSON.parse(raw) } : fallback; } catch { return fallback; }
}
function save(key: string, value: unknown) { try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* per-viewer convenience only */ } }

/** 1m premium candles for one contract, refreshed every 2 min and folded with live premiums. */
function usePremiumBars(contract: ScalperChainRow | null, setBars: (value: ChartBar[] | ((current: ChartBar[]) => ChartBar[])) => void) {
  const contractSymbol = contract?.symbol ?? "";
  useEffect(() => {
    if (!contractSymbol) { setBars([]); return; }
    let cancelled = false;
    setBars([]);
    const loadBars = () => fetch(`/api/market-data/option-history?symbol=${encodeURIComponent(contractSymbol)}&timeframe=1m`, { cache: "no-store" })
      .then((response) => response.json()).then((body) => { if (!cancelled && Array.isArray(body.candles)) setBars((current) => { const tail = current.filter((bar) => bar.time > (body.candles.at(-1)?.time ?? Infinity)); return [...body.candles, ...tail]; }); })
      .catch(() => undefined);
    void loadBars();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void loadBars(); }, 120_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [contractSymbol]);
  const premium = contract?.premium ?? 0;
  useEffect(() => { if (premium > 0) setBars((current) => foldTick(current, premium, 1)); }, [premium]);
}

function ScalperDeskView({ symbol, onSymbolChange, chain, expiry, spot, onLog, onAutoChange, refreshSignal = 0, vwapScalp = null, onPlaceVwapScalp, vwapAuto = null, pinnedElsewhere = [], signalStrategy = "VWAP_EMA_SCALP", onSignalStrategyChange, pdlBf = null, sweepRev = null, hedge15 = null, onSettingsChange, realPositions = [], onLiveModify, onLiveExit, liveMode = null }: {
  symbol: string;
  onSymbolChange: (next: string) => void;
  chain: ScalperChainRow[];
  expiry: string | null;
  spot: number;
  onLog?: (text: string, type?: "entry" | "exit" | "info") => void;
  onAutoChange?: (enabled: boolean) => void;
  /** Bumped when another panel (the VWAP-EMA scalper) places a position in this book. */
  refreshSignal?: number;
  /** The VWAP-EMA scalper's latest read (criteria, OI-selected premium, plan). */
  vwapScalp?: VwapScalpSignal | null;
  /** Place the confirmed VWAP-EMA scalp in this book (the server re-checks every gate). */
  onPlaceVwapScalp?: (origin: "AUTO" | "MANUAL") => Promise<{ placed: boolean; error?: string }>;
  /** Server-side auto-execution of the VWAP-EMA scalper (the algo page owns it); "Automatic" drives it. */
  vwapAuto?: { enabled: boolean; status: string; onChange: (enabled: boolean) => void } | null;
  /** An open scalper trade on another index: the desk offers to show its chart. */
  pinnedElsewhere?: Array<{ underlying: string; label: string }>;
  /** The algo page's selected strategy; choosing one here selects it there too. */
  signalStrategy?: SignalStrategy;
  onSignalStrategyChange?: (next: SignalStrategy) => void;
  /**
   * PDL-BF (previous day / 4H low breakdown failure) runs on the server. When it is the selected
   * strategy the desk shows it, its Automatic switch is the server's PDL-BF auto-execute for this
   * index, and the desk's own engines place nothing.
   */
  pdlBf?: { selected: boolean; onSelect: () => void; onLeave: () => void; auto: { enabled: boolean; status: string; onChange: (enabled: boolean) => void } | null } | null;
  /**
   * NIFTY Sweep Reversal (PDL / PDH / previous 4H sweep reversal, VIX + Greeks strike) runs on the server
   * like PDL-BF: when selected, Automatic is its server auto-execute (NIFTY, paper only).
   */
  sweepRev?: { selected: boolean; onSelect: () => void; onLeave: () => void; auto: { enabled: boolean; status: string; onChange: (enabled: boolean) => void } | null } | null;
  /** 15-Min Opening Hedge (call + put, 09:15-09:20) runs on the server too: Automatic is its auto-execute. Paper only. */
  hedge15?: { selected: boolean; onSelect: () => void; onLeave: () => void; auto: { enabled: boolean; status: string; onChange: (enabled: boolean) => void } | null } | null;
  /** The desk's limits changed (e.g. the sniper lots): the algo page passes them to the server auto-trader. */
  onSettingsChange?: (settings: ScalperSettings) => void;
  /** REAL-MONEY Groww positions (the algo page's live status), shown first on the right panel. */
  realPositions?: LivePositionView[];
  onLiveModify?: (id: string, changes: { stopLoss?: number; target?: number }, pin: string) => Promise<string | null>;
  onLiveExit?: (id: string, pin: string) => Promise<string | null>;
  /** Paper / Live switch for NEW trades (the algo page arms live at exact lots with the PIN, or disarms). */
  liveMode?: { available: boolean; reason: string; armed: { strategy: string; lots: number } | null; maxLots: number; strategyId: string; busy: boolean; onChange: (target: "LIVE" | "PAPER", lots?: number, pin?: string) => Promise<string | null> } | null;
}) {
  const [settings, setSettings] = useState<ScalperSettings>(DEFAULT_SETTINGS);
  const [views, setViews] = useState<View[]>(["CALL", "PUT"]);
  const [timeframe, setTimeframe] = useState<(typeof TIMEFRAMES)[number]>(1);
  const [instant, setInstant] = useState(true);
  // AUTOMATIC: the engine places its own trades. MANUAL: it only signals; you take the trade.
  const [tradeMode, setTradeMode] = useState<"AUTOMATIC" | "MANUAL">("MANUAL");
  const [engineOn, setEngineOn] = useState(false);
  // Which strategy the engine trades: the VWAP-EMA scalper (all 9 criteria) or the level scalper.
  const [engineStrategy, setEngineStrategy] = useState<EngineStrategy>("VWAP_EMA");
  const hedgeMode = Boolean(hedge15?.selected);
  const sweepMode = Boolean(sweepRev?.selected) && !hedgeMode;
  const pdlMode = Boolean(pdlBf?.selected) && !sweepMode && !hedgeMode;
  // A server-run strategy (PDL-BF, Sweep Reversal or the 15-Min Hedge): the desk's own engines place nothing.
  const serverMode = pdlMode || sweepMode || hedgeMode;
  const pdlIndex = ["NIFTY", "BANKNIFTY", "SENSEX"].includes(symbol);
  // Signal mode: entries come from the algo page's strategy (VWAP-EMA or NIFTY Sniper), placed via onPlaceVwapScalp.
  const vwapMode = engineStrategy !== "LEVELS" && !serverMode;
  const sniperMode = engineStrategy === "SNIPER";
  const signalName = sniperMode ? "NIFTY Sniper" : "VWAP-EMA";
  const auto = engineOn && tradeMode === "AUTOMATIC";
  const [showControls, setShowControls] = useState(false);
  const [callOffset, setCallOffset] = useState(0);
  const [putOffset, setPutOffset] = useState(0);
  const [callLots, setCallLots] = useState(1);
  const [putLots, setPutLots] = useState(1);
  const [state, setState] = useState<ScalperState>({ positions: [], closed: [], unrealizedPnl: 0, realizedPnl: 0, tradesToday: 0 });
  const [notice, setNotice] = useState("Paper scalper. Start the engine and choose Automatic (engine trades) or Manual (you take its signals), or trade the cards directly.");
  const [livePin, setLivePin] = useState("");
  const [goLive, setGoLive] = useState(false);
  const [goLiveLots, setGoLiveLots] = useState(1);
  const [goLivePin, setGoLivePin] = useState("");
  const [goLiveError, setGoLiveError] = useState<string | null>(null);
  const [positionsTab, setPositionsTab] = useState<"OPEN" | "CLOSED">("OPEN");
  const [selected, setSelected] = useState<string[]>([]);
  const [spotBars, setSpotBars] = useState<ChartBar[]>([]);
  const [callBars, setCallBars] = useState<ChartBar[]>([]);
  const [putBars, setPutBars] = useState<ChartBar[]>([]);
  const busy = useRef(false);
  const spotBarsRef = useRef<ChartBar[]>([]);
  spotBarsRef.current = spotBars;

  useEffect(() => {
    setSettings({ ...DEFAULT_SETTINGS, ...load<Partial<ScalperSettings>>(SETTINGS_KEY, {}) });
    const prefs = load(PREFS_KEY, { views: ["CALL", "PUT"] as View[], timeframe: 1, instant: true, tradeMode: "MANUAL" as "AUTOMATIC" | "MANUAL", engineStrategy: "VWAP_EMA" as EngineStrategy });
    setTradeMode(prefs.tradeMode === "AUTOMATIC" ? "AUTOMATIC" : "MANUAL");
    setEngineStrategy(prefs.engineStrategy === "LEVELS" ? "LEVELS" : prefs.engineStrategy === "SNIPER" ? "SNIPER" : "VWAP_EMA");
    setViews(prefs.views);
    setTimeframe(TIMEFRAMES.includes(prefs.timeframe as 1) ? prefs.timeframe as 1 : 1);
    setInstant(prefs.instant);
  }, []);
  useEffect(() => { save(SETTINGS_KEY, settings); }, [settings]);
  const onSettingsRef = useRef(onSettingsChange);
  onSettingsRef.current = onSettingsChange;
  const firstSettings = useRef(true);
  useEffect(() => {
    if (firstSettings.current) { firstSettings.current = false; return; }
    const timer = setTimeout(() => onSettingsRef.current?.(settings), 600);
    return () => clearTimeout(timer);
  }, [settings]);
  useEffect(() => { save(PREFS_KEY, { views, timeframe, instant, tradeMode, engineStrategy }); }, [views, timeframe, instant, tradeMode, engineStrategy]);
  useEffect(() => { onAutoChange?.(auto); }, [auto, onAutoChange]);
  // Keep the desk on the algo page's strategy (unless the level scalper is chosen here).
  useEffect(() => { setEngineStrategy((current) => (current === "LEVELS" ? current : engineFor(signalStrategy))); }, [signalStrategy]);

  // ---- strike ladder ------------------------------------------------------------------
  const strikes = useMemo(() => [...new Set(chain.map((row) => row.strike))].sort((a, b) => a - b), [chain]);
  const atmIndex = useMemo(() => {
    if (!strikes.length || !(spot > 0)) return Math.floor(strikes.length / 2);
    let best = 0;
    strikes.forEach((strike, index) => { if (Math.abs(strike - spot) < Math.abs(strikes[best] - spot)) best = index; });
    return best;
  }, [spot, strikes]);
  const rowAt = useCallback((type: "CALL" | "PUT", offset: number) => {
    const strike = strikes[Math.min(Math.max(atmIndex + offset, 0), strikes.length - 1)];
    return chain.find((row) => row.contract === type && row.strike === strike) ?? null;
  }, [atmIndex, chain, strikes]);
  const call = rowAt("CALL", callOffset);
  const put = rowAt("PUT", putOffset);
  const moneyness = (type: "CALL" | "PUT", offset: number) => offset === 0 ? "ATM" : (type === "CALL" ? offset > 0 : offset < 0) ? `OTM ${Math.abs(offset)}` : `ITM ${Math.abs(offset)}`;
  const premiumOf = useCallback((value: string) => chain.find((row) => norm(row.symbol) === norm(value))?.premium, [chain]);

  // Open trades pin the charts: only the traded contracts are shown (the CE, the PE, or both for a
  // 15-Min Hedge), each until its trade exits at its target, SL, trailing SL or time exit, or manually.
  const lockedRows = useMemo(() => {
    // The book lists every index's open trades; another index's contracts have their own banner.
    const legs = state.positions.filter((position) => !position.underlying || position.underlying === symbol).flatMap((position) => position.legs.filter((leg) => leg.side === "BUY"));
    const rowFor = (type: "CALL" | "PUT"): ScalperChainRow | null => {
      const leg = legs.find((item) => item.contract === type);
      if (!leg) return null;
      return chain.find((row) => norm(row.symbol) === norm(leg.symbol))
        ?? { symbol: leg.symbol, contract: leg.contract, expiry: leg.expiry, strike: leg.strike, premium: leg.ltp, bid: 0, ask: 0, openInterest: 0, volume: 0, iv: 0, delta: 0 };
    };
    return { call: rowFor("CALL"), put: rowFor("PUT") };
  }, [chain, state.positions, symbol]);
  const pinnedRows = [lockedRows.call, lockedRows.put].filter((row): row is ScalperChainRow => row !== null);
  const locked = pinnedRows.length > 0;
  const chartCall = locked ? lockedRows.call : call;
  const chartPut = locked ? lockedRows.put : put;
  const shownViews: View[] = locked ? pinnedRows.map((row) => row.contract) : views;

  // VWAP-EMA mode: the card and chart of the trade side follow the strike the scalper picked from
  // the OI data. ▲▼ still move it; the next new pick re-centres it.
  const followed = useRef<string | null>(null);
  const pick = vwapMode ? vwapScalp?.selected ?? null : null;
  useEffect(() => {
    if (locked || !pick || followed.current === pick.symbol || !strikes.length) return;
    const index = strikes.indexOf(pick.strike);
    if (index < 0) return;
    followed.current = pick.symbol;
    (pick.type === "CE" ? setCallOffset : setPutOffset)(index - atmIndex);
  }, [atmIndex, locked, pick, strikes]);

  // ---- data: underlying 1m bars + premium bars for the two selected contracts ----------
  useEffect(() => {
    let cancelled = false;
    const loadSpot = () => fetch(`/api/market-data/history?provider=groww&symbol=${symbol}&timeframe=1m&period=day&date=${istDate()}`, { cache: "no-store" })
      .then((response) => response.json()).then((body) => {
        if (cancelled || !Array.isArray(body.candles) || !body.candles.length) return;
        setSpotBars((current) => {
          const history = (body.candles as ChartBar[]).map((bar) => ({ time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close }));
          const tail = current.filter((bar) => bar.time > history.at(-1)!.time);
          return [...history, ...tail];
        });
      }).catch(() => undefined);
    setSpotBars([]);
    void loadSpot();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void loadSpot(); }, 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [symbol]);
  useEffect(() => { if (spot > 0) setSpotBars((current) => current.length ? foldTick(current, spot, 1) : current); }, [spot]);

  usePremiumBars(chartCall, setCallBars);
  usePremiumBars(chartPut, setPutBars);

  // ---- server calls ---------------------------------------------------------------------
  const apply = useCallback((data: ScalperState, quiet = false) => {
    setState((current) => ({ ...current, ...data, decision: data.decision ?? current.decision, monitor: data.monitor ?? current.monitor }));
    if (data.error) setNotice(data.error);
    else if (data.summary && !quiet) setNotice(data.summary);
  }, []);
  const post = useCallback(async (body: Record<string, unknown>) => {
    const response = await fetch("/api/scalper", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol, ...body }) });
    return { ok: response.ok, data: await response.json().catch(() => ({ error: "Scalper unavailable" })) as ScalperState };
  }, [symbol]);

  // Reload the book on index change and whenever another panel placed a position in it: an open
  // position switches the 10-second scan on, which manages its stop, target and time stop.
  useEffect(() => { fetch(`/api/scalper?symbol=${symbol}`, { cache: "no-store" }).then((response) => response.json()).then((data) => apply(data, true)).catch(() => undefined); }, [apply, symbol, refreshSignal]);
  // Server-side auto-execution places trades without this tab: while it is on, re-read the book every
  // 10 s (and on return to the tab) so a new position shows here with its SL, target and trail at once.
  const autoServer = Boolean(vwapAuto?.enabled || (pdlMode && pdlBf?.auto?.enabled) || (sweepMode && sweepRev?.auto?.enabled) || hedge15?.auto?.enabled);
  useEffect(() => {
    if (!autoServer) return;
    const read = () => { if (document.visibilityState === "visible") fetch(`/api/scalper?symbol=${symbol}`, { cache: "no-store" }).then((response) => response.json()).then((data) => apply(data, true)).catch(() => undefined); };
    const timer = setInterval(read, 10_000);
    document.addEventListener("visibilitychange", read);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", read); };
  }, [apply, autoServer, symbol]);

  const scan = useCallback(async () => {
    if (busy.current || !chain.length || !(spot > 0)) return;
    busy.current = true;
    try {
      // In VWAP-EMA mode the level engine never enters (it still manages exits); entries come from
      // the VWAP-EMA scalper via onPlaceVwapScalp.
      const { data } = await post({ action: "scan", spot, autoEntries: auto && !vwapMode && !serverMode, settings, contracts: chain, bars: spotBarsRef.current.slice(-240) });
      const before = state.positions.map((position) => position.id);
      apply(data, true);
      if (data.summary) setNotice(data.summary);
      const opened = (data.positions ?? []).filter((position) => !before.includes(position.id) && position.kind !== "MANUAL");
      for (const position of opened) {
        onLog?.(`[Scalper] ${position.kind} ${position.label} @ ${money(position.entry)} · ${position.reason}`, "entry");
        // Bring the engine's contract onto the charts.
        const leg = position.legs.find((item) => item.side === "BUY");
        const index = leg ? strikes.indexOf(leg.strike) : -1;
        if (leg && index >= 0) (leg.contract === "CALL" ? setCallOffset : setPutOffset)(index - atmIndex);
      }
      const exited = (data.closed ?? []).filter((position) => before.includes(position.id));
      for (const position of exited) onLog?.(`[Scalper] exit ${position.label} · ${position.exitReason} · P&L ₹${money(position.realizedPnl)}`, "exit");
    } catch { setNotice("Scalper scan unavailable; retrying"); }
    finally { busy.current = false; }
  }, [apply, atmIndex, auto, chain, onLog, post, settings, spot, state.positions, strikes, vwapMode]);
  const scanRef = useRef(scan);
  scanRef.current = scan;
  const hasOpen = state.positions.length > 0;
  // Scan every 10 s while the engine is on or positions are open, and right after each 1m close.
  useEffect(() => {
    if (!engineOn && !hasOpen) return;
    void scanRef.current();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void scanRef.current(); }, 10_000);
    return () => clearInterval(timer);
  }, [engineOn, tradeMode, hasOpen]);
  const lastBarTime = spotBars.at(-1)?.time;
  useEffect(() => { if (engineOn && lastBarTime) void scanRef.current(); }, [engineOn, lastBarTime]);

  const trade = useCallback(async (action: "buy" | "sell", contract: ScalperChainRow | null, lots: number) => {
    if (!contract) { setNotice("No contract at that strike in the live chain yet."); return; }
    const label = `${action === "buy" ? "BUY" : "SELL"} ${lots} lot(s) ${contract.symbol} @ ~₹${money(contract.premium)}`;
    if (!instant && !window.confirm(`${label}?\nPaper order.`)) return;
    const { data } = await post({ action, contract, lots, contracts: chain });
    apply(data);
    if (!data.error) onLog?.(`[Scalper] ${data.summary ?? label}`, action === "buy" ? "entry" : "exit");
  }, [apply, chain, instant, onLog, post]);
  const takeSignal = useCallback(async () => {
    const signal = state.decision?.plan;
    if (!signal) return;
    if (!instant && !window.confirm(`Take the engine's ${signal.kind} signal?\n${signal.legs.map((leg) => `${leg.side} ${leg.symbol} @ ~₹${money(leg.price)}`).join("\n")}\nSL ${money(signal.stop)} · Target ${money(signal.target)} · ${signal.riskReward}R\nPaper order.`)) return;
    const { data } = await post({ action: "take", contracts: chain, settings });
    apply(data);
    if (!data.error) onLog?.(`[Scalper] ${data.summary}`, "entry");
  }, [apply, chain, instant, onLog, post, settings, state.decision?.plan]);
  // ---- VWAP-EMA scalper entries ------------------------------------------------------------
  const attempted = useRef(new Set<string>());
  const [placing, setPlacing] = useState(false);
  const placeVwap = useCallback(async (origin: "AUTO" | "MANUAL") => {
    if (!onPlaceVwapScalp || !vwapScalp?.confirmed || !vwapScalp.setupId || placing) return;
    if (origin === "MANUAL" && !instant && !window.confirm(`Take the ${signalName} trade?\nBUY ${vwapScalp.selected?.symbol} · SL ₹${money(vwapScalp.plan?.stop)} · Target ₹${money(vwapScalp.plan?.target)} (${vwapScalp.plan?.rrChoice})\nPaper order.`)) return;
    attempted.current.add(vwapScalp.setupId);
    setPlacing(true);
    try {
      const result = await onPlaceVwapScalp(origin);
      const trailText = sniperMode ? "Stop trails: breakeven + charges at 1.25x, 1.2x locked at 1.5x, then 0.2x under the best premium from 1.75x; exits at 2x." : "Stop trails: breakeven at +0.5R, +0.5R locked at +1R, then 0.6R under the best premium.";
      setNotice(result.placed ? `${signalName} ${origin === "AUTO" ? "auto-placed" : "placed"}: BUY ${vwapScalp.selected?.symbol} · SL ₹${money(vwapScalp.plan?.stop)} · T ₹${money(vwapScalp.plan?.target)}. ${trailText}` : `${signalName} not placed: ${result.error ?? "refused"}`);
    } finally { setPlacing(false); }
  }, [instant, onPlaceVwapScalp, placing, signalName, sniperMode, vwapScalp]);
  // VWAP-EMA automatic entries are placed by the server (see lib/vwap-auto-trader.ts), so a closed or
  // sleeping tab never misses one and a setup is never sent twice. Without the algo page's switch
  // (vwapAuto), the desk's own Automatic mode still places them from here.
  useEffect(() => {
    if (!vwapAuto && vwapMode && auto && vwapScalp?.confirmed && vwapScalp.setupId && !attempted.current.has(vwapScalp.setupId)) void placeVwap("AUTO");
  }, [auto, placeVwap, vwapAuto, vwapMode, vwapScalp]);
  const vwapAutomatic = vwapMode && vwapAuto ? vwapAuto.enabled : tradeMode === "AUTOMATIC";
  const pdlAutomatic = Boolean(pdlMode && pdlBf?.auto?.enabled);
  const sweepAutomatic = Boolean(sweepMode && sweepRev?.auto?.enabled);
  const hedgeAutomatic = Boolean(hedgeMode && hedge15?.auto?.enabled);
  const serverAutomatic = hedgeMode ? hedgeAutomatic : sweepMode ? sweepAutomatic : pdlAutomatic;
  const vwapReady = Boolean(vwapScalp?.confirmed && vwapScalp.setupId && !attempted.current.has(vwapScalp.setupId));

  const exit = useCallback(async (ids: string[] | "ALL") => {
    if (!instant && !window.confirm(ids === "ALL" ? "Exit all scalper positions?" : `Exit ${ids.length} position(s)?`)) return;
    const { data } = await post(ids === "ALL" ? { action: "exitAll", contracts: chain } : { action: "exit", ids, contracts: chain });
    apply(data);
    setSelected([]);
    if (data.summary) onLog?.(`[Scalper] ${data.summary}`, "exit");
  }, [apply, chain, instant, onLog, post]);

  // Change a taken trade's SL, target and trailing at any time (the server re-checks every value).
  const modify = useCallback(async (id: string, changes: ModifyRequest) => {
    const { data } = await post({ action: "modify", id, ...changes, contracts: chain });
    apply(data);
    if (data.error) return data.error;
    if (data.summary) onLog?.(`[Scalper] ${data.summary}`, "info");
    return null;
  }, [apply, chain, onLog, post]);

  // Shift+↑ buy call · Shift+← sell call · Shift+↓ buy put · Shift+→ sell put.
  const tradeRef = useRef({ trade, call, put, callLots, putLots });
  tradeRef.current = { trade, call, put, callLots, putLots };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) return;
      const current = tradeRef.current;
      const map: Record<string, () => void> = {
        ArrowUp: () => void current.trade("buy", current.call, current.callLots),
        ArrowLeft: () => void current.trade("sell", current.call, current.callLots),
        ArrowDown: () => void current.trade("buy", current.put, current.putLots),
        ArrowRight: () => void current.trade("sell", current.put, current.putLots),
      };
      if (map[event.key]) { event.preventDefault(); map[event.key](); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ---- live marks ------------------------------------------------------------------------
  const livePositions = useMemo(() => state.positions.map((position) => {
    const legs = position.legs.map((leg) => ({ ...leg, ltp: premiumOf(leg.symbol) ?? leg.ltp }));
    const value = legs.reduce((sum, leg) => sum + (leg.side === "BUY" ? leg.ltp : -leg.ltp), 0);
    return { ...position, legs, value, pnl: (value - position.entry) * position.quantity };
  }), [premiumOf, state.positions]);
  const unrealized = livePositions.reduce((sum, position) => sum + position.pnl, 0);
  const overall = unrealized + state.realizedPnl;
  // Book risk: what the open positions lose (or keep) if every stop is hit from here.
  const atStops = livePositions.reduce((sum, position) => sum + (position.stop !== null ? (position.stop - position.entry) * position.quantity : 0), 0);
  const wins = state.closed.filter((position) => (position.realizedPnl ?? 0) > 0).length;
  // A 1-second clock for time-in-trade and the time stop, only while positions are open and visible.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!livePositions.length) return;
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 1_000);
    return () => clearInterval(timer);
  }, [livePositions.length]);
  const decision = state.decision;

  const levelsFor = useCallback((contractSymbol: string | undefined): ChartLevel[] => {
    const position = livePositions.find((item) => item.legs.length === 1 && norm(item.legs[0].symbol) === norm(contractSymbol));
    if (!position) return [];
    // With a risk-reward drawing (stop and target both set) the zones carry the labels; the lines
    // keep only their price tags so the two never overlap.
    const drawn = position.stop !== null && position.target !== null;
    return [
      { price: position.entry, color: "#5aa9ff", title: drawn ? "" : "Avg" },
      ...(position.stop ? [{ price: position.stop, color: "#fa6b78", title: drawn ? "" : position.trailing ? "Trail SL" : "SL", dashed: true }] : []),
      ...(position.target ? [{ price: position.target, color: "#22d59b", title: drawn ? "" : "Target", dashed: true }] : []),
    ];
  }, [livePositions]);
  const spotLevels = useMemo<ChartLevel[]>(() => {
    const read = decision?.read;
    const levels: ChartLevel[] = [];
    for (const level of read?.supports.slice(0, 3) ?? []) levels.push({ price: level.price, color: "rgba(34,213,155,.8)", title: `S ${level.sources[0] ?? ""}`, dashed: true });
    for (const level of read?.resistances.slice(0, 3) ?? []) levels.push({ price: level.price, color: "rgba(250,107,120,.8)", title: `R ${level.sources[0] ?? ""}`, dashed: true });
    const plan = decision?.plan?.spot ?? livePositions.find((position) => position.spot)?.spot;
    if (plan) levels.push({ price: plan.stop, color: "#fa6b78", title: "Spot SL" }, { price: plan.target, color: "#22d59b", title: "Spot T" });
    return levels;
  }, [decision, livePositions]);
  const callLevels = useMemo(() => levelsFor(chartCall?.symbol), [chartCall?.symbol, levelsFor]);
  const putLevels = useMemo(() => levelsFor(chartPut?.symbol), [chartPut?.symbol, levelsFor]);
  // Risk-reward drawing: the open position's live zones (the SL moves as it trails), else the
  // VWAP-EMA plan on the contract it picked.
  const boxFor = useCallback((contractSymbol: string | undefined): RiskRewardBox | null => {
    const position = livePositions.find((item) => item.legs.length === 1 && norm(item.legs[0].symbol) === norm(contractSymbol) && item.stop !== null && item.target !== null);
    if (position) return { entry: position.entry, stop: position.stop!, target: position.target!, fromTime: epochOf(position.openedAt), quantity: position.quantity, label: `${position.kind} ${position.trail ? (position.trail.rule === "SNIPER" ? "NIFTY Sniper" : position.trail.rule === "HEDGE_15M" ? "15-Min Hedge" : "VWAP-EMA") : ""}`.trim(), stopTitle: position.trail ? `SL · ${(position.trail.rule === "SNIPER" ? SNIPER_TRAIL_TEXT : TRAIL_TEXT)[position.trail.stage]}` : position.trailing ? "Trail SL" : "SL" };
    if (vwapMode && vwapScalp?.plan && vwapScalp.selected && norm(vwapScalp.selected.symbol) === norm(contractSymbol) && vwapScalp.plan.stop < vwapScalp.plan.entry && vwapScalp.plan.target > vwapScalp.plan.entry) {
      // A confirmed signal is drawn solid; anything else is only a plan: faded, dashed and labelled
      // NOT TAKEN with the checks it is still waiting on (no order is placed for it).
      return {
        entry: vwapScalp.plan.entry, stop: vwapScalp.plan.stop, target: vwapScalp.plan.target, fromTime: epochOf(vwapScalp.triggerTime), quantity: vwapScalp.plan.quantity,
        label: vwapScalp.confirmed ? `Signal ${vwapScalp.plan.rrChoice}` : `Plan entry ${vwapScalp.plan.rrChoice}`,
        pending: !vwapScalp.confirmed,
        blockedBy: vwapScalp.confirmed ? undefined : (vwapScalp.waitingOn.length ? vwapScalp.waitingOn.slice(0, 3).join(", ") : vwapScalp.reason?.slice(0, 120)),
      };
    }
    return null;
  }, [livePositions, vwapMode, vwapScalp]);
  const callBox = useMemo(() => boxFor(chartCall?.symbol), [boxFor, chartCall?.symbol]);
  const putBox = useMemo(() => boxFor(chartPut?.symbol), [boxFor, chartPut?.symbol]);
  const tfBars = useCallback((bars: ChartBar[]) => regroupBars(bars, timeframe), [timeframe]);

  const exchange = symbol === "SENSEX" ? "BSE" : "NSE";
  const chartHead = (contract: ScalperChainRow | null, bars: ChartBar[], lots: number) => {
    const last = bars.at(-1);
    const first = bars.find((bar) => istDate() === new Date((bar.time + 19_800) * 1000).toISOString().slice(0, 10)) ?? bars[0];
    const change = last && first ? last.close - first.open : 0;
    return (
      <div className="scalper-chart-head">
        <div>
          <b>{contract ? `${symbol} ${expiryLabel(contract.expiry || expiry)} ${contract.strike} ${contract.contract === "CALL" ? "Call" : "Put"}` : "No contract"} · {timeframe} · {exchange}</b>
          {last ? <small>O<em>{money(last.open)}</em> H<em>{money(last.high)}</em> L<em>{money(last.low)}</em> C<em>{money(last.close)}</em> <span className={change >= 0 ? "gain" : "loss"}>{change >= 0 ? "+" : ""}{money(change)} ({first?.open ? money((change / first.open) * 100) : "--"}%)</span></small> : <small>Waiting for premium candles…</small>}
        </div>
        {contract ? (
          <div className="scalper-quote">
            <button type="button" className="scalper-quote-sell" onClick={() => void trade("sell", contract, lots)}><b>{money(contract.bid || contract.premium)}</b><small>SELL</small></button>
            <span><small>{money(Math.max((contract.ask || contract.premium) - (contract.bid || contract.premium), 0))}</small><b>{lots * (contract.lotSize || 1)}</b></span>
            <button type="button" className="scalper-quote-buy" onClick={() => void trade("buy", contract, lots)}><b>{money(contract.ask || contract.premium)}</b><small>BUY</small></button>
          </div>
        ) : null}
      </div>
    );
  };

  const optionCard = (type: "CALL" | "PUT", contract: ScalperChainRow | null, offset: number, setOffset: (fn: (value: number) => number) => void, lots: number, setLots: (fn: (value: number) => number) => void) => {
    const qty = lots * (contract?.lotSize || 1);
    const label = type === "CALL" ? "Call" : "Put";
    return (
      <div className={`scalper-card scalper-card-${type.toLowerCase()}`}>
        <div className="scalper-card-head">
          <span className="scalper-strike">
            <b>{contract?.strike ?? "--"} {type}</b> <em>{moneyness(type, offset)}</em>{pick && contract && norm(pick.symbol) === norm(contract.symbol) ? <em className="scalper-oi-pick" title="Strike picked by the VWAP-EMA scalper from OI, volume and build-up (delta 0.40-0.60)">OI pick</em> : null}
            <button type="button" aria-label={`Higher ${label} strike`} onClick={() => setOffset((value) => Math.min(value + 1, strikes.length - 1 - atmIndex))}>▲</button>
            <button type="button" aria-label={`Lower ${label} strike`} onClick={() => setOffset((value) => Math.max(value - 1, -atmIndex))}>▼</button>
          </span>
          <b>₹{money(contract?.premium)}</b>
        </div>
        <div className="scalper-card-meta">
          <span><small>Cost</small><b>₹{money(contract ? contract.premium * qty : null)}</b></span>
          <span className="scalper-lots"><small>Lots</small>
            <span><button type="button" aria-label={`Fewer ${label} lots`} onClick={() => setLots((value) => Math.max(1, value - 1))}>−</button><b>{lots}</b><button type="button" aria-label={`More ${label} lots`} onClick={() => setLots((value) => Math.min(50, value + 1))}>+</button></span>
          </span>
          <span><small>{qty} qty</small><b>Δ {contract?.delta ? money(contract.delta, 2) : "--"} · θ {contract?.theta ? money(contract.theta, 1) : "--"}</b></span>
        </div>
        <div className="scalper-card-actions">
          <button type="button" className="scalper-buy" onClick={() => void trade("buy", contract, lots)}>⚡ Buy {label}</button>
          <button type="button" className="scalper-sell" onClick={() => void trade("sell", contract, lots)}>⚡ Sell {label}</button>
        </div>
        <div className="scalper-keys"><kbd>Shift {type === "CALL" ? "↑" : "↓"}</kbd><kbd>Shift {type === "CALL" ? "←" : "→"}</kbd></div>
      </div>
    );
  };

  const toggleView = (view: View) => setViews((current) => current.includes(view) ? (current.length > 1 ? current.filter((item) => item !== view) : current) : (["CALL", "SPOT", "PUT"] as View[]).filter((item) => item === view || current.includes(item)));
  const shownPositions = positionsTab === "OPEN" ? livePositions : state.closed;
  const plan = decision?.plan;

  return (
    <section className="scalper" aria-label="Smart scalper">
      <div className="scalper-main">
        <div className="scalper-toolbar">
          <span className="scalper-title">⚡ Scalper <small>paper</small></span>
          <select aria-label="Chart timeframe" value={timeframe} onChange={(event) => setTimeframe(Number(event.target.value) as 1)}>{TIMEFRAMES.map((value) => <option key={value} value={value}>{value}m</option>)}</select>
          <span className="scalper-views">{(["CALL", "SPOT", "PUT"] as View[]).map((view) => <button key={view} type="button" className={shownViews.includes(view) ? "on" : ""} disabled={locked} title={locked ? "Pinned to the open trade until it exits" : undefined} onClick={() => toggleView(view)}>{view}</button>)}</span>
          {locked ? <span className="scalper-pinned" title="Each chart stays on its traded contract until the trade exits">📌 {pinnedRows.map((row) => `${row.strike} ${row.contract === "CALL" ? "CE" : "PE"}`).join(" + ")} pinned until exit</span> : null}
          <button type="button" className="scalper-controls-button" onClick={() => setShowControls((value) => !value)}>⚙ Controls</button>
          <label className="scalper-switch"><input type="checkbox" checked={instant} onChange={(event) => setInstant(event.target.checked)} /><span /> Instant mode</label>
        </div>

        <div className="scalper-engine-bar" role="group" aria-label="Auto option engine">
          <span className="algo-kicker">AUTO OPTION ENGINE · PAPER</span>
          <select aria-label="Engine strategy" className="scalper-strategy" value={hedgeMode ? "HEDGE_15M" : sweepMode ? "SWEEP_REV" : pdlMode ? "PDL_BF" : engineStrategy} onChange={(event) => {
            if (event.target.value === "HEDGE_15M") {
              hedge15?.onSelect();
              setNotice("15-Min Hedge: between 09:15 and 09:20 the server buys a call and a put on NIFTY, BANKNIFTY and SENSEX, each leg with its own stop, target and time exit. Trade: Automatic turns its auto-execute on. Paper only.");
              return;
            }
            if (event.target.value === "SWEEP_REV") {
              sweepRev?.onSelect();
              setNotice("NIFTY Sweep Reversal: after every 5-minute close the server looks for a sweep of PDL / previous 4H low that reclaims (CALL) or of PDH / previous 4H high that rejects (PUT), above / below the 50 SMA and VWAP with volume; it enters when the next candle breaks the signal candle with 1.5 ATR of room and 2R, on the strike India VIX + Greeks pick. Stop beyond the sweep, breakeven at +1R, ATR trail from +1.5R, exit 15:15. Trade: Automatic turns its auto-execute on (NIFTY; paper, or Groww when Money is Live).");
              return;
            }
            if (event.target.value === "PDL_BF") {
              pdlBf?.onSelect();
              setNotice("PDL-BF: after every 1-minute close the server places, on the best strike, trade 2 (3 lots, 1-minute close back above the previous-day / 4H low, scaled out) and trade 1 (1 lot, 5-minute close, R:R target) here. Trade: Automatic turns its auto-execute on for NIFTY, BANKNIFTY and SENSEX.");
              return;
            }
            const next = event.target.value as EngineStrategy;
            setEngineStrategy(next);
            if (next !== "LEVELS") onSignalStrategyChange?.(next === "SNIPER" ? "NIFTY_SNIPER" : "VWAP_EMA_SCALP");
            else { pdlBf?.onLeave(); sweepRev?.onLeave(); hedge15?.onLeave(); }
            setNotice(next === "VWAP_EMA" ? "VWAP-EMA scalper: enters only when all 9 criteria (trend: VWAP + 9/21 EMA + ADX above 25; entry: VWAP + 5/9 EMA + ADX above 20 on the confirmation candle) and every V5 gate pass (the server re-checks). SL, target and a staged trail are set systematically."
              : next === "SNIPER" ? "NIFTY Sniper AI (NIFTY only): liquidity reversal, breakout expansion or trend continuation on 5m structure, 15m regime and a 1m trigger. Enters on a score of 60+/100 with every hard filter and V5 gate passing (including the premium sitting at a high-volume level); buys the CE/PE, stop 25% below the actual fill, 2x target, staged trail. Most sessions it returns NO TRADE — that is by design."
              : "Level scalper: CE at support rejections, PE at resistance rejections; spreads in volatile tape.");
          }}>
            {pdlBf ? <option value="PDL_BF">Strategy: PDL-BF (Prev Day / 4H Low)</option> : null}
            {sweepRev ? <option value="SWEEP_REV">Strategy: NIFTY Sweep Reversal (PDL / PDH / 4H)</option> : null}
            {hedge15 ? <option value="HEDGE_15M">Strategy: 15-Min Hedge (09:15 call + put)</option> : null}
            <option value="VWAP_EMA">Strategy: VWAP-EMA scalper</option>
            <option value="SNIPER">Strategy: NIFTY Sniper AI</option>
            <option value="LEVELS">Strategy: Level scalper</option>
          </select>
          {serverMode ? null : <label className="scalper-switch scalper-switch-auto"><input type="checkbox" checked={engineOn} onChange={(event) => { setEngineOn(event.target.checked); setNotice(event.target.checked ? `Engine on (${tradeMode === "AUTOMATIC" ? "automatic: it places its own trades" : "manual: it signals, you take the trade"}). Scanning the 1m tape.` : "Engine off: open positions are still managed."); }} /><span /> Engine</label>}
          <span className="scalper-trade-mode" role="radiogroup" aria-label="Trade selection">
            <small>Trade</small>
            {(["AUTOMATIC", "MANUAL"] as const).map((value) => (
              <button key={value} type="button" role="radio" disabled={(pdlMode && (!pdlBf?.auto || !pdlIndex)) || (sweepMode && !sweepRev?.auto) || (hedgeMode && !hedge15?.auto)} aria-checked={(serverMode ? serverAutomatic : vwapMode ? vwapAutomatic : tradeMode === "AUTOMATIC") === (value === "AUTOMATIC")} className={(serverMode ? serverAutomatic : vwapMode ? vwapAutomatic : tradeMode === "AUTOMATIC") === (value === "AUTOMATIC") ? "on" : ""} onClick={() => {
                if (hedgeMode) { hedge15?.auto?.onChange(value === "AUTOMATIC"); return; }
                if (sweepMode) { sweepRev?.auto?.onChange(value === "AUTOMATIC"); return; }
                if (pdlMode) { pdlBf?.auto?.onChange(value === "AUTOMATIC"); return; }
                setTradeMode(value);
                if (vwapMode && vwapAuto) { vwapAuto.onChange(value === "AUTOMATIC"); return; }
                setNotice(value === "AUTOMATIC" ? "Automatic: the engine enters its own signals within your risk limits." : "Manual: the engine only signals; press Take trade to enter, or use the Buy/Sell cards.");
              }}>{value === "AUTOMATIC" ? "Automatic" : "Manual"}</button>
            ))}
          </span>
          {liveMode ? (() => {
            const isLive = Boolean(liveMode.armed);
            const otherStrategy = isLive && liveMode.armed!.strategy !== liveMode.strategyId;
            const canLive = liveMode.available && (vwapMode || serverMode);
            const why = !vwapMode && !serverMode ? "Level scalper trades are paper only; pick PDL-BF, VWAP-EMA or NIFTY Sniper to trade live" : liveMode.reason;
            return (
              <span className={`scalper-money-mode${isLive ? " live" : ""}`} role="radiogroup" aria-label="Paper or live trading">
                <small>Money</small>
                <button type="button" role="radio" aria-checked={!isLive} className={!isLive ? "on" : ""} disabled={liveMode.busy} onClick={() => { setGoLive(false); if (isLive) void liveMode.onChange("PAPER"); }} title="New trades go to the paper book">Paper</button>
                <button type="button" role="radio" aria-checked={isLive} className={isLive ? "on live" : ""} disabled={liveMode.busy || (!isLive && !canLive)} title={isLive ? `Live: ${liveMode.armed!.lots} lot(s) per trade${otherStrategy ? ` (armed for ${liveMode.armed!.strategy === "NIFTY_SNIPER" ? "NIFTY Sniper" : liveMode.armed!.strategy === "PDL_BF" ? "PDL-BF" : liveMode.armed!.strategy === "SWEEP_REV" ? "Sweep Reversal" : "VWAP-EMA"})` : ""}` : canLive ? (pdlMode ? "Trade real money on Groww (lots + PIN): PDL-BF trade 1 goes live, trade 2 stays on paper" : sweepMode ? "Trade real money on Groww (lots + PIN): NIFTY Sweep Reversal at exactly the armed lots, Groww stop on the premium, exits on the NIFTY level" : "Trade real money on Groww (lots + PIN)") : why} onClick={() => { if (!isLive) { setGoLiveError(null); setGoLiveLots(Math.min(goLiveLots, liveMode.maxLots)); setGoLive((value) => !value); } }}>
                  {isLive ? `LIVE · ${liveMode.armed!.lots} lot${liveMode.armed!.lots > 1 ? "s" : ""}${otherStrategy ? " (other strategy)" : ""}` : "Live"}
                </button>
                {goLive && !isLive ? (
                  <form className="scalper-go-live" onSubmit={(event) => { event.preventDefault(); void liveMode.onChange("LIVE", goLiveLots, goLivePin).then((error) => { if (!error) { setGoLive(false); setGoLivePin(""); } else if (error !== "Cancelled") setGoLiveError(error); }); }}>
                    <label>Lots<select value={goLiveLots} onChange={(event) => setGoLiveLots(Number(event.target.value))}>{Array.from({ length: 10 }, (_, index) => index + 1).map((value) => <option key={value} value={value} disabled={value > liveMode.maxLots}>{value}{value > liveMode.maxLots ? " (above server max)" : ""}</option>)}</select></label>
                    <label>PIN<input type="password" inputMode="numeric" autoComplete="off" value={goLivePin} onChange={(event) => setGoLivePin(event.target.value)} /></label>
                    <button type="submit" disabled={liveMode.busy || goLivePin.length < 6}>Go live</button>
                    <button type="button" className="ghost" onClick={() => setGoLive(false)}>Cancel</button>
                    {goLiveError ? <span className="loss" role="alert">{goLiveError}</span> : null}
                  </form>
                ) : null}
              </span>
            );
          })() : null}
          {engineOn && tradeMode === "MANUAL" && !vwapMode && !serverMode ? <button type="button" className="scalper-take" disabled={!plan || !state.signalReady} onClick={() => void takeSignal()} title={plan && state.signalReady ? "Enter the engine's current signal" : "No signal yet"}>⚡ Take trade{plan && state.signalReady ? ` · ${plan.side} ${plan.kind.toLowerCase()} ${plan.riskReward}R` : ""}</button> : null}
          {engineOn && !vwapAutomatic && vwapMode ? <button type="button" className="scalper-take" disabled={!vwapReady || placing} onClick={() => void placeVwap("MANUAL")} title={vwapReady ? `Place the confirmed ${signalName} trade (server re-checks every gate)` : sniperMode ? "Waiting for a score of 60+ with every hard filter passing" : "Waiting for all 9 criteria"}>⚡ Take trade{vwapReady && vwapScalp?.selected ? ` · BUY ${vwapScalp.selected.strike} ${vwapScalp.selected.type} ${vwapScalp.plan?.rrChoice ?? ""}` : ""}</button> : null}
        </div>

        {showControls && (
          <div className="scalper-controls">
            <label>Engine mode<select value={settings.mode} onChange={(event) => setSettings((current) => ({ ...current, mode: event.target.value as ScalperSettings["mode"] }))}><option value="AUTO">Auto (scalp or hedge)</option><option value="SCALP">Scalp only</option><option value="HEDGE">Hedge only</option></select></label>
            <label>Max trades / day<select value={settings.maxTrades} onChange={(event) => setSettings((current) => ({ ...current, maxTrades: Number(event.target.value) }))}>{[1, 2, 3, 4, 5, 6, 8, 10].map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
            <label>Max loss / trade<select value={settings.maxLossPerTrade} onChange={(event) => setSettings((current) => ({ ...current, maxLossPerTrade: Number(event.target.value) }))}>{[500, 1000, 1500, 2000, 2500, 5000].map((value) => <option key={value} value={value}>₹{value.toLocaleString("en-IN")}</option>)}</select></label>
            <label>Daily loss stop<select value={settings.maxDailyLoss} onChange={(event) => setSettings((current) => ({ ...current, maxDailyLoss: Number(event.target.value) }))}>{[1500, 3000, 4000, 5000, 7500, 10000].map((value) => <option key={value} value={value}>₹{value.toLocaleString("en-IN")}</option>)}</select></label>
            {sniperMode ? <label title="Score ≥ 60: a score of 60 or more places the CALL / PUT (paper or live, per the Money switch); only safety checks (data, entry window, contract, lot size, kill switch, daily risk) still block, other checks are shown as advisory. Score + all checks: every strategy check must also pass.">Sniper entry<select value={settings.sniperEntryRule} onChange={(event) => setSettings((current) => ({ ...current, sniperEntryRule: event.target.value as ScalperSettings["sniperEntryRule"] }))}><option value="SCORE_ONLY">Score ≥ 60</option><option value="ALL_CHECKS">Score + all checks</option></select></label> : null}
            {sniperMode ? <label title="Risk budget (V2): lots = Max loss per trade ÷ the stressed risk of one lot, capped by Sniper lots; below one lot there is no trade. Fixed lots: exactly Sniper lots every time.">Sniper sizing<select value={settings.sniperSizing} onChange={(event) => setSettings((current) => ({ ...current, sniperSizing: event.target.value as ScalperSettings["sniperSizing"] }))}><option value="RISK_BUDGET">Risk budget (max = sniper lots)</option><option value="FIXED_LOTS">Fixed lots</option></select></label> : null}
            {sniperMode ? <span className="scalper-setups" title="NIFTY Sniper setups to trade: A liquidity reversal, B breakout, C trend continuation">Setups{(["A", "B", "C"] as const).map((letter) => <label key={letter}><input type="checkbox" checked={settings.sniperSetups.includes(letter)} onChange={(event) => setSettings((current) => { const next = (["A", "B", "C"] as const).filter((item) => (item === letter ? event.target.checked : current.sniperSetups.includes(item))).join(""); return { ...current, sniperSetups: next || current.sniperSetups }; })} />{letter}</label>)}</span> : null}
            {sniperMode ? <label title="With Risk budget: the most lots per trade. With Fixed lots: exactly this many. With 2+ lots, half (rounded down) is booked at 1.5x the fill and the rest trails.">Sniper lots<select value={settings.sniperLots} onChange={(event) => setSettings((current) => ({ ...current, sniperLots: Number(event.target.value) }))}>{[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((value) => <option key={value} value={value}>{value} lot{value > 1 ? "s" : ""}{value > 1 ? ` · book ${Math.floor(value / 2)} at 1.5x` : ""}</option>)}</select></label> : null}
            <label>Lots cap<select value={settings.lots} onChange={(event) => setSettings((current) => ({ ...current, lots: Number(event.target.value) }))}>{[1, 2, 3, 4, 5, 10].map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
            <label>Min reward : risk<select value={settings.minRiskReward} onChange={(event) => setSettings((current) => ({ ...current, minRiskReward: Number(event.target.value) }))}>{[1.5, 2, 2.5, 3].map((value) => <option key={value} value={value}>{value} R</option>)}</select></label>
            <label title="New engine trades start on the smart auto trail: breakeven + charges at +0.75R, then it trails the best premium giving back 45% of the gain, less as the trade grows (20% from +4R), tighter in the last 15 minutes. You can change it on each trade.">Trailing SL<select value={settings.smartTrail ? "SMART" : "RULE"} onChange={(event) => setSettings((current) => ({ ...current, smartTrail: event.target.value === "SMART" }))}><option value="SMART">Smart auto trail</option><option value="RULE">Strategy rule only</option></select></label>
            <label title="Smart trail: when the target trades, lock 80% of the move and push the target out instead of closing, so a trend keeps paying.">At target<select value={settings.runPastTarget ? "RUN" : "EXIT"} disabled={!settings.smartTrail} onChange={(event) => setSettings((current) => ({ ...current, runPastTarget: event.target.value === "RUN" }))}><option value="RUN">Lock profit &amp; run</option><option value="EXIT">Exit at target</option></select></label>
            <fieldset className="scalper-money-trail" title="Rupee P&L stop and trail on the whole position, for NEW trades (paper and live). Each open trade can also be changed with Modify → Trailing SL → Money.">
              <legend><label><input type="checkbox" checked={settings.moneyTrail.enabled} onChange={(event) => setSettings((current) => ({ ...current, moneyTrail: { ...current.moneyTrail, enabled: event.target.checked } }))} /> P&amp;L stop &amp; trail (₹)</label></legend>
              {([["stopLoss", "Stop loss ₹", 1], ["trigger", "Trail at profit ₹", 1], ["firstStop", "Then SL to ₹", undefined], ["step", "Step ₹", 1], ["target", "Target ₹ (0 none)", 0]] as const).map(([key, label, min]) => (
                <label key={key}>{label}<input type="number" step={key === "target" ? 100 : 50} min={min} disabled={!settings.moneyTrail.enabled} value={settings.moneyTrail[key]} onChange={(event) => setSettings((current) => ({ ...current, moneyTrail: { ...current.moneyTrail, [key]: Number(event.target.value) } }))} /></label>
              ))}
              {settings.moneyTrail.enabled ? <small>Exit at −₹{settings.moneyTrail.stopLoss}; at +₹{settings.moneyTrail.trigger} the SL moves to {settings.moneyTrail.firstStop >= 0 ? "+" : "−"}₹{Math.abs(settings.moneyTrail.firstStop)}, then +₹{settings.moneyTrail.step} for every further ₹{settings.moneyTrail.step}{settings.moneyTrail.target ? `; exit at +₹${settings.moneyTrail.target}` : ""}.{settings.moneyTrail.stopLoss > settings.maxLossPerTrade ? ` Note: the ₹${settings.maxLossPerTrade} max loss per trade still exits first.` : ""}</small> : null}
            </fieldset>
            <label>Scalp time stop<select value={settings.maxHoldMinutes} onChange={(event) => setSettings((current) => ({ ...current, maxHoldMinutes: Number(event.target.value) }))}>{[5, 8, 12, 15, 20, 30].map((value) => <option key={value} value={value}>{value} min</option>)}</select></label>
          </div>
        )}

        {hedgeMode ? (
          <div className={`scalper-engine ${hedgeAutomatic ? "scalper-engine-live" : ""}`}>
            <span className={`scalper-mode scalper-mode-${hedgeAutomatic ? "scalp" : "wait"}`}>{`15-Min Hedge · ${hedgeAutomatic ? "AUTO (server)" : "MANUAL"}`}</span>
            <span className="scalper-read">call + put on NIFTY, BANKNIFTY and SENSEX · entry window, stop, target and time exit from the 15-Min Hedge desk above · paper only</span>
            {hedgeAutomatic && hedge15?.auto?.status ? <p className="scalper-auto-status">⚡ {hedge15.auto.status}</p> : null}
            <p>{hedgeAutomatic ? "Automatic: the server buys both legs in the entry window, also with this page closed, and closes each one at its own stop, target or time exit." : "Manual: nothing is placed. Choose Trade: Automatic to have the server place the hedge here."}</p>
          </div>
        ) : sweepMode ? (
          <div className={`scalper-engine ${sweepAutomatic ? "scalper-engine-live" : ""}`}>
            <span className={`scalper-mode scalper-mode-${sweepAutomatic ? "scalp" : "wait"}`}>{`Sweep Reversal · ${sweepAutomatic ? "AUTO (server)" : "MANUAL"}`}</span>
            <span className="scalper-read">PDL / PDH / previous 4H sweep reversal · 1.5 ATR + 2R · SL beyond the sweep · VIX + Greeks strike · placed by the server (paper here, or Groww when armed live)</span>
            {symbol !== "NIFTY" ? <p className="scalper-auto-status">Sweep Reversal trades NIFTY options only. <button type="button" className="scalper-link" onClick={() => onSymbolChange("NIFTY")}>Switch to NIFTY</button></p> : null}
            {sweepAutomatic && sweepRev?.auto?.status ? <p className="scalper-auto-status">⚡ {sweepRev.auto.status}</p> : null}
            <p>{sweepAutomatic ? "Automatic: the server places NIFTY Sweep Reversal trades on this Scalper (paper) — or on Groww when Money is Live — also with this page closed. The position is managed on the NIFTY level: stop beyond the sweep, breakeven at +1R, 2x ATR trail from +1.5R, target before the next obstacle, exit 15:15, with a premium stop as backstop." : "Manual: Sweep Reversal setups are scanned and shown in the Sweep Reversal desk above but not placed. Choose Trade: Automatic to have the server place them here."}</p>
          </div>
        ) : pdlMode ? (
          <div className={`scalper-engine ${pdlAutomatic ? "scalper-engine-live" : ""}`}>
            <span className={`scalper-mode scalper-mode-${pdlAutomatic ? "scalp" : "wait"}`}>{`PDL-BF · ${pdlAutomatic ? "AUTO (server)" : "MANUAL"}`}</span>
            <span className="scalper-read">previous-day low 1:2 · previous 4H low 1:1.5 · SL = confirmation candle low · placed here by the server</span>
            {!pdlIndex ? <p className="scalper-auto-status">PDL-BF trades NIFTY, BANKNIFTY and SENSEX options. <button type="button" className="scalper-link" onClick={() => onSymbolChange("NIFTY")}>Switch to NIFTY</button></p> : null}
            {pdlAutomatic && pdlBf?.auto?.status ? <p className="scalper-auto-status">⚡ {pdlBf.auto.status}</p> : null}
            <p>{pdlAutomatic ? `Automatic: the server places PDL-BF on this Scalper (paper), also with this page closed: trade 2 (3 lots) on a 1-minute close back above the level, booked 1 lot at T1 (stop → breakeven), 1 lot at T2 or breakeven, the last lot trailed; trade 1 (1 lot) on the 5-minute close with its R:R target. One strike per index (best delta / gamma / theta); the 15:30 square-off closes what is left.` : `Manual: PDL-BF setups on ${symbol} are scanned and shown in the PDL-BF desk above but not placed. Choose Trade: Automatic to have the server place them here.`}</p>
          </div>
        ) : vwapMode ? (
          <div className={`scalper-engine ${vwapScalp?.confirmed ? "scalper-engine-live" : ""}`}>
            <span className={`scalper-mode scalper-mode-${vwapScalp?.confirmed ? "scalp" : "wait"}`}>{engineOn || vwapAutomatic ? `${signalName} · ${vwapScalp?.confirmed ? "CONFIRMED" : "WAITING"} · ${vwapAutomatic ? (vwapAuto ? "AUTO (server)" : "AUTO") : "MANUAL"}` : "ENGINE OFF"}</span>
            {vwapScalp?.side ? <span className={vwapScalp.side === "CE" ? "scalper-side gain" : "scalper-side loss"}>{vwapScalp.side === "CE" ? "CE · long" : "PE · short"}</span> : null}
            {vwapScalp ? <span className="scalper-read">{sniperMode ? `score ${vwapScalp.criteriaMet}/${vwapScalp.criteriaTotal}` : `criteria ${vwapScalp.criteriaMet}/${vwapScalp.criteriaTotal}`}{vwapScalp.detail ? ` · ${vwapScalp.detail}` : ""}{vwapScalp.waitingOn.length ? ` · waiting on ${vwapScalp.waitingOn.join(", ")}` : ""}{vwapScalp.selected ? ` · ${sniperMode ? "contract" : "OI pick"} ${vwapScalp.selected.strike} ${vwapScalp.selected.type}` : ""}</span> : <span className="scalper-read">waiting for the {signalName} engine…</span>}
            {sniperMode && symbol !== "NIFTY" ? <p className="scalper-auto-status">NIFTY Sniper AI trades NIFTY only (v1). <button type="button" className="scalper-link" onClick={() => onSymbolChange("NIFTY")}>Switch to NIFTY</button></p> : null}
            {vwapAuto?.enabled && vwapAuto.status ? <p className="scalper-auto-status">⚡ {vwapAuto.status}</p> : null}
            <p>{notice}</p>
            {vwapScalp?.plan ? (
              <div className="scalper-plan">
                <b>{vwapScalp.confirmed ? "Signal" : "Plan (not confirmed)"} · BUY {vwapScalp.selected?.symbol} · {vwapScalp.plan.rrChoice}{vwapScalp.plan.riskReward ? ` = ${vwapScalp.plan.riskReward}R on the premium` : ""}{vwapScalp.plan.netRiskReward ? ` (${vwapScalp.plan.netRiskReward}R after charges)` : ""}</b>
                <span>Entry ₹{money(vwapScalp.plan.entry)} · SL ₹{money(vwapScalp.plan.stop)} · Target ₹{money(vwapScalp.plan.target)}{vwapScalp.plan.quantity ? ` · ${vwapScalp.plan.quantity} qty` : ""}</span>
                <span>{sniperMode ? "Trailing: SL to breakeven + charges at 1.25x · lock 1.2x at 1.5x · trail 0.2x under the best premium from 1.75x · exit at 2x, on the index invalidation, after 90 min below 1.25x, or at 15:30. 2x is an objective, never a promise." : "Trailing: SL to breakeven + charges at +0.5R · lock +0.5R at +1R · then 0.6R under the best premium · exit if a 1m candle closes back through the 9 EMA"}</span>
                <span>On placing: re-planned on the actual fill (refused if it drifts past tolerance or the R:R drops); sized on the stressed loss (stop gap + slippage on both legs). Exits run on the server.</span>
              </div>
            ) : null}
            <small className="mi-note">{vwapScalp?.reason ?? ""}</small>
          </div>
        ) : (
        <div className={`scalper-engine ${decision?.mode === "WAIT" || !decision ? "" : "scalper-engine-live"}`}>
          <span className={`scalper-mode scalper-mode-${(decision?.mode ?? "WAIT").toLowerCase()}`}>{engineOn ? `${decision?.mode ?? "SCANNING"} · ${tradeMode === "AUTOMATIC" ? "AUTO" : "MANUAL"}` : "ENGINE OFF"}</span>
          {decision?.side ? <span className={decision.side === "CE" ? "scalper-side gain" : "scalper-side loss"}>{decision.side === "CE" ? "CE · bullish" : "PE · bearish"}</span> : null}
          {decision?.read ? <span className="scalper-read">{decision.read.regime} · {decision.read.trend} · ATR {money(decision.read.atr)} · RSI {money(decision.read.rsi, 0)}{decision.daysToExpiry !== null ? ` · ${decision.daysToExpiry === 0 ? "expiry day" : `${decision.daysToExpiry}d to expiry`}` : ""}</span> : null}
          <p>{notice}</p>
          {decision && (
            <details>
              <summary>Why this decision</summary>
              <ul>{decision.reasons.map((line) => <li key={line}>{line}</li>)}</ul>
              {decision.gates.length ? <div className="scalper-gates">{decision.gates.map((gate) => <span key={gate.label} className={gate.passed ? "pass" : "fail"}>{gate.passed ? "✓" : "✗"} {gate.label}</span>)}</div> : null}
              {plan ? (
                <div className="scalper-plan">
                  <b>{plan.kind} plan · {plan.lots} lot(s) · {plan.quantity} qty · {plan.riskReward}R</b>
                  <span>Entry {money(plan.entry)} · SL {money(plan.stop)} · Target {money(plan.target)} · risk ₹{money(plan.riskPerLot, 0)}/lot · reward ₹{money(plan.rewardPerLot, 0)}/lot</span>
                  <span>Spot entry {money(plan.spot.entry)} · invalidation {money(plan.spot.stop)} · target {money(plan.spot.target)}</span>
                  {plan.legs.map((leg) => <span key={leg.symbol}>{leg.side} {leg.symbol} @ {money(leg.price)} · {leg.valuation.moneyness} · intrinsic {money(leg.valuation.intrinsic)} ({leg.valuation.intrinsicPct}%) · time value {money(leg.valuation.timeValue)} · θ {money(leg.valuation.theta, 1)}</span>)}
                </div>
              ) : null}
            </details>
          )}
        </div>
        )}

        {!hedgeMode && hedge15?.auto?.enabled ? <p className="scalper-auto-status">⚡ 15-Min Hedge is also on (server, paper): {hedge15.auto.status} <button type="button" className="scalper-link" onClick={hedge15.onSelect}>Open its desk</button></p> : null}
        {pinnedElsewhere.map((open) => <div key={open.underlying} className="scalper-pinned-banner">📌 Open on {open.underlying}: {open.label}. <button type="button" onClick={() => onSymbolChange(open.underlying)}>Show {open.underlying}</button></div>)}
        <div className="scalper-charts" style={{ gridTemplateColumns: `repeat(${shownViews.length}, minmax(0, 1fr))` }}>
          {shownViews.includes("CALL") && <div className="scalper-chart">{chartHead(chartCall, callBars, callLots)}<PremiumChart bars={tfBars(callBars)} levels={callLevels} riskReward={callBox} /></div>}
          {shownViews.includes("SPOT") && (
            <div className="scalper-chart">
              <div className="scalper-chart-head"><div><b>{symbol} spot · {timeframe} · {exchange}</b><small>LTP <em>{money(spot)}</em> · supports green, resistances red (1m engine levels)</small></div></div>
              <PremiumChart bars={tfBars(spotBars)} levels={spotLevels} />
            </div>
          )}
          {shownViews.includes("PUT") && <div className="scalper-chart">{chartHead(chartPut, putBars, putLots)}<PremiumChart bars={tfBars(putBars)} levels={putLevels} riskReward={putBox} /></div>}
        </div>

        <div className="scalper-cards">
          {optionCard("CALL", call, callOffset, setCallOffset, callLots, setCallLots)}
          <div className="scalper-center">
            <div className="scalper-index">
              <select aria-label="Index" value={symbol} onChange={(event) => onSymbolChange(event.target.value)}>{ALGO_UNDERLYINGS.map((item) => <option key={item} value={item}>{underlyingName(item)}{isCommodity(item) ? " (MCX)" : ""}</option>)}</select>
              <span className="scalper-expiry">{expiryLabel(expiry)}</span>
            </div>
            <small>{symbol} P&amp;L</small>
            <b className={overall >= 0 ? "gain" : "loss"}>{signed(overall)}</b>
            <button type="button" className="scalper-exit-all" disabled={!livePositions.length} onClick={() => void exit("ALL")}>⚡ Exit all</button>
          </div>
          {optionCard("PUT", put, putOffset, setPutOffset, putLots, setPutLots)}
        </div>
      </div>

      <aside className="scalper-side-panel">
        <div className="scalper-tabs">
          <button type="button" className={positionsTab === "OPEN" ? "on" : ""} onClick={() => setPositionsTab("OPEN")}>Positions ({livePositions.length + realPositions.length}){realPositions.length ? <em className="scalper-live-count"> · {realPositions.length} real</em> : null}</button>
          <button type="button" className={positionsTab === "CLOSED" ? "on" : ""} onClick={() => setPositionsTab("CLOSED")}>Closed ({state.closed.length})</button>
        </div>
        <div className="scalper-pnl">
          <small>Overall P&amp;L ({livePositions.length + state.closed.length})</small>
          <b className={overall >= 0 ? "gain" : "loss"}>{signed(overall)}</b>
          <span><small>Unrealised P&amp;L</small><em className={unrealized >= 0 ? "gain" : "loss"}>{signed(unrealized)}</em></span>
          <span><small>Realised P&amp;L</small><em className={state.realizedPnl >= 0 ? "gain" : "loss"}>{signed(state.realizedPnl)}</em></span>
          <span><small>Engine trades today</small><em>{state.tradesToday}/{settings.maxTrades}</em></span>
          <span title="Closed trades with a profit / all closed trades today"><small>Win rate</small><em>{state.closed.length ? `${Math.round((wins / state.closed.length) * 100)}% (${wins}/${state.closed.length})` : "--"}</em></span>
          {livePositions.length ? <span title="P&L of the open positions if every stop is hit from here: negative is the risk still open, positive is profit the trailing stops have locked"><small>{atStops >= 0 ? "Locked by stops" : "Open risk to stops"}</small><em className={atStops >= 0 ? "gain" : "loss"}>{signed(atStops)}</em></span> : null}
          <span title="Stops, targets, the trail, time stops and the 15:30 square-off run on the server, with or without this page open"><small>Exit monitor (server)</small><em className={state.monitor?.running && !state.monitor.lastError ? "gain" : "loss"}>{state.monitor ? (state.monitor.running ? `${state.monitor.lastError ? "error" : "running"}${state.monitor.lastTickAt ? ` · ${new Date(state.monitor.lastTickAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false })}` : ""}` : "stopped") : "--"}</em></span>
        </div>
        {positionsTab === "OPEN" && selected.length > 0 && <button type="button" className="scalper-exit-selected" onClick={() => void exit(selected)}>Exit selected ({selected.length})</button>}
        {positionsTab === "OPEN" && realPositions.length ? (
          <div className="scalper-live">
            <div className="scalper-live-head"><b>LIVE · real money (Groww)</b><label>Trading PIN<input type="password" inputMode="numeric" autoComplete="off" value={livePin} onChange={(event) => setLivePin(event.target.value)} placeholder="for modify / exit" /></label></div>
            {realPositions.map((order) => (
              <LivePositionCard key={order.id} order={order} pin={livePin}
                onModify={(changes) => onLiveModify ? onLiveModify(order.id, changes, livePin) : Promise.resolve("Live actions are unavailable here")}
                onExit={() => onLiveExit ? onLiveExit(order.id, livePin) : Promise.resolve("Live actions are unavailable here")} />
            ))}
          </div>
        ) : null}
        <div className="scalper-positions">
          {shownPositions.length ? shownPositions.map((position) => (
            <PositionCard
              key={position.id} position={position} closed={positionsTab === "CLOSED"} now={now} spot={spot} maxHoldMinutes={settings.maxHoldMinutes}
              selected={selected.includes(position.id)}
              onSelect={(checked) => setSelected((current) => checked ? [...current, position.id] : current.filter((id) => id !== position.id))}
              onExit={() => void exit([position.id])}
              onModify={(changes) => modify(position.id, changes)}
            />
          )) : <div className="algo-empty">{positionsTab === "OPEN" ? "No open scalper positions." : "No closed trades today."}</div>}
        </div>
        <p className="scalper-footnote">{`${underlyingName(symbol)}${isCommodity(symbol) ? " (MCX options on futures)" : ""}: entries ${entryWindowLabel(symbol)}, square-off ${squareOffLabel(symbol)} IST. `}{vwapMode ? "VWAP-EMA entries: all 9 criteria (trend = VWAP + 9/21 EMA + ADX(14) above 25; entry = VWAP, 5/9 EMA trigger, ADX(14) above 20 on the confirmation candle; delta 0.40-0.60, OI, PCR, premium volume profile, India VIX) and every V5 gate, re-checked on the server. The strike is picked from OI. SL and target come from the index stop via delta and gamma; the SL trails to breakeven + charges at +0.5R, locks +0.5R at +1R, then trails 0.6R; a 1m close back through the 9 EMA exits. " : ""}Level engine entries: CE only when the 1m candle tags a support and rejects it; PE only at a resistance (where the put premium is at its own support). Each trade needs {settings.minRiskReward}R of room to the next level and risks at most ₹{settings.maxLossPerTrade.toLocaleString("en-IN")}. Volatile tape, rich IV or expiry afternoon switch it to a debit-spread hedge. Sell only closes a long; no naked writing. Paper only.</p>
      </aside>
    </section>
  );
}

/** Memoised: the algo page re-renders on every quote flush; this panel only when its own props change. */
export const ScalperDesk = memo(ScalperDeskView);
