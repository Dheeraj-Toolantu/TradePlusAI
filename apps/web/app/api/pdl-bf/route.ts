import { NextResponse } from "next/server";
import { backtestPdlBf } from "../../../../../services/strategy/src/pdl-bf/pdl-bf-backtest";
import { selectStrikes, type PdlBfContractInfo } from "../../../../../services/strategy/src/pdl-bf/pdl-bf-engine";
import { journalCsv } from "../../../../../services/strategy/src/pdl-bf/pdl-bf-journal";
import { configurePdlBfRunner, lastPdlBfScanAt, pdlBfConfigNow, pdlBfDashboard, pdlBfJournalRows, runPdlBf, setPdlBfConfig, type ChainRow } from "../../../lib/pdl-bf/runner";
import { ensureVwapAutoTrader, vwapAutoTraderStatus } from "../../../lib/vwap-auto-trader";
import { ensureScalperMonitor } from "../../../lib/scalper-monitor";
import { marketOpenIst } from "../../../../../adapters/groww/src/groww-adapter";

/**
 * PDL-BF (Previous Day Low Breakdown Failure) dashboard API.
 *   GET                 scanner, confirmed signals, open positions, performance, journal, alerts, config
 *   GET ?format=csv     the full trade journal as CSV (IST times)
 *   POST {action:"config", config}            change the configuration (no code change)
 *   POST {action:"scan", underlying}          read-only scan now (never places)
 *   POST {action:"backtest", underlying}      replay the recent days of the current ATM contracts
 * Auto-execution itself is switched on with POST /api/algo-trading {action:"AUTO_TRADER", strategy:"PDL_BF"}.
 */
const SCAN_EVERY_MS = 60_000;
const scanning = new Set<string>();

export async function GET(request: Request) {
  const url = new URL(request.url);
  configurePdlBfRunner({ origin: url.origin });
  ensureVwapAutoTrader(url.origin);
  ensureScalperMonitor(url.origin);
  if (url.searchParams.get("format") === "csv") {
    const csv = journalCsv(await pdlBfJournalRows());
    return new NextResponse(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="pdl-bf-journal-${new Date().toISOString().slice(0, 10)}.csv"` } });
  }
  // Keep the scanner fresh while someone is looking, even when auto-execution is off (read-only).
  // The scan runs in the BACKGROUND and only in market hours: the page gets the last results at once
  // instead of waiting for the option chain and every contract's candles.
  const auto = vwapAutoTraderStatus();
  const autoRunning = auto.enabled && auto.strategy === "PDL_BF";
  if (url.searchParams.get("scan") !== "0" && marketOpenIst()) {
    for (const index of pdlBfConfigNow().underlyings) {
      if (autoRunning && auto.indices.includes(index)) continue; // the auto-trader already scans it every minute
      if (Date.now() - (lastPdlBfScanAt(index) ?? 0) <= SCAN_EVERY_MS || scanning.has(index)) continue;
      scanning.add(index);
      void runPdlBf(index, { place: false }).catch(() => null).finally(() => scanning.delete(index));
    }
  }
  return NextResponse.json({ ...(await pdlBfDashboard()), autoTrader: auto });
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  configurePdlBfRunner({ origin: url.origin });
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const action = String(body.action ?? "");
  try {
    if (action === "config") return NextResponse.json({ config: await setPdlBfConfig((body.config && typeof body.config === "object" ? body.config : {}) as Record<string, unknown>) });
    if (action === "scan") return NextResponse.json(await runPdlBf(String(body.underlying ?? "NIFTY"), { place: false }));
    if (action === "backtest") return NextResponse.json(await recentBacktest(url.origin, String(body.underlying ?? "NIFTY").toUpperCase()));
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "PDL-BF request failed" }, { status: 503 });
  }
}

/**
 * A quick historical replay on the current expiry's ATM ± N contracts over the days the broker
 * returns (up to ~10). It is a sanity check, not the 6-12 month evaluation the spec asks for before
 * live trading: only currently listed contracts are replayed (survivorship), and strikes are chosen
 * around TODAY's spot.
 */
async function recentBacktest(origin: string, underlying: string) {
  const config = pdlBfConfigNow();
  const chain = await fetch(`${origin}/api/option-chain?symbol=${encodeURIComponent(underlying)}&full=1`, { cache: "no-store" }).then((response) => response.json()) as { spot?: number; expiry?: string; contracts?: ChainRow[] };
  if (!chain?.contracts?.length || !(Number(chain.spot) > 0)) throw new Error(`No option chain for ${underlying}.`);
  const rows = selectStrikes<{ row: ChainRow; strike: number; optionType: "CE" | "PE" }>(chain.contracts.map((row) => ({ row, strike: row.strike, optionType: (row.contract === "PUT" ? "PE" : "CE") as "CE" | "PE" })), Number(chain.spot), config).map((item) => item.row);
  const contracts = await Promise.all(rows.map(async (row) => {
    const body = await fetch(`${origin}/api/market-data/option-history?symbol=${encodeURIComponent(row.symbol)}&timeframe=${config.timeframeMinutes}m&days=10`, { cache: "no-store" }).then((response) => response.json()).catch(() => ({ candles: [] })) as { candles?: [] };
    const contract: PdlBfContractInfo = { symbol: row.symbol, underlying, optionType: row.contract === "PUT" ? "PE" : "CE", strike: row.strike, expiry: row.expiry || String(chain.expiry ?? ""), lotSize: row.lotSize, tickSize: row.tickSize || 0.05, freezeQuantity: row.freezeQuantity };
    return { contract, candles: Array.isArray(body.candles) ? body.candles : [] };
  }));
  const result = backtestPdlBf({ contracts, config, capital: Number(process.env.PAPER_CAPITAL ?? 100_000) });
  return { underlying, contracts: contracts.length, ...result, assumptions: [...result.assumptions, "Recent-days replay of currently listed contracts only (survivorship bias); not a substitute for a 6-12 month evaluation."] };
}
