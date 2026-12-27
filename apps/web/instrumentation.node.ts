/**
 * Starts the paper Smart Scalper's server-side exit monitor, the sentiment history recorder and the
 * auto-trader, which resumes the saved on / off switches: without it nothing trades after a restart until a
 * page is opened (the 15-Min Hedge would miss 09:15).
 */
import { ensureScalperMonitor } from "./lib/scalper-monitor";
import { ensureSentimentRecorder } from "./lib/sentiment-recorder";
import { ensureVwapAutoTrader } from "./lib/vwap-auto-trader";
import { ensureHedgeLive } from "./lib/hedge-15m/live";

export function register() {
  ensureScalperMonitor();
  ensureSentimentRecorder();
  ensureVwapAutoTrader();
  ensureHedgeLive(); // 15-Min Hedge: Groww WebSocket at the opening bell
}
