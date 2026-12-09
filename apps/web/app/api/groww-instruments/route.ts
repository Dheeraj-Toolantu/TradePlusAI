import { NextResponse } from "next/server";
import { loadGrowwInstrumentCatalog } from "../../../../../adapters/groww/src/groww-instruments";

type SearchableInstrument = {
  tradingSymbol?: string | null;
  growwSymbol?: string | null;
  underlyingSymbol?: string | null;
  instrumentType?: string | null;
  strikePrice?: number | null;
};

const normalizeSearch = (value: string) => value.replace(/[^A-Z0-9]/g, "");

export function matchesOptionQuery(instrument: SearchableInstrument, query: string): boolean {
  const normalizedQuery = normalizeSearch(query.toUpperCase());
  if ([instrument.tradingSymbol, instrument.growwSymbol, instrument.underlyingSymbol]
    .some((value) => value && normalizeSearch(value.toUpperCase()).includes(normalizedQuery))) return true;

  const readableOption = /^([A-Z]+)\s*(\d+(?:\.\d+)?)\s*(CE|PE)$/.exec(query.trim().toUpperCase());
  return Boolean(readableOption
    && instrument.underlyingSymbol?.toUpperCase() === readableOption[1]
    && Number(instrument.strikePrice) === Number(readableOption[2])
    && instrument.instrumentType === readableOption[3]);
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const query = params.get("q")?.trim().toUpperCase() ?? "";
  const type = params.get("type")?.trim().toUpperCase();
  const expiry = params.get("expiry")?.trim();
  if (query.length < 2) return NextResponse.json({ instruments: [] });
  try {
    const catalog = await loadGrowwInstrumentCatalog();
    const matches = catalog.getAll().filter((instrument) => instrument.segment === "FNO" && (instrument.instrumentType === "CE" || instrument.instrumentType === "PE") && (!type || instrument.instrumentType === type) && (!expiry || instrument.expiryDate === expiry) && matchesOptionQuery(instrument, query)).sort((left, right) => Number(normalizeSearch(right.underlyingSymbol?.toUpperCase() ?? "") === normalizeSearch(query)) - Number(normalizeSearch(left.underlyingSymbol?.toUpperCase() ?? "") === normalizeSearch(query)) || String(left.expiryDate).localeCompare(String(right.expiryDate)) || Number(left.strikePrice ?? 0) - Number(right.strikePrice ?? 0));
    const instruments = matches.slice(0, 40).map((instrument) => ({ symbol: instrument.tradingSymbol, growwSymbol: instrument.growwSymbol, underlying: instrument.underlyingSymbol, type: instrument.instrumentType, expiry: instrument.expiryDate, strike: instrument.strikePrice, lotSize: instrument.lotSize, tickSize: instrument.tickSize, freezeQuantity: instrument.freezeQuantity, active: instrument.isReserved !== true && instrument.buyAllowed !== false, exchange: instrument.exchange }));
    return NextResponse.json({ instruments, source: "Groww instrument catalog" });
  } catch (error) { return NextResponse.json({ instruments: [], error: error instanceof Error ? error.message : "Groww instruments unavailable" }, { status: 503 }); }
}
