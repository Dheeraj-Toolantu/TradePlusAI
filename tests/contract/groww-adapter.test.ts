import { describe, expect, it } from "vitest";
import { GrowwAdapter } from "../../adapters/groww/src/groww-adapter";
import { toGrowwOco } from "../../adapters/groww/src/groww-smart-orders";
import { toGrowwOrder, validateReferenceId } from "../../adapters/groww/src/groww-request-policy";

describe("Groww adapter contract", () => {
  it("validates provider reference IDs and maps order fields", () => { expect(validateReferenceId("TP-123456")).toBe("TP-123456"); expect(toGrowwOrder({ referenceId: "TP-123456", symbol: "NIFTY", quantity: 50, side: "BUY", orderType: "MARKET" }).order_reference_id).toBe("TP-123456"); });
  it("rejects OCO quantity greater than net position", () => { expect(() => toGrowwOco({ referenceId: "TP-123456", symbol: "NIFTY", quantity: 100, netPositionQuantity: 50, targetTrigger: 120, stopTrigger: 90 })).toThrow(); });
  it("calls Groww's documented profile and positions endpoints", async () => {
    const paths: string[] = [];
    const adapter = new GrowwAdapter({ async request(path) { paths.push(path); return path === "/v1/positions/user" ? { status: "SUCCESS", payload: { positions: [{ trading_symbol: "NIFTY26DEC24000CE", quantity: 75, net_price: 112.5 }] } } : { status: "SUCCESS", payload: {} }; } });
    expect((await adapter.healthCheck()).ok).toBe(true);
    const positions = await adapter.getPositions();
    expect(paths).toEqual(["/v1/user/detail", "/v1/positions/user"]);
    expect(positions).toEqual({ ok: true, value: [{ symbol: "NIFTY26DEC24000CE", quantity: 75, averagePrice: 112.5 }] });
  });
});
