/** Option search matching for /api/groww-instruments (kept out of the route: Next.js routes may only export handlers). */
export type SearchableInstrument = {
  tradingSymbol?: string | null;
  growwSymbol?: string | null;
  underlyingSymbol?: string | null;
  instrumentType?: string | null;
  strikePrice?: number | null;
};

export const normalizeSearch = (value: string) => value.replace(/[^A-Z0-9]/g, "");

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
