import { describe, expect, it } from "vitest";
import { GrowwAdapter, createGrowwTransport } from "../../adapters/groww/src/groww-adapter";
import { RateLimitError } from "../../adapters/groww/src/groww-rate-limiter";

describe("Groww HTTP adapter", () => { it("normalizes health, quotes, and order response payloads", async () => { const calls: Array<{ path: string; init: unknown }> = []; const adapter = new GrowwAdapter({ request: async (path, init) => { calls.push({ path, init }); if (path.includes("profile")) return { status: "SUCCESS", payload: {} }; if (path.includes("quote")) return { status: "SUCCESS", payload: { ltp: 100, change: 2, change_percent: 2 } }; return { status: "SUCCESS", payload: { groww_order_id: "g1", order_status: "OPEN", filled_quantity: 0, remaining_quantity: 50 } }; } }); expect((await adapter.healthCheck()).ok).toBe(true); expect((await adapter.getQuotes(["NIFTY"])).value?.[0].price).toBe(100); expect((await adapter.placeOrder({ referenceId: "TP-123456", symbol: "NIFTY", quantity: 50, side: "BUY", orderType: "MARKET" })).value?.brokerOrderId).toBe("g1"); expect(calls.some((call) => call.path.includes("order/create"))).toBe(true); }); });

describe("Groww API-key authentication", () => { it("exchanges the key and secret once before requesting quotes", async () => { const requests: Array<{ url: string; init: RequestInit }> = []; const originalFetch = globalThis.fetch; globalThis.fetch = (async (input, init) => { requests.push({ url: String(input), init: init ?? {} }); return new Response(String(input).includes("token/api/access") ? JSON.stringify({ payload: { token: "generated-token" } }) : JSON.stringify({ payload: { last_price: 101, day_change: 1, day_change_perc: 1 } }), { status: 200, headers: { "content-type": "application/json" } }); }) as typeof fetch; try { const adapter = new GrowwAdapter((await import("../../adapters/groww/src/groww-adapter")).createGrowwTransport({ GROWW_API_KEY: "key", GROWW_API_SECRET: "secret", GROWW_API_BASE_URL: "https://example.test" })); expect((await adapter.getQuotes(["NIFTY"])).value?.[0].price).toBe(101); expect(requests.filter((request) => request.url.includes("token/api/access"))).toHaveLength(1); expect(requests[1].url).toContain("trading_symbol=NIFTY"); } finally { globalThis.fetch = originalFetch; } }); });

it("honors token-endpoint Retry-After and does not retry during the cooldown", async () => {
  const originalFetch = globalThis.fetch;
  const baseUrl = `https://token-rate-limit-${Date.now()}.test`;
  let tokenRequests = 0;
  let quoteRequests = 0;
  globalThis.fetch = (async (input) => {
    if (!String(input).includes("token/api/access")) {
      quoteRequests += 1;
      return new Response("{}", { status: 401 });
    }
    tokenRequests += 1;
    return new Response(JSON.stringify({ error: "Rate limit has breached" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "45" },
    });
  }) as typeof fetch;
  try {
    const transport = createGrowwTransport({
      GROWW_ACCESS_TOKEN: "rejected-current-token",
      GROWW_API_KEY: "rate-limited-key",
      GROWW_API_SECRET: "rate-limited-secret",
      GROWW_API_BASE_URL: baseUrl,
    });
    const request = () => transport.request("/v1/live-data/ltp?segment=CASH&exchange_symbols=NSE_NIFTY", { method: "GET" });
    const first = await request().catch((error: unknown) => error);
    expect(first).toBeInstanceOf(RateLimitError);
    if (!(first instanceof RateLimitError)) throw first;
    expect(first.retryAfterMs).toBe(45_000);
    expect(first.message).toContain("HTTP 401");

    const second = await request().catch((error: unknown) => error);
    expect(second).toBeInstanceOf(RateLimitError);
    expect(tokenRequests).toBe(1);
    expect(quoteRequests).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});