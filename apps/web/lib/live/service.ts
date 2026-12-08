import { randomBytes } from "node:crypto";
import type { BrokerAdapter } from "../../../../packages/broker-contracts/src/broker-adapter";
import type { GrowwInstrument } from "../../../../adapters/groww/src/groww-instruments";
import type { OrderRecord } from "../firestore-orders";
import { confirmSecret, istClock, pinMatches, readLiveConfig, type LiveConfig } from "./config";
import { consumeNonce, issueToken, verifyToken, type LiveTicket } from "./confirm-token";
import { AUTO_STRATEGIES, claimLiveSetup, liveAutoArm, lostLiveAutoArm, setLiveAutoArm, type AutoStrategy } from "./auto-arm";
import { moneyTrailError, moneyTrailPrices, sniperTrail, type MoneyTrailConfig, type TrailStageName } from "../../../../services/paper-trading/src/scalper-trail";

// Real-money order lifecycle (manual confirmation per order, app-managed exits):
//   preview  -> every gate evaluated, signed single-use token for the exact ticket
//   confirm  -> PIN + token, gates re-checked on a fresh quote, MIS LIMIT entry, fill polled,
//               unfilled remainder cancelled, position registered with the exit monitor
//   monitor  -> every 2 s: stop, target, trailing (+1R breakeven, +1.5R trail), 15:15 square-off,
//               kill switch flatten; periodic broker reconciliation flags mismatches (never
//               silently closes a position it cannot see)
//   exit     -> SELL LIMIT with escalating price buffer, up to 3 attempts, partial fills tracked

export type LiveDeps = {
  broker: Pick<BrokerAdapter, "placeOrder" | "getOrderStatus" | "cancelOrder" | "getPositions" | "healthCheck">;
  ltp(symbol: string, exchange: "NSE" | "BSE"): Promise<number | null>;
  instrument(symbol: string): Promise<GrowwInstrument | undefined>;
  store: { save(order: OrderRecord): Promise<void>; listLive(): Promise<OrderRecord[]> };
  now(): number;
  sleep(ms: number): Promise<void>;
  env: NodeJS.ProcessEnv;
};

export type Check = { key: string; label: string; passed: boolean; detail: string };
export type PreviewInput = { symbol: string; lots: number; stopLoss: number; target: number; source?: string };
/** An automatic order from a confirmed strategy setup. */
export type AutoPlaceInput = PreviewInput & {
  strategy: AutoStrategy;
  setupId: string;
  /** Stop and target as multiples of the ACTUAL average fill (NIFTY Sniper: 0.75x / 2x). */
  premiumMultiples?: { stop: number; target: number };
  /** Book half the lots (rounded down; needs 2+ lots) once the premium reaches this multiple of the fill, e.g. 1.5. */
  partialMultiple?: number;
  /** NIFTY Sniper staged trail in multiples of the fill (1.25x breakeven + charges, 1.5x lock 1.2x, 1.75x trail 0.2x). */
  trailRule?: "SNIPER";
  /** Rupee P&L stop / trail / target on the whole position; replaces the trail rule and partial booking. */
  moneyTrail?: MoneyTrailConfig;
  /**
   * Target from reward:risk instead of `target`: the lowest tick at which the reward is at least this
   * multiple of the risk AFTER charges, at the ticket's limit price (the measure the live R:R check uses).
   * Never below the server's minimum. Used by PDL-BF, whose stop is a premium level (the confirmation low).
   */
  netRewardRisk?: number;
};

const FILLED = new Set(["EXECUTED", "COMPLETED", "COMPLETE", "FILLED"]);
const DEAD = new Set(["REJECTED", "CANCELLED", "CANCELED", "FAILED", "EXPIRED"]);
const ENTRY_FILL_TIMEOUT_MS = 8_000;
const EXIT_FILL_TIMEOUT_MS = 5_000;
const POLL_MS = 700;
const MONITOR_MS = 2_000;
const RECONCILE_EVERY_TICKS = 15;
/** After cancelling an unfilled order: status checks until Groww reports a final state (fill or cancel). */
const SETTLE_CHECKS = 6;
/** Groww positions shown in the Live tab are re-read at most this often (the page polls status). */
const BROKER_POSITIONS_TTL_MS = 10_000;

/** A Groww position the app is not tracking (opened in the Groww app, or an entry whose fill was missed). */
export type UntrackedPosition = { symbol: string; quantity: number; averagePrice: number };

const round2 = (value: number) => Math.round(value * 100) / 100;
const tickUp = (value: number, tick: number) => round2(Math.ceil(value / tick - 1e-9) * tick);
const tickDown = (value: number, tick: number) => round2(Math.max(tick, Math.floor(value / tick + 1e-9) * tick));
const isOpen = (order: OrderRecord) => order.status === "OPEN" || order.status === "FILLED";
const referenceId = () => `TP${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString("hex").toUpperCase()}`.slice(0, 20);

/** Round-trip charges for an intraday option buy (brokerage, STT, exchange, GST, SEBI, stamp). */
export function estimateCharges(entry: number, exit: number, quantity: number, exchange: "NSE" | "BSE"): number {
  const buyValue = entry * quantity;
  const sellValue = exit * quantity;
  const brokerage = 40;
  const stt = sellValue * 0.001;
  const transaction = (buyValue + sellValue) * (exchange === "BSE" ? 0.000325 : 0.000353);
  const sebi = (buyValue + sellValue) * 10 / 1e7;
  const stamp = buyValue * 0.00003;
  const gst = (brokerage + transaction + sebi) * 0.18;
  return round2(brokerage + stt + transaction + sebi + stamp + gst);
}

/** The lowest tick-aligned target whose reward after charges is at least `rewardRisk` x the loss at the stop (with charges). */
export function netRewardTarget(ticket: Pick<LiveTicket, "limitPrice" | "stopLoss" | "quantity" | "exchange" | "tickSize">, rewardRisk: number): number {
  const { limitPrice: entry, stopLoss: stop, quantity, exchange } = ticket;
  const tick = ticket.tickSize > 0 ? ticket.tickSize : 0.05;
  if (!(entry > stop) || !(quantity > 0)) return round2(entry);
  const maxLoss = (entry - stop) * quantity + estimateCharges(entry, stop, quantity, exchange);
  let target = tickUp(entry + rewardRisk * (entry - stop), tick);
  for (let step = 0; step < 100_000; step += 1) {
    const reward = (target - entry) * quantity - estimateCharges(entry, target, quantity, exchange);
    if (round2(reward / maxLoss) >= rewardRisk) return target;
    target = round2(target + tick);
  }
  return target;
}

export type DailyState = { date: string; tradesToday: number; realizedPnl: number; openPositions: OrderRecord[]; openRisk: number };

export function dailyState(orders: OrderRecord[], nowMs: number): DailyState {
  const today = istClock(nowMs).date;
  const live = orders.filter((order) => order.mode === "ALGO_LIVE");
  const todays = live.filter((order) => istClock(new Date(order.createdAt).getTime()).date === today && order.quantity > 0);
  const openPositions = live.filter(isOpen);
  return {
    date: today,
    // A partial-booking record (id ending -PARTIAL) is part of its parent trade, not a new trade.
    tradesToday: todays.filter((order) => order.status !== "CANCELLED" && !order.id.endsWith("-PARTIAL")).length,
    realizedPnl: round2(todays.reduce((sum, order) => sum + (order.status === "EXITED" ? Number(order.realizedPnl ?? 0) : 0), 0)),
    openPositions,
    openRisk: round2(openPositions.reduce((sum, order) => sum + Math.max(order.price - Number(order.stopLoss ?? 0), 0) * order.quantity, 0)),
  };
}

export function evaluateTicket(ticket: LiveTicket, instrument: GrowwInstrument | undefined, ltp: number | null, state: DailyState, config: LiveConfig, nowMs: number, brokerHealthy: boolean): { checks: Check[]; maxLoss: number; reward: number; charges: number; rewardRisk: number; orderValue: number } {
  const clock = istClock(nowMs);
  const charges = estimateCharges(ticket.limitPrice, ticket.stopLoss, ticket.quantity, ticket.exchange);
  const maxLoss = round2((ticket.limitPrice - ticket.stopLoss) * ticket.quantity + charges);
  const reward = round2((ticket.target - ticket.limitPrice) * ticket.quantity - estimateCharges(ticket.limitPrice, ticket.target, ticket.quantity, ticket.exchange));
  const rewardRisk = maxLoss > 0 ? round2(reward / maxLoss) : 0;
  const orderValue = round2(ticket.limitPrice * ticket.quantity);
  const lossUsed = Math.max(-state.realizedPnl, 0) + state.openRisk;
  const { limits } = config;
  const checks: Check[] = [
    { key: "enabled", label: "Live trading enabled on the server", passed: config.enabled, detail: config.enabled ? "All server switches are on" : config.disabledReasons.join("; ") },
    { key: "broker", label: "Groww connected and authenticated", passed: brokerHealthy, detail: brokerHealthy ? "Health check passed" : "Groww health check failed" },
    { key: "session", label: "Inside the live entry window", passed: clock.weekday >= 1 && clock.weekday <= 5 && clock.minute >= config.entryWindow.start && clock.minute < config.entryWindow.end, detail: `IST ${String(Math.floor(clock.minute / 60)).padStart(2, "0")}:${String(clock.minute % 60).padStart(2, "0")}` },
    { key: "contract", label: "Contract exists in the Groww contract master and is tradable", passed: Boolean(instrument && instrument.segment === "FNO" && instrument.tradingSymbol === ticket.symbol && instrument.isReserved !== true && instrument.buyAllowed !== false), detail: instrument ? `${instrument.tradingSymbol} · lot ${instrument.lotSize} · freeze ${instrument.freezeQuantity}` : "Not found" },
    { key: "quote", label: "Live option quote available", passed: ltp !== null && ltp > 0, detail: ltp ? `LTP ₹${ltp}` : "No live quote" },
    { key: "lots", label: `Lots within limit (max ${limits.maxLotsPerOrder})`, passed: Number.isInteger(ticket.lots) && ticket.lots >= 1 && ticket.lots <= limits.maxLotsPerOrder, detail: `${ticket.lots} lot(s) = ${ticket.quantity} qty` },
    { key: "freeze", label: "Quantity below exchange freeze limit", passed: !instrument?.freezeQuantity || ticket.quantity <= Number(instrument.freezeQuantity), detail: `freeze ${instrument?.freezeQuantity ?? "--"}` },
    { key: "value", label: `Order value within ₹${limits.maxOrderValue.toLocaleString("en-IN")}`, passed: orderValue <= limits.maxOrderValue, detail: `₹${orderValue.toLocaleString("en-IN")}` },
    { key: "structure", label: "Stop below entry and target above entry", passed: ticket.stopLoss > 0 && ticket.stopLoss < ticket.limitPrice && ticket.target > ticket.limitPrice, detail: `SL ₹${ticket.stopLoss} · entry ≤ ₹${ticket.limitPrice} · target ₹${ticket.target}` },
    { key: "rr", label: `Reward at least ${limits.minRewardRisk}× risk after charges`, passed: rewardRisk >= limits.minRewardRisk, detail: `${rewardRisk}:1` },
    { key: "daily_loss", label: `Daily loss budget (₹${limits.maxDailyLoss.toLocaleString("en-IN")}) not exceeded`, passed: lossUsed + maxLoss <= limits.maxDailyLoss, detail: `used ₹${round2(lossUsed)} + this trade ₹${maxLoss}` },
    { key: "trades", label: `Fewer than ${limits.maxTradesPerDay} live trades today`, passed: state.tradesToday < limits.maxTradesPerDay, detail: `${state.tradesToday} taken` },
    { key: "open", label: `Fewer than ${limits.maxOpenPositions} open live position(s)`, passed: state.openPositions.length < limits.maxOpenPositions, detail: `${state.openPositions.length} open` },
    { key: "duplicate", label: "No open live position in this contract", passed: !state.openPositions.some((order) => order.symbol === ticket.symbol), detail: ticket.symbol },
  ];
  return { checks, maxLoss, reward, charges, rewardRisk, orderValue };
}

type MonitorState = { timer: ReturnType<typeof setInterval> | null; ticks: number; lastTickAt: string | null; lastError: string | null; exiting: Set<string>; positions: Map<string, OrderRecord>; hydrated: boolean; busy: boolean };
const monitorGlobal = globalThis as typeof globalThis & { __tradepulseLiveMonitor?: MonitorState };
const stopBreaches = new Map<string, number>();
const monitor = (monitorGlobal.__tradepulseLiveMonitor ??= { timer: null, ticks: 0, lastTickAt: null, lastError: null, exiting: new Set(), positions: new Map(), hydrated: false, busy: false });
const brokerPositionsCache: { at: number; positions: Array<{ symbol: string; quantity: number; averagePrice: number }>; error: string | null } = { at: 0, positions: [], error: null };

export class LiveTradingService {
  constructor(private readonly deps: LiveDeps) {}

  private config() { return readLiveConfig(this.deps.env); }

  private async state(): Promise<DailyState> {
    const orders = await this.deps.store.listLive();
    const merged = new Map(orders.map((order) => [order.id, order]));
    for (const order of monitor.positions.values()) merged.set(order.id, order);
    return dailyState(Array.from(merged.values()), this.deps.now());
  }

  private async healthy(): Promise<boolean> {
    const health = await this.deps.broker.healthCheck().catch(() => null);
    return Boolean(health && "value" in health && health.value.connected && health.value.authenticated);
  }

  private async buildTicket(input: PreviewInput, limitPrice?: number): Promise<{ ticket: LiveTicket | null; instrument?: GrowwInstrument; ltp: number | null; error?: string }> {
    const symbol = String(input.symbol ?? "").trim().toUpperCase();
    const lots = Number(input.lots);
    const stopLoss = round2(Number(input.stopLoss));
    const target = round2(Number(input.target));
    if (!/^[A-Z0-9]{6,40}$/.test(symbol)) return { ticket: null, ltp: null, error: "Invalid option trading symbol" };
    if (!Number.isFinite(stopLoss) || !Number.isFinite(target)) return { ticket: null, ltp: null, error: "Stop-loss and target premiums are required" };
    const instrument = await this.deps.instrument(symbol);
    if (!instrument) return { ticket: null, ltp: null, error: "Contract not found in the Groww contract master" };
    const exchange = instrument.exchange === "BSE" ? "BSE" : "NSE";
    const ltp = await this.deps.ltp(symbol, exchange).catch(() => null);
    const tick = Number(instrument.tickSize) > 0 ? Number(instrument.tickSize) : 0.05;
    const lotSize = Number(instrument.lotSize);
    const buffer = this.config().limitBufferPct / 100;
    const ticket: LiveTicket = {
      symbol, exchange, side: "BUY", lots, lotSize, quantity: lots * lotSize,
      limitPrice: limitPrice ?? (ltp ? tickUp(ltp * (1 + buffer), tick) : 0),
      stopLoss, target, tickSize: tick,
      underlying: String(instrument.underlyingSymbol ?? ""), expiry: String(instrument.expiryDate ?? ""),
      optionType: instrument.instrumentType === "PE" ? "PE" : "CE", strike: Number(instrument.strikePrice ?? 0),
      source: String(input.source ?? "MANUAL").slice(0, 40),
    };
    return { ticket, instrument, ltp };
  }

  async preview(input: PreviewInput) {
    const config = this.config();
    const built = await this.buildTicket(input);
    if (!built.ticket) return { ok: false as const, error: built.error ?? "Invalid ticket", checks: [] as Check[] };
    const [state, brokerHealthy] = await Promise.all([this.state(), this.healthy()]);
    const evaluation = evaluateTicket(built.ticket, built.instrument, built.ltp, state, config, this.deps.now(), brokerHealthy);
    const allPassed = evaluation.checks.every((check) => check.passed);
    const token = allPassed ? issueToken(built.ticket, confirmSecret(this.deps.env), config.confirmTtlSeconds, this.deps.now()) : null;
    return { ok: allPassed, ticket: built.ticket, ltp: built.ltp, ...evaluation, token: token?.token ?? null, expiresAt: token?.expiresAt ?? null, error: allPassed ? undefined : "One or more live checks failed" };
  }

  async confirm(token: unknown, pin: unknown) {
    if (!pinMatches(pin, this.deps.env)) return { ok: false as const, status: 401, error: "Incorrect trading PIN" };
    const verified = verifyToken(token, confirmSecret(this.deps.env), this.deps.now());
    if ("error" in verified) return { ok: false as const, status: 409, error: verified.error };
    const ticket = verified.ticket;
    const config = this.config();
    // Re-check everything on a fresh quote; the user's confirmed limit price is kept.
    const fresh = await this.buildTicket({ symbol: ticket.symbol, lots: ticket.lots, stopLoss: ticket.stopLoss, target: ticket.target, source: ticket.source }, ticket.limitPrice);
    if (!fresh.ticket || fresh.ticket.quantity !== ticket.quantity) return { ok: false as const, status: 409, error: "Contract metadata changed; preview again" };
    if (fresh.ltp && Math.abs(fresh.ltp - ticket.limitPrice) / ticket.limitPrice > 0.02) return { ok: false as const, status: 409, error: `Price moved to ₹${fresh.ltp} (more than 2% from your ₹${ticket.limitPrice} limit); preview again` };
    const [state, brokerHealthy] = await Promise.all([this.state(), this.healthy()]);
    const evaluation = evaluateTicket(ticket, fresh.instrument, fresh.ltp, state, config, this.deps.now(), brokerHealthy);
    const failed = evaluation.checks.filter((check) => !check.passed);
    if (failed.length) return { ok: false as const, status: 403, error: `Live checks failed: ${failed.map((check) => check.label).join("; ")}`, checks: evaluation.checks };
    if (!consumeNonce(verified.nonce, this.deps.now())) return { ok: false as const, status: 409, error: "This confirmation was already used" };
    return this.execute(ticket, { strategy: "LIVE_CONFIRMED", label: "manual confirmation" });
  }

  /**
   * Automatic real-money entry (no per-order PIN). Allowed only when every manual switch is on,
   * LIVE_AUTO_EXECUTION_ENABLED=true, and the trader armed THIS strategy today with the PIN. The
   * order is exactly the armed lots: if any limit (lots per order, order value, daily loss, trades,
   * open positions, reward:risk) cannot carry that size, nothing is placed and nothing is resized.
   */
  async autoPlace(input: AutoPlaceInput) {
    const config = this.config();
    const now = this.deps.now();
    if (!config.enabled) return { ok: false as const, status: 403, error: `Live trading is disabled on the server: ${config.disabledReasons.join("; ")}` };
    if (!config.autoEnabled) return { ok: false as const, status: 403, error: "Automatic live orders are disabled on the server (LIVE_AUTO_EXECUTION_ENABLED is not true)" };
    const arm = liveAutoArm(now);
    if (!arm) return { ok: false as const, status: 403, error: "Live auto-trading is not armed today (arm it with your PIN)" };
    if (arm.strategy !== input.strategy) return { ok: false as const, status: 403, error: `Live auto-trading is armed for ${arm.strategy}, not ${input.strategy}` };
    if (Number(input.lots) !== arm.lots) return { ok: false as const, status: 409, error: `Order lots ${input.lots} differ from the armed ${arm.lots} lot(s); nothing placed` };
    if (!input.setupId) return { ok: false as const, status: 400, error: "A setup id is required" };
    const money = input.moneyTrail && moneyTrailError(input.moneyTrail) === null ? input.moneyTrail : undefined;
    const built = await this.buildTicket({ ...input, lots: arm.lots });
    if (!built.ticket) return { ok: false as const, status: 422, error: built.error ?? "Invalid ticket" };
    if (!money && input.netRewardRisk && built.ticket.limitPrice > 0) {
      built.ticket = { ...built.ticket, target: netRewardTarget(built.ticket, Math.max(input.netRewardRisk, config.limits.minRewardRisk)) };
    }
    if (money && built.ticket.limitPrice > 0) {
      // The ₹ rule's stop and target (at the limit price) are what the live checks (reward:risk, daily loss) see.
      const prices = moneyTrailPrices({ entry: built.ticket.limitPrice, quantity: built.ticket.quantity, bestPnl: 0, config: money, tick: built.ticket.tickSize });
      built.ticket = { ...built.ticket, stopLoss: prices.stop, ...(prices.target !== null ? { target: prices.target } : {}) };
    }
    const [state, brokerHealthy] = await Promise.all([this.state(), this.healthy()]);
    const evaluation = evaluateTicket(built.ticket, built.instrument, built.ltp, state, config, now, brokerHealthy);
    const failed = evaluation.checks.filter((check) => !check.passed);
    if (failed.length) return { ok: false as const, status: 403, error: `Live checks failed at ${arm.lots} lot(s): ${failed.map((check) => `${check.label} (${check.detail})`).join("; ")}`, checks: evaluation.checks };
    if (!claimLiveSetup(input.setupId, now)) return { ok: false as const, status: 409, error: "This setup was already sent to Groww" };
    return this.execute(built.ticket, { strategy: `LIVE_AUTO_${input.strategy}`, label: `auto · ${input.strategy}`, multiples: input.premiumMultiples, setupId: input.setupId, partialMultiple: money ? undefined : input.partialMultiple, trailRule: money ? undefined : input.trailRule, moneyTrail: money });
  }

  /** Arm automatic live orders for one strategy at an exact lot size, today only (PIN required). */
  async armAuto(input: { pin: unknown; strategy: unknown; lots: unknown }) {
    if (!pinMatches(input.pin, this.deps.env)) return { ok: false as const, status: 401, error: "Incorrect trading PIN" };
    const config = this.config();
    if (!config.enabled) return { ok: false as const, status: 403, error: `Live trading is disabled on the server: ${config.disabledReasons.join("; ")}` };
    if (!config.autoEnabled) return { ok: false as const, status: 403, error: "Set LIVE_AUTO_EXECUTION_ENABLED=true on the server to allow automatic live orders" };
    const strategy = AUTO_STRATEGIES.find((item) => item === input.strategy) ?? null;
    if (!strategy) return { ok: false as const, status: 400, error: `Strategy must be one of ${AUTO_STRATEGIES.join(", ")}` };
    const lots = Number(input.lots);
    if (!Number.isInteger(lots) || lots < 1 || lots > 10) return { ok: false as const, status: 400, error: "Lots must be a whole number from 1 to 10" };
    if (lots > config.limits.maxLotsPerOrder) return { ok: false as const, status: 403, error: `${lots} lots is above the server's LIVE_MAX_LOTS_PER_ORDER (${config.limits.maxLotsPerOrder}); raise it on the server or arm fewer lots` };
    const now = this.deps.now();
    setLiveAutoArm({ strategy, lots, armedAt: new Date(now).toISOString(), date: istClock(now).date });
    return { ok: true as const, status: 200, arm: liveAutoArm(now) };
  }

  /** Disarm automatic live orders (no PIN: stopping must always be easy). Open positions stay managed. */
  disarmAuto() {
    setLiveAutoArm(null);
    return { ok: true as const, status: 200, arm: null };
  }

  private async execute(ticket: LiveTicket, how: { strategy: string; label: string; multiples?: { stop: number; target: number }; setupId?: string; partialMultiple?: number; trailRule?: "SNIPER"; moneyTrail?: MoneyTrailConfig }) {
    // The Groww position in this contract before the entry: a fill the order status misses still shows here.
    const before = await this.brokerQuantity(ticket.symbol);
    const reference = referenceId();
    const placed = await this.deps.broker.placeOrder({ referenceId: reference, symbol: ticket.symbol, quantity: ticket.quantity, side: "BUY", orderType: "LIMIT", price: ticket.limitPrice, exchange: ticket.exchange, segment: "FNO", product: "MIS" });
    const createdAt = new Date(this.deps.now()).toISOString();
    const base: OrderRecord = {
      id: `live-${reference}`, symbol: ticket.symbol, growwSymbol: ticket.symbol, expiry: ticket.expiry, strike: ticket.strike, underlying: ticket.underlying, exchange: ticket.exchange,
      strategy: how.strategy, strategyName: `Live · ${ticket.source}`, side: "BUY", quantity: 0, lotSize: ticket.lotSize, price: ticket.limitPrice,
      target: ticket.target, stopLoss: ticket.stopLoss, initialStopLoss: ticket.stopLoss, status: "CANCELLED", mode: "ALGO_LIVE", source: `Groww live (${how.label})${how.setupId ? ` · setup ${how.setupId}` : ""}`, referenceId: reference, createdAt,
    };
    if ("error" in placed) {
      await this.deps.store.save({ ...base, exitReason: "ORDER_REJECTED", exitError: placed.error.message });
      return { ok: false as const, status: 502, error: `Groww rejected the order: ${placed.error.message}` };
    }
    const fill = await this.awaitFill(reference, placed.value.brokerOrderId, ticket.quantity, ENTRY_FILL_TIMEOUT_MS);
    if (fill.filled <= 0) {
      // The order status said nothing filled. Groww's positions are the final word: an order that filled
      // while it was being cancelled (or whose status could not be read) is a real position and must be
      // tracked and protected, never written off as "not filled".
      const after = await this.brokerQuantity(ticket.symbol);
      const gained = before !== null && after !== null ? after - before : 0;
      if (gained > 0) {
        fill.filled = Math.min(gained, ticket.quantity);
        fill.note = `Filled ${fill.filled} qty while the entry was being cancelled (confirmed from Groww positions)`;
      } else if (!fill.settled || before === null || after === null) {
        const warning = `Entry fill could not be confirmed: Groww did not report a final order state${after === null ? " and positions could not be read" : ""}. Check the Groww app; an untracked position appears under Live positions.`;
        await this.deps.store.save({ ...base, brokerOrderId: placed.value.brokerOrderId, exitReason: "FILL_UNCONFIRMED", exitError: `${warning} ${fill.note}`.trim() });
        brokerPositionsCache.at = 0;
        return { ok: false as const, status: 408, error: warning };
      } else {
        await this.deps.store.save({ ...base, brokerOrderId: placed.value.brokerOrderId, exitReason: "NOT_FILLED", exitError: fill.note });
        return { ok: false as const, status: 408, error: `Entry not filled within ${ENTRY_FILL_TIMEOUT_MS / 1000}s at ₹${ticket.limitPrice}; the order was cancelled. ${fill.note}`.trim() };
      }
    }
    const entry = fill.averagePrice ?? ticket.limitPrice;
    // Premium-multiple plans (NIFTY Sniper): the stop and target come from the ACTUAL average fill.
    // Money rule: the ₹ stop and target from the ACTUAL fill and filled quantity.
    const moneyPrices = how.moneyTrail ? moneyTrailPrices({ entry, quantity: fill.filled, bestPnl: 0, config: how.moneyTrail, tick: ticket.tickSize }) : null;
    const stopPrice = moneyPrices ? moneyPrices.stop : how.multiples ? tickDown(entry * how.multiples.stop, ticket.tickSize) : ticket.stopLoss;
    const targetPrice = moneyPrices?.target ?? (how.multiples ? tickUp(entry * how.multiples.target, ticket.tickSize) : ticket.target);
    // Partial booking: with 2+ filled lots, half (rounded down) is sold once at partialMultiple x the fill.
    const filledLots = ticket.lotSize > 0 ? Math.floor(fill.filled / ticket.lotSize) : 0;
    const partial = how.partialMultiple && how.partialMultiple > 1
      ? { partialPrice: tickUp(entry * how.partialMultiple, ticket.tickSize), partialQuantity: Math.floor(filledLots / 2) * ticket.lotSize, partialDone: false, partialMultiple: how.partialMultiple }
      : {};
    // Sniper staged trail: breakeven = the fill + round-trip charges per unit.
    const trail = how.trailRule === "SNIPER"
      ? { trailRule: "SNIPER", trailStage: "INITIAL", trailCostPerUnit: round2(estimateCharges(entry, entry, fill.filled, ticket.exchange) / Math.max(fill.filled, 1)) }
      : {};
    const money = how.moneyTrail ? { moneyTrail: how.moneyTrail, trailStage: "INITIAL" } : {};
    const order: OrderRecord = { ...base, ...partial, ...trail, ...money, brokerOrderId: placed.value.brokerOrderId, status: "OPEN", quantity: fill.filled, price: entry, stopLoss: stopPrice, initialStopLoss: stopPrice, target: targetPrice, highWaterMark: entry, currentPrice: entry, pnl: 0, pnlPercent: 0, quoteSource: "Groww live fill" };
    monitor.positions.set(order.id, order);
    this.ensureMonitor();
    const stop = await this.placeProtectiveStop(order, stopPrice);
    if (!stop.ok) {
      await this.deps.store.save(order);
      const closed = await this.exit(order.id, "PROTECTIVE_STOP_FAILED", undefined, false);
      return { ok: false as const, status: 502, error: `Entry filled but Groww rejected the protective stop (${stop.error}); the position was ${closed.ok ? "closed immediately" : "NOT closed: exit it in the Groww app now"}.`, order };
    }
    await this.deps.store.save(order);
    return { ok: true as const, status: 200, order, partial: fill.filled < ticket.quantity };
  }

  private async awaitFill(reference: string, brokerOrderId: string, quantity: number, timeoutMs: number) {
    const deadline = this.deps.now() + timeoutMs;
    let filled = 0;
    let averagePrice: number | undefined;
    let note = "";
    while (this.deps.now() < deadline) {
      await this.deps.sleep(POLL_MS);
      const status = await this.deps.broker.getOrderStatus(reference);
      if ("error" in status) { note = status.error.message; continue; }
      filled = status.value.filledQuantity;
      averagePrice = status.value.averageFillPrice ?? averagePrice;
      const state = status.value.status.toUpperCase();
      if (FILLED.has(state) || filled >= quantity) return { filled: Math.min(filled, quantity), averagePrice, note, settled: true };
      if (DEAD.has(state)) return { filled, averagePrice, note: `Order ${state.toLowerCase()}`, settled: true };
    }
    const cancel = await this.deps.broker.cancelOrder(brokerOrderId);
    if ("error" in cancel) note = `Cancel failed: ${cancel.error.message}`;
    // The order can fill while it is being cancelled: read the status until Groww reports a final
    // state, so a late fill is never mistaken for "not filled".
    for (let check = 0; check < SETTLE_CHECKS; check += 1) {
      const final = await this.deps.broker.getOrderStatus(reference);
      if ("value" in final) {
        filled = Math.max(filled, final.value.filledQuantity);
        averagePrice = final.value.averageFillPrice ?? averagePrice;
        const state = final.value.status.toUpperCase();
        if (FILLED.has(state) || filled >= quantity) return { filled: Math.min(filled, quantity), averagePrice, note, settled: true };
        if (DEAD.has(state)) return { filled: Math.min(filled, quantity), averagePrice, note: note || "Unfilled remainder cancelled", settled: true };
      } else note = final.error.message;
      await this.deps.sleep(POLL_MS);
    }
    return { filled: Math.min(filled, quantity), averagePrice, note: note || "Order state not confirmed after cancelling", settled: false };
  }

  /** Net Groww quantity in one contract, or null when positions cannot be read. */
  private async brokerQuantity(symbol: string): Promise<number | null> {
    const positions = await this.deps.broker.getPositions().catch(() => null);
    if (!positions || "error" in positions) return null;
    return positions.value.filter((position) => position.symbol === symbol).reduce((sum, position) => sum + Number(position.quantity || 0), 0);
  }

  /** Open Groww positions the app is not tracking (cached briefly: the page polls status every few seconds). */
  async untrackedPositions(): Promise<{ positions: UntrackedPosition[]; error: string | null }> {
    const now = this.deps.now();
    if (now - brokerPositionsCache.at > BROKER_POSITIONS_TTL_MS) {
      const result = await this.deps.broker.getPositions().catch((error: unknown) => ({ ok: false as const, error: { message: error instanceof Error ? error.message : "Groww positions unavailable" } }));
      brokerPositionsCache.at = now;
      if ("error" in result) brokerPositionsCache.error = result.error.message;
      else { brokerPositionsCache.positions = result.value; brokerPositionsCache.error = null; }
    }
    const tracked = new Map<string, number>();
    for (const order of monitor.positions.values()) if (isOpen(order)) tracked.set(order.symbol, (tracked.get(order.symbol) ?? 0) + order.quantity);
    const net = new Map<string, { quantity: number; averagePrice: number }>();
    for (const position of brokerPositionsCache.positions) {
      const current = net.get(position.symbol) ?? { quantity: 0, averagePrice: 0 };
      net.set(position.symbol, { quantity: current.quantity + Number(position.quantity || 0), averagePrice: Number(position.averagePrice) || current.averagePrice });
    }
    const positions: UntrackedPosition[] = [];
    for (const [symbol, position] of net) {
      const extra = position.quantity - (tracked.get(symbol) ?? 0);
      if (position.quantity !== 0 && extra !== 0) positions.push({ symbol, quantity: extra, averagePrice: round2(position.averagePrice) });
    }
    return { positions, error: brokerPositionsCache.error };
  }

  /**
   * Track a long Groww position the app was not tracking (PIN required): it gets a Groww SL-M stop at
   * `stopLoss`, the app's target, trailing and 15:15 square-off, and the Exit / Modify buttons.
   */
  async adopt(input: { symbol: unknown; stopLoss: unknown; target: unknown; pin: unknown }) {
    if (!pinMatches(input.pin, this.deps.env)) return { ok: false as const, status: 401, error: "Incorrect trading PIN" };
    await this.hydrate();
    const symbol = String(input.symbol ?? "");
    brokerPositionsCache.at = 0;
    const untracked = (await this.untrackedPositions()).positions.find((position) => position.symbol === symbol);
    if (!untracked) return { ok: false as const, status: 404, error: `Groww shows no untracked position in ${symbol}` };
    if (!(untracked.quantity > 0)) return { ok: false as const, status: 422, error: `${symbol} is a short position (${untracked.quantity} qty); close it in the Groww app` };
    const instrument = await this.deps.instrument(symbol);
    const exchange = instrument?.exchange === "BSE" ? "BSE" : "NSE";
    const tick = Number(instrument?.tickSize) > 0 ? Number(instrument?.tickSize) : 0.05;
    const ltp = await this.deps.ltp(symbol, exchange).catch(() => null);
    if (!ltp) return { ok: false as const, status: 503, error: "No live quote; try again" };
    const stop = tickDown(Number(input.stopLoss), tick);
    const target = tickUp(Number(input.target), tick);
    if (!(stop > 0 && stop < ltp)) return { ok: false as const, status: 422, error: `The stop-loss ₹${stop} must be above 0 and below the live premium ₹${ltp}` };
    if (!(target > ltp)) return { ok: false as const, status: 422, error: `The target ₹${target} must be above the live premium ₹${ltp}` };
    const entry = untracked.averagePrice > 0 ? untracked.averagePrice : ltp;
    const createdAt = new Date(this.deps.now()).toISOString();
    const order: OrderRecord = {
      id: `live-adopt-${referenceId()}`, symbol, growwSymbol: symbol, expiry: instrument?.expiryDate, strike: instrument?.strikePrice, underlying: instrument?.underlyingSymbol, exchange,
      strategy: "LIVE_ADOPTED", strategyName: "Live · tracked from Groww", side: "BUY", quantity: untracked.quantity, lotSize: Number(instrument?.lotSize) || undefined, price: entry,
      target, stopLoss: stop, initialStopLoss: stop, status: "OPEN", mode: "ALGO_LIVE", source: "Groww position adopted by the trader", createdAt,
      highWaterMark: Math.max(entry, ltp), currentPrice: ltp, pnl: round2((ltp - entry) * untracked.quantity), pnlPercent: round2((ltp - entry) / entry * 100), quoteSource: "Groww live quote",
    } as OrderRecord;
    const placed = await this.placeProtectiveStop(order, stop);
    if (!placed.ok) return { ok: false as const, status: 502, error: `Groww rejected the stop-loss: ${placed.error}. The position is NOT tracked; set a stop in the Groww app.` };
    monitor.positions.set(order.id, order);
    this.ensureMonitor();
    await this.deps.store.save(order);
    return { ok: true as const, status: 200, order };
  }

  // ---- broker-side protective stop (SL-M at Groww) ---------------------------------------
  // The stop lives at the broker so the position stays protected if this server stops. The app
  // still owns targets, trailing (it moves the broker stop), square-off and kill-switch exits.

  private async placeProtectiveStop(order: OrderRecord, trigger: number): Promise<{ ok: boolean; error?: string }> {
    const instrument = await this.deps.instrument(order.symbol);
    const tick = Number(instrument?.tickSize) > 0 ? Number(instrument?.tickSize) : 0.05;
    const reference = referenceId();
    const placed = await this.deps.broker.placeOrder({ referenceId: reference, symbol: order.symbol, quantity: order.quantity, side: "SELL", orderType: "SL_M", triggerPrice: tickDown(trigger, tick), exchange: order.exchange === "BSE" ? "BSE" : "NSE", segment: "FNO", product: "MIS" });
    if ("error" in placed) return { ok: false, error: placed.error.message };
    Object.assign(order, { brokerStopOrderId: placed.value.brokerOrderId, stopReferenceId: reference, brokerStopTrigger: tickDown(trigger, tick) });
    return { ok: true };
  }

  /** Status of the broker stop: filled (position closed at the broker), dead (cancelled/rejected) or pending. */
  private async stopState(order: OrderRecord): Promise<{ filled: number; averagePrice?: number; state: "FILLED" | "DEAD" | "PENDING" | "UNKNOWN" }> {
    if (!order.stopReferenceId) return { filled: 0, state: "UNKNOWN" };
    const status = await this.deps.broker.getOrderStatus(order.stopReferenceId);
    if ("error" in status) return { filled: 0, state: "UNKNOWN" };
    const value = status.value.status.toUpperCase();
    const filled = status.value.filledQuantity;
    if (FILLED.has(value) || filled >= order.quantity) return { filled: Math.min(filled, order.quantity), averagePrice: status.value.averageFillPrice, state: "FILLED" };
    if (DEAD.has(value)) return { filled, averagePrice: status.value.averageFillPrice, state: "DEAD" };
    return { filled, averagePrice: status.value.averageFillPrice, state: "PENDING" };
  }

  /** Cancel the broker stop before an app exit. Never lets the app sell while the stop may still fire. */
  private async releaseStop(order: OrderRecord): Promise<{ status: "RELEASED" } | { status: "ALREADY_EXITED"; filled: number; averagePrice?: number } | { status: "BLOCKED"; error: string }> {
    if (!order.brokerStopOrderId) return { status: "RELEASED" };
    await this.deps.broker.cancelOrder(order.brokerStopOrderId);
    const state = await this.stopState(order);
    if (state.state === "FILLED") return { status: "ALREADY_EXITED", filled: state.filled, averagePrice: state.averagePrice };
    if (state.state === "DEAD") {
      if (state.filled > 0) return { status: "ALREADY_EXITED", filled: state.filled, averagePrice: state.averagePrice };
      Object.assign(order, { brokerStopOrderId: undefined, stopReferenceId: undefined });
      return { status: "RELEASED" };
    }
    return { status: "BLOCKED", error: "Could not confirm the Groww stop-loss was cancelled; exit aborted to avoid selling twice. Check the Groww app." };
  }

  private async closeFromBrokerStop(order: OrderRecord, averagePrice: number | undefined, reason: string) {
    const exitPrice = round2(averagePrice ?? Number(order.brokerStopTrigger ?? order.stopLoss));
    const exchange = order.exchange === "BSE" ? "BSE" : "NSE";
    const charges = estimateCharges(order.price, exitPrice, order.quantity, exchange);
    Object.assign(order, { status: "EXITED", exitPrice, exitAt: new Date(this.deps.now()).toISOString(), exitReason: reason, charges, realizedPnl: round2((exitPrice - order.price) * order.quantity - charges), realizedPnlPercent: round2((exitPrice - order.price) / order.price * 100) });
    await this.deps.store.save(order);
    monitor.positions.delete(order.id);
  }

  private async moveBrokerStop(order: OrderRecord, trigger: number) {
    const released = await this.releaseStop(order);
    if (released.status === "ALREADY_EXITED") { await this.closeFromBrokerStop(order, released.averagePrice, "BROKER_STOP"); return; }
    if (released.status === "BLOCKED") { order.exitError = released.error; return; }
    const placed = await this.placeProtectiveStop(order, trigger);
    order.exitError = placed.ok ? undefined : `Trailing stop could not be re-placed at Groww (${placed.error}); the app will exit on its own stop.`;
  }

  async exit(orderId: string, reason: string, pin?: unknown, requirePin = true) {
    if (requirePin && !pinMatches(pin, this.deps.env)) return { ok: false as const, status: 401, error: "Incorrect trading PIN" };
    await this.hydrate();
    const order = monitor.positions.get(orderId);
    if (!order || !isOpen(order)) return { ok: false as const, status: 404, error: "No open live position with that id" };
    if (monitor.exiting.has(orderId)) return { ok: false as const, status: 409, error: "Exit already in progress" };
    monitor.exiting.add(orderId);
    try {
      const released = await this.releaseStop(order);
      if (released.status === "ALREADY_EXITED") { await this.closeFromBrokerStop(order, released.averagePrice, "BROKER_STOP"); return { ok: true as const, status: 200, order }; }
      if (released.status === "BLOCKED") { order.exitError = released.error; await this.deps.store.save(order); return { ok: false as const, status: 502, error: released.error }; }
      const exchange = order.exchange === "BSE" ? "BSE" : "NSE";
      const { sold, proceeds, lastError } = await this.sell(order, order.quantity);
      const remaining = order.quantity - sold;
      const exitedQuantity = sold;
      if (remaining > 0) {
        order.quantity = remaining;
        const reprotected = await this.placeProtectiveStop(order, Number(order.stopLoss));
        Object.assign(order, { exitError: `Exit incomplete: ${remaining} qty still open${reprotected.ok ? " (Groww stop-loss re-placed)" : " and UNPROTECTED"}. ${lastError}`.trim(), updatedAt: new Date(this.deps.now()).toISOString() });
        await this.deps.store.save(order);
        return { ok: false as const, status: 502, error: order.exitError, exitedQuantity };
      }
      const exitPrice = round2(proceeds / exitedQuantity);
      const charges = estimateCharges(order.price, exitPrice, exitedQuantity, exchange);
      const realized = round2((exitPrice - order.price) * exitedQuantity - charges);
      Object.assign(order, { status: "EXITED", exitPrice, exitAt: new Date(this.deps.now()).toISOString(), exitReason: reason, charges, realizedPnl: realized, realizedPnlPercent: round2((exitPrice - order.price) / order.price * 100), exitError: undefined });
      await this.deps.store.save(order);
      monitor.positions.delete(orderId);
      return { ok: true as const, status: 200, order };
    } finally {
      monitor.exiting.delete(orderId);
    }
  }

  /** SELL LIMIT with an escalating price buffer, up to 3 attempts; returns what actually filled. */
  private async sell(order: OrderRecord, quantity: number) {
    const exchange = order.exchange === "BSE" ? "BSE" : "NSE";
    const instrument = await this.deps.instrument(order.symbol);
    const tick = Number(instrument?.tickSize) > 0 ? Number(instrument?.tickSize) : 0.05;
    let remaining = quantity;
    let proceeds = 0;
    let lastError = "";
    for (let attempt = 1; attempt <= 3 && remaining > 0; attempt += 1) {
      const ltp = await this.deps.ltp(order.symbol, exchange).catch(() => null);
      if (!ltp) { lastError = "No live quote for the exit"; await this.deps.sleep(POLL_MS); continue; }
      const price = tickDown(ltp * (1 - (this.config().limitBufferPct * attempt) / 100), tick);
      const reference = referenceId();
      const placed = await this.deps.broker.placeOrder({ referenceId: reference, symbol: order.symbol, quantity: remaining, side: "SELL", orderType: "LIMIT", price, exchange, segment: "FNO", product: "MIS" });
      if ("error" in placed) { lastError = placed.error.message; continue; }
      const fill = await this.awaitFill(reference, placed.value.brokerOrderId, remaining, EXIT_FILL_TIMEOUT_MS);
      proceeds += fill.filled * (fill.averagePrice ?? price);
      remaining -= fill.filled;
      if (fill.filled === 0) lastError = fill.note;
    }
    return { sold: quantity - remaining, proceeds, lastError };
  }

  /**
   * Partial booking at the partial level (1.5x the fill): the Groww stop covers the whole quantity, so
   * it is cancelled and confirmed first (if it already executed the position is closed instead), the
   * partial quantity is sold, the sold slice is recorded as its own EXITED record (-PARTIAL), and a new
   * Groww stop is placed for the rest. Attempted once; whatever does not sell stays in the position.
   */
  private async bookPartial(order: OrderRecord) {
    if (monitor.exiting.has(order.id)) return;
    monitor.exiting.add(order.id);
    try {
      const quantity = Math.min(Number(order.partialQuantity ?? 0), order.quantity - Number(order.lotSize ?? 1));
      order.partialDone = true;
      if (!(quantity > 0)) { await this.deps.store.save(order); return; }
      const released = await this.releaseStop(order);
      if (released.status === "ALREADY_EXITED") { await this.closeFromBrokerStop(order, released.averagePrice, "BROKER_STOP"); return; }
      if (released.status === "BLOCKED") { order.exitError = `Partial booking skipped: ${released.error}`; await this.deps.store.save(order); return; }
      const { sold, proceeds, lastError } = await this.sell(order, quantity);
      const exchange = order.exchange === "BSE" ? "BSE" : "NSE";
      const now = new Date(this.deps.now()).toISOString();
      if (sold > 0) {
        const exitPrice = round2(proceeds / sold);
        const charges = estimateCharges(order.price, exitPrice, sold, exchange);
        const slice: OrderRecord = {
          ...order, id: `${order.id}-PARTIAL`, quantity: sold, status: "EXITED", exitPrice, exitAt: now, exitReason: `PARTIAL_${String(order.partialMultiple ?? 1.5).replace(".", "_")}X`, charges,
          realizedPnl: round2((exitPrice - order.price) * sold - charges), realizedPnlPercent: round2((exitPrice - order.price) / order.price * 100),
          brokerStopOrderId: undefined, stopReferenceId: undefined, exitError: undefined, reconcileWarning: undefined,
        };
        await this.deps.store.save(slice);
        order.quantity -= sold;
      }
      const reprotected = await this.placeProtectiveStop(order, Number(order.stopLoss));
      order.exitError = sold < quantity ? `Partial booking sold ${sold} of ${quantity} qty. ${lastError}`.trim() : undefined;
      if (!reprotected.ok) order.exitError = `${order.exitError ? `${order.exitError} ` : ""}Groww stop-loss NOT re-placed for the remaining ${order.quantity} qty; the app will exit on its own stop. Check the Groww app.`;
      order.updatedAt = now;
      await this.deps.store.save(order);
    } finally {
      monitor.exiting.delete(order.id);
    }
  }

  /**
   * Change a live position's stop-loss and/or target (PIN required). The stop must stay below and the
   * target above the live premium. A new stop moves the Groww SL-M order (the old one is cancelled and
   * confirmed first, so nothing can sell twice); a stop moved by hand holds until the premium makes a
   * new best, then the trail resumes. The target is app-managed.
   */
  async modify(orderId: string, changes: { stopLoss?: unknown; target?: unknown }, pin: unknown) {
    if (!pinMatches(pin, this.deps.env)) return { ok: false as const, status: 401, error: "Incorrect trading PIN" };
    await this.hydrate();
    const order = monitor.positions.get(orderId);
    if (!order || !isOpen(order)) return { ok: false as const, status: 404, error: "No open live position with that id" };
    if (monitor.exiting.has(orderId)) return { ok: false as const, status: 409, error: "An exit or another change is in progress" };
    const hasStop = changes.stopLoss !== undefined && changes.stopLoss !== null && changes.stopLoss !== "";
    const hasTarget = changes.target !== undefined && changes.target !== null && changes.target !== "";
    if (!hasStop && !hasTarget) return { ok: false as const, status: 400, error: "Give a new stop-loss and/or target" };
    const exchange = order.exchange === "BSE" ? "BSE" : "NSE";
    const ltp = await this.deps.ltp(order.symbol, exchange).catch(() => null);
    if (!ltp) return { ok: false as const, status: 503, error: "No live quote; try again" };
    const instrument = await this.deps.instrument(order.symbol);
    const tick = Number(instrument?.tickSize) > 0 ? Number(instrument?.tickSize) : 0.05;
    const stop = hasStop ? tickDown(Number(changes.stopLoss), tick) : null;
    const target = hasTarget ? tickUp(Number(changes.target), tick) : null;
    if (stop !== null && !(stop > 0 && stop < ltp)) return { ok: false as const, status: 422, error: `The stop-loss ₹${stop} must be above 0 and below the live premium ₹${ltp}. Use Exit to close now.` };
    if (target !== null && !(target > ltp)) return { ok: false as const, status: 422, error: `The target ₹${target} must be above the live premium ₹${ltp}. Use Exit to book now.` };
    monitor.exiting.add(orderId);
    try {
      if (stop !== null && stop !== Number(order.stopLoss)) {
        if (order.brokerStopOrderId) {
          const previous = Number(order.brokerStopTrigger ?? order.stopLoss);
          await this.moveBrokerStop(order, stop);
          if (!monitor.positions.has(order.id)) return { ok: false as const, status: 409, error: "The Groww stop-loss had already executed; the position is closed", order };
          if (!order.brokerStopOrderId) {
            // The old stop was cancelled but Groww refused the new one: put the old stop back.
            const restored = await this.placeProtectiveStop(order, previous);
            order.exitError = restored.ok ? undefined : `Stop-loss NOT at Groww (new ₹${stop} and old ₹${previous} both refused); the app will exit on its own stop. Check the Groww app.`;
            await this.deps.store.save(order);
            return { ok: false as const, status: 502, error: restored.ok ? `Groww refused the new stop ₹${stop}; the previous stop ₹${previous} was restored` : order.exitError };
          }
          if (Number(order.brokerStopTrigger) !== stop) { await this.deps.store.save(order); return { ok: false as const, status: 502, error: order.exitError ?? "The Groww stop-loss could not be moved; nothing changed" }; }
        } else {
          const placed = await this.placeProtectiveStop(order, stop);
          if (!placed.ok) return { ok: false as const, status: 502, error: `Groww rejected the stop-loss: ${placed.error}` };
        }
        Object.assign(order, { stopLoss: stop, trailingStop: stop, trailResumeAbove: Math.max(Number(order.highWaterMark ?? order.price), ltp) });
      }
      if (target !== null) order.target = target;
      order.updatedAt = new Date(this.deps.now()).toISOString();
      await this.deps.store.save(order);
      return { ok: true as const, status: 200, order };
    } finally {
      monitor.exiting.delete(orderId);
    }
  }

  /** Operator action after a reconcile mismatch (e.g. position closed in the Groww app). */
  async markClosed(orderId: string, exitPrice: number, pin: unknown) {
    if (!pinMatches(pin, this.deps.env)) return { ok: false as const, status: 401, error: "Incorrect trading PIN" };
    await this.hydrate();
    const order = monitor.positions.get(orderId);
    if (!order) return { ok: false as const, status: 404, error: "No open live position with that id" };
    const price = Number(exitPrice);
    if (!(price > 0)) return { ok: false as const, status: 400, error: "Exit price is required" };
    Object.assign(order, { status: "EXITED", exitPrice: price, exitAt: new Date(this.deps.now()).toISOString(), exitReason: "CLOSED_AT_BROKER", realizedPnl: round2((price - order.price) * order.quantity) });
    await this.deps.store.save(order);
    monitor.positions.delete(orderId);
    return { ok: true as const, status: 200, order };
  }

  async hydrate() {
    if (monitor.hydrated) return;
    monitor.hydrated = true;
    for (const order of await this.deps.store.listLive()) if (isOpen(order) && order.quantity > 0) monitor.positions.set(order.id, order);
    if (monitor.positions.size) this.ensureMonitor();
  }

  ensureMonitor() {
    if (monitor.timer) return;
    monitor.timer = setInterval(() => { void this.tick(); }, MONITOR_MS);
    monitor.timer.unref?.();
  }

  /** One monitor pass. Public for tests; the interval calls it every 2 seconds. */
  async tick() {
    if (monitor.busy) return;
    monitor.busy = true;
    try {
      monitor.ticks += 1;
      monitor.lastTickAt = new Date(this.deps.now()).toISOString();
      const config = this.config();
      const clock = istClock(this.deps.now());
      for (const order of Array.from(monitor.positions.values())) {
        if (!isOpen(order) || monitor.exiting.has(order.id)) continue;
        const ltp = await this.deps.ltp(order.symbol, order.exchange === "BSE" ? "BSE" : "NSE").catch(() => null);
        if (!ltp) continue;
        const entry = order.price;
        const initialStop = Number(order.initialStopLoss ?? order.stopLoss);
        const risk = Math.max(entry - initialStop, 0.05);
        const highWater = Math.max(Number(order.highWaterMark ?? entry), ltp);
        let stop = Number(order.stopLoss);
        const breakeven = entry + estimateCharges(entry, entry, order.quantity, order.exchange === "BSE" ? "BSE" : "NSE") / order.quantity;
        // A stop the trader moved by hand holds until the premium makes a new best; then the trail resumes.
        const resumeAbove = Number(order.trailResumeAbove ?? 0);
        const trailing = !(resumeAbove > 0 && highWater <= resumeAbove);
        if (trailing && resumeAbove > 0) order.trailResumeAbove = undefined;
        if (order.moneyTrail) {
          // Rupee P&L stop and trail on the whole position (the desk's P&L stop & trail).
          if (trailing) {
            const instrument = await this.deps.instrument(order.symbol);
            const tick = Number(instrument?.tickSize) > 0 ? Number(instrument?.tickSize) : 0.05;
            const prices = moneyTrailPrices({ entry, quantity: order.quantity, bestPnl: (highWater - entry) * order.quantity, config: order.moneyTrail, tick });
            stop = Math.max(stop, prices.stop);
            if (prices.trailing && order.trailStage !== "TRAILING") order.trailStage = "TRAILING";
          }
        } else if (order.trailRule === "SNIPER") {
          // NIFTY Sniper staged trail in multiples of the fill (the paper scalper's rule).
          if (trailing) {
            const stage = (["INITIAL", "BREAKEVEN", "LOCKED", "TRAILING"].includes(String(order.trailStage)) ? order.trailStage : "INITIAL") as TrailStageName;
            const next = sniperTrail({ entry, stop, highWater, trail: { costPerUnit: Number(order.trailCostPerUnit ?? 0), stage } });
            // Groww triggers sit on the contract's tick: round the new stop DOWN to it, so the app's
            // stop and the Groww SL-M trigger are always the same price.
            const instrument = next.stop > stop ? await this.deps.instrument(order.symbol) : undefined;
            const tick = Number(instrument?.tickSize) > 0 ? Number(instrument?.tickSize) : 0.05;
            stop = Math.max(stop, tickDown(next.stop, tick));
            if (next.stage !== order.trailStage) order.trailStage = next.stage;
          }
        } else {
          if (trailing && highWater >= entry + risk) stop = Math.max(stop, round2(breakeven));
          if (trailing && highWater >= entry + 1.5 * risk) stop = Math.max(stop, round2(highWater - risk));
        }
        if (order.brokerStopOrderId) {
          const state = await this.stopState(order);
          if (state.state === "FILLED") { await this.closeFromBrokerStop(order, state.averagePrice, stop > initialStop ? "BROKER_TRAILING_STOP" : "BROKER_STOP"); continue; }
          if (state.state === "DEAD") { Object.assign(order, { brokerStopOrderId: undefined, stopReferenceId: undefined }); await this.placeProtectiveStop(order, Math.max(stop, Number(order.stopLoss))); }
        }
        const changed = stop !== Number(order.stopLoss) || highWater !== Number(order.highWaterMark);
        Object.assign(order, { currentPrice: ltp, pnl: round2((ltp - entry) * order.quantity), pnlPercent: round2((ltp - entry) / entry * 100), highWaterMark: highWater, stopLoss: stop, trailingStop: stop, quoteSource: "Groww live quote" });
        if (stop > initialStop && !order.trailingActivatedAt) order.trailingActivatedAt = new Date(this.deps.now()).toISOString();
        if (order.brokerStopOrderId && stop > Number(order.brokerStopTrigger ?? 0) + 0.049) await this.moveBrokerStop(order, stop);
        if (!monitor.positions.has(order.id)) continue;
        if (changed) await this.deps.store.save(order);
        // Partial booking at 1.5x (once): half the lots, the rest keeps its stop, trail and target.
        if (!order.partialDone && Number(order.partialQuantity ?? 0) > 0 && Number(order.partialPrice ?? 0) > 0 && ltp >= Number(order.partialPrice) && !config.killSwitch && clock.minute < config.squareOffMinute) {
          await this.bookPartial(order);
          if (!monitor.positions.has(order.id)) continue;
        }
        // With a live broker stop, Groww executes the stop itself; the app only steps in if the
        // price has stayed through the stop for 3 checks (stop order stuck or rejected).
        const breach = ltp <= stop ? (stopBreaches.get(order.id) ?? 0) + 1 : 0;
        stopBreaches.set(order.id, breach);
        const stopHit = order.brokerStopOrderId ? breach >= 3 : breach >= 1;
        const stopReason = order.moneyTrail ? (order.trailStage === "TRAILING" ? "MONEY_TRAIL_STOP" : "MONEY_STOP_LOSS") : order.trailRule === "SNIPER" && order.trailStage && order.trailStage !== "INITIAL"
          ? (order.trailStage === "BREAKEVEN" ? "BREAKEVEN_STOP" : order.trailStage === "LOCKED" ? "LOCKED_PROFIT_STOP" : "TRAILING_STOP")
          : stop > initialStop ? "TRAILING_STOP" : "STOP_LOSS";
        const reason = config.killSwitch ? "KILL_SWITCH" : clock.minute >= config.squareOffMinute ? "SQUARE_OFF_1515" : ltp >= Number(order.target) ? (order.moneyTrail ? "MONEY_TARGET" : order.trailRule === "SNIPER" ? "TARGET_2X" : "TARGET") : stopHit ? stopReason : null;
        if (reason) await this.exit(order.id, reason, undefined, false);
      }
      if (monitor.ticks % RECONCILE_EVERY_TICKS === 0 && monitor.positions.size) await this.reconcile();
      monitor.lastError = null;
    } catch (error) {
      monitor.lastError = error instanceof Error ? error.message : String(error);
    } finally {
      monitor.busy = false;
      if (!monitor.positions.size && monitor.timer) { clearInterval(monitor.timer); monitor.timer = null; }
    }
  }

  async reconcile() {
    const positions = await this.deps.broker.getPositions();
    if ("error" in positions) return;
    for (const order of monitor.positions.values()) {
      const broker = positions.value.find((position) => position.symbol === order.symbol);
      const brokerQuantity = broker?.quantity ?? 0;
      const warning = brokerQuantity === order.quantity ? undefined : `Groww shows ${brokerQuantity} qty, app tracks ${order.quantity}. Check the Groww app; use "Mark closed" if you exited there.`;
      if (warning !== order.reconcileWarning) { order.reconcileWarning = warning; await this.deps.store.save(order); }
    }
  }

  async status() {
    await this.hydrate();
    const config = this.config();
    const state = await this.state();
    const arm = liveAutoArm(this.deps.now());
    const untracked = config.enabled ? await this.untrackedPositions() : { positions: [], error: null };
    return {
      enabled: config.enabled,
      disabledReasons: config.disabledReasons,
      // lostArm: armed earlier today, but the server restarted since; auto setups are going to paper until re-armed.
      auto: { serverEnabled: config.enabled && config.autoEnabled, armed: arm, lostArm: config.enabled && config.autoEnabled ? lostLiveAutoArm(this.deps.now()) : null, maxLotsPerOrder: config.limits.maxLotsPerOrder },
      limits: config.limits,
      entryWindow: config.entryWindow,
      squareOffMinute: config.squareOffMinute,
      today: { date: state.date, tradesToday: state.tradesToday, realizedPnl: state.realizedPnl, openRisk: state.openRisk, lossBudgetLeft: round2(config.limits.maxDailyLoss - Math.max(-state.realizedPnl, 0) - state.openRisk) },
      positions: Array.from(monitor.positions.values()),
      untrackedPositions: untracked.positions,
      brokerPositionsError: untracked.error,
      monitor: { running: Boolean(monitor.timer), lastTickAt: monitor.lastTickAt, lastError: monitor.lastError },
    };
  }
}

/** Test hook. */
export function resetLiveMonitor() {
  if (monitor.timer) clearInterval(monitor.timer);
  Object.assign(monitor, { timer: null, ticks: 0, lastTickAt: null, lastError: null, exiting: new Set(), positions: new Map(), hydrated: false, busy: false });
  Object.assign(brokerPositionsCache, { at: 0, positions: [], error: null });
}
