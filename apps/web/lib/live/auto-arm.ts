import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { istClock } from "./config";

/**
 * Real-money AUTO execution arming. The trader arms ONE strategy with an exact number of lots,
 * with the trading PIN, for the current IST day. Every auto order uses exactly those lots (never
 * resized); a trade the limits cannot carry at that size is refused. The arming lives only in this
 * server process: it expires at the end of the IST day and on any restart (re-arm to resume), and
 * disarming needs no PIN.
 *
 * A restart must not disarm SILENTLY: arming also writes a small marker (strategy, lots, time) that
 * survives the restart. The marker never re-arms anything (that needs the PIN again); it only lets the
 * app say "armed today, lost on a restart, setups are going to paper: re-arm".
 */
export type AutoStrategy = "NIFTY_SNIPER" | "VWAP_EMA_SCALP" | "PDL_BF";
export const AUTO_STRATEGIES: readonly AutoStrategy[] = ["NIFTY_SNIPER", "VWAP_EMA_SCALP", "PDL_BF"];
export type LiveAutoArm = { strategy: AutoStrategy; lots: number; armedAt: string; date: string };

export type ArmMarkerStore = { read(): LiveAutoArm | null; write(arm: LiveAutoArm | null): void };

/** Default marker: a JSON file next to the app (local only, git-ignored). In-memory under tests. */
function fileMarkerStore(path = process.env.LIVE_ARM_MARKER_FILE ?? join(process.cwd(), ".tradepulse", "live-arm.json")): ArmMarkerStore {
  return {
    read() {
      try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as LiveAutoArm : null; } catch { return null; }
    },
    write(arm) {
      try {
        if (!arm) { rmSync(path, { force: true }); return; }
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(arm));
      } catch { /* the marker is advisory: never block arming on it */ }
    },
  };
}
function memoryMarkerStore(): ArmMarkerStore {
  let value: LiveAutoArm | null = null;
  return { read: () => value, write: (arm) => { value = arm; } };
}

type ArmState = { arm: LiveAutoArm | null; consumed: Map<string, string>; marker: ArmMarkerStore | null };
const holder = globalThis as typeof globalThis & { __tradepulseLiveAutoArm?: ArmState };
const state = (holder.__tradepulseLiveAutoArm ??= { arm: null, consumed: new Map(), marker: null });
const marker = () => (state.marker ??= process.env.VITEST ? memoryMarkerStore() : fileMarkerStore());

export function setLiveAutoArm(arm: LiveAutoArm | null) {
  state.arm = arm;
  marker().write(arm);
}

/** The arming in force now, or null (none, or armed on an earlier IST day). */
export function liveAutoArm(nowMs: number): LiveAutoArm | null {
  if (state.arm && state.arm.date !== istClock(nowMs).date) state.arm = null;
  return state.arm;
}

/**
 * An arming made TODAY that this process no longer holds (the server restarted since): auto orders
 * are going to paper until the trader re-arms. Null when armed, disarmed on purpose, or armed on an earlier day.
 */
export function lostLiveAutoArm(nowMs: number): LiveAutoArm | null {
  if (liveAutoArm(nowMs)) return null;
  const saved = marker().read();
  return saved && saved.date === istClock(nowMs).date && AUTO_STRATEGIES.includes(saved.strategy) ? saved : null;
}

/** A setup is sent to the broker at most once (retries and the per-minute auto-trader included). */
export function claimLiveSetup(setupId: string, nowMs: number): boolean {
  const today = istClock(nowMs).date;
  for (const [id, date] of state.consumed) if (date !== today) state.consumed.delete(id);
  if (state.consumed.has(setupId)) return false;
  state.consumed.set(setupId, today);
  return true;
}

/** Tests only: `marker` simulates what survived a restart. */
export function resetLiveAutoArm(options: { marker?: ArmMarkerStore } = {}) { state.arm = null; state.consumed.clear(); state.marker = options.marker ?? memoryMarkerStore(); }
/** Tests only: drop the in-process arming but keep the marker, as a server restart would. */
export function simulateRestartForTests() { state.arm = null; }
