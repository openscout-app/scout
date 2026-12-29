// Seam 5 Protective Spine Cleanup Guards:
// Read-only bounded reference checks against Spine (`spine.sqlite`) used ALONGSIDE
// the legacy aux store (`control-plane.sqlite`) before any double-write removal.
// Prevents attachment GC and actor/agent retention sweeps from falsely orphaning
// records that exist authoritatively in Spine.

import type { SpineReaderPool } from "./spine/reader.js";
import { OPEN_WORK_REFERENCE } from "./sqlite-store.js";

const TERMINAL_STATES_SQL = "('completed','failed','cancelled')";
const CHUNK_SIZE = 400;

function collectChunked(
  candidateIds: ReadonlyArray<string>,
  runChunk: (chunk: readonly string[]) => ReadonlyArray<string>,
  out: Set<string>,
): string[] {
  let remaining = candidateIds.filter((id) => !out.has(id));
  if (remaining.length === 0) return [];
  for (let offset = 0; offset < remaining.length; offset += CHUNK_SIZE) {
    const chunk = remaining.slice(offset, offset + CHUNK_SIZE);
    for (const hit of runChunk(chunk)) out.add(hit);
  }
  return remaining.filter((id) => !out.has(id));
}

/**
 * Bounded Spine attachment-hash lookup used by AttachmentBlobStore GC.
 * Uses the partial index `idx_message_has_attachments` so only messages carrying
 * attachments are inspected (plus indexed `body_blob_sha256` checks).
 */
export function spineReferencedAttachmentHashes(
  reader: SpineReaderPool,
  candidates: ReadonlySet<string>,
): Set<string> {
  const found = new Set<string>();
  if (candidates.size === 0) return found;

  reader.readInternal((db) => {
    // 1. Messages with attachments array (uses partial index idx_message_has_attachments).
    const rows = db.query<{ attachments_json: string }>(
      `SELECT json_extract(m.data_json, '$.attachments') AS attachments_json
         FROM message m
         JOIN conversation c ON c.id = m.conversation_id
        WHERE json_array_length(json_extract(m.data_json, '$.attachments')) > 0`,
    ).all();

    for (const row of rows) {
      if (!row.attachments_json) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.attachments_json);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const blob = (item as { blob?: { sha256?: unknown } }).blob;
        if (blob && typeof blob.sha256 === "string" && candidates.has(blob.sha256)) {
          found.add(blob.sha256);
        }
      }
    }

    // 2. Also preserve any body_blob_sha256 references on surviving conversations.
    const remaining = [...candidates].filter((h) => !found.has(h));
    if (remaining.length > 0) {
      const bodyStmt = db.query<{ hash: string }>(
        `SELECT DISTINCT m.body_blob_sha256 AS hash
           FROM message m
           JOIN conversation c ON c.id = m.conversation_id
          WHERE m.body_ref_only = 1
            AND m.body_blob_sha256 IN (SELECT value FROM json_each(?1))`,
      );
      for (let offset = 0; offset < remaining.length; offset += CHUNK_SIZE) {
        const chunk = remaining.slice(offset, offset + CHUNK_SIZE);
        for (const row of bodyStmt.all(JSON.stringify(chunk))) {
          if (row.hash) found.add(row.hash);
        }
      }
    }
  });

  return found;
}

/**
 * Authoritative Spine references keeping an agent record alive during retention sweeps.
 * Mirrors `SQLiteControlPlaneStore.referencedAgentIds` against Spine tables.
 */
export function spineReferencedAgentIds(
  reader: SpineReaderPool,
  candidateIds: ReadonlyArray<string>,
  options: { readonly excludeEndpointRows?: ReadonlySet<string> } = {},
): Set<string> {
  const referenced = new Set<string>();
  if (candidateIds.length === 0) return referenced;

  reader.readInternal((db) => {
    const checks: string[] = [
      `SELECT c.value AS id FROM json_each(?1) c
        WHERE EXISTS (
          SELECT 1 FROM flight f
           WHERE f.target_actor_id = c.value
             AND f.state NOT IN ${TERMINAL_STATES_SQL}
        )`,
      `SELECT c.value AS id FROM json_each(?1) c
        WHERE EXISTS (
          SELECT 1 FROM invocation i
           WHERE i.target_actor_id = c.value
             AND COALESCE(json_extract(i.data_json, '$.state'), '') NOT IN ${TERMINAL_STATES_SQL}
             AND NOT EXISTS (
               SELECT 1 FROM flight f
                WHERE f.invocation_id = i.id
                  AND f.state IN ${TERMINAL_STATES_SQL}
             )
        )`,
    ];

    if (!options.excludeEndpointRows || options.excludeEndpointRows.size === 0) {
      checks.unshift(
        "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM endpoint e WHERE e.actor_id = c.value)",
      );
    }

    let remaining: string[] = [...candidateIds];
    for (const sql of checks) {
      if (remaining.length === 0) break;
      const stmt = db.query<{ id: string }>(sql);
      remaining = collectChunked(
        remaining,
        (chunk) => stmt.all(JSON.stringify(chunk)).map((r) => r.id),
        referenced,
      );
    }

    if (options.excludeEndpointRows && options.excludeEndpointRows.size > 0 && remaining.length > 0) {
      const epStmt = db.query<{ actor_id: string; id: string }>(
        `SELECT e.actor_id AS actor_id, e.id AS id
           FROM json_each(?1) c
           JOIN endpoint e ON e.actor_id = c.value`,
      );
      for (let offset = 0; offset < remaining.length; offset += CHUNK_SIZE) {
        const chunk = remaining.slice(offset, offset + CHUNK_SIZE);
        for (const row of epStmt.all(JSON.stringify(chunk))) {
          if (!options.excludeEndpointRows.has(row.id)) {
            referenced.add(row.actor_id);
          }
        }
      }
    }
  });

  return referenced;
}

/**
 * Authoritative Spine references keeping an actor record alive during retention sweeps.
 * Mirrors `SQLiteControlPlaneStore.referencedActorIds` against Spine tables.
 */
export function spineReferencedActorIds(
  reader: SpineReaderPool,
  candidateIds: ReadonlyArray<string>,
  options: {
    readonly excludeAgentRows?: ReadonlySet<string>;
    readonly excludeEndpointRows?: ReadonlySet<string>;
  } = {},
): Set<string> {
  const referenced = new Set<string>();
  if (candidateIds.length === 0) return referenced;

  reader.readInternal((db) => {
    const checks: string[] = [
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM message m WHERE m.actor_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM invocation i WHERE i.target_actor_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM invocation i WHERE i.requester_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM flight f WHERE f.target_actor_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM flight f WHERE f.requester_id = c.value)",
    ];

    if (!options.excludeEndpointRows || options.excludeEndpointRows.size === 0) {
      checks.push(
        "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM endpoint e WHERE e.actor_id = c.value)",
      );
    }

    let remaining: string[] = [...candidateIds];
    for (const sql of checks) {
      if (remaining.length === 0) break;
      const stmt = db.query<{ id: string }>(sql);
      remaining = collectChunked(
        remaining,
        (chunk) => stmt.all(JSON.stringify(chunk)).map((r) => r.id),
        referenced,
      );
    }

    if (options.excludeEndpointRows && options.excludeEndpointRows.size > 0 && remaining.length > 0) {
      const epStmt = db.query<{ actor_id: string; id: string }>(
        `SELECT e.actor_id AS actor_id, e.id AS id
           FROM json_each(?1) c
           JOIN endpoint e ON e.actor_id = c.value`,
      );
      for (let offset = 0; offset < remaining.length; offset += CHUNK_SIZE) {
        const chunk = remaining.slice(offset, offset + CHUNK_SIZE);
        for (const row of epStmt.all(JSON.stringify(chunk))) {
          if (!options.excludeEndpointRows.has(row.id)) {
            referenced.add(row.actor_id);
          }
        }
      }
      remaining = remaining.filter((id) => !referenced.has(id));
    }

    // Surviving open work items referencing any remaining candidate actor.
    if (remaining.length > 0) {
      const workStmt = db.query<{ 1: number }>(OPEN_WORK_REFERENCE);
      for (const id of remaining) {
        if (workStmt.get(id)) referenced.add(id);
      }
    }
  });

  return referenced;
}

export function spineHasAgentReference(reader: SpineReaderPool, id: string): boolean {
  return spineReferencedAgentIds(reader, [id]).has(id);
}

export function spineHasActorReference(reader: SpineReaderPool, id: string): boolean {
  return spineReferencedActorIds(reader, [id]).has(id);
}
