/**
 * Starts the paper Smart Scalper's server-side exit monitor and sentiment history recorder.
 */
import { ensureScalperMonitor } from "./lib/scalper-monitor";
import { ensureSentimentRecorder } from "./lib/sentiment-recorder";

export function register() {
  ensureScalperMonitor();
  ensureSentimentRecorder();
}
