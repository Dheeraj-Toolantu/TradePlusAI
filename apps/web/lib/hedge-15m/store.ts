import { collection, doc, getDoc, getDocs, limit, orderBy, query, setDoc } from "firebase/firestore";
import { db } from "../firebase";

/** Firestore persistence for the 15-Min Hedge: hedge15Journal/{hedgeId} (one row per hedge) and settings/hedge15Config. */
export const JOURNAL = "hedge15Journal";
const CONFIG_DOC = ["settings", "hedge15Config"] as const;
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

export type Hedge15Store = {
  loadConfig(): Promise<Record<string, unknown> | null>;
  saveConfig(config: unknown): Promise<void>;
  listJournal(max: number): Promise<Array<Record<string, unknown>>>;
  saveJournal(id: string, entry: unknown): Promise<void>;
};
export const firestoreHedge15Store: Hedge15Store = {
  loadConfig: async () => { const snapshot = await getDoc(doc(db, ...CONFIG_DOC)); return snapshot.exists() ? (snapshot.data().config as Record<string, unknown>) ?? null : null; },
  saveConfig: async (config) => { await setDoc(doc(db, ...CONFIG_DOC), clean({ config, updatedAt: new Date().toISOString() })); },
  listJournal: async (max) => (await getDocs(query(collection(db, JOURNAL), orderBy("entryTime", "desc"), limit(max)))).docs.map((item) => item.data() as Record<string, unknown>),
  saveJournal: async (id, entry) => { await setDoc(doc(db, JOURNAL, id), clean(entry)); },
};
