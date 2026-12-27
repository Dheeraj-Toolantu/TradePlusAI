"use client";

import dynamic from "next/dynamic";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchJsonShared } from "../../lib/shared-fetch";
import { WhenVisible } from "../../components/when-visible";
import { entryWindowLabel, isCommodity, squareOffLabel, underlyingName } from "../../lib/underlyings";
import { formatMarketCalculationValue, getOrderExitState } from "../../lib/option-chain-state";
import type { TradePlan } from "../../components/market-intel/market-intel-panel";
import type { ChartBar, ChartLevel, RiskRewardBox } from "../../components/scalper/premium-chart";
import type { SignalStrategy, VwapScalpSignal } from "../../components/scalper/scalper-desk";
import type { LivePositionView } from "../../components/scalper/live-position-card";
import type { SniperRead } from "../../components/execution/sniper-panel";
import type { vwapAutoTraderStatus } from "../../lib/vwap-auto-trader";
import type { PositionView } from "../../../../services/paper-trading/src/smart-scalper";
import type { LiveTicketDraft } from "../../components/live/live-order-dialog";
import type { OptionAdvice } from "../../../../services/ai-monitoring/src/option-advisor";
import "./execution.css";

// Heavy, below-the-fold or on-demand panels load in their own chunks so the first paint only
// needs the header and the trade desk shell. Every panel is memoised, so a quote tick re-renders
// only the parts that read the moved price.
const MarketIntelPanel = dynamic(() => import("../../components/market-intel/market-intel-panel").then((module) => module.MarketIntelPanel), { ssr: false, loading: () => <div className="algo-empty">Loading trade desk…</div> });
const HedgeStrategyPanel = dynamic(() => import("../../components/market-intel/hedge-strategy-panel").then((module) => module.HedgeStrategyPanel), { ssr: false });
const AIMonitoringPanel = dynamic(() => import("../../components/ai/ai-monitoring-panel").then((module) => module.AIMonitoringPanel), { ssr: false });
const LiveOrderDialog = dynamic(() => import("../../components/live/live-order-dialog").then((module) => module.LiveOrderDialog), { ssr: false });
const ScalperDesk = dynamic(() => import("../../components/scalper/scalper-desk").then((module) => module.ScalperDesk), { ssr: false, loading: () => <div className="algo-empty">Loading scalper…</div> });
const PdlBfPanel = dynamic(() => import("../../components/execution/pdl-bf-panel").then((module) => module.PdlBfPanel), { ssr: false });
const SweepReversalPanel = dynamic(() => import("../../components/execution/sweep-reversal-panel").then((module) => module.SweepReversalPanel), { ssr: false });
const Hedge15Panel = dynamic(() => import("../../components/execution/hedge-15m-panel").then((module) => module.Hedge15Panel), { ssr: false });
const ParallelStrategyControl = dynamic(() => import("../../components/execution/sweep-reversal-panel").then((module) => module.ParallelStrategyControl), { ssr: false });
const SniperPanel = dynamic(() => import("../../components/execution/sniper-panel").then((module) => module.SniperPanel), { ssr: false });
const PremiumChart = dynamic(() => import("../../components/scalper/premium-chart").then((module) => module.PremiumChart), { ssr: false });

type PipelineGate = { code: string; passed: boolean; detail: string };
type ScalpContract = { symbol: string; type: "CE" | "PE"; strike: number; expiry?: string | null; lot_size?: number | null; tick_size?: number | null; freeze_quantity?: number | null };
type ScalpCriterion = { key: string; name: string; points: number; max: number; passed: boolean; detail: string };
type ScalpCandidate = { symbol: string; strike: number; type: "CE" | "PE"; premium: number; delta: number; iv?: number | null; open_interest: number; volume: number; oi_change_5m?: number | null; activity?: string | null; spread_pct?: number | null; liquidity_score: number; selection_score: number };
type ScalpPlan = {
  valid: boolean; reason: string; spot_entry?: number; spot_stop?: number; spot_target?: number; risk_points?: number; target_points?: number; rr_choice?: number;
  entry?: number; stop_loss?: number; target?: number; lot_size?: number; lots?: number; quantity?: number; risk_reward?: number; net_risk_reward?: number; cost_share?: number;
  greeks?: { delta: number; gamma: number; theta_per_day: number; iv: number | null }; theta_drag?: number; premium_loss_delta_only?: number; premium_gain_delta_only?: number;
  gamma_effect?: { on_loss: number; on_gain: number }; costs_per_lot?: { at_target: number; at_stop: number }; risk_per_lot?: number; reward_per_lot?: number; max_loss?: number;
  planned_max_loss?: number; stressed_risk_reward?: number; stop_gap?: number; slippage_pct?: number; max_entry?: number; fill_tolerance?: number;
};
type ScalpCalc = {
  rr_choice: "1:1" | "1:2";
  tape?: { side?: "CE" | "PE" | null; close?: number; vwap?: number; ema5?: number; ema9?: number; ema21?: number; atr?: number; vwap_slope?: number; vwap_extension_atr?: number; volume_ratio?: number | null; risk_points?: number; reason?: string; adx?: number; plus_di?: number; minus_di?: number };
  trigger?: { time: string; close: number; adx?: { value: number; plus_di: number; minus_di: number; rising: boolean | null } } | null;
  criteria?: ScalpCriterion[] | null;
  candidates: ScalpCandidate[];
  selected: ScalpCandidate | null;
  plan: ScalpPlan | null;
  profile: { poc: number; vah: number; val: number; close?: number; volume_ratio?: number | null } | null;
  oi?: { atm_strike?: number; wall?: number | null; room_points?: number | null; oi_direction_score?: number | null; atm_activity?: { CE?: string | null; PE?: string | null } };
  pcr?: { pcr: number | null; pcr_change_5m: number | null };
  vix?: { value: number | null; regime: string | null };
  score?: { total: number; minimum: number; maximum: number };
};
type StrategySetup = { family?: string; score?: number; band?: string; partial_target?: number; side: string; entry: number; stop_loss: number; target: number; risk_reward?: number; net_risk_reward?: number; planned_max_loss?: number; max_entry?: number; stressed_risk_reward?: number; rr_choice?: string; lots?: number; quantity?: number; max_loss?: number; setup_id?: string; trigger_time?: string | null; target_method?: string; stop_method?: string; size_multiplier?: number; gap_day?: boolean; instrument?: "OPTION_PREMIUM"; contract?: ScalpContract; spot?: { entry: number; stop: number; target: number } };
type Analysis = {
  decision: string; reason?: string;
  setup?: StrategySetup;
  calculations?: { underlying?: Record<string, number | string | null>; gap?: Record<string, number | string | null>; score?: Record<string, number | string | boolean | null>; risk?: Record<string, number | string | null>; option?: Record<string, number | string | null>; regime?: string; scalp?: ScalpCalc; sniper?: SniperRead };
  session?: { time_ist: string; trading_day: boolean; window: string; market_open: boolean; entry_permitted: boolean };
  pipeline?: { decision: string; reasons: string[]; gates: PipelineGate[] };
  strategy_decision?: string;
  strategy_reason?: string;
  strategy_setup?: { side: string; entry: number; stop_loss: number; target: number; risk_reward?: number } | null;
};
type Order = {
  id: string; symbol: string; strategy?: string; strategyName?: string; side: string; quantity: number; lotSize?: number; price: number; status: string; mode?: string;
  target?: number; stopLoss?: number; trailingStop?: number; trailingDistance?: number; highWaterMark?: number; trailingActivatedAt?: string; currentPrice?: number; pnl?: number; pnlPercent?: number; quoteSource?: string;
  createdAt: string; exitPrice?: number; exitReason?: string; realizedPnl?: number; realizedPnlPercent?: number; exitError?: string; reconcileWarning?: string;
};
type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };
type QuoteUpdate = { symbol: string; price: number | null; timestamp: string; source: string };
type OptionCandidate = { symbol: string; contract: "CALL" | "PUT"; expiry: string; strike: number; premium: number; bid: number; ask: number; openInterest: number; volume: number; iv: number; delta: number; theta?: number; score: number; riskReward: number; lotSize?: number; tickSize?: number; freezeQuantity?: number };
type Contract = { symbol: string; growwSymbol: string; type: "CE" | "PE"; expiry?: string; strike?: number; lotSize: number; tickSize?: number; freezeQuantity?: number; active?: boolean };
type SearchResult = Contract & { exchange?: string };
type RiskReward = "1:1" | "1:2";
type LiveAuto = { serverEnabled: boolean; armed: { strategy: string; lots: number; armedAt: string; date: string } | null; maxLotsPerOrder: number };
type LiveStatus = { enabled: boolean; disabledReasons: string[]; auto?: LiveAuto; limits?: { maxDailyLoss: number; maxTradesPerDay: number; maxLotsPerOrder: number; maxOrderValue: number; maxOpenPositions: number; minRewardRisk: number }; today?: { tradesToday: number; realizedPnl: number; openRisk: number; lossBudgetLeft: number }; positions: Order[]; monitor?: { running: boolean; lastTickAt: string | null; lastError: string | null } };
type Tab = "LIVE" | "PAPER" | "HISTORY" | "LOGS";
type Log = { time: string; text: string; type: "entry" | "exit" | "info" };

const TICKER = ["NIFTY", "BANKNIFTY", "SENSEX", "INDIA VIX"];
const FALLBACK_LOT: Record<string, number> = { NIFTY: 65, BANKNIFTY: 30, SENSEX: 20 }; // used only if the contract master is unreachable
// The algo page runs one strategy at a time, chosen by the trader: the 1-minute VWAP / 5-9 EMA
// index-option scalper, or NIFTY Sniper AI (docs/nifty-sniper/). Either one trades on the Scalper.
const VWAP_STRATEGY = { id: "VWAP_EMA_SCALP", name: "VWAP-EMA Scalper", description: "1-minute index tape. Trend (spec v1.0): close beyond VWAP, 9 EMA beyond 21 EMA and ADX(14) above 25 with the trade-side DI leading. Entry confirmation: price beyond a rising (falling) VWAP with the 5 EMA leading the 9 EMA, a pullback to the 9 EMA that resumes on volume beyond the prior candle, and ADX(14) above 20 on that confirmation candle. The strike is picked from the OI data (delta 0.40-0.60, OI, volume, build-up); OI writers, PCR, the premium's own volume profile and India VIX must all agree. The stop sits beyond the pullback in index points and is mapped onto the premium with delta and gamma, for the 1:1 or 1:2 you choose." } as const;
const SNIPER_STRATEGY = { id: "NIFTY_SNIPER", name: "NIFTY Sniper AI", description: "NIFTY only · rules-first, explainable intraday option buying. 15-minute regime, 5-minute setup (liquidity sweep → reclaim → displacement → MSS; breakout expansion; or trend continuation into an FVG / order block / VWAP), 1-minute trigger. A 100-point score (liquidity 20, MSS/BOS 15, displacement+FVG 15, OI 15, VWAP/EMA 10, volume 10, Greeks/IV 5, 2x feasibility 10) must reach 85 AND every hard filter must pass. Buys the CE (bullish) or PE (bearish) with delta 0.45-0.65; stop 25% below the actual fill, 2x target, staged trail (breakeven at 1.25x, 1.2x locked at 1.5x, trail from 1.75x); 3 entries and 2 consecutive losses per day at most. 2x is an objective, not a promise — most sessions return NO TRADE." } as const;
const STRATEGIES: Record<SignalStrategy, { id: SignalStrategy; name: string; description: string }> = { VWAP_EMA_SCALP: VWAP_STRATEGY, NIFTY_SNIPER: SNIPER_STRATEGY };
const RR_CHOICES: Array<{ id: RiskReward; name: string }> = [
  { id: "1:2", name: "Risk:Reward 1:2" },
  { id: "1:1", name: "Risk:Reward 1:1" },
];
const SCALPER_SETTINGS_KEY = "tradepulse.scalper.settings";
const STRATEGY_PREFS_KEY = "tradepulse.scalp.prefs";
type AutoTrader = ReturnType<typeof vwapAutoTraderStatus>;
type ScalperLimits = { maxTrades?: number; maxLossPerTrade?: number; maxDailyLoss?: number; lots?: number; minRiskReward?: number; mode?: string; maxHoldMinutes?: number; sniperLots?: number; sniperSizing?: string; sniperSetups?: string; sniperEntryRule?: string };
/** The desk limits the strategy analysis is sized with (only these change the /api/algo-trading read). */
const limitsKey = (limits: ScalperLimits) => JSON.stringify([limits.maxLossPerTrade, limits.lots, limits.sniperLots, limits.sniperSizing, limits.sniperSetups, limits.sniperEntryRule].map((value) => value ?? null));
function readLocal<T>(key: string, fallback: T): T {
  try { const raw = window.localStorage.getItem(key); return raw ? { ...fallback, ...JSON.parse(raw) } : fallback; } catch { return fallback; }
}
const epochOf = (iso: string | null | undefined) => { const value = iso ? Date.parse(iso) : NaN; return Number.isFinite(value) ? Math.floor(value / 1000) : null; };
const money = (value: number | null | undefined) => (value === null || value === undefined || !Number.isFinite(value) ? "--" : value.toLocaleString("en-IN", { maximumFractionDigits: 2 }));
const calc = (value: unknown, percent = false) => formatMarketCalculationValue(value as number | string | null | undefined, { percent });
const norm = (value: string | undefined | null) => String(value ?? "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
const istDate = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const nowLabel = () => new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
// Socket ticks are folded into state at most this often, so a burst of quotes is one render.
const TICK_FLUSH_MS = 250;

/** The IST clock owns its 1-second timer, so the rest of the page doesn't re-render every second. */
const IstClock = memo(function IstClock() {
  const [clock, setClock] = useState("");
  useEffect(() => {
    const update = () => setClock(nowLabel());
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="exec-badge">IST {clock || "--:--:--"}</span>;
});

export default function ExecutionPage() {
  const [symbol, setSymbol] = useState<string>("NIFTY");
  // Per-viewer preferences: the chosen reward:risk and whether confirmed scalps are auto-placed.
  const [riskReward, setRiskReward] = useState<RiskReward>("1:2");
  // The strategy this page reads and the Scalper trades (VWAP-EMA scalper or NIFTY Sniper AI).
  const [strategyId, setStrategyId] = useState<SignalStrategy>("VWAP_EMA_SCALP");
  const strategy = STRATEGIES[strategyId];
  const sniperSelected = strategyId === "NIFTY_SNIPER";
  // PDL-BF lives in the same strategy card: choosing it shows the PDL-BF desk there instead of the V5 read.
  const [pdlBfView, setPdlBfView] = useState(false);
  // NIFTY Sweep Reversal (PDL / PDH / previous 4H sweep reversal, VIX + Greeks strike) has its own desk in the card too.
  const [sweepView, setSweepView] = useState(false);
  // 15-Min Opening Hedge (call + put on NIFTY / BANKNIFTY / SENSEX, 09:15-09:20) has its own desk in the card too. Paper only.
  const [hedgeView, setHedgeView] = useState(false);
  const [scalperRefresh, setScalperRefresh] = useState(0);
  // Server-side auto-execution of the VWAP-EMA scalper (runs with or without this page open).
  const [autoTrader, setAutoTrader] = useState<AutoTrader | null>(null);
  const seenPlacement = useRef<string | null>(null);
  const [premiumBars, setPremiumBars] = useState<ChartBar[]>([]);
  const attemptedSetups = useRef(new Set<string>());
  useEffect(() => {
    const prefs = readLocal(STRATEGY_PREFS_KEY, { riskReward: "1:2" as RiskReward, strategy: "VWAP_EMA_SCALP" as SignalStrategy, view: "PDL_BF" as string });
    setPdlBfView(prefs.view !== "V5" && prefs.view !== "SWEEP_REV" && prefs.view !== "HEDGE_15M");
    setHedgeView(prefs.view === "HEDGE_15M");
    setSweepView(prefs.view === "SWEEP_REV");
    setRiskReward(prefs.riskReward === "1:1" ? "1:1" : "1:2");
    if (prefs.strategy === "NIFTY_SNIPER") { setStrategyId("NIFTY_SNIPER"); setSymbol("NIFTY"); }
  }, []);
  useEffect(() => { try { window.localStorage.setItem(STRATEGY_PREFS_KEY, JSON.stringify({ riskReward, strategy: strategyId, view: hedgeView ? "HEDGE_15M" : sweepView ? "SWEEP_REV" : pdlBfView ? "PDL_BF" : "V5" })); } catch { /* per-viewer convenience */ } }, [hedgeView, pdlBfView, riskReward, strategyId, sweepView]);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [paperOrders, setPaperOrders] = useState<Order[]>([]);
  // Smart Scalper positions on every index (auto-executed or placed from the desk), read from the
  // scalper book itself so they show with their live SL, target and trail.
  const [scalperPositions, setScalperPositions] = useState<PositionView[]>([]);
  const [history, setHistory] = useState<Order[]>([]);
  const [account, setAccount] = useState<{ available: number | null; source: string } | null>(null);
  const [safety, setSafety] = useState({ safeMode: false, killSwitch: false, reason: "" });
  const [message, setMessage] = useState("Paper mode is the default. Live orders need server enablement and a PIN-confirmed preview.");
  const [busy, setBusy] = useState(false);
  const [quotes, setQuotes] = useState<Record<string, number>>({});
  const [streamStatus, setStreamStatus] = useState("connecting");
  const [streamDetail, setStreamDetail] = useState("");
  const [candles, setCandles] = useState<Candle[]>([]);
  const [chain, setChain] = useState<OptionCandidate[]>([]);
  const [chainStatus, setChainStatus] = useState("Loading option chain…");
  const candlesRef = useRef<Candle[]>([]);
  const chainRef = useRef<OptionCandidate[]>([]);
  const mutationVersion = useRef(0);

  const [contract, setContract] = useState<Contract | null>(null);
  const [lots, setLots] = useState(1);
  const [stopLoss, setStopLoss] = useState("");
  const [target, setTarget] = useState("");
  const [trailing, setTrailing] = useState("");
  const [ticketSource, setTicketSource] = useState("MANUAL");
  // ALGO orders are re-validated by the server's V5 pipeline; MANUAL orders are user-authorised.
  const [ticketOrigin, setTicketOrigin] = useState<"MANUAL" | "ALGO">("MANUAL");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  const [live, setLive] = useState<LiveStatus | null>(null);
  const [liveDraft, setLiveDraft] = useState<LiveTicketDraft | null>(null);
  const [livePin, setLivePin] = useState("");
  const [armLots, setArmLots] = useState(1);
  const [armPin, setArmPin] = useState("");
  const [arming, setArming] = useState(false);

  // Smart scalper desk (paper): it owns its engine; the page only needs to know whether it is on.
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [chainExpiry, setChainExpiry] = useState<string | null>(null);

  const [tab, setTab] = useState<Tab>("PAPER");
  const [logs, setLogs] = useState<Log[]>([]);
  const log = useCallback((text: string, type: Log["type"] = "info") => setLogs((current) => [{ time: nowLabel(), text, type }, ...current].slice(0, 200)), []);

  const lotSize = contract?.lotSize ?? FALLBACK_LOT[symbol] ?? 1;
  const spot = candles.at(-1)?.close ?? quotes[symbol] ?? 0;

  // ---- data loading -------------------------------------------------------------------
  const analysedLimits = useRef<string | null>(null);
  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setBusy(true);
    const version = mutationVersion.current;
    try {
      // The scalper sizes to the Smart Scalper desk's own limits (max loss per trade, lots).
      const limits = readLocal<ScalperLimits>(SCALPER_SETTINGS_KEY, {});
      analysedLimits.current = limitsKey(limits);
      const data = await fetch(`/api/algo-trading?symbol=${symbol}&provider=groww&strategy=${strategy.id}&rr=${encodeURIComponent(riskReward)}${limits.maxLossPerTrade ? `&maxLoss=${limits.maxLossPerTrade}` : ""}${limits.lots ? `&lots=${limits.lots}` : ""}${limits.sniperLots ? `&sniperLots=${limits.sniperLots}` : ""}${limits.sniperSizing ? `&sniperSizing=${limits.sniperSizing}` : ""}${limits.sniperSetups ? `&sniperSetups=${limits.sniperSetups}` : ""}${limits.sniperEntryRule ? `&sniperEntryRule=${limits.sniperEntryRule}` : ""}`, { cache: "no-store" }).then((response) => response.json());
      setAnalysis(data.analysis ?? null);
      if (data.autoTrader) setAutoTrader(data.autoTrader as AutoTrader);
      setAccount(data.account ?? null);
      setSafety({ safeMode: Boolean(data.safeMode), killSwitch: Boolean(data.killSwitch), reason: data.killSwitchReason ?? data.safeModeReason ?? "" });
      if (version === mutationVersion.current) {
        // Smart-scalper positions are managed (and shown) by the scalper desk.
        setPaperOrders((data.orders ?? []).filter((order: Order) => order.mode !== "ALGO_LIVE" && order.strategy !== "SMART_SCALPER"));
        setHistory(data.history ?? []);
      }
      if (data.error) setMessage(data.error);
    } catch { setMessage("Strategy engine unavailable; retrying on the next refresh."); }
    finally { if (!quiet) setBusy(false); }
  }, [riskReward, strategy.id, symbol]);

  const refreshLive = useCallback(async () => {
    try { setLive(await fetch("/api/live-orders", { cache: "no-store" }).then((response) => response.json())); } catch { /* status is advisory */ }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  // The scalper only sees COMPLETED 1-minute candles and a trigger is actionable for about one
  // candle, so re-run it a few seconds after every minute closes.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const now = Date.now();
      const nextClose = Math.ceil(now / 60_000) * 60_000 + 4_000;
      timer = setTimeout(() => { if (document.visibilityState === "visible") void refresh(true); schedule(); }, nextClose - now);
    };
    schedule();
    return () => { if (timer) clearTimeout(timer); };
  }, [refresh]);
  useEffect(() => {
    void refreshLive();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refreshLive(); }, 10_000);
    return () => clearInterval(timer);
  }, [refreshLive]);

  // One history request (cached server-side) + one chain request. The old page also called
  // /api/options-engine, which always failed on Groww chains (no bid/ask) before falling back.
  // The scalper desk needs the strike ladder, so load the full chain and keep ATM ±8 strikes
  // (≤ 34 contracts, inside the quote socket's 60-option subscription cap). Greeks/OI refresh
  // every minute; premiums tick live over the socket in between.
  useEffect(() => {
    let cancelled = false;
    setChainStatus("Loading option chain…");
    setChainExpiry(null);
    fetch(`/api/market-data/history?provider=groww&symbol=${symbol}&timeframe=5m&period=day&date=${istDate()}`, { cache: "no-store" }).then((response) => response.json()).catch(() => ({})).then((historyBody) => {
      if (cancelled) return;
      const nextCandles: Candle[] = Array.isArray(historyBody.candles) ? historyBody.candles : [];
      candlesRef.current = nextCandles;
      setCandles(nextCandles);
    });
    // Shared with the options-strategy panel: one request per minute serves both.
    const loadChain = () => fetchJsonShared<Record<string, any>>(`/api/option-chain?symbol=${symbol}&full=1`, 20_000).catch(() => ({} as Record<string, any>)).then((chainBody) => {
      if (cancelled) return;
      const all: OptionCandidate[] = Array.isArray(chainBody.contracts) ? chainBody.contracts : [];
      const strikes = [...new Set(all.map((item) => item.strike))].sort((a, b) => a - b);
      const spotNow = Number(chainBody.spot) || candlesRef.current.at(-1)?.close || 0;
      const atm = strikes.reduce((best, strike, index) => (Math.abs(strike - spotNow) < Math.abs(strikes[best] - spotNow) ? index : best), 0);
      const keep = new Set(strikes.slice(Math.max(0, atm - 8), atm + 9));
      const live = new Map(chainRef.current.map((item) => [norm(item.symbol), item.premium]));
      const contracts = all.filter((item) => keep.has(item.strike)).map((item) => ({ ...item, premium: live.get(norm(item.symbol)) ?? item.premium }));
      if (!contracts.length && chainRef.current.length) return;
      chainRef.current = contracts;
      setChain(contracts);
      setChainExpiry(chainBody.expiry ?? null);
      setChainStatus(contracts.length ? `Live ${symbol} chain · ${chainBody.expiry ?? ""}` : `Option chain unavailable${chainBody.error ? `: ${chainBody.error}` : ""}`);
    });
    void loadChain();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void loadChain(); }, 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [symbol]);

  // ---- live quotes: one socket per index, subscriptions updated in place ------------
  // The quote socket streams NSE / BSE instruments only. For an MCX commodity it keeps the index
  // ticker, and the commodity's premiums refresh with the option-chain poll instead (an MCX symbol in
  // the NSE batch request would only fail it).
  const subscription = useMemo(() => ({
    underlying: isCommodity(symbol) ? "NIFTY" : symbol,
    marketSymbols: TICKER,
    optionSymbols: isCommodity(symbol) ? [] : Array.from(new Set(chain.map((item) => norm(item.symbol)))).sort(),
    tradeSymbols: Array.from(new Set(paperOrders.map((order) => norm(order.symbol)))).sort(),
  }), [chain, paperOrders, symbol]);
  const socketRef = useRef<WebSocket | null>(null);
  const subscriptionKey = JSON.stringify(subscription);
  useEffect(() => {
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(subscriptionKey);
  }, [subscriptionKey]);
  const subscriptionRef = useRef(subscriptionKey);
  subscriptionRef.current = subscriptionKey;

  // Server-side the socket shares one batched Groww poller across tabs and only pushes prices that
  // moved. The client reconnects with backoff and falls back to slow HTTP polling of the index
  // quotes while the socket server is unreachable, so the header never sits on "--".
  useEffect(() => {
    let socket: WebSocket | null = null;
    let closed = false;
    let attempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    // Ticks arrive one message at a time; each used to be its own render of the whole page. They
    // are now collected here and applied together at most every TICK_FLUSH_MS.
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingQuotes: Record<string, number> = {};
    const pendingChain = new Map<string, number>();
    const pendingOrders = new Map<string, number>();
    let candlesDirty = false;
    const flush = () => {
      flushTimer = null;
      if (closed) return;
      if (Object.keys(pendingQuotes).length) {
        const next = { ...pendingQuotes };
        for (const key of Object.keys(pendingQuotes)) delete pendingQuotes[key];
        setQuotes((current) => (Object.entries(next).every(([key, value]) => current[key] === value) ? current : { ...current, ...next }));
      }
      if (candlesDirty) { candlesDirty = false; setCandles(candlesRef.current); }
      if (pendingChain.size) {
        let touched = false;
        const nextChain = chainRef.current.map((item) => { const price = pendingChain.get(norm(item.symbol)); if (!price || price === item.premium) return item; touched = true; return { ...item, premium: price, bid: price, ask: price }; });
        pendingChain.clear();
        if (touched) { chainRef.current = nextChain; setChain(nextChain); }
      }
      if (pendingOrders.size) {
        const prices = new Map(pendingOrders);
        pendingOrders.clear();
        setPaperOrders((current) => {
          let touched = false;
          const next = current.map((order) => {
            const price = prices.get(norm(order.symbol));
            if (!price || price === order.currentPrice) return order;
            touched = true;
            const pnl = (price - order.price) * order.quantity;
            const highWaterMark = order.trailingDistance ? Math.max(order.highWaterMark ?? order.price, price) : order.highWaterMark;
            return { ...order, currentPrice: price, highWaterMark, pnl, pnlPercent: order.price ? (price - order.price) / order.price * 100 : 0, quoteSource: "Groww live" };
          });
          return touched ? next : current;
        });
      }
    };
    const scheduleFlush = () => { if (!flushTimer) flushTimer = setTimeout(flush, TICK_FLUSH_MS); };

    const applyMarkets = (items: Array<{ symbol?: string; price?: number | null }>) => {
      let any = false;
      for (const item of items) if (item.symbol && typeof item.price === "number" && item.price > 0) { pendingQuotes[item.symbol] = item.price; any = true; }
      if (any) scheduleFlush();
    };
    const pollHttp = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const data = await fetch(`/api/market-data?provider=groww&symbols=${encodeURIComponent(TICKER.join(","))}`, { cache: "no-store" }).then((response) => response.json());
        const limited = /429|rate|budget/i.test(String(data.error ?? ""));
        if (data.error) setStreamDetail(String(data.error).slice(0, 240));
        if (Array.isArray(data.quotes) && data.quotes.length) { applyMarkets(data.quotes); setStreamStatus(data.delayed ? (limited ? "delayed · Groww rate-limited" : "delayed") : "polling"); }
        else if (data.error) setStreamStatus(limited ? "rate-limited" : "unavailable");
      } catch { /* keep the last prices */ }
    };
    const startPolling = () => {
      if (pollTimer) return;
      void pollHttp();
      pollTimer = setInterval(() => { void pollHttp(); }, 10_000);
    };
    const stopPolling = () => { if (pollTimer) clearInterval(pollTimer); pollTimer = null; };

    const onTick = (price: number) => {
      const bucket = Math.floor(Date.now() / 300_000) * 300;
      const current = candlesRef.current;
      const last = current.at(-1);
      const next = !last ? [{ time: bucket, open: price, high: price, low: price, close: price, volume: 0 }]
        : last.time >= bucket ? [...current.slice(0, -1), { ...last, high: Math.max(last.high, price), low: Math.min(last.low, price), close: price }]
          : [...current.slice(-150), { time: bucket, open: last.close, high: Math.max(last.close, price), low: Math.min(last.close, price), close: price, volume: 0 }];
      candlesRef.current = next;
      candlesDirty = true;
      scheduleFlush();
    };

    const connect = () => {
      if (closed) return;
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      setStreamStatus(attempts ? "reconnecting" : "connecting");
      socket = new WebSocket(process.env.NEXT_PUBLIC_API_WS_URL ?? `${protocol}://${window.location.hostname}:4000/ws/quotes`);
      socketRef.current = socket;
      socket.onopen = () => { attempts = 0; socket?.send(subscriptionRef.current); };
      socket.onclose = () => {
        if (socketRef.current === socket) socketRef.current = null;
        if (closed) return;
        setStreamStatus("unavailable");
        startPolling();
        attempts += 1;
        retryTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5)));
      };
      socket.onmessage = (event) => {
        let payload: { type?: string; state?: string; quote?: QuoteUpdate; quotes?: QuoteUpdate[] };
        try { payload = JSON.parse(event.data); } catch { return; }
        if (payload.type === "status" && payload.state) {
          setStreamStatus(payload.state);
          setStreamDetail(typeof (payload as { detail?: unknown }).detail === "string" ? String((payload as { detail?: string }).detail) : "");
          // Throttled or failing socket feed: keep the header filled from the slower HTTP route.
          if (payload.state === "live") stopPolling(); else if (payload.state === "rate-limited" || payload.state === "unavailable") startPolling();
          return;
        }
        if (payload.type === "markets" && Array.isArray(payload.quotes)) {
          stopPolling();
          applyMarkets(payload.quotes);
          return;
        }
        if (payload.type === "market" && payload.quote?.price) {
          const price = payload.quote.price;
          pendingQuotes[payload.quote.symbol || symbol] = price;
          onTick(price);
          return;
        }
        const updates = payload.quotes;
        if ((payload.type === "chain" || payload.type === "quotes") && updates?.length) {
          const prices = new Map<string, number>();
          for (const quote of updates) if (quote.price && quote.price > 0) prices.set(norm(quote.symbol), quote.price);
          if (!prices.size) return;
          for (const [key, price] of prices) (payload.type === "chain" ? pendingChain : pendingOrders).set(key, price);
          scheduleFlush();
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (flushTimer) clearTimeout(flushTimer);
      stopPolling();
      socket?.close();
      socketRef.current = null;
    };
  }, [symbol]);

  // ---- paper orders -------------------------------------------------------------------
  const exitPaper = useCallback(async (order: Order) => {
    setBusy(true);
    try {
      const response = await fetch(`/api/algo-trading?id=${encodeURIComponent(order.id)}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setMessage(data.error ?? "Paper exit failed"); return; }
      mutationVersion.current += 1;
      setPaperOrders((current) => current.filter((item) => item.id !== order.id));
      if (data.order) setHistory((current) => [data.order as Order, ...current.filter((item) => item.id !== order.id)]);
      log(`Paper exit ${order.symbol} · P&L ₹${money(data.order?.realizedPnl ?? order.pnl ?? 0)}`, "exit");
    } catch { setMessage("Paper exit request failed"); }
    finally { setBusy(false); }
  }, [log]);

  // Paper stop/target automation (never touches live positions; those exit server-side).
  useEffect(() => {
    const pending = paperOrders.find((order) => {
      if (order.mode === "ALGO_LIVE" || !["OPEN", "FILLED"].includes(order.status) || !order.stopLoss) return false;
      const premium = chain.find((item) => norm(item.symbol) === norm(order.symbol))?.premium ?? Number(order.currentPrice ?? order.price);
      const state = getOrderExitState(order, premium);
      return state.hitStop || state.hitTarget;
    });
    if (pending) void exitPaper(pending);
  }, [chain, paperOrders, exitPaper]);

  const premiumFor = (value: Contract | null) => chain.find((item) => norm(item.symbol) === norm(value?.symbol))?.premium;

  async function withMetadata(value: Contract): Promise<Contract> {
    if (value.tickSize && value.freezeQuantity && value.active !== undefined) return value;
    try {
      const data = await fetch(`/api/groww-instruments?q=${encodeURIComponent(value.symbol)}`, { cache: "no-store" }).then((response) => response.json());
      const exact = (data.instruments ?? []).find((item: SearchResult) => item.symbol === value.symbol);
      return exact ? { ...value, ...exact } : value;
    } catch { return value; }
  }

  function validTicket(): string | null {
    if (!contract) return "Select a contract first (search below, or load the trade-desk plan).";
    const sl = Number(stopLoss);
    const tp = Number(target);
    if (!(sl > 0) || !(tp > 0)) return "Enter the stop-loss and target premiums.";
    if (!(lots >= 1)) return "Lots must be at least 1.";
    return null;
  }

  async function placePaper() {
    const problem = validTicket();
    if (problem) { setMessage(problem); return; }
    const enriched = await withMetadata(contract!);
    setContract(enriched);
    const premium = premiumFor(enriched);
    if (!premium) { setMessage("No live premium for this contract yet; wait for the chain to load or pick a near-ATM strike."); return; }
    setBusy(true);
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        mode: "PAPER", orderSource: ticketOrigin, strategy: strategy.id, strategyName: `${strategy.name}${ticketSource !== "MANUAL" ? ` · ${ticketSource}` : ""}`, underlying: symbol,
        symbol: enriched.symbol, growwSymbol: enriched.growwSymbol, side: "BUY", quantity: lots * enriched.lotSize, lotSize: enriched.lotSize, price: premium,
        target: Number(target), stopLoss: Number(stopLoss), ...(Number(trailing) > 0 ? { trailingDistance: Number(trailing) } : {}), riskReward, maxLossPerTrade: readLocal<ScalperLimits>(SCALPER_SETTINGS_KEY, {}).maxLossPerTrade, maxLots: readLocal<ScalperLimits>(SCALPER_SETTINGS_KEY, {}).lots, expiry: enriched.expiry, optionType: enriched.type, strike: enriched.strike,
        tickSize: enriched.tickSize, freezeQuantity: enriched.freezeQuantity, contractActive: enriched.active, analysisDecision: analysis?.decision,
      }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.order) { setMessage(data.error ?? "Paper order rejected"); return; }
      mutationVersion.current += 1;
      setPaperOrders((current) => [data.order as Order, ...current]);
      setHistory((current) => [data.order as Order, ...current.filter((item) => item.id !== data.order.id)]);
      setTab("PAPER");
      setMessage(`Paper order placed: ${data.order.symbol} × ${data.order.quantity} @ ₹${data.order.price}`);
      log(`Paper entry ${data.order.symbol} × ${data.order.quantity} @ ₹${data.order.price}`, "entry");
    } catch { setMessage("Paper order request failed"); }
    finally { setBusy(false); }
  }

  function openLive() {
    const problem = validTicket();
    if (problem) { setMessage(problem); return; }
    if (!live?.enabled) { setMessage(`Live trading is disabled: ${(live?.disabledReasons ?? ["status unavailable"]).join("; ")}`); return; }
    setLiveDraft({ symbol: contract!.symbol, lots, stopLoss: Number(stopLoss), target: Number(target), source: ticketSource });
  }

  async function liveAction(action: "exit" | "mark_closed", order: Order) {
    const exitPrice = action === "mark_closed" ? Number(window.prompt(`Exit price you received in the Groww app for ${order.symbol}?`) ?? "") : undefined;
    if (action === "mark_closed" && !(Number(exitPrice) > 0)) return;
    setBusy(true);
    try {
      const response = await fetch("/api/live-orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, orderId: order.id, pin: livePin, exitPrice }) });
      const data = await response.json().catch(() => ({}));
      setMessage(response.ok ? `Live ${order.symbol} ${action === "exit" ? "exited" : "marked closed"}${data.order?.realizedPnl !== undefined ? ` · P&L ₹${money(data.order.realizedPnl)}` : ""}` : data.error ?? "Live action failed");
      if (response.ok) log(`LIVE ${action} ${order.symbol}`, "exit");
      await refreshLive();
    } finally { setBusy(false); }
  }

  async function search() {
    const value = query.trim().toUpperCase();
    if (value.length < 2) return;
    setSearching(true);
    try {
      const data = await fetch(`/api/groww-instruments?q=${encodeURIComponent(value)}`, { cache: "no-store" }).then((response) => response.json());
      setResults(Array.isArray(data.instruments) ? data.instruments.slice(0, 8) : []);
    } catch { setResults([]); }
    finally { setSearching(false); }
  }

  const loadPlan = useCallback((plan: TradePlan, context: { symbol: string; expiry: string | null; lotSize: number | null }) => {
    if (!plan.contract || !plan.premium) return;
    const size = context.lotSize && context.lotSize > 0 ? context.lotSize : FALLBACK_LOT[context.symbol] ?? 1;
    setContract({ symbol: plan.contract.trading_symbol, growwSymbol: plan.contract.trading_symbol, type: plan.contract.side, expiry: context.expiry ?? undefined, strike: plan.contract.strike, lotSize: size });
    setLots(Math.max(1, plan.lots ?? 1));
    setStopLoss(String(plan.premium.stop));
    setTarget(String(plan.premium.target1));
    setTrailing("");
    setTicketSource(`Desk ${plan.status}`);
    setTicketOrigin("MANUAL");
    setMessage(`Plan loaded: BUY ${plan.contract.trading_symbol} · SL ₹${plan.premium.stop} · T1 ₹${plan.premium.target1}. Status ${plan.status}${plan.status === "READY" ? "" : " (practise in paper mode)"}.`);
    document.getElementById("order-ticket")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, []);

  const [cacheClearing, setCacheClearing] = useState(false);
  const clearCache = useCallback(async () => {
    setCacheClearing(true);
    try {
      await fetch("/api/cache", { method: "POST", cache: "no-store" });
      setMessage("Server caches cleared (contract master, history, trade desk, sentiment). Reloading…");
      await refresh();
    } catch { setMessage("Cache clear failed; live data was not changed."); }
    finally { setCacheClearing(false); }
  }, [refresh]);
  const loadAdvice = useCallback((advice: OptionAdvice) => {
    if (!advice.contract || !advice.premium) return;
    const size = advice.lotSize && advice.lotSize > 0 ? advice.lotSize : FALLBACK_LOT[advice.symbol] ?? 1;
    setContract({ symbol: advice.contract.trading_symbol, growwSymbol: advice.contract.trading_symbol, type: advice.contract.side, expiry: advice.expiry ?? undefined, strike: advice.contract.strike, lotSize: size });
    setLots(1);
    setStopLoss(String(advice.premium.stop));
    setTarget(String(advice.premium.target1));
    setTrailing("");
    setTicketSource(`AI ${advice.source === "AI" ? "advisor" : "rule-based"}`);
    setTicketOrigin("MANUAL");
    setMessage(`AI suggestion loaded: BUY ${advice.contract.trading_symbol} · SL ₹${advice.premium.stop} · T1 ₹${advice.premium.target1}. Review before placing.`);
    document.getElementById("order-ticket")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, []);
  const aiContext = useCallback(() => ({
    symbol, timeframe: "5m", executionMode: live?.enabled ? "ALGO_LIVE_ARMED" : "PAPER", marketStatus: sessionLabelRef.current, deterministicAnalysis: analysis,
    candles: candlesRef.current.slice(-30), optionCandidates: [...chainRef.current].sort((left, right) => right.score - left.score).slice(0, 20), risk: { safeMode: safety.safeMode, killSwitch: safety.killSwitch, autoTradeEnabled: autoEnabled },
  }), [analysis, autoEnabled, live?.enabled, safety.killSwitch, safety.safeMode, symbol]);
  const sessionLabelRef = useRef("--");

  const loadStrategySetup = useCallback(() => {
    const setup = analysis?.setup;
    if (!setup?.contract || analysis?.pipeline?.decision !== "CONFIRMED") return;
    const picked = setup.contract;
    const row = chainRef.current.find((item) => norm(item.symbol) === norm(picked.symbol));
    setContract({ symbol: picked.symbol, growwSymbol: picked.symbol, type: picked.type, expiry: picked.expiry ?? row?.expiry, strike: picked.strike, lotSize: Number(picked.lot_size) > 0 ? Number(picked.lot_size) : row?.lotSize || FALLBACK_LOT[symbol] || 1, tickSize: picked.tick_size ?? row?.tickSize, freezeQuantity: picked.freeze_quantity ?? row?.freezeQuantity });
    setLots(Math.max(1, setup.lots ?? 1));
    setStopLoss(String(setup.stop_loss));
    setTarget(String(setup.target));
    setTrailing("");
    setTicketSource(sniperSelected ? `${strategy.name} ${setup.family ?? ""}`.trim() : `${strategy.name} ${setup.rr_choice ?? riskReward}`);
    setTicketOrigin("ALGO");
    setMessage(sniperSelected
      ? `${strategy.name} setup loaded: BUY ${picked.symbol} near ₹${setup.entry} · SL ₹${setup.stop_loss} (−25%) · 2x target ₹${setup.target} · score ${setup.score ?? "--"}. The server re-checks every gate when you place it.`
      : `${strategy.name} setup loaded: BUY ${picked.symbol} near ₹${setup.entry} · SL ₹${setup.stop_loss} · target ₹${setup.target} (${setup.rr_choice ?? riskReward} on the index, ${setup.risk_reward}R on the premium). The server re-checks every V5 gate when you place it.`);
    document.getElementById("order-ticket")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [analysis, riskReward, sniperSelected, strategy.name, symbol]);

  // A trade the server placed while this page was open (or since the last refresh): show it on the desk.
  useEffect(() => {
    const placed = autoTrader?.lastPlacedAt ?? null;
    if (!placed || placed === seenPlacement.current) return;
    const first = seenPlacement.current === null;
    seenPlacement.current = placed;
    setScalperRefresh((value) => value + 1);
    if (!first) {
      const event = autoTrader?.events.find((item) => item.status === "PLACED");
      log(`[Auto-execute] ${event?.text ?? "Trade placed on the Smart Scalper"}`, "entry");
    }
  }, [autoTrader, log]);
  const loadScalperBook = useCallback(async () => {
    try {
      const data = await fetch("/api/scalper?all=1", { cache: "no-store" }).then((response) => response.json());
      if (Array.isArray(data.positions)) setScalperPositions(data.positions as PositionView[]);
    } catch { /* keep the last book */ }
  }, []);
  useEffect(() => {
    void loadScalperBook();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void loadScalperBook(); }, 10_000);
    return () => clearInterval(timer);
  }, [loadScalperBook, scalperRefresh]);
  const exitScalper = useCallback(async (position: PositionView) => {
    if (!window.confirm(`Exit ${position.label} at the market? Paper order.`)) return;
    try {
      const data = await fetch("/api/scalper", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "exit", symbol: position.underlying, ids: [position.id], contracts: chainRef.current }) }).then((response) => response.json());
      setMessage(data.error ?? data.summary ?? `Exited ${position.label}`);
      if (!data.error) log(`[Scalper] exit ${position.label}${data.summary ? ` · ${data.summary}` : ""}`, "exit");
    } catch { setMessage("Scalper exit failed"); }
    setScalperRefresh((value) => value + 1);
  }, [log]);
  // Auto-execute is on for this view only when the server runs THIS strategy on THIS index.
  const autoOn = Boolean(autoTrader?.enabled && autoTrader.indices.includes(symbol) && (autoTrader.strategy ?? "VWAP_EMA_SCALP") === strategyId);
  const autoOtherStrategy = Boolean(autoTrader?.enabled && (autoTrader.strategy ?? "VWAP_EMA_SCALP") !== strategyId);
  const toggleAutoTrader = useCallback(async (enabled: boolean) => {
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "AUTO_TRADER", underlying: symbol, enabled, riskReward, strategy: strategyId, settings: readLocal<ScalperLimits>(SCALPER_SETTINGS_KEY, {}) }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setMessage(data.error ?? "Auto-execute update failed"); return; }
      setAutoTrader(data.autoTrader as AutoTrader);
      const text = enabled
        ? `Auto-execute ON for ${symbol}: the server places each confirmed ${strategy.name} setup on the Smart Scalper (paper), even with this page closed. One trade at a time: no new entry until the open trade exits at its target, SL or trailing SL.${sniperSelected ? " NIFTY Sniper also stops after 3 entries or 2 losses in a row today." : ""}`
        : `Auto-execute OFF for ${symbol}. Open positions are still managed on the server.`;
      setMessage(text);
      log(`[Auto-execute] ${text}`, "info");
    } catch { setMessage("Auto-execute update failed"); }
  }, [log, riskReward, sniperSelected, strategy.name, strategyId, symbol]);
  // The desk's limits changed while the server auto-executes this strategy: hand it the new ones
  // (lots, max loss...) so the next placement uses them, then re-read the analysis with them.
  const autoOnRef = useRef(autoOn);
  autoOnRef.current = autoOn;
  const onDeskSettings = useCallback(async (settings: ScalperLimits) => {
    // The desk reports its settings on mount too: re-run the (heavy) strategy analysis only when the
    // limits it is sized with actually changed.
    if (limitsKey(settings) !== analysedLimits.current) void refresh(true);
    if (!autoOnRef.current) return;
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "AUTO_TRADER", underlying: symbol, enabled: true, riskReward, strategy: strategyId, settings }) });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.autoTrader) { setAutoTrader(data.autoTrader as AutoTrader); log(`[Auto-execute] Settings updated on the server${settings.sniperLots ? ` (sniper ${settings.sniperLots} lot${settings.sniperLots > 1 ? "s" : ""})` : ""}`, "info"); }
    } catch { /* the next toggle sends them again */ }
  }, [log, refresh, riskReward, strategyId, symbol]);
  // ---- real money on the scalper's right panel: modify SL / target and exit (PIN each time) ------
  const liveRequest = useCallback(async (body: Record<string, unknown>, what: string) => {
    try {
      const response = await fetch("/api/live-orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) return String(data.error ?? `${what} failed`);
      const order = data.order as Order | undefined;
      const text = `LIVE ${what}: ${order?.symbol ?? ""}${order?.stopLoss !== undefined ? ` · SL ₹${money(order.stopLoss)}` : ""}${order?.target !== undefined ? ` · T ₹${money(order.target)}` : ""}${order?.realizedPnl !== undefined ? ` · P&L ₹${money(order.realizedPnl)}` : ""}`;
      setMessage(text);
      log(text, what === "exit" ? "exit" : "info");
      return null;
    } catch { return `${what} request failed`; }
    finally { void refreshLive(); }
  }, [log, refreshLive]);
  const onLiveModify = useCallback((id: string, changes: { stopLoss?: number; target?: number }, pin: string) => liveRequest({ action: "modify", orderId: id, pin, ...changes }, "modify"), [liveRequest]);
  const onLiveExit = useCallback((id: string, pin: string) => liveRequest({ action: "exit", orderId: id, pin }, "exit"), [liveRequest]);
  // ---- real money: arm / disarm automatic live orders (server-checked; PIN to arm) -----------
  // With the PDL-BF desk selected, arming is for PDL-BF (trade 1 goes live; trade 2 stays on paper).
  const armStrategyId: SignalStrategy | "PDL_BF" | "SWEEP_REV" = sweepView ? "SWEEP_REV" : pdlBfView ? "PDL_BF" : strategyId;
  const armStrategyName = sweepView ? "NIFTY Sweep Reversal" : pdlBfView ? "PDL-BF (trade 1 only)" : strategy.name;
  /** Switch NEW trades between PAPER and LIVE (real money). LIVE arms today at exact lots with the PIN; PAPER disarms. */
  const setLiveMode = useCallback(async (target: "LIVE" | "PAPER", lots = 1, pin = ""): Promise<string | null> => {
    if (target === "LIVE" && hedgeView) return "The 15-Min Hedge is paper only.";
    if (target === "LIVE" && !window.confirm(`REAL MONEY: switch ${armStrategyName} to LIVE at exactly ${lots} lot(s)?\n\nEvery confirmed setup today will be bought on Groww (intraday MIS) at ${lots} lot(s) with a stop-loss at Groww, without asking again. A trade the server limits cannot carry at that size is refused, never resized.`)) return "Cancelled";
    if (target === "PAPER" && !window.confirm("Switch new trades back to PAPER? Open live positions stay open and keep being managed (exit them from the LIVE cards).")) return "Cancelled";
    setArming(true);
    try {
      const response = await fetch("/api/live-orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(target === "LIVE" ? { action: "arm_auto", strategy: armStrategyId, lots, pin } : { action: "disarm_auto" }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { const text = `Switch to ${target} failed: ${data.error ?? "request failed"}`; setMessage(text); return String(data.error ?? "request failed"); }
      const text = target === "LIVE" ? `LIVE trading ON: ${armStrategyName}, exactly ${lots} lot(s), today only. Confirmed setups now go to Groww (with Automatic on, the server places them).` : "PAPER trading: new setups go to the paper book. Open live positions are still managed.";
      setMessage(text);
      log(`[MODE] ${text}`, "info");
      return null;
    } catch { setMessage(`Switch to ${target} failed`); return "request failed"; }
    finally { setArming(false); void refreshLive(); }
  }, [armStrategyId, armStrategyName, hedgeView, log, refreshLive]);
  const armLive = useCallback(async (arm: boolean) => {
    const error = await setLiveMode(arm ? "LIVE" : "PAPER", armLots, armPin);
    if (!error) setArmPin("");
  }, [armLots, armPin, setLiveMode]);
  // PDL-BF on the Scalper: its Automatic switch is the server's PDL-BF auto-execute for this index.
  const pdlAutoOn = Boolean(autoTrader?.enabled && autoTrader.strategy === "PDL_BF" && autoTrader.indices.includes(symbol));
  const selectPdlBf = useCallback(() => {
    setHedgeView(false);
    setSweepView(false);
    setPdlBfView(true);
    setMessage("PDL-BF selected (here and on the Scalper): on each previous-day / 4H low breakdown failure the server places trade 2 (3 lots, 1-minute confirmation, scaled out) and trade 1 (1 lot, 5-minute confirmation) on the best strike, through the Scalper, while auto-execute is on.");
  }, []);
  const selectHedge = useCallback(() => {
    setPdlBfView(false);
    setSweepView(false);
    setHedgeView(true);
    setMessage("15-Min Opening Hedge selected (paper): between 09:15 and 09:20 the server buys a call and a put on NIFTY, BANKNIFTY and SENSEX, each leg with its own stop, target and time exit. Turn Auto-execute on, or run it in parallel with another strategy.");
  }, []);
  const hedgeParallel = autoTrader?.parallelStrategy === "HEDGE_15M";
  const hedgeAutoOn = hedgeParallel ? Boolean(autoTrader?.parallelEnabled) : Boolean(autoTrader?.enabled && autoTrader.strategy === "HEDGE_15M");
  const toggleHedgeAuto = useCallback(async (enabled: boolean) => {
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: hedgeParallel ? "AUTO_TRADER_PARALLEL" : "AUTO_TRADER", underlying: "NIFTY", enabled, strategy: "HEDGE_15M" }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setMessage(data.error ?? "Auto-execute update failed"); return; }
      setAutoTrader(data.autoTrader as AutoTrader);
      const text = enabled ? "15-Min Hedge auto-execute ON (paper)." : "15-Min Hedge auto-execute OFF. Open legs keep their stop, target and time exit.";
      setMessage(text);
      log(`[Auto-execute] ${text}`, "info");
    } catch { setMessage("Auto-execute update failed"); }
  }, [hedgeParallel, log]);
  const selectSweep = useCallback(() => {
    setHedgeView(false);
    setPdlBfView(false);
    setSweepView(true);
    setMessage("NIFTY Sweep Reversal selected (paper unless armed live): CALL on a failed breakdown of PDL / previous 4H low, PUT on a failed breakout of PDH / previous 4H high; the strike comes from India VIX + Greeks. Turn Auto-execute on to let the server place confirmed setups on the Scalper, or run it in parallel with another strategy.");
  }, []);
  // Sweep Reversal on the Scalper: Automatic is its server auto-execute (as the parallel strategy when it is set as one).
  const sweepAutoOn = Boolean((autoTrader?.enabled && autoTrader.strategy === "SWEEP_REV" && autoTrader.indices.includes("NIFTY")) || (autoTrader?.parallelEnabled && autoTrader.parallelStrategy === "SWEEP_REV"));
  const toggleSweepAuto = useCallback(async (enabled: boolean) => {
    try {
      const parallel = autoTrader?.parallelStrategy === "SWEEP_REV";
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: parallel ? "AUTO_TRADER_PARALLEL" : "AUTO_TRADER", underlying: "NIFTY", enabled, strategy: "SWEEP_REV" }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setMessage(data.error ?? "Auto-execute update failed"); return; }
      setAutoTrader(data.autoTrader as AutoTrader);
      const text = enabled
        ? `NIFTY Sweep Reversal auto-execute ON${parallel ? " (in parallel)" : ""}: confirmed setups go to the Smart Scalper (paper), or to Groww when Sweep Reversal is armed LIVE, with the India VIX + Greeks strike.`
        : "NIFTY Sweep Reversal auto-execute OFF. An open position is still managed (NIFTY stop, trail, 15:15 exit).";
      setMessage(text);
      log(`[Auto-execute] ${text}`, "info");
    } catch { setMessage("Auto-execute update failed"); }
  }, [autoTrader?.parallelStrategy, log]);
  const sweepOpen = autoTrader?.parallelStrategy === "SWEEP_REV" ? autoTrader.parallelOpenTrade : autoTrader?.strategy === "SWEEP_REV" ? autoTrader.openTrade : null;
  const sweepStatus = sweepOpen
    ? `Trade open: BUY ${sweepOpen.label} · SL ₹${money(sweepOpen.stop)} · T ₹${money(sweepOpen.target)}${sweepOpen.stage ? ` (${sweepOpen.stage.toLowerCase()})` : ""}: no new Sweep Reversal trade until it exits`
    : sweepAutoOn ? (autoTrader?.lastByStrategy?.SWEEP_REV?.NIFTY?.text ?? "Watching NIFTY: scans after every candle close") : "";
  const togglePdlBfAuto = useCallback(async (enabled: boolean) => {
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "AUTO_TRADER", underlying: symbol, enabled, strategy: "PDL_BF" }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setMessage(data.error ?? "Auto-execute update failed"); return; }
      setAutoTrader(data.autoTrader as AutoTrader);
      const text = enabled
        ? `PDL-BF auto-execute ON for ${symbol}: confirmed trade 1 (5m) and trade 2 (1m) setups go through the Smart Scalper. Trade 1 goes to Groww only when PDL-BF is separately armed LIVE; trade 2 stays paper.`
        : `PDL-BF auto-execute OFF for ${symbol}. Open positions are still managed on the server.`;
      setMessage(text);
      log(`[Auto-execute] ${text}`, "info");
    } catch { setMessage("Auto-execute update failed"); }
  }, [log, symbol]);
  const pdlStatus = !autoTrader || autoTrader.strategy !== "PDL_BF" ? "" : autoTrader.openTrade
    ? `Trade open: BUY ${autoTrader.openTrade.label} on ${autoTrader.openTrade.underlying} · SL ₹${money(autoTrader.openTrade.stop)} · T ₹${money(autoTrader.openTrade.target)}: no new trade until it exits`
    : pdlAutoOn ? (autoTrader.lastByIndex[symbol]?.text ?? "Watching: scans a few seconds after every 1-minute close") : "";
  const autoStatus = !autoTrader ? "" : autoTrader.openTrade
    ? `Trade open: BUY ${autoTrader.openTrade.label} on ${autoTrader.openTrade.underlying} · SL ₹${money(autoTrader.openTrade.stop)} · T ₹${money(autoTrader.openTrade.target)}${autoTrader.openTrade.stage ? ` (${autoTrader.openTrade.stage.toLowerCase()})` : ""} — no new trade until it exits at its target, SL or trailing SL`
    : autoOn ? (autoTrader.lastByIndex[symbol]?.text ?? "Watching: checks a few seconds after every 1-minute close") : "";

  // ---- place on the Smart Scalper (paper) --------------------------------------------------
  // The server re-runs the scalper and every V5 gate before it places anything; the scalper book's
  // own limits (trade cap, max loss, daily loss, loss streak, one position, 15:30) still apply.
  const placeOnScalper = useCallback(async (reason: "AUTO" | "MANUAL"): Promise<{ placed: boolean; error?: string }> => {
    const setup = analysis?.setup;
    if (!setup?.setup_id || analysis?.pipeline?.decision !== "CONFIRMED") return { placed: false, error: `No confirmed ${strategy.name} setup` };
    attemptedSetups.current.add(setup.setup_id);
    try {
      const response = await fetch("/api/algo-trading", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        action: "PLACE_ON_SCALPER", underlying: symbol, riskReward, strategy: strategyId, settings: readLocal<ScalperLimits>(SCALPER_SETTINGS_KEY, {}), contracts: chainRef.current,
      }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.placed) {
        const text = `${reason === "AUTO" ? "Auto-place" : "Place"} on scalper refused: ${data.error ?? "request failed"}${Array.isArray(data.reasons) && data.reasons.length ? ` (${data.reasons.slice(0, 4).join(", ")})` : ""}`;
        setMessage(text);
        log(text, "info");
        return { placed: false, error: String(data.error ?? "refused") };
      }
      setScalperRefresh((value) => value + 1);
      setMessage(`${reason === "AUTO" ? "Auto-placed" : "Placed"} on the Smart Scalper (paper): ${data.summary ?? ""}`);
      log(`[${strategy.name}] ${data.summary ?? "placed on the scalper"}`, "entry");
      return { placed: true };
    } catch { setMessage("Place on scalper request failed"); return { placed: false, error: "request failed" }; }
  }, [analysis, log, riskReward, strategy.name, strategyId, symbol]);

  // The selected premium's 1-minute candles (the scalper's volume-profile series), folded with
  // the live premium from the chain socket.
  const scalpSymbol = analysis?.calculations?.scalp?.selected?.symbol ?? analysis?.calculations?.sniper?.selected?.symbol ?? analysis?.setup?.contract?.symbol ?? "";
  useEffect(() => {
    if (!scalpSymbol) { setPremiumBars([]); return; }
    let cancelled = false;
    const load = () => fetch(`/api/market-data/option-history?symbol=${encodeURIComponent(scalpSymbol)}&timeframe=1m`, { cache: "no-store" }).then((response) => response.json())
      .then((body) => { if (!cancelled && Array.isArray(body.candles)) setPremiumBars(body.candles as ChartBar[]); }).catch(() => undefined);
    void load();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [scalpSymbol]);
  const scalpPremium = chain.find((item) => norm(item.symbol) === norm(scalpSymbol))?.premium;
  useEffect(() => {
    if (!(scalpPremium && scalpPremium > 0)) return;
    setPremiumBars((current) => {
      const bucket = Math.floor(Date.now() / 60_000) * 60;
      const last = current.at(-1);
      if (!last || bucket > last.time) return [...current.slice(-400), { time: bucket, open: last?.close ?? scalpPremium, high: Math.max(last?.close ?? scalpPremium, scalpPremium), low: Math.min(last?.close ?? scalpPremium, scalpPremium), close: scalpPremium }];
      return [...current.slice(0, -1), { ...last, high: Math.max(last.high, scalpPremium), low: Math.min(last.low, scalpPremium), close: scalpPremium }];
    });
  }, [scalpPremium]);

  const switchIndex = useCallback((next: string) => { setSymbol(next); setContract(null); setResults([]); setQuery(""); }, []);
  // Choosing a strategy here (or on the Scalper) switches what is analysed and what Automatic trades.
  const selectStrategy = useCallback((next: SignalStrategy) => {
    setHedgeView(false);
    setPdlBfView(false);
    setSweepView(false);
    setStrategyId(next);
    setAnalysis(null);
    if (next === "NIFTY_SNIPER" && symbol !== "NIFTY") switchIndex("NIFTY");
    setMessage(next === "NIFTY_SNIPER" ? "NIFTY Sniper AI selected (paper): turn Auto-execute on (or Trade: Automatic on the Scalper) to let the server place confirmed setups. It returns NO TRADE on most sessions by design." : "VWAP-EMA Scalper selected.");
  }, [switchIndex, symbol]);

  // ---- derived ---------------------------------------------------------------------------
  const openPaper = useMemo(() => paperOrders.filter((order) => ["OPEN", "FILLED"].includes(order.status)), [paperOrders]);
  // A scalper trade pins the desk's chart: when one opens on another index, switch the desk to it once.
  const pinnedSeen = useRef<string | null>(null);
  useEffect(() => {
    const open = scalperPositions[0];
    if (!open || pinnedSeen.current === open.id) return;
    pinnedSeen.current = open.id;
    // Stay put while this index still has a trade of its own (hedge legs on three indices close one by one).
    if (scalperPositions.every((position) => position.underlying !== symbol)) switchIndex(open.underlying);
  }, [scalperPositions, switchIndex, symbol]);
  // Every other index with an open scalper trade (a 15-Min Hedge can hold three at once).
  const pinnedElsewhere = useMemo(() => {
    const others = scalperPositions.filter((position) => position.underlying !== symbol);
    return [...new Set(others.map((position) => position.underlying))].map((underlying) => ({ underlying, label: others.filter((position) => position.underlying === underlying).map((position) => position.label).join(" + ") }));
  }, [scalperPositions, symbol]);
  const paperPnl = openPaper.reduce((sum, order) => sum + (order.pnl ?? 0), 0) + scalperPositions.reduce((sum, position) => sum + position.pnl, 0);
  const livePositions = live?.positions ?? [];
  const livePnl = livePositions.reduce((sum, order) => sum + (order.pnl ?? 0), 0);
  const sessionLabel: string = !analysis?.session ? "--" : !analysis.session.market_open ? "MARKET CLOSED" : analysis.session.entry_permitted ? "ENTRY WINDOW" : analysis.session.window.replaceAll("_", " ");
  sessionLabelRef.current = sessionLabel;
  const score = analysis?.calculations?.score ?? {};
  const underlying = analysis?.calculations?.underlying ?? {};
  const regime = analysis?.calculations?.regime;
  const { vwap, ema20, ema50 } = underlying;
  const scalp = analysis?.calculations?.scalp;
  const scalpCriteria = Array.isArray(scalp?.criteria) ? scalp.criteria : [];
  const scalpPlan = scalp?.plan ?? null;
  const scalpSide = scalp?.selected?.type ?? scalp?.tape?.side ?? null;
  // Pipeline gate codes are shared with the other strategies; name them for this one.
  const sniperRead = analysis?.calculations?.sniper;
  const GATE_LABELS: Record<string, string> = sniperSelected
    ? { BREAKOUT_INVALID: "setup", RETEST_NOT_CONFIRMED: "1m trigger", STRATEGY_NOT_CONFIRMED: "strategy", PREMIUM_TARGET_UNREACHABLE: "2x feasibility", RR_BELOW_MINIMUM: "R:R", SCORE_BELOW_MINIMUM: "score ≥ 60" }
    : { BREAKOUT_INVALID: "VWAP", RETEST_NOT_CONFIRMED: "5/9 EMA trigger", STRATEGY_NOT_CONFIRMED: "strategy", PREMIUM_TARGET_UNREACHABLE: "charges vs reward", RR_BELOW_MINIMUM: `R:R ${scalp?.rr_choice ?? riskReward}` };
  // The risk-reward drawing on the selected premium: the confirmed setup, else the plan in progress.
  const rrBox: RiskRewardBox | null = useMemo(() => {
    const setup = analysis?.setup;
    if (setup?.contract && setup.entry && setup.stop_loss && setup.target) return { entry: setup.entry, stop: setup.stop_loss, target: setup.target, fromTime: epochOf(setup.trigger_time), quantity: setup.quantity, label: `BUY ${setup.contract.type} ${setup.family ? "2x" : setup.rr_choice ?? riskReward}` };
    if (scalpPlan?.entry && scalpPlan.stop_loss && scalpPlan.target && scalpPlan.stop_loss < scalpPlan.entry && scalpPlan.target > scalpPlan.entry) return { entry: scalpPlan.entry, stop: scalpPlan.stop_loss, target: scalpPlan.target, fromTime: epochOf(scalp?.trigger?.time), quantity: scalpPlan.quantity, label: `Plan ${riskReward} (not confirmed)` };
    return null;
  }, [analysis?.setup, riskReward, scalp?.trigger?.time, scalpPlan]);
  // The scalper read handed to the Smart Scalper desk, which trades it (auto or manual).
  const vwapScalp: VwapScalpSignal | null = useMemo(() => {
    if (sniperSelected) {
      if (!sniperRead) return null;
      const setup = analysis?.setup;
      const confirmed = analysis?.pipeline?.decision === "CONFIRMED" && Boolean(setup?.contract && setup.setup_id);
      const picked = sniperRead.selected ? { symbol: sniperRead.selected.symbol, strike: sniperRead.selected.strike, type: sniperRead.selected.type } : null;
      const feas = sniperRead.feasibility;
      const planned = confirmed && setup ? { entry: setup.entry, stop: setup.stop_loss, target: setup.target, quantity: setup.quantity, rrChoice: "2x", riskReward: setup.risk_reward }
        : feas ? { entry: feas.entry, stop: feas.stop_loss, target: feas.target, quantity: feas.quantity, rrChoice: "2x", riskReward: undefined } : null;
      const failedFilters = (sniperRead.hard_filters ?? []).filter((item) => !item.passed).map((item) => item.code.toLowerCase().replaceAll("_", " "));
      const failedGates = (analysis?.pipeline?.gates ?? []).filter((gate) => !gate.passed).map((gate) => GATE_LABELS[gate.code] ?? gate.code.toLowerCase().replaceAll("_", " "));
      return {
        strategy: "NIFTY_SNIPER", confirmed, setupId: confirmed ? setup?.setup_id ?? null : null, side: sniperRead.direction === "CALL" ? "CE" : sniperRead.direction === "PUT" ? "PE" : null,
        selected: picked, plan: planned, triggerTime: setup?.trigger_time ?? sniperRead.trigger?.time ?? null,
        criteriaMet: Math.round(sniperRead.score?.total ?? 0), criteriaTotal: 100,
        detail: [sniperRead.state, sniperRead.family?.replaceAll("_", " ").toLowerCase(), sniperRead.score?.band?.replaceAll("_", " ").toLowerCase()].filter(Boolean).join(" · "),
        waitingOn: failedFilters.length ? failedFilters.slice(0, 4) : failedGates.slice(0, 4),
        reason: String(analysis?.strategy_reason ?? analysis?.reason ?? ""),
      };
    }
    if (!scalp) return null;
    const setup = analysis?.setup;
    const confirmed = analysis?.pipeline?.decision === "CONFIRMED" && Boolean(setup?.contract && setup.setup_id);
    const picked = scalp.selected ? { symbol: scalp.selected.symbol, strike: scalp.selected.strike, type: scalp.selected.type } : null;
    const planned = confirmed && setup ? { entry: setup.entry, stop: setup.stop_loss, target: setup.target, quantity: setup.quantity, rrChoice: setup.rr_choice ?? riskReward, riskReward: setup.risk_reward, netRiskReward: setup.net_risk_reward }
      : scalpPlan?.entry && scalpPlan.stop_loss && scalpPlan.target ? { entry: scalpPlan.entry, stop: scalpPlan.stop_loss, target: scalpPlan.target, quantity: scalpPlan.quantity, rrChoice: scalp.rr_choice, riskReward: scalpPlan.risk_reward, netRiskReward: scalpPlan.net_risk_reward } : null;
    const failedGates = (analysis?.pipeline?.gates ?? []).filter((gate) => !gate.passed).map((gate) => GATE_LABELS[gate.code] ?? gate.code.toLowerCase().replaceAll("_", " "));
    return {
      confirmed, setupId: confirmed ? setup?.setup_id ?? null : null, side: scalp.tape?.side ?? null, selected: picked, plan: planned, triggerTime: setup?.trigger_time ?? scalp.trigger?.time ?? null,
      criteriaMet: scalpCriteria.filter((item) => item.passed).length, criteriaTotal: scalpCriteria.length,
      waitingOn: [...scalpCriteria.filter((item) => !item.passed).map((item) => item.name), ...(scalpCriteria.length > 0 && scalpCriteria.every((item) => item.passed) ? failedGates : [])],
      reason: String(analysis?.strategy_reason ?? scalp.tape?.reason ?? ""),
    };
  }, [analysis, riskReward, scalp, scalpPlan, sniperRead, sniperSelected]);
  const profileLevels: ChartLevel[] = useMemo(() => scalp?.profile ? [
    { price: scalp.profile.poc, color: "#f0c36b", title: "POC", dashed: true },
    { price: scalp.profile.vah, color: "#8fa3a8", title: "VAH", dashed: true },
    { price: scalp.profile.val, color: "#8fa3a8", title: "VAL", dashed: true },
  ] : [], [scalp?.profile]);
  const strategyTrend = useMemo(() => ({ regime: regime ?? null, vwap: Number(vwap) || null, ema20: Number(ema20) || null, ema50: Number(ema50) || null }), [regime, vwap, ema20, ema50]);
  const ticketPremium = premiumFor(contract);
  const ticketRisk = ticketPremium && Number(stopLoss) > 0 ? (ticketPremium - Number(stopLoss)) * lots * lotSize : null;
  const ticketReward = ticketPremium && Number(target) > 0 ? (Number(target) - ticketPremium) * lots * lotSize : null;

  return (
    <main className="exec-page">
      <header className="exec-header">
        <div className="exec-brand"><b>TradePulse</b><small>Index options desk</small></div>
        <div className="algo-ticker" aria-label="Live index quotes">{TICKER.map((item) => <span key={item}><b>{item}</b><small>{quotes[item] ? money(quotes[item]) : "--"}</small></span>)}{isCommodity(symbol) ? <span title="Nearest MCX future (the option chain's underlying)"><b>{underlyingName(symbol)} FUT</b><small>{spot ? money(spot) : "--"}</small></span> : null}</div>
        <div className="exec-badges">
          <span className={live?.enabled ? "exec-badge exec-badge-live" : "exec-badge"} title={live?.enabled ? "Live trading armed on the server" : (live?.disabledReasons ?? []).join("\n")}>{live?.enabled ? "LIVE ARMED" : "PAPER ONLY"}</span>
          {safety.killSwitch && <span className="exec-badge exec-badge-danger" title={safety.reason}>KILL SWITCH</span>}
          {safety.safeMode && <span className="exec-badge exec-badge-danger" title={safety.reason}>SAFE MODE</span>}
          <span className="exec-badge">{sessionLabel}</span>
          <IstClock />
          <span className={streamStatus === "live" ? "exec-badge gain" : "exec-badge warning"} title={streamDetail || undefined}>Quotes {streamStatus}</span>
          <button type="button" className="exec-badge exec-badge-button" onClick={() => void clearCache()} disabled={cacheClearing}>{cacheClearing ? "Clearing…" : "Clear cache"}</button>
          <span className="exec-badge">Margin {account?.available !== null && account?.available !== undefined ? `₹${money(account.available)}` : "--"}</span>
        </div>
      </header>

      <div className="exec-content">
        <p className="exec-message" role="status">{message}</p>
        <MarketIntelPanel symbol={symbol} onSymbolChange={switchIndex} onUsePlan={loadPlan} />
        <WhenVisible><HedgeStrategyPanel symbol={symbol} onSymbolChange={switchIndex} vix={quotes["INDIA VIX"] ?? null} trend={strategyTrend} /></WhenVisible>
        <AIMonitoringPanel symbol={symbol} strategyId={strategy.id} buildContext={aiContext} onLoadAdvice={loadAdvice} />


        <div className="exec-grid">
          <article className="mi-card exec-strategy">
            <div className="algo-panel-head">
              {hedgeView
                ? <div><span className="algo-kicker">NIFTY · BANKNIFTY · SENSEX · PAPER · CALL + PUT BUY · OPENING WINDOW</span><h2>15-Min Opening Hedge</h2></div>
                : sweepView
                ? <div><span className="algo-kicker">NIFTY · PAPER · 5M · PDL / PDH / 4H SWEEP · 1.5 ATR + 2R · VIX + GREEKS STRIKE</span><h2>NIFTY Sweep Reversal · Bidirectional PDL / PDH / 4H</h2></div>
                : pdlBfView
                ? <div><span className="algo-kicker">DEFAULT STRATEGY · PAPER · 1M + 5M · PDL 1:2 · 4H LOW 1:1.5</span><h2>PDL-BF · Previous Day / 4H Low Breakdown Failure</h2></div>
                : <div><span className="algo-kicker">V5 RULE ENGINE · {strategy.name.toUpperCase()} · {symbol}</span><h2>{strategy.name}: <span className={analysis?.pipeline?.decision === "CONFIRMED" ? "gain" : "warning"}>{analysis?.pipeline?.decision ?? analysis?.decision ?? "WAITING"}</span></h2></div>}
              <div className="exec-strategy-controls">
                <select aria-label="Strategy" value={hedgeView ? "HEDGE_15M" : sweepView ? "SWEEP_REV" : pdlBfView ? "PDL_BF" : strategyId} onChange={(event) => { const next = event.target.value; if (next === "PDL_BF") selectPdlBf(); else if (next === "SWEEP_REV") selectSweep(); else if (next === "HEDGE_15M") selectHedge(); else selectStrategy(next as SignalStrategy); }} title="The strategy this card shows and the Scalper trades">
                  <option value="PDL_BF">Strategy: PDL-BF (Previous Day / 4H Low Breakdown Failure)</option>
                  <option value="VWAP_EMA_SCALP">Strategy: VWAP-EMA Scalper</option>
                  <option value="NIFTY_SNIPER">Strategy: NIFTY Sniper AI</option>
                  <option value="SWEEP_REV">Strategy: NIFTY Sweep Reversal (PDL / PDH / 4H, VIX + Greeks)</option>
                  <option value="HEDGE_15M">Strategy: 15-Min Hedge (opening call + put buy, 3 indices)</option>
                </select>
                {pdlBfView || sweepView || hedgeView ? null : <>
                {!sniperSelected ? <select aria-label="Risk reward" value={riskReward} onChange={(event) => setRiskReward(event.target.value as RiskReward)} title="Target as a multiple of the stop distance on the index; the premium target follows from delta and gamma">{RR_CHOICES.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select> : null}
                <button type="button" className="exec-auto-place" onClick={() => document.querySelector(".scalper")?.scrollIntoView({ behavior: "smooth", block: "start" })} title={`Automatic placing runs on the Scalper: Strategy ${strategy.name}, Engine on, Trade Automatic`}>Auto-trade on the Scalper ↓</button>
                <button type="button" onClick={() => void refresh()} disabled={busy}>{busy ? "…" : "Refresh"}</button>
                </>}
              </div>
            </div>
            <ParallelStrategyControl autoTrader={autoTrader} symbol={symbol} onChange={(status) => setAutoTrader(status as AutoTrader)} onMessage={setMessage} />
            {hedgeView ? <Hedge15Panel autoTrader={autoTrader} onAutoTrader={(status) => setAutoTrader(status as AutoTrader)} onMessage={(text) => { setMessage(text); log(`[15-Min Hedge] ${text}`, "info"); }} /> : sweepView ? <SweepReversalPanel symbol={symbol} onAutoTrader={(status) => setAutoTrader(status as AutoTrader)} onMessage={(text) => { setMessage(text); log(`[Sweep Reversal] ${text}`, "info"); }} /> : pdlBfView ? <PdlBfPanel embedded /> : <>
            <p className="mi-note">{strategy.description}</p>
            {isCommodity(symbol) ? <p className="mi-note"><b>{underlyingName(symbol)} · MCX options on futures.</b> Contracts, lot and tick sizes come from Groww&apos;s instrument list; the chart and VWAP read the nearest future. Entries {entryWindowLabel(symbol)}, square-off {squareOffLabel(symbol)} IST. India VIX does not apply (that criterion and gate are off), premiums refresh with the option chain rather than tick by tick, and charges use the NSE schedule as an approximation.</p> : null}
            {sniperSelected && symbol !== "NIFTY" ? <p className="warning">NIFTY Sniper AI trades NIFTY only (v1). <button type="button" onClick={() => switchIndex("NIFTY")}>Switch to NIFTY</button></p> : null}
            {sniperSelected && analysis?.setup?.contract ? (
              <div className="exec-setup"><b className={analysis.setup.contract.type === "PE" ? "loss" : "gain"}>BUY {analysis.setup.contract.symbol} × {analysis.setup.quantity ?? "--"}</b><span>{analysis.setup.family?.replaceAll("_", " ").toLowerCase()} · score {analysis.setup.score} ({analysis.setup.band?.replaceAll("_", " ").toLowerCase()}) · premium entry ~₹{money(analysis.setup.entry)} · SL ₹{money(analysis.setup.stop_loss)} (−25%) · 1.5x ₹{money(analysis.setup.partial_target)} · 2x target ₹{money(analysis.setup.target)} · max loss ₹{money(analysis.setup.planned_max_loss)} planned / ₹{money(analysis.setup.max_loss)} stressed · index invalidation {money(analysis.setup.spot?.stop)} · stop and target are recomputed from the actual fill</span></div>
            ) : !sniperSelected && analysis?.setup?.contract ? (
              <div className="exec-setup"><b className={analysis.setup.contract.type === "PE" ? "loss" : "gain"}>BUY {analysis.setup.contract.symbol} × {analysis.setup.quantity ?? "--"}</b><span>Premium entry ₹{money(analysis.setup.entry)} · SL ₹{money(analysis.setup.stop_loss)} · target ₹{money(analysis.setup.target)} · {analysis.setup.rr_choice} on the index = {analysis.setup.risk_reward}R on the premium ({analysis.setup.net_risk_reward}R after charges) · max loss ₹{money(analysis.setup.planned_max_loss)} planned / ₹{money(analysis.setup.max_loss)} stressed · refused if filled above ₹{money(analysis.setup.max_entry)}</span></div>
            ) : null}
            {analysis?.setup?.contract && analysis.pipeline?.decision === "CONFIRMED" && (
              <div className="exec-actions">
                <button type="button" className="exec-paper" onClick={() => void placeOnScalper("MANUAL")} disabled={busy || attemptedSetups.current.has(analysis.setup.setup_id ?? "")}>Place on Scalper (paper)</button>
                <button type="button" className="mi-use-plan" onClick={loadStrategySetup}>Load into the order ticket</button>
              </div>
            )}
            <div className={`exec-auto${autoOn ? " on" : ""}`} role="group" aria-label="Auto-execute on the Smart Scalper">
              <label className="exec-auto-switch"><input type="checkbox" checked={autoOn} onChange={(event) => void toggleAutoTrader(event.target.checked)} /><span /> <b>Auto-execute on Scalper</b> <small>{strategy.name} · {symbol} · paper{sniperSelected ? " · 25% SL / 2x" : ` · ${riskReward}`}</small></label>
              <span className="exec-auto-status">{autoOn || autoTrader?.openTrade ? autoStatus : "Off: confirmed setups wait for you to place them. Turn on to let the server place them automatically, one trade at a time."}</span>
              {autoTrader?.enabled && !autoOtherStrategy && autoTrader.indices.some((index) => index !== symbol) ? <small className="mi-note">Also auto-executing: {autoTrader.indices.filter((index) => index !== symbol).join(", ")}</small> : null}
              {autoOtherStrategy ? <small className="mi-note">The server is auto-executing {autoTrader?.strategy === "NIFTY_SNIPER" ? "NIFTY Sniper AI" : autoTrader?.strategy === "PDL_BF" ? "PDL-BF (default, see the PDL-BF desk above)" : autoTrader?.strategy === "SWEEP_REV" ? "NIFTY Sweep Reversal" : autoTrader?.strategy === "HEDGE_15M" ? "15-Min Hedge" : "VWAP-EMA"} on {autoTrader?.indices.join(", ")}. Turning it on here switches the auto-trader to {strategy.name}.</small> : null}
            </div>
            {sniperSelected ? <SniperPanel sniper={sniperRead} decision={analysis?.pipeline?.decision} /> : null}
            {!sniperSelected ? <>
            <div className="exec-score">
              {(scalp?.criteria ?? []).map((item) => (
                <span key={item.key} className={item.passed ? "pass" : "fail"} title={item.detail}><small>{item.name}</small><b className={item.passed ? "gain" : "warning"}>{item.points} / {item.max}</b></span>
              ))}
              <span className="exec-score-total"><small>Criteria met</small><b className={Number(scalp?.score?.total ?? 0) >= Number(scalp?.score?.minimum ?? 10) ? "gain" : "warning"}>{calc(scalp?.score?.total ?? score.total)} / {scalp?.score?.maximum ?? 11}</b><em>all {scalp?.score?.maximum ?? 11} needed</em></span>
            </div>
            {scalp && (
              <ul className="exec-criteria" aria-label="Scalper criteria">
                {scalpCriteria.map((item) => <li key={item.key} className={item.passed ? "gain" : "warning"}><b>{item.passed ? "✓" : "✗"} {item.name}</b> {item.detail}</li>)}
              </ul>
            )}
            {scalp?.selected && (
              <div className="exec-orb" aria-label="Selected premium">
                <span>Premium (auto-selected from OI) <b className={scalp.selected.type === "PE" ? "loss" : "gain"}>{scalp.selected.symbol}</b> · ₹{money(scalp.selected.premium)} · Δ {calc(scalp.selected.delta)}{scalpPlan?.greeks ? ` · Γ ${scalpPlan.greeks.gamma.toFixed(5)} · θ ₹${money(scalpPlan.greeks.theta_per_day)}/day · IV ${calc(scalpPlan.greeks.iv)}%` : ""}</span>
                <span>OI {money(scalp.selected.open_interest)}{scalp.selected.oi_change_5m !== null && scalp.selected.oi_change_5m !== undefined ? ` (${scalp.selected.oi_change_5m >= 0 ? "+" : ""}${money(scalp.selected.oi_change_5m)} in 5m)` : ""} · volume {money(scalp.selected.volume)} · {scalp.selected.activity ? scalp.selected.activity.replaceAll("_", " ").toLowerCase() : "no 5m build-up yet"} · liquidity {scalp.selected.liquidity_score}/3</span>
                {scalp.candidates.length > 1 && <small>Next strikes: {scalp.candidates.slice(1, 4).map((item) => `${money(item.strike)} ${item.type} (Δ ${calc(item.delta)}, score ${calc(item.selection_score)}${item.activity ? `, ${item.activity.replaceAll("_", " ").toLowerCase()}` : ""})`).join(" · ")}</small>}
              </div>
            )}
            {scalpPlan && scalpPlan.entry !== undefined && (
              <div className="exec-orb" aria-label="Delta-gamma risk reward">
                <span>Index <b>{scalpSide === "PE" ? "short" : "long"}</b> from {money(scalpPlan.spot_entry)} · stop {money(scalpPlan.spot_stop)} ({calc(scalpPlan.risk_points)} pts) · target {money(scalpPlan.spot_target)} ({calc(scalpPlan.target_points)} pts, {scalp?.rr_choice})</span>
                <span>Premium SL = ₹{money(scalpPlan.entry)} − (Δ×{calc(scalpPlan.risk_points)} = ₹{money(scalpPlan.premium_loss_delta_only)} {(scalpPlan.gamma_effect?.on_loss ?? 0) <= 0 ? "−" : "+"} Γ ₹{money(Math.abs(scalpPlan.gamma_effect?.on_loss ?? 0))} + θ ₹{money(scalpPlan.theta_drag)}) = <b className="loss">₹{money(scalpPlan.stop_loss)}</b></span>
                <span>Premium target = ₹{money(scalpPlan.entry)} + (Δ×{calc(scalpPlan.target_points)} = ₹{money(scalpPlan.premium_gain_delta_only)} + Γ ₹{money(scalpPlan.gamma_effect?.on_gain)} − θ ₹{money(scalpPlan.theta_drag)}) = <b className="gain">₹{money(scalpPlan.target)}</b></span>
                <span>Premium R:R <b>{calc(scalpPlan.risk_reward)}</b> · after charges <b>{calc(scalpPlan.net_risk_reward)}</b> · stressed <b>{calc(scalpPlan.stressed_risk_reward)}</b> · charges + slippage ₹{money(scalpPlan.costs_per_lot?.at_target)}/lot ({scalpPlan.cost_share !== undefined ? `${Math.round(scalpPlan.cost_share * 100)}%` : "--"} of the reward, max 25%)</span>
                <span>{scalpPlan.lots ?? 0} lot(s) · max loss ₹{money(scalpPlan.planned_max_loss)} planned / <b>₹{money(scalpPlan.max_loss)} stressed</b> (stop gap ₹{money(scalpPlan.stop_gap)}/unit, slippage {scalpPlan.slippage_pct !== undefined ? `${(scalpPlan.slippage_pct * 100).toFixed(2)}%` : "--"} each leg) · fill tolerance up to ₹{money(scalpPlan.max_entry)}</span>
                {!scalpPlan.valid && scalpPlan.reason ? <small className="warning">{scalpPlan.reason}</small> : null}
              </div>
            )}
            </> : null}
            {scalpSymbol ? (
              <div className="exec-premium-chart">
                <small className="mi-note">{scalpSymbol} · 1-minute premium{scalp?.profile ? ` · POC ₹${money(scalp.profile.poc)} · value area ₹${money(scalp.profile.val)}–₹${money(scalp.profile.vah)}` : ""}{rrBox ? ` · ${rrBox.label}` : ""}</small>
                <PremiumChart bars={premiumBars} levels={profileLevels} riskReward={rrBox} height={280} />
              </div>
            ) : null}
            <p className="mi-note">{String(analysis?.strategy_reason ?? scalp?.tape?.reason ?? analysis?.reason ?? "Waiting for the engine…")}</p>
            {analysis?.pipeline ? (
              <p className="mi-note"><b>Rule gates {analysis.pipeline.gates.filter((gate) => gate.passed).length}/{analysis.pipeline.gates.length} passing</b>: every gate must pass; one red gate blocks the trade. Auto-place and the server re-check use the same gates.</p>
            ) : null}
            <div className="exec-gates">{(analysis?.pipeline?.gates ?? []).map((gate) => <span key={gate.code} className={gate.passed ? "pass" : "fail"} title={gate.detail}>{gate.passed ? "✓" : "✗"} {GATE_LABELS[gate.code] ?? gate.code.replace(/_(BLOCKED|NOT_CONFIRMED|NOT_SUPPORTIVE|BELOW_MINIMUM|UNRESOLVED|MISSING|REQUIRED|UNHEALTHY|STALE|INVALID|NOT_READY)$/, "").replaceAll("_", " ").toLowerCase()}</span>)}</div>
            {!sniperSelected ? <details className="mi-management">
              <summary>Show calculations</summary>
              <div className="exec-calcs">
                <span>Close <b>{calc(scalp?.tape?.close)}</b></span><span>VWAP <b>{calc(scalp?.tape?.vwap)}</b> <small>{scalp?.tape?.vwap_slope !== undefined ? `${scalp.tape.vwap_slope >= 0 ? "+" : ""}${calc(scalp.tape.vwap_slope)} pts / 5m` : ""}</small></span>
                <span>Trend EMA 9 / 21 <b>{calc(scalp?.tape?.ema9)} / {calc(scalp?.tape?.ema21)}</b></span><span>Entry EMA 5 / 9 <b>{calc(scalp?.tape?.ema5)} / {calc(scalp?.tape?.ema9)}</b></span><span>ATR (1m) <b>{calc(scalp?.tape?.atr)}</b></span><span>From VWAP <b>{calc(scalp?.tape?.vwap_extension_atr)} ATR</b></span>
                <span>Trigger <b>{scalp?.trigger ? scalp.trigger.time.slice(11, 16) : "--"}</b></span>
                <span>ADX(14) on trigger <b className={scalp?.trigger?.adx ? (scalp.trigger.adx.value > 20 ? "gain" : "warning") : undefined}>{calc(scalp?.trigger?.adx?.value)}</b> <small>{scalp?.trigger?.adx ? `+DI ${calc(scalp.trigger.adx.plus_di)} / −DI ${calc(scalp.trigger.adx.minus_di)}${scalp.trigger.adx.rising === null ? "" : scalp.trigger.adx.rising ? " · rising" : " · falling"} · needs > 20` : `now ${calc(scalp?.tape?.adx)} · needs > 20 on the trigger`}</small></span><span>Futures volume <b>{scalp?.tape?.volume_ratio ? `${calc(scalp.tape.volume_ratio)}×` : "--"}</b></span>
                <span>PCR (OI) <b>{calc(scalp?.pcr?.pcr)}</b> <small>{scalp?.pcr?.pcr_change_5m !== null && scalp?.pcr?.pcr_change_5m !== undefined ? `${scalp.pcr.pcr_change_5m >= 0 ? "+" : ""}${scalp.pcr.pcr_change_5m} / 5m` : ""}</small></span>
                <span>OI flow score <b>{calc(scalp?.oi?.oi_direction_score)}</b></span><span>ATM {calc(scalp?.oi?.atm_strike)} <b>{[scalp?.oi?.atm_activity?.CE && `CE ${scalp.oi.atm_activity.CE.replaceAll("_", " ").toLowerCase()}`, scalp?.oi?.atm_activity?.PE && `PE ${scalp.oi.atm_activity.PE.replaceAll("_", " ").toLowerCase()}`].filter(Boolean).join(", ") || "--"}</b></span>
                <span>OI wall <b>{calc(scalp?.oi?.wall)}</b> <small>{scalp?.oi?.room_points ? `${calc(scalp.oi.room_points)} pts away` : ""}</small></span>
                <span>India VIX <b>{calc(scalp?.vix?.value)}</b> <small>{scalp?.vix?.regime ?? ""}</small></span>
                <span>Premium POC / VAH / VAL <b>{scalp?.profile ? `${money(scalp.profile.poc)} / ${money(scalp.profile.vah)} / ${money(scalp.profile.val)}` : "--"}</b></span>
                <span>Gap day <b>{calc(analysis?.calculations?.gap?.status)}</b></span>{analysis?.session && "expiry_day" in analysis.session && (analysis.session as { expiry_day?: boolean }).expiry_day ? <span>Expiry day <b className="warning">gamma is high: the premium stop and target move fast</b></span> : null}
              </div>
            </details> : null}
            </>}
          </article>

          <article className="mi-card exec-ticket" id="order-ticket">
            <div className="algo-panel-head"><div><span className="algo-kicker">ORDER TICKET · OPTION BUY</span><h2>{contract ? contract.symbol : "No contract selected"}</h2></div><span>{chainStatus}</span></div>
            <div className="exec-search">
              <input aria-label="Search option contract" value={query} onChange={(event) => setQuery(event.target.value.toUpperCase())} onKeyDown={(event) => { if (event.key === "Enter") void search(); }} placeholder={`e.g. ${symbol} 25000 CE`} />
              <button type="button" onClick={() => void search()} disabled={searching}>{searching ? "…" : "Search"}</button>
            </div>
            {results.length > 0 && <div className="exec-results">{results.map((item) => <button type="button" key={item.growwSymbol} onClick={() => { setContract({ ...item, lotSize: item.lotSize || FALLBACK_LOT[symbol] || 1 }); setResults([]); setTicketSource("MANUAL"); setTicketOrigin("MANUAL"); }}>{item.symbol}<small>{item.type} · {item.expiry} · lot {item.lotSize}</small></button>)}</div>}
            {contract && <p className="mi-note">{contract.type} · strike {money(contract.strike)} · expiry {contract.expiry ?? "--"} · lot {lotSize} · premium {ticketPremium ? `₹${money(ticketPremium)}` : "awaiting quote"}</p>}
            <div className="exec-fields">
              <label>Lots<input type="number" min={1} step={1} value={lots} onChange={(event) => setLots(Math.max(1, Math.floor(Number(event.target.value) || 1)))} /><small>{lots * lotSize} qty</small></label>
              <label>Stop-loss (premium ₹)<input type="number" min={0} step={0.05} value={stopLoss} onChange={(event) => setStopLoss(event.target.value)} /></label>
              <label>Target (premium ₹)<input type="number" min={0} step={0.05} value={target} onChange={(event) => setTarget(event.target.value)} /></label>
              <label>Trailing SL (₹ below high)<input type="number" min={0} step={0.05} value={trailing} onChange={(event) => setTrailing(event.target.value)} placeholder="off" /><small>{Number(trailing) > 0 ? "paper stop follows the highest premium" : "optional"}</small></label>
            </div>
            <div className="mi-risk-row"><span>Risk <b className="loss">{ticketRisk !== null ? `₹${money(ticketRisk)}` : "--"}</b></span><span>Reward <b className="gain">{ticketReward !== null ? `₹${money(ticketReward)}` : "--"}</b></span><span>R:R <b>{ticketRisk && ticketReward ? (ticketReward / ticketRisk).toFixed(2) : "--"}</b></span></div>
            <div className="exec-actions">
              <button type="button" className="exec-paper" onClick={() => void placePaper()} disabled={busy}>Paper order</button>
              <button type="button" className="exec-live" onClick={openLive} disabled={busy || !live?.enabled} title={live?.enabled ? "Preview and confirm a real Groww order" : (live?.disabledReasons ?? []).join("\n")}>Live order · real money</button>
            </div>
            {!live?.enabled && <small className="mi-note">Live is off: {(live?.disabledReasons ?? ["status unavailable"]).slice(0, 3).join("; ")}.</small>}
          </article>
        </div>

        <ScalperDesk symbol={symbol} onSymbolChange={switchIndex} chain={chain} expiry={chainExpiry} spot={quotes[symbol] ?? spot} onLog={log} onAutoChange={setAutoEnabled} refreshSignal={scalperRefresh} vwapScalp={vwapScalp} onPlaceVwapScalp={placeOnScalper} vwapAuto={autoTrader ? { enabled: autoOn, status: autoStatus, onChange: (enabled: boolean) => void toggleAutoTrader(enabled) } : null} pinnedElsewhere={pinnedElsewhere} signalStrategy={strategyId} onSignalStrategyChange={selectStrategy}
          pdlBf={{ selected: pdlBfView, onSelect: selectPdlBf, onLeave: () => setPdlBfView(false), auto: autoTrader ? { enabled: pdlAutoOn, status: pdlStatus, onChange: (enabled: boolean) => void togglePdlBfAuto(enabled) } : null }}
          hedge15={{ selected: hedgeView, onSelect: selectHedge, onLeave: () => setHedgeView(false), auto: autoTrader ? { enabled: hedgeAutoOn, status: hedgeAutoOn ? (autoTrader.lastByStrategy?.HEDGE_15M?.[symbol]?.text ?? "Waiting for the entry window") : "", onChange: (enabled: boolean) => void toggleHedgeAuto(enabled) } : null }}
          sweepRev={{ selected: sweepView, onSelect: selectSweep, onLeave: () => setSweepView(false), auto: autoTrader ? { enabled: sweepAutoOn, status: sweepStatus, onChange: (enabled: boolean) => void toggleSweepAuto(enabled) } : null }} onSettingsChange={(settings) => void onDeskSettings(settings)} realPositions={livePositions as unknown as LivePositionView[]} onLiveModify={onLiveModify} onLiveExit={onLiveExit}
          liveMode={{ available: Boolean(live?.auto?.serverEnabled) && !hedgeView, reason: hedgeView ? "The 15-Min Hedge is paper only" : live?.auto?.serverEnabled ? "" : [...(live?.disabledReasons ?? []), ...(live?.enabled ? ["LIVE_AUTO_EXECUTION_ENABLED is not true"] : [])].join("; ") || "live status unavailable", armed: live?.auto?.armed ?? null, maxLots: live?.auto?.maxLotsPerOrder ?? 1, strategyId: armStrategyId, busy: arming, onChange: setLiveMode }} />

        <article className="mi-card exec-orders">
          <div className="exec-tabs" role="tablist">
            {([["LIVE", `Live positions (${livePositions.length})`], ["PAPER", `Paper positions (${openPaper.length + scalperPositions.length})`], ["HISTORY", `History (${history.length})`], ["LOGS", `Logs (${logs.length})`]] as Array<[Tab, string]>).map(([key, text]) => <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => setTab(key)}>{text}</button>)}
            <strong className={(tab === "LIVE" ? livePnl : paperPnl) >= 0 ? "gain" : "loss"}>Unrealised {tab === "LIVE" ? "live" : "paper"} ₹{money(tab === "LIVE" ? livePnl : paperPnl)}</strong>
          </div>

          {tab === "LIVE" && (
            <>
              <div className="exec-live-auto" role="region" aria-label="Live auto-trading">
                <p className="mi-note"><b>Live auto-trading (real money)</b> · {live?.auto?.armed
                  ? <><b className="loss">ARMED</b>: {live.auto.armed.strategy === "NIFTY_SNIPER" ? "NIFTY Sniper" : live.auto.armed.strategy === "PDL_BF" ? "PDL-BF (trade 1; trade 2 stays paper)" : live.auto.armed.strategy === "SWEEP_REV" ? "NIFTY Sweep Reversal (exits on the NIFTY level; Groww stop on the premium)" : "VWAP-EMA"}, exactly <b>{live.auto.armed.lots} lot(s)</b> per trade, today only. Confirmed setups go to Groww (intraday MIS) with a stop-loss at Groww.</>
                  : live?.auto?.serverEnabled ? "not armed: setups go to the paper book." : `off on the server: ${[...(live?.disabledReasons ?? []), ...(live?.enabled ? ["LIVE_AUTO_EXECUTION_ENABLED is not true"] : [])].join("; ") || "status unavailable"}.`}</p>
                {live?.auto?.serverEnabled ? (
                  <div className="exec-live-auto-row">
                    {live.auto.armed ? <button type="button" className="algo-exit" disabled={arming} onClick={() => void armLive(false)}>Disarm live auto</button> : <>
                      <label>Lots<select value={armLots} onChange={(event) => setArmLots(Number(event.target.value))}>{Array.from({ length: 10 }, (_, index) => index + 1).map((value) => <option key={value} value={value} disabled={value > (live.auto?.maxLotsPerOrder ?? 1)}>{value}{value > (live.auto?.maxLotsPerOrder ?? 1) ? " (above server max)" : ""}</option>)}</select></label>
                      <label className="exec-pin">Trading PIN<input type="password" inputMode="numeric" autoComplete="off" value={armPin} onChange={(event) => setArmPin(event.target.value)} /></label>
                      <button type="button" className="algo-exit" disabled={arming || hedgeView || armPin.length < 6} onClick={() => void armLive(true)}>{hedgeView ? "15-Min Hedge is paper only" : <>Arm {armStrategyName} · {armLots} lot(s)</>}</button>
                    </>}
                  </div>
                ) : null}
              </div>
              {live?.today && <div className="mi-risk-row"><span>Trades today <b>{live.today.tradesToday}/{live.limits?.maxTradesPerDay}</b></span><span>Realised <b className={live.today.realizedPnl >= 0 ? "gain" : "loss"}>₹{money(live.today.realizedPnl)}</b></span><span>Open risk <b>₹{money(live.today.openRisk)}</b></span><span>Loss budget left <b>₹{money(live.today.lossBudgetLeft)}</b></span><span>Monitor <b className={live.monitor?.running ? "gain" : ""}>{live.monitor?.running ? "running" : "idle"}</b></span></div>}
              {live?.monitor?.lastError && <p className="loss mi-note">Monitor error: {live.monitor.lastError}</p>}
              {livePositions.length ? (
                <>
                  <label className="exec-pin">Trading PIN for manual actions<input type="password" inputMode="numeric" autoComplete="off" value={livePin} onChange={(event) => setLivePin(event.target.value)} /></label>
                  <table className="exec-table"><thead><tr><th>Contract</th><th>Qty</th><th>Entry</th><th>LTP</th><th>Stop</th><th>Target</th><th>P&amp;L</th><th /></tr></thead><tbody>
                    {livePositions.map((order) => <tr key={order.id}>
                      <td><b>{order.symbol}</b>{order.reconcileWarning && <small className="warning"> ⚠ {order.reconcileWarning}</small>}{order.exitError && <small className="loss"> {order.exitError}</small>}</td>
                      <td>{order.quantity}</td><td>₹{money(order.price)}</td><td>₹{money(order.currentPrice)}</td>
                      <td>₹{money(order.stopLoss)}{order.trailingActivatedAt ? <small> trailing</small> : null}</td><td>₹{money(order.target)}</td>
                      <td className={(order.pnl ?? 0) >= 0 ? "gain" : "loss"}>₹{money(order.pnl)}</td>
                      <td><button type="button" className="algo-exit" disabled={busy || livePin.length < 6} onClick={() => void liveAction("exit", order)}>Exit now</button>{order.reconcileWarning && <button type="button" className="algo-exit" disabled={busy || livePin.length < 6} onClick={() => void liveAction("mark_closed", order)}>Mark closed</button>}</td>
                    </tr>)}
                  </tbody></table>
                </>
              ) : <div className="algo-empty">No open live positions.</div>}
            </>
          )}

          {tab === "PAPER" && (openPaper.length || scalperPositions.length ? (
            <table className="exec-table"><thead><tr><th>Contract</th><th>Strategy</th><th>Qty</th><th>Entry</th><th>LTP</th><th>SL / Target</th><th>P&amp;L</th><th /></tr></thead><tbody>
              {scalperPositions.map((position) => <tr key={position.id} className="exec-row-scalper">
                <td><b>{position.label}</b><small> {position.underlying}</small></td>
                <td><small>Smart Scalper · {position.kind}{position.trail ? (position.trail.rule === "SNIPER" ? " · NIFTY Sniper" : position.trail.rule === "HEDGE_15M" ? " · 15-Min Hedge" : " · VWAP-EMA") : ""}{position.signal ? ` · ADX ${position.signal.adx.toFixed(1)}` : ""}</small></td>
                <td>{position.quantity}</td><td>₹{money(position.entry)}</td><td>₹{money(position.value)}</td>
                <td>₹{money(position.stop)} / ₹{money(position.target)}{position.trail ? <small> {position.trail.stage === "INITIAL" ? "initial SL" : position.trail.stage === "BREAKEVEN" ? "SL at breakeven" : position.trail.stage === "LOCKED" ? (position.trail.rule === "SNIPER" ? "1.2x locked" : "+0.5R locked") : "trailing SL"}</small> : position.trailing ? <small> trailing</small> : null}</td>
                <td className={position.pnl >= 0 ? "gain" : "loss"}>₹{money(position.pnl)}</td>
                <td><button type="button" className="algo-exit" onClick={() => void exitScalper(position)}>Exit</button></td>
              </tr>)}
              {openPaper.map((order) => <tr key={order.id}>
                <td><b>{order.symbol}</b></td><td><small>{order.strategyName ?? order.strategy}</small></td><td>{order.quantity}</td><td>₹{money(order.price)}</td><td>₹{money(order.currentPrice ?? order.price)}</td>
                <td>₹{money(order.stopLoss)} / ₹{money(order.target)}{order.trailingActivatedAt ? <small> trail ₹{money(order.trailingStop)}</small> : order.trailingDistance && (order.highWaterMark ?? order.price) > order.price ? <small> trail ₹{money(getOrderExitState(order, order.currentPrice).effectiveStop)}</small> : null}</td>
                <td className={(order.pnl ?? 0) >= 0 ? "gain" : "loss"}>{order.pnl !== undefined ? `₹${money(order.pnl)}` : "awaiting quote"}</td>
                <td><button type="button" className="algo-exit" onClick={() => void exitPaper(order)} disabled={busy}>Exit</button></td>
              </tr>)}
            </tbody></table>
          ) : <div className="algo-empty">No open paper positions.</div>)}

          {tab === "HISTORY" && (history.length ? (
            <table className="exec-table"><thead><tr><th>Time</th><th>Mode</th><th>Contract</th><th>Qty</th><th>Entry</th><th>Exit</th><th>Reason</th><th>Realised</th><th>Status</th></tr></thead><tbody>
              {history.slice(0, 60).map((item) => <tr key={item.id}>
                <td><small>{new Date(item.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</small></td>
                <td><span className={item.mode === "ALGO_LIVE" ? "exec-badge exec-badge-live" : "exec-badge"}>{item.mode === "ALGO_LIVE" ? "LIVE" : "PAPER"}</span></td>
                <td><b>{item.symbol}</b></td><td>{item.quantity}</td><td>₹{money(item.price)}</td><td>{item.exitPrice ? `₹${money(item.exitPrice)}` : "--"}</td><td><small>{item.exitReason ?? "--"}</small></td>
                <td className={(item.realizedPnl ?? 0) >= 0 ? "gain" : "loss"}>{item.realizedPnl !== undefined ? `₹${money(item.realizedPnl)}` : "--"}</td><td><small>{item.status}</small></td>
              </tr>)}
            </tbody></table>
          ) : <div className="algo-empty">No trades recorded yet.</div>)}

          {tab === "LOGS" && (logs.length ? <div className="algo-logs-list">{logs.map((entry, index) => <div className={`algo-log-entry ${entry.type}`} key={`${entry.time}-${index}`}><span className="algo-log-time">{entry.time}</span><span>{entry.text}</span></div>)}</div> : <div className="algo-empty">No activity yet this session.</div>)}
        </article>
        <p className="mi-disclaimer">Options trading involves substantial risk. This software is not investment advice and is not a SEBI-registered adviser. API trading may require static-IP registration and algo approval with your broker under SEBI&apos;s retail algo framework; confirm with Groww before enabling live mode.</p>
      </div>
      {liveDraft && <LiveOrderDialog draft={liveDraft} onClose={() => setLiveDraft(null)} onPlaced={(text) => { setMessage(text); log(text, "entry"); setTab("LIVE"); void refreshLive(); }} />}
    </main>
  );
}
