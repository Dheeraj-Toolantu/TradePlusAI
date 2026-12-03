import { describe, expect, it } from "vitest";
import { entryOpen, entryWindowLabel, sessionFor, squareOffLabel } from "../../apps/web/lib/underlyings";
import { pdlBfConfig } from "../../services/strategy/src/pdl-bf/pdl-bf-engine";
import { migrateWindow } from "../../apps/web/lib/pdl-bf/runner";

const at = (hhmm: string) => Date.parse(`2026-12-03T${hhmm}:00+05:30`); // a Thursday

describe("index options trading window 09:15-15:30 IST", () => {
  it("the session opens entries at 09:15 and closes them (and squares off) at 15:30", () => {
    expect(sessionFor("NIFTY")).toMatchObject({ open: 555, entryStart: 555, entryEnd: 930, squareOff: 930 });
    expect(entryOpen("NIFTY", at("09:14"))).toBe(false);
    expect(entryOpen("NIFTY", at("09:15"))).toBe(true);
    expect(entryOpen("BANKNIFTY", at("15:29"))).toBe(true);
    expect(entryOpen("NIFTY", at("15:30"))).toBe(false);
    expect(entryWindowLabel("NIFTY")).toMatch(/09:15-15:30/);
    expect(squareOffLabel("NIFTY")).toMatch(/15:30/);
  });

  it("PDL-BF defaults to the same window, and saved configs on the old default window move to it", () => {
    expect(pdlBfConfig()).toMatchObject({ entryStartMinutes: 555, entryEndMinutes: 930 });
    expect(pdlBfConfig(migrateWindow({ entryStartMinutes: 560, entryEndMinutes: 885, riskReward: 2 }))).toMatchObject({ entryStartMinutes: 555, entryEndMinutes: 930, riskReward: 2 });
    // A window the user chose stays.
    expect(pdlBfConfig(migrateWindow({ entryStartMinutes: 600, entryEndMinutes: 840 }))).toMatchObject({ entryStartMinutes: 600, entryEndMinutes: 840 });
    // The old 12-candle setup timeout becomes "valid all day"; another chosen timeout stays.
    expect(pdlBfConfig().setupTimeoutCandles).toBe(0);
    expect(pdlBfConfig(migrateWindow({ setupTimeoutCandles: 12 })).setupTimeoutCandles).toBe(0);
    expect(pdlBfConfig(migrateWindow({ setupTimeoutCandles: 20 })).setupTimeoutCandles).toBe(20);
  });
});
