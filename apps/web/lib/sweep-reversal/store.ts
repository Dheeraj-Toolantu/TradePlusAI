import { collection, doc, getDoc, getDocs, limit, orderBy, query, setDoc } from "firebase/firestore";
import { db } from "../firebase";

/**
 * Firestore persistence for NIFTY Sweep Reversal (SWEEP_REV), audit requirements FR-15 / FR-33 / FR-43:
 *  - sweepRevJournal/{tradeId}       one row per trade: setup ids, reference tags, underlying plan, the strike
 *                                     selection (VIX regime, Greeks, scores, every scanned candidate), fills, exit
 *  - sweepRevDecisions/{id}          accepted / rejected / waiting decisions with reason codes and values
 *  - settings/sweepRevConfig         the versioned configuration with its change history
 * Writes never block or change a trading decision.
 */
export const JOURNAL = "sweepRevJournal";
export const DECISIONS = "sweepRevDecisions";
const CONFIG_DOC = ["settings", "sweepRevConfig"] as const;

const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

export type SweepStore = {
  loadConfig(): Promise<Record<string, unknown> | null>;
  saveConfig(config: unknown, history: unknown[]): Promise<void>;
  listJournal(max: number): Promise<Array<Record<string, unknown>>>;
  saveJournal(tradeId: string, entry: Record<string, unknown>, merge?: boolean): Promise<void>;
  saveDecision(id: string, decision: Record<string, unknown>): Promise<void>;
};

export const firestoreSweepStore: SweepStore = {
  loadConfig: async () => { const snapshot = await getDoc(doc(db, ...CONFIG_DOC)); return snapshot.exists() ? (snapshot.data().config as Record<string, unknown>) ?? null : null; },
  saveConfig: async (config, history) => { await setDoc(doc(db, ...CONFIG_DOC), clean({ config, history: history.slice(0, 20), updatedAt: new Date().toISOString() })); },
  listJournal: async (max) => {
    const snapshot = await getDocs(query(collection(db, JOURNAL), orderBy("entryTime", "desc"), limit(max)));
    return snapshot.docs.map((item) => item.data() as Record<string, unknown>);
  },
  saveJournal: async (tradeId, entry, merge = false) => { await setDoc(doc(db, JOURNAL, tradeId), clean(entry), { merge }); },
  saveDecision: async (id, decision) => { await setDoc(doc(db, DECISIONS, id.replace(/[/]/g, "_")), clean(decision)); },
};
