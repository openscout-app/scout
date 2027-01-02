import { workMigrationPhase } from "../sqlite-store.js";
import { digest, type Inputs } from "./projection.js";

/** The records and events endpoints share one reconciliation. Dispatches
 * have their own append-only reader. Keep both marks inside the committing
 * transaction, including writes that don't publish a control event. */
export function installAuxiliaryHeads({ db }: Pick<Inputs, "db">) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coord_auxiliary_head (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      collaboration INTEGER NOT NULL, dispatches INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO coord_auxiliary_head VALUES (1, 0, 0);
    CREATE TRIGGER IF NOT EXISTS coord_collaboration_head AFTER INSERT ON coord_change
      WHEN NEW.topic IN ('collaboration_records', 'collaboration_events') BEGIN
      UPDATE coord_auxiliary_head SET collaboration = NEW.aux_seq WHERE singleton = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS coord_dispatch_head AFTER INSERT ON scout_dispatches BEGIN
      UPDATE coord_auxiliary_head SET dispatches = dispatches + 1 WHERE singleton = 1;
    END;
  `);
}

export type AuxiliaryHead = { collaboration: string; dispatches: string };

export const AUXILIARY_HEAD_SQL = "SELECT collaboration, dispatches FROM coord_auxiliary_head WHERE singleton = 1 LIMIT 1";

export function readAuxiliaryHead(input: Inputs, epoch: string): AuxiliaryHead {
  const counters = input.db.query<{ collaboration: number; dispatches: number }>(AUXILIARY_HEAD_SQL).get()!;
  // After cutover, a work commit in the primary store can change both
  // collaboration pages without touching an auxiliary table. Include the
  // complete primary head in that phase, accepting conservative refreshes.
  const work = input.reader.readInternal(workMigrationPhase) === "spine_authoritative" ? input.reader.head() : null;
  return {
    collaboration: digest([epoch, counters.collaboration, work]),
    dispatches: digest([epoch, counters.dispatches]),
  };
}
