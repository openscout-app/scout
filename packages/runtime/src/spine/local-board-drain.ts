import { requireSpineValue } from "./types.js";
import { workSwarmNodeOf, workSwarmRootOf, validateCollaborationRecord, type CollaborationEvent, type WorkItemRecord } from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase as Db, ControlPlaneSqliteTransactionalDatabase as Aux } from "../sqlite-adapter.js";
import type { VercelBoardWireTask as Task } from "../vercel-board/wire.js";
import type { SpineCommand, SpineConversationRecord, SpineMessageRecord } from "./types.js";
import type { SpineWriter } from "./writer.js";
import { decodeWorkRead, computeWorkIntentHash as digest, readWorkRow, readWorkEventRow, decodeWorkEvent } from "./work-codec.js";
import { classifyWorkGraph } from "./work-graph.js";
import { applyWorkMigrationPreflight, executeWorkCommit, recordWorkLegacyMapping, WORK_COMMIT_STAGING_PHASES, type WorkLegacyMapping } from "./work-commit.js";

export interface LocalBoardDrainOptions {
  sourceInstance: string;
  nodeId: string;
  /** Verified local bindings only. Never infer identity from display names. */
  identities: ReadonlyMap<string, string>;
  verifiedPromotions?: ReadonlyMap<string, { sourceInstance: string; workId: string; expectedRev: number }>;
}

type Channel = { channel: string; created_at: number };
type Post = Channel & {
  id: string; client_id: string | null; text: string; re: string | null; reply_to: string | null;
  labels_json: string; deleted: number; no_sync: number; edited_at: number | null;
  actor: string; principal: string; task_json: string | null;
};
type Batch = Channel & { batch_id: string; message_ids_json: string };
type History = Channel & { seq: number; type: string; payload_json: string; message_id: string | null; actor_id: string | null };

// Even expired grants require explicit settlement by the source transport.
export function checkLocalBoardDrainReady(auxDb: Db) {
  const activeClaims = auxDb.query<{ task_id: string }>(`
    SELECT task_id FROM local_board_claims UNION
    SELECT id FROM local_board_messages WHERE task_json IS NOT NULL AND
      (json_extract(task_json,'$.state') = 'claimed' OR json_extract(task_json,'$.claim') IS NOT NULL)
    ORDER BY 1`).all().map(row => row.task_id);
  return { ready: !activeClaims.length, activeClaims };
}

const states = {
  ready: "open", waiting: "waiting", blocked: "waiting", completed: "done", failed: "waiting", canceled: "cancelled",
} as const;
const kinds = new Map<string, CollaborationEvent["kind"]>([
  ["task.created", "created"], ["task.ready", "reopened"], ["task.claimed", "claimed"],
  ["task.renewed", "progressed"], ["task.completed", "done"], ["task.failed", "waiting"],
  ["task.released", "reopened"], ["task.expired", "reopened"], ["task.blocked", "waiting"],
  ["task.unblocked", "reopened"], ["task.canceled", "cancelled"],
]);

function waitingOn(task: Task, needs: string[]): WorkItemRecord["waitingOn"] {
  switch (task.state) {
    case "waiting": return { kind: "work_item", label: "Waiting on prerequisites", targetId: needs[0] };
    case "blocked": return { kind: "condition", label: task.blocked?.reason || task.reason || "Blocked" };
    case "failed": return { kind: "condition", label: task.reason || "Task failed" };
  }
}

export function planLocalBoardDrain(auxDb: Aux, opts: LocalBoardDrainOptions) {
  const { sourceInstance, nodeId } = opts;
  if (!sourceInstance.trim() || !nodeId.trim()) throw new Error("Missing local board source or target node");
  const { channels, posts, batches, history } = auxDb.transaction(() => {
    const gate = checkLocalBoardDrainReady(auxDb);
    if (!gate.ready) throw new Error(`Settle local board claims before drain: ${gate.activeClaims.join(", ")}`);
    return {
      channels: auxDb.query<Channel>("SELECT * FROM local_board_channels ORDER BY channel").all(),
      posts: auxDb.query<Post>("SELECT * FROM local_board_messages ORDER BY seq").all(),
      batches: auxDb.query<Batch>("SELECT * FROM local_board_batches ORDER BY batch_id").all(),
      history: auxDb.query<History>("SELECT * FROM local_board_events ORDER BY seq").all(),
    };
  })();
  const source = "local-board:" + sourceInstance;
  const allocate = (kind: string, key: string) => kind + "_" + digest([sourceInstance, kind, key]);
  const conversation = (key: string) => allocate("conversation", key);
  const message = (key: string) => allocate("message", key);
  const promotion = (key: string) => {
    const link = opts.verifiedPromotions?.get(key);
    return link?.sourceInstance === sourceInstance && link.workId.trim() ? link : undefined;
  };
  const work = (key: string) => promotion(key)?.workId ?? allocate("work", key);
  const identity = (key: string) => opts.identities.get(key)?.trim();
  const conversations: SpineConversationRecord[] = channels.map(({ channel, created_at }) => ({
    id: conversation(channel), kind: "channel", title: channel, visibility: "private", shareMode: "local",
    authorityNodeId: nodeId, createdAt: created_at, updatedAt: created_at, metadata: { localBoard: { sourceInstance, channel } },
  }));
  const knownChannels = new Set(channels.map(c => c.channel));
  const messages: SpineMessageRecord[] = [];
  const records: WorkItemRecord[] = [];
  const events: CollaborationEvent[] = [];
  const archive: Array<Omit<History, "payload_json"> & { payload: unknown }> = [];
  const tombstones: Array<{ oldId: string; messageId: string; workId?: string }> = [];
  const clients: Array<{ clientId: string; messageId: string; workId?: string }> = [];
  const quarantine: string[] = [];
  const mappings: WorkLegacyMapping[] = [];
  const revisions = new Map<string, number>();
  const byId = new Map(posts.map(p => [p.id, p]));
  const parent = new Map<string, string>();
  const rootOrder: string[] = [];
  function add(oldId: string, record: WorkItemRecord, rev = 0) {
    const errors = validateCollaborationRecord(record);
    if (errors.length) throw new Error(oldId + ": " + errors.join("; "));
    records.push(record);
    revisions.set(record.id, rev);
    mappings.push({ source, oldId, kind: "work", newId: record.id, digest: digest(record) });
  }

  for (const batch of batches) {
    const ids: string[] = JSON.parse(batch.message_ids_json);
    const id = allocate("batch", batch.batch_id);
    const taskWorkIds = ids.map(work);
    rootOrder.push(...taskWorkIds);
    for (const key of ids) {
      if (parent.has(key)) throw new Error("Duplicate batch membership: " + key);
      parent.set(key, id);
    }
    const first = ids.map(key => byId.get(key)).find(p => p && !p.deleted);
    if (!first) continue;
    const createdById = identity(first.principal);
    if (!createdById) { quarantine.push(id); continue; }
    add("batch:" + batch.batch_id, {
      id, kind: "work_item", title: batch.batch_id, conversationId: conversation(batch.channel),
      createdById, ownerId: createdById, nextMoveOwnerId: createdById, state: "open", acceptanceState: "none",
      createdAt: batch.created_at, updatedAt: batch.created_at,
      metadata: { localBoard: { sourceInstance, batchId: batch.batch_id }, workSwarm: { version: 1, leadActorId: createdById, deputizeLead: false, parentWorkId: null, taskWorkIds } },
    });
  }

  const tasks = new Map<string, string>();
  for (const p of posts) {
    const messageId = message(p.id);
    const workId = p.task_json ? work(p.id) : undefined;
    if (p.client_id) clients.push({ clientId: p.client_id, messageId, workId });
    if (p.deleted) {
      tombstones.push({ oldId: p.id, messageId, workId });
      continue;
    }
    if (!knownChannels.has(p.channel)) throw new Error("Missing local board channel: " + p.channel);
    const actorId = identity(p.actor);
    if (!actorId) { quarantine.push(p.id); continue; }
    const conversationId = conversation(p.channel);
    const labels = JSON.parse(p.labels_json);
    const localBoard = { sourceInstance, originalKey: p.id, labels, noSync: !!p.no_sync, clientId: p.client_id };
    const immediate = p.reply_to && byId.get(p.reply_to);
    const root = p.re && byId.get(p.re);
    if ((immediate && (immediate.channel !== p.channel || (immediate.re ?? immediate.id) !== p.re))
      || (root && (root.channel !== p.channel || root.re)) || p.reply_to === p.id) {
      throw new Error("Invalid local reply chain: " + p.id);
    }
    messages.push({
      id: messageId, conversationId, actorId, originNodeId: nodeId, class: "agent", body: p.text,
      visibility: "private", policy: "best_effort", createdAt: p.created_at,
      replyToMessageId: p.reply_to ? message(p.reply_to) : undefined,
      threadRootMessageId: p.re ? message(p.re) : undefined, metadata: { localBoard, workId },
    });
    if (!p.task_json || !workId) continue;
    const task: Task = JSON.parse(p.task_json);
    const createdById = identity(p.principal);
    const ownerId = identity(task.owner);
    if (!createdById || !ownerId) { quarantine.push(p.id); continue; }
    if (task.state === "claimed" || !Object.hasOwn(states, task.state)) throw new Error("Unsupported task: " + p.id);
    const needs = [...new Set(task.needs.map(work))].sort();
    const role = task.for ?? labels.for ?? null;
    // The canonical claim path cannot yet enforce local role restrictions.
    if (role || (task as Task & { claimBlocked?: boolean }).claimBlocked) {
      quarantine.push(p.id);
      continue;
    }
    const parentId = parent.get(p.id);
    tasks.set(p.id, workId);
    add(p.id, {
      id: workId, kind: "work_item", title: p.text, conversationId, parentId, createdById, ownerId,
      nextMoveOwnerId: ownerId, state: states[task.state], acceptanceState: "none", waitingOn: waitingOn(task, needs),
      createdAt: p.created_at, updatedAt: p.edited_at ?? p.created_at,
      metadata: {
        localBoard: { ...localBoard, messageId, state: task.state, epoch: task.epoch, for: role,
          claimBlocked: !!role, result: task.result, reason: task.reason, blocked: task.blocked },
        workSwarmNode: { key: p.id, rootWorkId: parentId ?? workId, needs, feedsBackTo: [] },
      },
    }, promotion(p.id)?.expectedRev);
  }

  for (const { payload_json, ...row } of history) {
    const recordId = row.message_id && tasks.get(row.message_id);
    const actorId = row.actor_id && identity(row.actor_id);
    const kind = kinds.get(row.type);
    const deleted = row.message_id && byId.get(row.message_id)?.deleted;
    const payload = deleted ? null : JSON.parse(payload_json, (key, value) =>
      /token|claim|grant/i.test(key) ? undefined : value);
    if (!recordId || !kind || !actorId) {
      archive.push({ ...row, payload });
      continue;
    }
    const oldId = String(row.seq);
    const event: CollaborationEvent = {
      id: allocate("event", oldId), recordId, recordKind: "work_item", actorId, at: row.created_at, kind,
      metadata: { localBoard: { sourceInstance, seq: row.seq, type: row.type, payload } },
    };
    events.push(event);
    mappings.push({ source, oldId, kind: "work_event", newId: event.id, digest: digest(event) });
  }
  const readiness = drainReadiness(records);
  return { source, nodeId, conversations, messages, records, events, archive, tombstones, clients, quarantine,
    mappings, revisions, readiness, rootOrder };
}

type Plan = ReturnType<typeof planLocalBoardDrain>;

function drainReadiness(records: WorkItemRecord[]) {
  const rootOrders = new Map<string, readonly string[]>();
  const nodes = records.map(record => {
    const root = workSwarmRootOf(record);
    if (root) rootOrders.set(record.id, root.taskWorkIds);
    const node = workSwarmNodeOf(record);
    return { id: record.id, state: record.state, rootWorkId: node?.rootWorkId,
      needs: node?.needs ?? [], feedsBackTo: node?.feedsBackTo ?? [] };
  });
  return classifyWorkGraph(nodes, { rootOrders }).nodes;
}

function verifyDrain(db: Db, plan: Plan) {
  const counts = new Map<string, number>();
  for (const m of plan.messages) {
    counts.set(m.conversationId, (counts.get(m.conversationId) ?? 0) + 1);
    const row = db.query<{ conversation_id: string; reply_to_message_id: string | null; data_json: string }>(
      "SELECT conversation_id, reply_to_message_id, data_json FROM message WHERE id = ?",
    ).get(m.id);
    if (row?.conversation_id !== m.conversationId || row.reply_to_message_id !== (m.replyToMessageId ?? null)
      || JSON.parse(row.data_json).threadRootMessageId !== m.threadRootMessageId) {
      throw new Error("Drain reply mismatch: " + m.id);
    }
  }
  for (const c of plan.conversations) {
    const row = db.query<{ message_count: number }>("SELECT message_count FROM conversation WHERE id = ?").get(c.id);
    if (row?.message_count !== (counts.get(c.id) ?? 0)) throw new Error("Drain count mismatch: " + c.id);
  }
  const storedRecords = plan.records.map(record => {
    const row = readWorkRow(db, record.id);
    if (!row || digest(decodeWorkRead(row).record) !== digest(record)) throw new Error("Drain work mismatch: " + record.id);
    return decodeWorkRead(row).record;
  });
  const actual = drainReadiness(storedRecords);
  for (const [id, expected] of plan.readiness) {
    if (digest(actual.get(id)) !== digest(expected)) throw new Error("Drain readiness mismatch: " + id);
  }
  for (const event of plan.events) {
    const stored = readWorkEventRow(db, event.id);
    if (!stored || digest(decodeWorkEvent(stored.data)) !== digest(event)) throw new Error("Drain event mismatch: " + event.id);
  }
  const mapped = db.query<{ n: number }>("SELECT count(*) n FROM work_legacy_map WHERE source = ?").get(plan.source);
  if (mapped?.n !== plan.mappings.length) throw new Error("Drain mapping count mismatch");
}

/**
 * Omit target for a read-only rehearsal. Supply only an offline, disposable
 * writer with the source frozen. Native commands and work share the
 * writer transaction, including verification and replay bookkeeping.
 * The outer cutover owns schema_version and publication.
 */
export function executeLocalBoardDrain(auxDb: Aux, opts: LocalBoardDrainOptions, target?: SpineWriter) {
  const plan = planLocalBoardDrain(auxDb, opts);
  if (!target) return plan;
  if (plan.quarantine.length) throw new Error("Resolve quarantined board entries: " + plan.quarantine.join(", "));
  if (target.head().nodeId !== plan.nodeId) throw new Error("Wrong drain target node");
  const requesterId = plan.source;
  const commands: SpineCommand[] = [
    ...plan.conversations.map(record => ({
      op: "conversation.put" as const, requesterId, idem: record.id, record, ts: record.createdAt,
    })),
    ...plan.messages.map(record => ({
      op: "message.post" as const, requesterId, idem: record.id, record, ts: record.createdAt,
    })),
  ];
  target.commitBatch(commands, { beforeCommitInTx() {
    writeDrain(target.db, plan, opts);
  } });
  return plan;
}

// work.commit and preflight each own BEGIN IMMEDIATE. Within the writer's
// transaction scope those boundaries to a savepoint on the same connection.
function writeDrain(connection: Db, plan: Plan, opts: LocalBoardDrainOptions) {
  const db: Db = {
    query: connection.query.bind(connection),
    exec(sql) {
      switch (sql) {
        case "BEGIN IMMEDIATE;": return connection.exec("SAVEPOINT drain_work");
        case "COMMIT;": return connection.exec("RELEASE drain_work");
        case "ROLLBACK;": return connection.exec("ROLLBACK TO drain_work; RELEASE drain_work");
        default: return connection.exec(sql);
      }
    },
  };
  if (!applyWorkMigrationPreflight(db).ready) throw new Error("Work migration preflight failed");
  const requesterId = plan.source;
  const records = new Map(plan.records.map(record => [record.id, record]));
  for (const mapping of plan.mappings) {
    if (mapping.kind !== "work") continue;
    const link = opts.verifiedPromotions?.get(mapping.oldId);
    if (link?.sourceInstance !== opts.sourceInstance || link.workId !== mapping.newId) continue;
    const current = readWorkRow(db, link.workId);
    if (!current) continue;
    const native = decodeWorkRead(current).record;
    const record = requireSpineValue(records.get(link.workId), "board work");
    // Board state and edges win; retain native creation provenance and
    // extensions, including annotations inside the two imported namespaces.
    const metadata = { ...native.metadata, ...record.metadata };
    for (const key of ["localBoard", "workSwarmNode"]) {
      const prior = native.metadata?.[key];
      const incoming = record.metadata?.[key];
      if (prior && typeof prior === "object" && incoming && typeof incoming === "object") {
        metadata[key] = { ...prior, ...incoming };
      }
    }
    Object.assign(record, {
      ...native, ...record, metadata, createdById: native.createdById, createdAt: native.createdAt,
      updatedAt: Math.max(native.updatedAt, record.updatedAt),
    });
    mapping.digest = digest(record);
  }
  // v3 work_legacy_map only admits work and work_event. Keep the remaining
  // replay keys and inert history together, scoped to this source snapshot.
  db.exec("CREATE TABLE IF NOT EXISTS local_board_drain (source TEXT PRIMARY KEY, manifest TEXT NOT NULL)");
  const { clients, tombstones, archive } = plan;
  const manifest = JSON.stringify({ clients, tombstones, archive, commandsDigest: digest([plan.conversations, plan.messages]), mappingsDigest: digest(plan.mappings) });
  const previous = db.query<{ manifest: string }>("SELECT manifest FROM local_board_drain WHERE source = ?").get(plan.source);
  if (previous && previous.manifest !== manifest) throw new Error("Local board snapshot changed");
  for (const tombstone of tombstones) {
    if (db.query("SELECT 1 FROM message WHERE id = ?").get(tombstone.messageId)
      || (tombstone.workId && readWorkRow(db, tombstone.workId))) {
      throw new Error("Stage contains deleted board content: " + tombstone.oldId);
    }
  }
  const changes = plan.records.map(record => ({ record, expectedRev: requireSpineValue(plan.revisions.get(record.id), "board work") }));
  // A single work commit groups events by work. Append contiguous runs
  // separately so interleaved source tasks retain their global log order.
  const revisions = new Map<string, number>();
  if (changes.length) {
    const result = executeWorkCommit(db, { requesterId, idem: "drain", intent: changes, changes, allowPhase: WORK_COMMIT_STAGING_PHASES });
    for (const row of result.works) revisions.set(row.id, row.rev);
  }
  const runs: CollaborationEvent[][] = [];
  for (const event of plan.events) {
    const last = runs.at(-1);
    if (last && last[0].recordId === event.recordId) last.push(event);
    else runs.push([event]);
  }
  for (const events of runs) {
    const { recordId, id } = events[0];
    executeWorkCommit(db, {
      requesterId, idem: id, intent: events, allowPhase: WORK_COMMIT_STAGING_PHASES,
      changes: [{ record: requireSpineValue(records.get(recordId), "board work"), expectedRev: requireSpineValue(revisions.get(recordId), "board work"), events }],
    });
  }
  for (const mapping of plan.mappings) recordWorkLegacyMapping(db, mapping);
  db.query("INSERT OR IGNORE INTO local_board_drain VALUES (?, ?)").run(plan.source, manifest);
  verifyDrain(db, plan);
}
