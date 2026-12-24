import type { VercelBoardTaskState } from "@openscout/protocol";
import { redactSecrets } from "../continuation/redact.js";
import type { SpineWriter } from "../spine/writer.js";
import { SpinePeerMirror } from "../spine/peer-mirror.js";
import type { SpineChangeEntry } from "../spine/types.js";
import type { ControlPlaneSqliteTransactionalDatabase as Database } from "../sqlite-adapter.js";
import { VercelBoardMirror, type VercelBoardTaskEventRow } from "./mirror.js";
import { vercelBoardScopedId, vercelBoardWorkState } from "./projection.js";
import type { VercelBoardWireMessage } from "./wire.js";

const SCOPE = "coordination/v1";
export type VercelProjectionBinding = Readonly<{ connectionId: string; generation: string }>;
type Adapter = Pick<VercelProjectionPeer, "readAdapterCursor" | "applyAdapterPage" | "forgetPeer" | "withdrawAdapterPage">;
type Mutation = Pick<SpineChangeEntry, "id" | "op" | "record"> & { coll: "message" | "work" | "work_event" };

// Spine's ordinary del is irreversible. A withdrawal instead removes only live
// rows and their handoff dedup markers, atomically with the same page CAS.
// The mirror DELETE trigger publishes invalidations for existing readers.
export class VercelProjectionPeer extends SpinePeerMirror {
  constructor(private readonly projectionWriter: SpineWriter) { super(projectionWriter); }

  withdrawAdapterPage(origin: string, from: string | null, to: string, entries: Mutation[]) {
    if (!/^vercel:[A-Za-z0-9_-]+$/.test(origin)) throw new Error("Invalid Vercel origin");
    return this.projectionWriter.writeUnlogged(db => {
      if (this.readAdapterCursor(origin, SCOPE) !== from) return false;
      for (const { coll, id } of entries) {
        if (coll === "work_event") {
          db.query(`DELETE FROM adapter_handoff WHERE origin_node_id=?1 AND cursor=(
            SELECT json_extract(data_json,'$.cursor') FROM peer_mirror
            WHERE origin_node_id=?1 AND coll='work_event' AND id=?2 AND deleted=0)`).run(origin, id);
        }
        db.query("DELETE FROM peer_mirror WHERE origin_node_id=?1 AND coll=?2 AND id=?3 AND deleted=0")
          .run(origin, coll, id);
      }
      db.query(`INSERT INTO adapter_cursor(origin_node_id,scope,cursor,updated_at) VALUES (?1,?2,?3,?4)
        ON CONFLICT(origin_node_id,scope) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at`)
        .run(origin, SCOPE, to, Date.now());
      return true;
    });
  }
}

export const VERCEL_PROJECTION_SQL = `
CREATE TABLE IF NOT EXISTS vercel_board_projection_queue (
  page_no INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  scope TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vercel_projection_pending
  ON vercel_board_projection_queue(connection_id, generation, scope, page_no);
CREATE TABLE IF NOT EXISTS vercel_board_projection_generations (
  generation TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','retiring','retired'))
);
CREATE UNIQUE INDEX IF NOT EXISTS vercel_projection_active
  ON vercel_board_projection_generations(connection_id) WHERE state != 'retired';
`;

function active(db: Database, binding: VercelProjectionBinding) {
  const { connectionId, generation } = binding;
  if (!db.query(`SELECT 1 FROM vercel_board_projection_generations
    WHERE connection_id=?1 AND generation=?2 AND state='active'`).get(connectionId, generation)) {
    throw new Error("Unseeded or retired Vercel projection generation");
  }
}

function safeText(text: string) {
  // Also cover quoted JSON fields in message bodies, not just shell assignments.
  if (/(?:token|claim|secret|password|credentials?|authorization|api[_-]?key)["']?\s*[:=]/i.test(text)) return "[redacted]";
  return redactSecrets(text);
}

type Source = {
  message_id: string; channel: string; root_id: string | null; reply_to: string | null;
  created_at: number | null; updated_at: number; text: string; task_state: VercelBoardTaskState | null;
  deleted: number; no_sync: number;
};

// Never serialize a wire object, task_json, labels, event detail, or custody row.
function source(db: Database, connection: string, id: string) {
  return db.query<Source>(`SELECT message_id,channel,root_id,reply_to,created_at,updated_at,text,task_state,deleted,no_sync
    FROM vercel_board_messages WHERE connection_id=?1 AND message_id=?2`).get(connection, id);
}

type Delta = { messageId: string; previous?: Pick<Source, "no_sync" | "task_state" | "root_id"> | null }
  | { taskId: string; cursor: string };

/** Call inside the mirror writer transaction. Re-read only committed-to-this-transaction fields. */
export function enqueueVercelProjectionDelta(db: Database, binding: VercelProjectionBinding, delta: Delta) {
  active(db, binding);
  const { connectionId, generation } = binding;
  const key = (coll: Mutation["coll"], id: string) => vercelBoardScopedId("vb", `vercel:${generation}`, coll, id);
  const taskId = "messageId" in delta ? delta.messageId : delta.taskId;
  const row = source(db, connectionId, taskId);
  if (!row) return; // An event arriving before its root is picked up with the root.
  const previous = "messageId" in delta ? delta.previous : null;
  if (row.no_sync && previous?.no_sync !== 0) return;
  const entries: Mutation[] = [];
  const messageId = key("message", taskId);
  const workId = key("work", taskId);
  const task = row.root_id === null && row.task_state !== null;
  const wasTask = previous?.root_id === null && previous.task_state !== null;
  const removed = row.deleted || row.no_sync;
  const event = (cursor: string, kind: string, at: number, derived: number) => {
    const id = key("work_event", cursor);
    if (removed || !task) entries.push({ coll: "work_event", id, op: "del" });
    else entries.push({ coll: "work_event", id, op: "put",
      record: { id, workId, cursor, kind, createdAt: at, derived: Boolean(derived) } });
  };
  if ("messageId" in delta) {
    if (removed) {
      entries.push({ coll: "message", id: messageId, op: "del" });
    } else {
      const body = safeText(row.text);
      const common = { channel: row.channel, createdAt: row.created_at ?? row.updated_at, updatedAt: row.updated_at };
      entries.push({ coll: "message", id: messageId, op: "put", record: {
        ...common, id: messageId, body, ...(task ? { workId } : {}),
        ...(row.root_id ? { rootMessageId: key("message", row.root_id) } : {}),
        ...(row.reply_to ? { replyTo: key("message", row.reply_to) } : {}),
      } });
      if (task) entries.push({ coll: "work", id: workId, op: "put", record: {
        ...common, id: workId, rootMessageId: messageId, title: body.split("\n", 1)[0]!.slice(0, 200),
        status: vercelBoardWorkState(row.task_state!), sourceState: row.task_state,
      } });
    }
    if ((removed || !task) && (task || wasTask)) entries.push({ coll: "work", id: workId, op: "del" });
  }
  // Seed/backfill handoffs once, or retract them when their root is withdrawn.
  const single = "cursor" in delta;
  const backfill = task && (!wasTask || previous?.no_sync);
  const retract = wasTask && (removed || !task);
  if (single ? task && !removed : backfill || retract) {
    const events = db.query<{ cursor: string; kind: string; at: number; derived: number }>(
      `SELECT cursor,kind,at,derived FROM vercel_board_task_events WHERE connection_id=?1 AND task_id=?2
       ${single ? "AND cursor=?3" : ""} ORDER BY rowid`
    ).all(connectionId, taskId, ...(single ? [delta.cursor] : []));
    for (const e of events) event(e.cursor, e.kind, e.at, e.derived);
  }
  if (entries.length) db.query(`INSERT INTO vercel_board_projection_queue
    (connection_id,generation,scope,payload_json,created_at) VALUES (?1,?2,?3,?4,?5)`)
    .run(connectionId, generation, SCOPE, JSON.stringify(row.no_sync && !row.deleted ? { withdraw: entries } : entries), Date.now());
}

/** The active generation row and the whole snapshot become visible together. */
export function seedVercelProjectionSnapshot(db: Database, binding: VercelProjectionBinding) {
  const { connectionId, generation } = binding;
  if (!connectionId || !/^[A-Za-z0-9_-]+$/.test(generation)) throw new Error("Invalid Vercel projection binding");
  db.exec(VERCEL_PROJECTION_SQL);
  return db.transaction(() => {
    const inserted = db.query(`INSERT INTO vercel_board_projection_generations VALUES (?1,?2,'active')
      ON CONFLICT(generation) DO NOTHING RETURNING generation`).get(generation, connectionId);
    active(db, binding);
    if (!inserted) return false;
    for (const row of db.query<{ message_id: string }>(`SELECT message_id FROM vercel_board_messages
      WHERE connection_id=?1 AND no_sync=0 ORDER BY rowid`).all(connectionId)) {
      enqueueVercelProjectionDelta(db, binding, { messageId: row.message_id });
    }
    return true;
  })();
}

/**
 * Supply this mirror to both follower and service. Nested transactions are
 * savepoints under store.commit; standalone rereads get their own transaction.
 */
export class ProjectingVercelBoardMirror extends VercelBoardMirror {
  private readonly binding: VercelProjectionBinding;

  constructor(private readonly aux: Database, binding: VercelProjectionBinding) {
    super(aux);
    this.binding = { ...binding };
    seedVercelProjectionSnapshot(aux, this.binding);
  }

  private change(connectionId: string, messageId: string, write: () => boolean) {
    if (connectionId !== this.binding.connectionId) throw new Error("Vercel projection connection mismatch");
    return this.aux.transaction(() => {
      active(this.aux, this.binding);
      const previous = source(this.aux, connectionId, messageId);
      if (!write()) return false;
      enqueueVercelProjectionDelta(this.aux, this.binding, { messageId, previous });
      return true;
    })();
  }

  override upsert(connectionId: string, message: VercelBoardWireMessage, origin: string) {
    return this.change(connectionId, message.id, () => super.upsert(connectionId, message, origin));
  }

  override tombstone(connectionId: string, messageId: string, channel: string) {
    return this.change(connectionId, messageId, () => super.tombstone(connectionId, messageId, channel));
  }

  override recordEvents(rows: VercelBoardTaskEventRow[]) {
    return this.aux.transaction(() => {
      active(this.aux, this.binding);
      if (rows.some(row => row.connectionId !== this.binding.connectionId)) throw new Error("Vercel projection connection mismatch");
      const added = super.recordEvents(rows);
      for (const { cursor, taskId } of added) enqueueVercelProjectionDelta(this.aux, this.binding, { cursor, taskId });
      return added;
    })();
  }
}

type Page = { page_no: number; payload_json: string; created_at: number };

function bookmark(adapter: Adapter, origin: string) {
  const cursor = adapter.readAdapterCursor(origin, SCOPE);
  if (cursor !== null && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
    throw new Error("Invalid Vercel projection bookmark");
  }
  return cursor;
}

// A savepoint here would let Spine observe uncommitted producer rows, or
// forget an origin whose retirement could still roll back. Reject nesting.
function standalone<T>(db: Database, fn: () => T, readOnly = false): T {
  db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Read committed pages only. Spine CAS serializes concurrent drainers;
 * a crash before the short aux acknowledgement leaves a covered page. */
export function drainVercelProjectionQueue(db: Database, binding: VercelProjectionBinding, adapter: Adapter, limit = 128) {
  const { connectionId, generation } = binding;
  const origin = `vercel:${generation}`;
  const step = () => {
    const page = standalone(db, () => {
      active(db, binding);
      return db.query<Page>(`SELECT page_no,payload_json,created_at FROM vercel_board_projection_queue
        WHERE connection_id=?1 AND generation=?2 AND scope=?3 ORDER BY page_no LIMIT 1`).get(connectionId, generation, SCOPE);
    }, true);
    if (!page) return false;
    const seq = page.page_no;
    const from = bookmark(adapter, origin);
    if (Number(from) < seq) {
      const payload: Mutation[] | { withdraw: Mutation[] } = JSON.parse(page.payload_json);
      active(db, binding);
      if (Array.isArray(payload)) {
        const entries = payload.map(m => ({ ...m, ts: page.created_at, seq, rev: seq }));
        adapter.applyAdapterPage({ origin, scope: SCOPE, from, to: String(seq), entries });
      } else {
        adapter.withdrawAdapterPage(origin, from, String(seq), payload.withdraw);
      }
      // A concurrent retirement can clear a null starting cursor before the CAS.
      // Never leave a late first page enrolled under a retired origin.
      if (!db.query("SELECT 1 FROM vercel_board_projection_generations WHERE generation=?1 AND state='active'").get(generation)) {
        adapter.forgetPeer(origin);
        return false;
      }
      if (Number(bookmark(adapter, origin)) < seq) return false;
    }
    return standalone(db, () => {
      active(db, binding);
      return Boolean(db.query(`DELETE FROM vercel_board_projection_queue
        WHERE connection_id=?1 AND generation=?2 AND scope=?3 AND page_no=?4 RETURNING page_no`)
        .get(connectionId, generation, SCOPE, seq));
    });
  };
  let acknowledged = 0;
  while (acknowledged < limit && step()) acknowledged++;
  return acknowledged;
}

/** Retryable across the two databases: retiring fences all writes until forgetPeer succeeds. */
export function retireVercelProjectionGeneration(db: Database, binding: VercelProjectionBinding, adapter: Pick<SpinePeerMirror, "readAdapterCursor" | "applyAdapterPage" | "forgetPeer">) {
  const { connectionId, generation } = binding;
  db.exec(VERCEL_PROJECTION_SQL);
  const pending = standalone(db, () => {
    const row = db.query(`INSERT INTO vercel_board_projection_generations (connection_id,generation,state)
      VALUES (?1,?2,'retiring') ON CONFLICT(generation) DO UPDATE SET state='retiring'
      WHERE connection_id=?1 AND state!='retired' RETURNING generation`).get(connectionId, generation);
    if (!row) return false;
    db.query("DELETE FROM vercel_board_projection_queue WHERE connection_id=?1 AND generation=?2").run(connectionId, generation);
    return true;
  });
  if (!pending) return;
  adapter.forgetPeer(`vercel:${generation}`);
  db.query(`UPDATE vercel_board_projection_generations SET state='retired'
    WHERE connection_id=?1 AND generation=?2`).run(connectionId, generation);
}
