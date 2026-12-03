// Node-only boot work (see instrumentation.ts). Kept in its own module so the edge build never
// bundles it: it reaches Python (node:child_process) through the sentiment recorder.
import { ensureScalperMonitor } from "./lib/scalper-monitor";
import { ensureOiSampler, ensureSentimentRecorder } from "./lib/sentiment-recorder";
import { ensureVwapAutoTrader } from "./lib/vwap-auto-trader";
import { featureEnabled } from "./lib/features";

export function startServerJobs() {
  ensureScalperMonitor();
  // Sentiment snapshots only with SENTIMENT_RECORDER=on; OI sampling always (unless OI_SAMPLER=off).
  // Neither runs when its page is switched off in .env.local (FEATURE_SENTIMENT / FEATURE_OI_ANALYSIS=off);
  // OI_SAMPLER=on keeps the OI sampler for NIFTY Sniper's OI evidence with the OI page off.
  if (featureEnabled("SENTIMENT")) ensureSentimentRecorder();
  if (featureEnabled("OI_ANALYSIS") || process.env.OI_SAMPLER === "on") ensureOiSampler();
  // Server-side auto-execution of the VWAP-EMA scalper (resumes the saved on/off switch).
  ensureVwapAutoTrader();
}
