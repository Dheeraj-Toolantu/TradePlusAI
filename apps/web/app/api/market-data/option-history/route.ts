import { NextResponse } from "next/server";
import { createGrowwTransport } from "../../../../../../adapters/groww/src/groww-adapter";
import { loadGrowwInstrumentCatalog } from "../../../../../../adapters/groww/src/groww-instruments";
import { contractBySymbol } from "../../../../lib/underlying-catalog";
import { safeMarketDataError } from "../../../../lib/market-data-errors";
// IST wall-clock times: with UTC ones today's candles were missing until ~14:45 IST, so PDL-BF never
// saw a live confirmation candle and the scalper's premium charts lagged the session.
import { toGrowwIstDate } from "../../../../lib/groww-time";

// Intraday premium candles for one option contract (the scalper desk's CALL/PUT charts).
const INTERVALS: Record<string, number> = { "1m": 1, "3m": 3, "5m": 5, "15m": 15 };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const symbol = (params.get("symbol") ?? "").toUpperCase();
  const timeframe = params.get("timeframe") ?? "1m";
  if (!/^[A-Z0-9][A-Z0-9 _.&-]{4,48}$/.test(symbol) || !INTERVALS[timeframe]) return NextResponse.json({ error: "Unsupported contract or timeframe" }, { status: 400 });
  try {
    const catalog = await loadGrowwInstrumentCatalog();
    // NSE / BSE index options or MCX commodity options: exchange and segment from the catalog row.
    const instrument = contractBySymbol(catalog, symbol);
    const exchange = instrument?.exchange ?? (symbol.startsWith("SENSEX") || symbol.startsWith("BANKEX") ? "BSE" : "NSE");
    const segment = instrument?.segment ?? "FNO";
    // Today's session plus the previous two days, so the first minutes of a session still show context.
    // ?days=N (1-10) looks further back: PDL-BF needs the contract's whole previous session even after
    // a weekend or an exchange holiday.
    const days = Math.min(10, Math.max(1, Math.floor(Number(params.get("days")) || (timeframe === "1m" ? 1 : 3))));
    const end = Date.now();
    const start = end - days * 86_400_000;
    const response = await createGrowwTransport().request(`/v1/historical/candle/range?exchange=${exchange}&segment=${encodeURIComponent(segment)}&trading_symbol=${encodeURIComponent(instrument?.tradingSymbol ?? symbol)}&start_time=${encodeURIComponent(toGrowwIstDate(start))}&end_time=${encodeURIComponent(toGrowwIstDate(end))}&interval_in_minutes=${INTERVALS[timeframe]}`, { method: "GET" });
    const payload = ((response as { payload?: Record<string, unknown> })?.payload ?? response) as Record<string, unknown>;
    const rows = (payload?.candles ?? []) as unknown[];
    const candles = rows.flatMap((row) => {
      if (!Array.isArray(row) || row.length < 5) return [];
      const [time, open, high, low, close, volume] = row.map(Number);
      return [time, open, high, low, close].every(Number.isFinite) ? [{ time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 }] : [];
    });
    return NextResponse.json({ symbol, exchange, timeframe, candles, source: `Groww ${segment} historical candles` });
  } catch (error) {
    return NextResponse.json({ symbol, timeframe, candles: [], error: safeMarketDataError(error, "Option history unavailable") }, { status: 503 });
  }
}
