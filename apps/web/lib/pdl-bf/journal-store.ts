import { collection, doc, getDoc, getDocs, limit, orderBy, query, setDoc } from "firebase/firestore";
import { db } from "../firebase";
import type { PdlBfConfig } from "../../../../services/strategy/src/pdl-bf/pdl-bf-engine";
import type { PdlBfJournalEntry } from "../../../../services/strategy/src/pdl-bf/pdl-bf-journal";

/**
 * Firestore persistence for PDL-BF (spec 11):
 *  - pdlBfJournal/{tradeId}   one row per trade (TRADE_EXECUTIONS): premiums, times, P&L, charges
 *  - pdlBfSignals/{setupId}   every breakdown / confirmation / invalidation (STRATEGY_SIGNALS)
 *  - settings/pdlBfConfig     the strategy configuration (STRATEGY_CONFIGURATION), with its change history
 * Timestamps are ISO-8601 UTC strings; writes never block or change a trading decision.
 */
export const JOURNAL = "pdlBfJournal";
export const SIGNALS = "pdlBfSignals";
const CONFIG_DOC = ["settings", "pdlBfConfig"] as const;

export type PdlBfSignalRecord = {
  setupId: string; tradingDate: string; underlying: string; symbol: string; optionType: string; strike: number; expiry: string;
  previousDayLow: number; levelKind?: "PDL" | "P4HL"; referenceLevel?: number; state: string; breakdownTime: string | null; breakdownPrice: number | null; lowestAfterBreakdown: number | null;
  confirmationTime: string | null; confirmation: { open: number; high: number; low: number; close: number; volume: number } | null;
  entryReferencePrice: number | null; stopLoss: number | null; target: number | null; invalidationReason: string | null; updatedAt: string;
};

const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

export async function saveJournalEntry(entry: PdlBfJournalEntry) {
  await setDoc(doc(db, JOURNAL, entry.tradeId), clean(entry));
}
export async function updateJournalEntry(tradeId: string, update: Partial<PdlBfJournalEntry>) {
  await setDoc(doc(db, JOURNAL, tradeId), clean(update), { merge: true });
}
export async function readJournalEntry(tradeId: string): Promise<PdlBfJournalEntry | null> {
  const snapshot = await getDoc(doc(db, JOURNAL, tradeId));
  return snapshot.exists() ? (snapshot.data() as PdlBfJournalEntry) : null;
}
export async function listJournal(max = 500): Promise<PdlBfJournalEntry[]> {
  const snapshot = await getDocs(query(collection(db, JOURNAL), orderBy("entryTime", "desc"), limit(max)));
  return snapshot.docs.map((item) => item.data() as PdlBfJournalEntry).sort((a, b) => Date.parse(b.entryTime) - Date.parse(a.entryTime));
}
export async function saveSignal(record: PdlBfSignalRecord) {
  await setDoc(doc(db, SIGNALS, record.setupId.replace(/[/]/g, "_")), clean(record), { merge: true });
}
export async function listSignals(max = 2000): Promise<PdlBfSignalRecord[]> {
  const snapshot = await getDocs(query(collection(db, SIGNALS), orderBy("updatedAt", "desc"), limit(max)));
  return snapshot.docs.map((item) => item.data() as PdlBfSignalRecord);
}
export async function loadConfig(): Promise<Partial<PdlBfConfig> | null> {
  const snapshot = await getDoc(doc(db, ...CONFIG_DOC));
  return snapshot.exists() ? ((snapshot.data() as { config?: Partial<PdlBfConfig> }).config ?? null) : null;
}
export async function saveConfig(config: PdlBfConfig, history: Array<{ at: string; config: PdlBfConfig }>) {
  await setDoc(doc(db, ...CONFIG_DOC), clean({ config, updatedAt: new Date().toISOString(), history: history.slice(0, 20) }));
}
