import { NextResponse } from "next/server";
import { hedgeBacktestStatus, startHedgeBacktest } from "../../../../lib/hedge-15m/backtest";
import { hedge15Dashboard } from "../../../../lib/hedge-15m/runner";

/** 15-Min Hedge backtest. GET: the current or last job. POST {sessions: 10|20|40|60}: start one. Never places orders. */
export async function GET() { return NextResponse.json({ job: hedgeBacktestStatus() }); }

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  try {
    const { config } = await hedge15Dashboard();
    const { job } = startHedgeBacktest({ sessions: Number(body.sessions), config, slippagePct: Number(process.env.SCALPER_SLIPPAGE_PCT ?? 0.3) / 100 });
    return NextResponse.json({ job });
  } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Backtest unavailable" }, { status: 409 }); }
}
