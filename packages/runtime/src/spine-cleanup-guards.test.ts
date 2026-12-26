import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSpineKernel } from "./spine/index.js";
import {
  spineHasActorReference,
  spineHasAgentReference,
  spineReferencedActorIds,
  spineReferencedAgentIds,
  spineReferencedAttachmentHashes,
} from "./spine-cleanup-guards.js";

describe("Seam 5: protective Spine cleanup guards", () => {
  test("uses bounded partial index idx_message_has_attachments and protects Spine-only attachment blobs", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam5-att-"));
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "n1" });

    try {
      const planRows = kernel.reader.readInternal((db) =>
        db
          .query<{ detail: string }, []>(
            `EXPLAIN QUERY PLAN
             SELECT json_extract(m.data_json, '$.attachments') AS attachments_json
               FROM message m
               JOIN conversation c ON c.id = m.conversation_id
              WHERE json_array_length(json_extract(m.data_json, '$.attachments')) > 0`,
          )
          .all(),
      );
      expect(planRows.map((r) => r.detail).join(" ")).toContain("idx_message_has_attachments");

      const shaKeep = "a".repeat(64);
      const shaOrphan = "b".repeat(64);
      const shaDeletedConv = "c".repeat(64);

      kernel.writer.db.exec(`
        INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, rev, created_at, updated_at, data_json)
        VALUES ('conv-live', 'channel', 'Live', 'workspace', 'local', 'n1', 1, 1000, 1000, '{}');
      `);
      kernel.writer.db
        .query(
          `INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, msg_class, body, body_ref_only, body_blob_sha256, body_bytes, visibility, policy, created_at, rev, data_json)
           VALUES (?1, ?2, ?3, 'act-1', 'n1', 'agent', 'hi', 0, NULL, 2, 'workspace', 'normal', 1000, 1, ?4)`,
        )
        .run(
          "conv-live",
          1,
          "msg-1",
          JSON.stringify({
            id: "msg-1",
            attachments: [{ id: "att-1", blob: { sha256: shaKeep, mediaType: "image/png" } }],
          }),
        );
      kernel.writer.db
        .query(
          `INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, msg_class, body, body_ref_only, body_blob_sha256, body_bytes, visibility, policy, created_at, rev, data_json)
           VALUES (?1, ?2, ?3, 'act-1', 'n1', 'agent', 'orphan conv', 0, NULL, 11, 'workspace', 'normal', 1000, 1, ?4)`,
        )
        .run(
          "conv-gone",
          1,
          "msg-2",
          JSON.stringify({
            id: "msg-2",
            attachments: [{ id: "att-2", blob: { sha256: shaDeletedConv, mediaType: "image/png" } }],
          }),
        );

      const kept = spineReferencedAttachmentHashes(kernel.reader, new Set([shaKeep, shaOrphan, shaDeletedConv]));
      expect(kept.has(shaKeep)).toBe(true);
      expect(kept.has(shaOrphan)).toBe(false);
      expect(kept.has(shaDeletedConv)).toBe(false);
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("protects Spine-only agent and actor references while honoring excludeEndpointRows", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam5-refs-"));
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "n1" });

    try {
      const db = kernel.writer.db;
      db.exec(`
        INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, rev, created_at, updated_at, data_json)
        VALUES ('c1', 'channel', 'C1', 'workspace', 'local', 'n1', 1, 1000, 1000, '{}');
        INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, msg_class, body, body_ref_only, body_blob_sha256, body_bytes, visibility, policy, created_at, rev, data_json)
        VALUES ('c1', 1, 'm1', 'actor-msg', 'n1', 'agent', 'hello', 0, NULL, 5, 'workspace', 'normal', 1000, 1, '{}');
        INSERT INTO endpoint (id, actor_id, node_id, transport, state, rev, updated_at, data_json)
        VALUES ('ep-1', 'agent-ep', 'n1', 'claude_stream_json', 'idle', 1, 1000, '{}');
        INSERT INTO flight (id, invocation_id, generation, requester_id, target_actor_id, state, rev, updated_at, data_json)
        VALUES ('flt-active', 'inv-1', 1, 'actor-req', 'agent-active', 'running', 1, 1000, '{}'),
               ('flt-done', 'inv-2', 1, 'actor-req-done', 'agent-done', 'completed', 1, 1000, '{}');
      `);

      // Active flight protects agent-active; completed flight does not keep agent-done as active agent.
      const agents = spineReferencedAgentIds(kernel.reader, ["agent-active", "agent-done", "agent-ep", "agent-unused"]);
      expect([...agents].sort()).toEqual(["agent-active", "agent-ep"]);
      expect(spineHasAgentReference(kernel.reader, "agent-active")).toBe(true);
      expect(spineHasAgentReference(kernel.reader, "agent-unused")).toBe(false);

      // Excluding ep-1 allows agent-ep to be pruned in the same sweep.
      const agentsExcludingEp = spineReferencedAgentIds(kernel.reader, ["agent-ep"], {
        excludeEndpointRows: new Set(["ep-1"]),
      });
      expect(agentsExcludingEp.size).toBe(0);

      // Actors referenced by messages, active/completed flights (requester or target), or surviving endpoints are kept.
      const actors = spineReferencedActorIds(kernel.reader, [
        "actor-msg",
        "actor-req",
        "actor-req-done",
        "agent-done",
        "agent-ep",
        "actor-unused",
      ]);
      expect([...actors].sort()).toEqual(["actor-msg", "actor-req", "actor-req-done", "agent-done", "agent-ep"]);
      expect(spineHasActorReference(kernel.reader, "actor-msg")).toBe(true);
      expect(spineHasActorReference(kernel.reader, "actor-unused")).toBe(false);
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
