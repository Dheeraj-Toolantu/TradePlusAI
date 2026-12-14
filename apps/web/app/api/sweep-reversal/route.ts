import { NextResponse } from "next/server";
import { configureSweepReversalRunner, lastSweepReversalScanAt, runSweepReversal, setSweepReversalConfig, sweepReversalDashboard } from "../../../lib/sweep-reversal/runner";
import { ensureVwapAutoTrader, vwapAutoTraderStatus } from "../../../lib/vwap-auto-trader";
import { ensureScalperMonitor } from "../../../lib/scalper-monitor";
import { marketOpenIst } from "../../../../../adapters/groww/src/groww-adapter";

/**
 * NIFTY Sweep Reversal (SWEEP_REV) dashboard API.
 *   GET                                   levels, indicators, setups, candidates, strike selection, positions, journal, decisions, settings
 *   POST {action:"config", strategy?, selector?}   change the configuration (a new version; refused while a trade is open)
 *   POST {action:"scan"}                  read-only evaluation now (never places)
 * Auto-execution: POST /api/algo-trading {action:"AUTO_TRADER", strategy:"SWEEP_REV"} (primary) or
 * {action:"AUTO_TRADER_PARALLEL", strategy:"SWEEP_REV", enabled:true} (alongside the primary strategy).
 */
const SCAN_EVERY_MS = 60_000;
let scanning = false;

export async function GET(request: Request) {
  const url = new URL(request.url);
  configureSweepReversalRunner({ origin: url.origin });
  ensureVwapAutoTrader(url.origin);
  ensureScalperMonitor(url.origin);
  const auto = vwapAutoTraderStatus();
  const running = (auto.enabled && auto.strategy === "SWEEP_REV") || (auto.parallelEnabled && auto.parallelStrategy === "SWEEP_REV");
  // Keep the read fresh while someone is looking (read-only, in the background); the auto-trader scans when it runs.
  if (!running && url.searchParams.get("scan") !== "0" && marketOpenIst() && !scanning && Date.now() - (lastSweepReversalScanAt() ?? 0) > SCAN_EVERY_MS) {
    scanning = true;
    void runSweepReversal("NIFTY", { place: false }).catch(() => null).finally(() => { scanning = false; });
  }
  return NextResponse.json({ ...(await sweepReversalDashboard()), autoTrader: auto, running });
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  configureSweepReversalRunner({ origin: url.origin });
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const action = String(body.action ?? "").toLowerCase();
  try {
    if (action === "config") {
      const settings = await setSweepReversalConfig({ strategy: body.strategy as Record<string, unknown> | undefined, selector: body.selector as Record<string, unknown> | undefined });
      return NextResponse.json({ settings });
    }
    if (action === "scan") {
      const result = await runSweepReversal("NIFTY", { place: false });
      return NextResponse.json({ result, ...(await sweepReversalDashboard()) });
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Request failed" }, { status: 400 });
  }
}
