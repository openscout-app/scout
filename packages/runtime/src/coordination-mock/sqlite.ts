import { Database } from "bun:sqlite";
import { exportCorpusFromSnapshot, type Capture } from "./corpus";

// The spine log indexes revisions, not historical payloads. Read the current
// projections and durable events in one consistent read transaction.
export function extractCorpusFromSqlite(
  sqlitePath: string,
  opts: { sinceMs?: number; untilMs?: number } = {},
) {
  const db = new Database(sqlitePath, { readonly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const tables = new Set(
      db
        .query("SELECT name FROM sqlite_master WHERE type='table'")
        .values()
        .map((r) => r[0]),
    );
    const captures: Capture[] = [];
    const invocationNodes = new Map<unknown, unknown>();
    function collect(kind: Capture["kind"], table: string, columns: string) {
      if (!tables.has(table)) return;
      for (const record of db
        .query(
          `SELECT ${columns} FROM ${table} ORDER BY createdAt,id${kind === "request" ? ",requester_id,operation" : ""}`,
        )
        .iterate() as Iterable<Record<string, unknown>>) {
        const at = Number(record.createdAt);
        if (kind === "invocation") invocationNodes.set(record.id, record.node);
        if (kind === "flight") record.node = invocationNodes.get(record.invocationId);

        if (kind === "flight" && typeof record.startedAt === "number" && record.startedAt < at) {
          captures.push({ kind, record: { ...record, state: "running", createdAt: record.startedAt } });
        }
        if (kind === "work" && tables.has("work_edge")) {
          for (const edge of ["needs", "feedsBackTo"])
            record[edge] = db
              .query("SELECT target_id FROM work_edge WHERE source_id=? AND kind=? ORDER BY target_id")
              .values(String(record.id), edge)
              .flat();
        }
        if (
          kind === "decision" &&
          record.state !== "open" &&
          record.state !== "pending" &&
          Number(record.updatedAt) > at
        ) {
          captures.push({ kind, record: { ...record, state: "open" } });
          if (Number(record.updatedAt) > (opts.untilMs ?? Infinity)) continue;
          record.createdAt = record.updatedAt;
        }
        captures.push({ kind, record });
        if (kind === "invocation" && record.spanId)
          captures.push({ kind: "span", record: { ...record, id: record.spanId, invocationId: record.id } });
      }
    }
    collect(
      "request",
      "request_receipt",
      "request_id id, request_id requestId, requester_id actorId, record_id recordId, created_at createdAt",
    );
    collect("chat", "conversation", "id, authority_node_id node, created_at createdAt");
    collect(
      "message",
      "message",
      "id, actor_id actorId, origin_node_id node, conversation_id conversationId, reply_to_message_id replyToMessageId, created_at createdAt",
    );
    collect(
      "invocation",
      "invocation",
      `id, requester_node_id fromNode, target_node_id toNode, target_node_id node, target_actor_id actorId, parent_id parentId, conversation_id conversationId, message_id messageId, created_at createdAt,
 json_extract(data_json,'$.requestId') requestId,json_extract(data_json,'$.traceparent') traceparent,
 json_extract(data_json,'$.trace.traceId') traceId,json_extract(data_json,'$.trace.spanId') spanId,json_extract(data_json,'$.trace.parentSpanId') parentSpanId`,
    );
    collect(
      "flight",
      "flight",
      "id, invocation_id invocationId, target_actor_id actorId, state, started_at startedAt, coalesce(completed_at,updated_at) createdAt",
    );
    collect(
      "hop",
      "delivery",
      "id, message_id messageId, invocation_id invocationId, target_id actorId,target_node_id toNode,target_node_id node,status state,updated_at createdAt",
    );
    collect(
      "decision",
      "decision",
      "id, kind policyKey,decided_without_operator withoutOperator,status state,actor_id actorId,flight_id flightId,conversation_id conversationId,created_at createdAt,updated_at updatedAt",
    );
    collect(
      "work",
      "work",
      "id,authority_node_id node,status state,conversation_id conversationId,updated_at createdAt,json_extract(data_json,'$.parentId') parentId,json_extract(data_json,'$.workloadId') workloadId",
    );
    collect(
      "event",
      "work_event",
      "id,work_id workId,created_at createdAt,json_extract(data_json,'$.actorId') actorId,json_extract(data_json,'$.kind') eventKind",
    );
    const corpus = exportCorpusFromSnapshot(
      captures.filter(
        ({ record }) => (record as { createdAt: number }).createdAt <= (opts.untilMs ?? Infinity),
      ),
    );
    if (opts.sinceMs !== undefined) {
      corpus.initial = corpus.events.filter((r) => r.createdAt < opts.sinceMs!);
      corpus.events = corpus.events.filter((r) => r.createdAt >= opts.sinceMs!);
      corpus.startMs = opts.sinceMs;
    }
    return corpus;
  } finally {
    db.close();
  }
}
