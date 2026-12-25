import { existsSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import {
  nextWalCheckpointDelayMs,
  type SqliteWalCheckpointerCommand,
  type SqliteWalCheckpointerWorkerData,
  type SqliteWalCheckpointerWorkerMessage,
} from "./sqlite-wal-checkpointer.js";

if (!parentPort) throw new Error("WAL checkpointer requires a parent port");
const port = parentPort;
const { paths, maxIntervalMs } = workerData as SqliteWalCheckpointerWorkerData;

/**
 * Commits that land during a pass keep the WAL from resetting, so a busy
 * writer could grow it without end. Each repeat has only those few pages to
 * copy, which makes it short enough to finish between two commits.
 */
const MAX_PASSES = 5;

type Target = {
  path: string;
  db: ControlPlaneSqliteDatabase | null;
  timer: ReturnType<typeof setTimeout> | null;
  walPages: number;
  checkedAt: number;
};

/** Runs passes until the WAL is copied; returns the pages added since the last call. */
function checkpoint(target: Target): number {
  if (!target.db) {
    if (!existsSync(target.path)) return 0;
    target.db = openRuntimeSqliteDatabase(target.path);
  }
  const before = target.walPages;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const row = target.db.query<{ busy: number; log: number; checkpointed: number }>("PRAGMA wal_checkpoint(PASSIVE)").get();
    if (!row || row.busy) break;
    target.walPages = Math.max(0, row.log);
    if (row.checkpointed >= row.log) break;
  }
  // A shorter WAL means it restarted, so all of its pages are new.
  return target.walPages >= before ? target.walPages - before : target.walPages;
}

function schedule(target: Target, delayMs: number): void {
  target.timer = setTimeout(() => {
    const now = performance.now();
    let newPages = 0;
    try {
      newPages = checkpoint(target);
    } catch {
      // Locked or briefly unreadable: the next pass, or the inline backstop, covers it.
    }
    const elapsedMs = now - target.checkedAt;
    target.checkedAt = now;
    schedule(target, nextWalCheckpointDelayMs(newPages, elapsedMs, maxIntervalMs));
  }, delayMs);
}

const targets = paths.map((path): Target => ({ path, db: null, timer: null, walPages: 0, checkedAt: performance.now() }));
for (const target of targets) schedule(target, maxIntervalMs);

port.on("message", (message: SqliteWalCheckpointerCommand) => {
  if (message.type !== "stop") return;
  for (const target of targets) {
    if (target.timer) clearTimeout(target.timer);
    target.db?.close?.();
  }
  process.exit(0);
});

port.postMessage({ type: "ready" } satisfies SqliteWalCheckpointerWorkerMessage);
