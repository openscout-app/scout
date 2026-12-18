import { Database } from "bun:sqlite";
import { join } from "node:path";

/** Read committed rows without opening a second writer or triggering migrations. */
export function readBrokerRows(home: string, store: "control-plane" | "spine", sql: string, ...args: string[]) {
  const db = new Database(join(home, store + ".sqlite"), { readonly: true });
  try { return db.query<Record<string, string>, string[]>(sql).all(...args); }
  finally { db.close(); }
}
