import { NextResponse } from "next/server";
import { configureHedge15Runner, hedge15Dashboard, runHedge15, setHedge15Config } from "../../../lib/hedge-15m/runner";
import { ensureVwapAutoTrader, vwapAutoTraderStatus } from "../../../lib/vwap-auto-trader";
import { ensureHedgeLive, hedgeLiveStatus } from "../../../lib/hedge-15m/live";
import { ensureScalperMonitor } from "../../../lib/scalper-monitor";
import { HEDGE_15M_INDICES } from "../../../../../services/strategy/src/hedge-15m/hedge-selector";

/**
 * 15-Min Opening Hedge (HEDGE_15M) dashboard API. Paper only.
 *   GET                              settings, latest strike picks, open legs, journal
 *   POST {action:"preview"}          pick the strikes now on every index (never places)
 *   POST {action:"config", config}   change the settings (refused while a hedge is open)
 * Auto-execution: POST /api/algo-trading {action:"AUTO_TRADER" | "AUTO_TRADER_PARALLEL", strategy:"HEDGE_15M"}.
 */
const dashboard = async () => ({ ...(await hedge15Dashboard()), autoTrader: vwapAutoTraderStatus(), live: hedgeLiveStatus() });

export async function GET(request: Request) {
  const { origin } = new URL(request.url);
  configureHedge15Runner({ origin });
  ensureVwapAutoTrader(origin);
  ensureScalperMonitor(origin);
  ensureHedgeLive();
  return NextResponse.json(await dashboard());
}

export async function POST(request: Request) {
  configureHedge15Runner({ origin: new URL(request.url).origin });
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  try {
    if (body.action === "config") await setHedge15Config(body.config && typeof body.config === "object" ? body.config as Record<string, unknown> : {});
    else if (body.action === "preview") await Promise.all(HEDGE_15M_INDICES.map((index) => runHedge15(index, { place: false })));
    else return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    return NextResponse.json(await dashboard());
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Request failed" }, { status: 400 });
  }
}
