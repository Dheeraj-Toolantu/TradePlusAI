import { NextResponse } from "next/server";

/**
 * Optional pages, switched off in apps/web/.env.local to make the app lighter:
 *
 *   FEATURE_SENTIMENT=off     Sentiment page (/operations), its APIs and the sentiment recorder
 *   FEATURE_OI_ANALYSIS=off   OI analysis page (/oi), its API and the background OI sampler
 *   FEATURE_BACKTESTING=off   Backtesting page (/validation) and its API
 *
 * Each is ON unless set to off / false / 0 / no / disabled. A switched-off page is removed from the
 * navigation, its route shows a short notice without loading the page's code, its APIs answer 404,
 * and its background job does not start. Restart the app after a change (production: rebuild).
 */
export type Feature = "SENTIMENT" | "OI_ANALYSIS" | "BACKTESTING";

export const FEATURES: Record<Feature, { env: string; href: string; label: string }> = {
  SENTIMENT: { env: "FEATURE_SENTIMENT", href: "/operations", label: "Sentiment" },
  OI_ANALYSIS: { env: "FEATURE_OI_ANALYSIS", href: "/oi", label: "OI analysis" },
  BACKTESTING: { env: "FEATURE_BACKTESTING", href: "/validation", label: "Backtesting" },
};

const OFF = new Set(["off", "false", "0", "no", "disabled"]);

export function featureEnabled(feature: Feature, env: Record<string, string | undefined> = process.env): boolean {
  return !OFF.has(String(env[FEATURES[feature].env] ?? "").trim().toLowerCase());
}

/** The navigation hrefs of switched-off pages. */
export function disabledHrefs(env: Record<string, string | undefined> = process.env): string[] {
  return (Object.keys(FEATURES) as Feature[]).filter((feature) => !featureEnabled(feature, env)).map((feature) => FEATURES[feature].href);
}

/** An API of a switched-off page: 404 with the reason, before any work is done. */
export function featureOff(feature: Feature): NextResponse | null {
  if (featureEnabled(feature)) return null;
  const { label, env } = FEATURES[feature];
  return NextResponse.json({ error: `${label} is switched off (${env}=off in .env.local).`, disabled: true }, { status: 404 });
}
