import { createGrowwTransport, type GrowwTransport } from "./groww-adapter";
import type { GrowwInstrument, GrowwInstrumentCatalog } from "./groww-instruments";

/**
 * Groww's live price feed: prices are PUSHED over a WebSocket (NATS protocol, protobuf messages) as they change,
 * instead of being asked for every few seconds. Addresses, topics and message fields are those of Groww's own
 * `growwapi` client (1.5.0). Read-only: prices only, no orders.
 *
 * One connection per server process, open only while something is wanted. A dropped connection is opened again
 * with a new socket token. Callers must keep a REST fallback: `price()` answers null whenever the feed is not
 * demonstrably alive.
 */
export type FeedKind = "INDEX" | "OPTION";
export type FeedInstrument = { symbol: string; kind: FeedKind; exchange: "NSE" | "BSE"; tokens: string[] };
/** `at`: the exchange's time stamp in ms (0 = not sent). `volume`: today's, 0 when the message has none. */
export type FeedTick = { symbol: string; kind: FeedKind; price: number; at: number; receivedAt: number; volume: number };
export type FeedConnection = {
  subscribe(topic: string, onMessage: (data: Uint8Array) => void): { unsubscribe(): void };
  closed(): Promise<Error | null>;
  close(): Promise<void>;
};
export type FeedDeps = { connect(): Promise<FeedConnection>; now(): number };
export type FeedStatus = { state: "idle" | "connecting" | "connected" | "error"; detail: string | null; topics: number; lastTickAt: string | null };

const SOCKET_URL = "wss://socket-api.groww.in";
const SOCKET_TOKEN_PATH = "/v1/api/apex/v1/socket/token/create/";
/** Groww allows 1,000 subscriptions at a time. */
const MAX_TOPICS = 1000;
/** With index prices moving every second, a silent feed is a dead feed. */
export const FEED_SILENCE_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
const upper = (symbol: string) => symbol.trim().toUpperCase();

// ---- protobuf: only the few fields that are used -------------------------------------
type Field = { id: number; number: number | null; bytes: Uint8Array | null };
function fieldsOf(data: Uint8Array): Field[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) { const byte = view.getUint8(offset); offset += 1; value += (byte & 127) * scale; if (byte < 128) return value; }
  };
  const fields: Field[] = [];
  while (offset < data.length) {
    const key = varint();
    const id = Math.floor(key / 8);
    switch (key % 8) {
      case 0: fields.push({ id, number: varint(), bytes: null }); break;
      case 1: fields.push({ id, number: view.getFloat64(offset, true), bytes: null }); offset += 8; break;
      case 2: { const length = varint(); if (offset + length > data.length) throw new Error("truncated message"); fields.push({ id, number: null, bytes: data.subarray(offset, offset + length) }); offset += length; break; }
      case 5: offset += 4; break;
      default: throw new Error("unknown message format");
    }
  }
  return fields;
}

/** One price message (StocksSocketResponseProtoDto), or null when it carries no usable price. */
export function decodeFeedMessage(data: Uint8Array): { kind: FeedKind; price: number; at: number; volume: number } | null {
  try {
    const body = fieldsOf(data);
    const live = body.find((field) => field.id === 4)?.bytes; // stockLivePrice
    const index = body.find((field) => field.id === 6)?.bytes; // stocksLiveIndices
    const part = live ?? index;
    if (!part) return null;
    const values = new Map(fieldsOf(part).map((field) => [field.id, field.number ?? 0]));
    const price = values.get(live ? 13 : 2) ?? 0;
    if (!Number.isFinite(price) || price <= 0) return null;
    return { kind: live ? "OPTION" : "INDEX", price, at: values.get(1) ?? 0, volume: live ? values.get(6) ?? 0 : 0 };
  } catch { return null; }
}

// ---- instruments -----------------------------------------------------------------------
const INDEX_TOKEN: Record<string, string> = { NIFTY: "NIFTY", BANKNIFTY: "BANKNIFTY", SENSEX: "1" };
export function indexInstrument(catalog: GrowwInstrumentCatalog | null, symbol: string): FeedInstrument | null {
  const name = upper(symbol);
  const exchange = name === "SENSEX" || name === "BANKEX" ? "BSE" as const : "NSE" as const;
  const listed = catalog?.getByTradingSymbol(exchange, name);
  const token = listed?.segment === "CASH" ? listed.exchangeToken : INDEX_TOKEN[name];
  return token ? { symbol: name, kind: "INDEX", exchange, tokens: [token] } : null;
}
export function optionInstrument(item: GrowwInstrument | null | undefined): FeedInstrument | null {
  if (!item || item.segment !== "FNO" || (item.exchange !== "NSE" && item.exchange !== "BSE")) return null;
  return { symbol: upper(item.tradingSymbol), kind: "OPTION", exchange: item.exchange, tokens: [item.exchangeToken] };
}
export const feedTopics = (item: FeedInstrument) => item.tokens.map((token) => `/ld/${item.kind === "INDEX" ? "indices" : "fo"}/${item.exchange.toLowerCase()}/price.${token}`);

// ---- the feed --------------------------------------------------------------------------
export class GrowwFeed {
  private readonly wanted = new Map<string, FeedInstrument[]>();
  private readonly ticks = new Map<string, FeedTick>();
  private readonly listeners = new Set<(tick: FeedTick) => void>();
  private readonly subscriptions = new Map<string, { unsubscribe(): void }>();
  private connection: FeedConnection | null = null;
  private running = false;
  private wake: (() => void) | null = null;
  private lastTickAt = 0;
  private state: FeedStatus["state"] = "idle";
  private detail: string | null = null;

  constructor(private readonly deps: FeedDeps) {}

  /** The instruments one user of the feed needs now (replaces its earlier list; [] releases them). */
  want(owner: string, instruments: FeedInstrument[]) {
    if (instruments.length) this.wanted.set(owner, instruments); else this.wanted.delete(owner);
    if (this.connection) this.sync();
    if (!this.wanted.size) { const open = this.connection; this.connection = null; this.wake?.(); void open?.close().catch(() => undefined); } else if (!this.running) void this.run();
  }

  onTick(listener: (tick: FeedTick) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  /** Connected, and a price arrived in the last seconds. */
  alive() { return this.state === "connected" && this.deps.now() - this.lastTickAt <= FEED_SILENCE_MS; }

  /** The last price of a subscribed instrument, while the feed is alive (no message = no trade since). */
  price(symbol: string): FeedTick | null { return this.alive() ? this.ticks.get(upper(symbol)) ?? null : null; }

  status(): FeedStatus { return { state: this.state, detail: this.detail, topics: this.subscriptions.size, lastTickAt: this.lastTickAt ? new Date(this.lastTickAt).toISOString() : null }; }

  private async run() {
    this.running = true;
    let failures = 0;
    while (this.wanted.size) {
      const startedAt = this.deps.now();
      try {
        this.state = "connecting";
        const connection = await this.deps.connect();
        this.connection = connection;
        this.state = "connected"; this.detail = null;
        this.sync();
        if (!this.wanted.size) await connection.close();
        const error = await connection.closed();
        if (this.wanted.size) { this.state = "error"; this.detail = error?.message ?? "Live feed disconnected"; }
      } catch (error) {
        this.state = "error"; this.detail = error instanceof Error ? error.message.slice(0, 240) : "Live feed unavailable";
      }
      this.connection = null;
      this.subscriptions.clear();
      this.ticks.clear(); // a price from before the gap may be wrong now
      if (!this.wanted.size) break;
      failures = this.deps.now() - startedAt > 60_000 ? 1 : failures + 1;
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (failures - 1))); timer.unref?.(); this.wake = () => { clearTimeout(timer); resolve(); }; });
      this.wake = null;
    }
    this.running = false;
    this.state = "idle"; this.detail = null;
  }

  private sync() {
    const topics = new Map<string, FeedInstrument>();
    for (const list of this.wanted.values()) for (const item of list) for (const topic of feedTopics(item)) if (topics.size < MAX_TOPICS) topics.set(topic, item);
    const symbols = new Set([...topics.values()].map((item) => upper(item.symbol)));
    for (const [topic, subscription] of this.subscriptions) if (!topics.has(topic)) { subscription.unsubscribe(); this.subscriptions.delete(topic); }
    for (const symbol of this.ticks.keys()) if (!symbols.has(symbol)) this.ticks.delete(symbol);
    for (const [topic, item] of topics) if (!this.subscriptions.has(topic)) this.subscriptions.set(topic, this.connection!.subscribe(topic, (data) => this.receive(item, data)));
  }

  private receive(item: FeedInstrument, data: Uint8Array) {
    const message = decodeFeedMessage(data);
    if (!message || message.kind !== item.kind) return;
    const symbol = upper(item.symbol);
    const last = this.ticks.get(symbol);
    if (last && message.at && message.at < last.at) return; // late message
    const tick: FeedTick = { symbol, ...message, receivedAt: this.deps.now() };
    this.lastTickAt = tick.receivedAt;
    this.ticks.set(symbol, tick);
    for (const listener of this.listeners) { try { listener(tick); } catch { /* one listener must not stop the feed */ } }
  }
}

/** Opens Groww's socket: a fresh key pair, a socket token for it, then the NATS handshake. */
export function growwFeedConnector(transport: GrowwTransport, url = process.env.GROWW_FEED_URL ?? SOCKET_URL): () => Promise<FeedConnection> {
  return async () => {
    if (typeof globalThis.WebSocket !== "function") throw new Error("The live feed needs Node.js 22 or newer on the server");
    const { wsconnect, jwtAuthenticator, nkeys } = await import("@nats-io/nats-core");
    const key = nkeys.createUser();
    const body = await transport.request(SOCKET_TOKEN_PATH, { method: "POST", body: { socketKey: key.getPublicKey() } }) as { status?: string; error?: { message?: string }; token?: string; payload?: { token?: string } } | null;
    const token = body?.payload?.token ?? body?.token;
    if (!token) throw new Error(`Groww gave no socket token${body?.error?.message ? `: ${body.error.message}` : ""}`);
    const connection = await wsconnect({ servers: url, authenticator: jwtAuthenticator(token, key.getSeed()), reconnect: false, timeout: 8_000, pingInterval: 15_000, maxPingOut: 2 });
    return {
      subscribe: (topic, onMessage) => {
        const subscription = connection.subscribe(topic, { callback: (error, message) => { if (!error) onMessage(message.data); } });
        return { unsubscribe: () => { try { subscription.unsubscribe(); } catch { /* already closed */ } } };
      },
      closed: async () => (await connection.closed()) || null,
      close: () => connection.close(),
    };
  };
}

const holder = globalThis as typeof globalThis & { __tradepulseGrowwFeed?: GrowwFeed };
/** The one feed of this server process. GROWW_LIVE_FEED=off keeps it closed (prices then come from REST). */
export function growwFeed(): GrowwFeed {
  return (holder.__tradepulseGrowwFeed ??= new GrowwFeed({
    connect: process.env.GROWW_LIVE_FEED === "off" ? async () => { throw new Error("Switched off (GROWW_LIVE_FEED=off)"); } : growwFeedConnector(createGrowwTransport()),
    now: () => Date.now(),
  }));
}
