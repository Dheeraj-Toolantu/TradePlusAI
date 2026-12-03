import { afterEach, describe, expect, it, vi } from "vitest";
import { disabledHrefs, featureEnabled, featureOff } from "../../apps/web/lib/features";

describe("optional pages switched off in .env.local", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("every page is on unless its flag says off", () => {
    expect(featureEnabled("SENTIMENT", {})).toBe(true);
    expect(featureEnabled("OI_ANALYSIS", { FEATURE_OI_ANALYSIS: "on" })).toBe(true);
    for (const value of ["off", "OFF", "false", "0", "no", "disabled", " off "]) expect(featureEnabled("BACKTESTING", { FEATURE_BACKTESTING: value })).toBe(false);
    expect(disabledHrefs({ FEATURE_SENTIMENT: "off", FEATURE_BACKTESTING: "false" })).toEqual(["/operations", "/validation"]);
    expect(disabledHrefs({})).toEqual([]);
  });

  it("a switched-off page's APIs answer 404 before doing any work", async () => {
    vi.stubEnv("FEATURE_SENTIMENT", "off");
    vi.stubEnv("FEATURE_OI_ANALYSIS", "off");
    vi.stubEnv("FEATURE_BACKTESTING", "off");
    expect(featureOff("SENTIMENT")!.status).toBe(404);
    const routes = [
      (await import("../../apps/web/app/api/index-sentiment/route")).GET(new Request("http://test/api/index-sentiment")),
      (await import("../../apps/web/app/api/sentiment/route")).GET(new Request("http://test/api/sentiment")),
      (await import("../../apps/web/app/api/sentiment-history/route")).GET(new Request("http://test/api/sentiment-history")),
      (await import("../../apps/web/app/api/sentiment-history/route")).POST(),
      (await import("../../apps/web/app/api/oi-analysis/route")).GET(new Request("http://test/api/oi-analysis?symbol=NIFTY")),
      (await import("../../apps/web/app/api/backtest/route")).GET(),
      (await import("../../apps/web/app/api/backtest/route")).POST(new Request("http://test/api/backtest", { method: "POST", body: "{}" })),
    ];
    for (const response of await Promise.all(routes)) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ disabled: true, error: expect.stringMatching(/switched off \(FEATURE_[A-Z_]+=off/) });
    }
  });

  it("switched-off pages render the notice instead of the page", async () => {
    vi.stubEnv("FEATURE_SENTIMENT", "off");
    vi.stubEnv("FEATURE_OI_ANALYSIS", "off");
    vi.stubEnv("FEATURE_BACKTESTING", "off");
    const pages = await Promise.all([import("../../apps/web/app/operations/page"), import("../../apps/web/app/oi/page"), import("../../apps/web/app/validation/page")]);
    const features = pages.map((page) => (page.default() as { props: { feature?: string } }).props.feature);
    expect(features).toEqual(["SENTIMENT", "OI_ANALYSIS", "BACKTESTING"]);
    vi.stubEnv("FEATURE_OI_ANALYSIS", "on");
    expect((pages[1].default() as { props: { feature?: string } }).props.feature).toBeUndefined();
  });
});
