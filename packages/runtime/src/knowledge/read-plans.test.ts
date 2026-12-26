import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RoutingChunks } from "../routing/chunks.js";
import { assertPlan, counted, plan, type Verdict } from "../sql-gate.js";
import { ftsRowidForChunk } from "./chunk-fts-rowid.js";
import type { OpenScoutKnowledgePaths } from "./paths.js";
import { SQLiteKnowledgeStore } from "./store.js";

let root: string;
let paths: OpenScoutKnowledgePaths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scout-knowledge-plans-"));
  paths = { knowledgeRoot: root, qmdRoot: join(root, "qmd"), sqlitePath: join(root, "knowledge.sqlite") } as OpenScoutKnowledgePaths;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function putSession(store: SQLiteKnowledgeStore, id: string, at: number, text: string): void {
  const documentId = `doc-${id}`;
  store.replaceCollection(
    {
      id, kind: "sessions", title: id, sourceRefs: [], qmdPath: join(paths.qmdRoot, id), status: "ready", contentHash: id,
      extractorVersion: "test", chunkPolicyVersion: "test", createdAt: at, updatedAt: at, facets: { harness: "codex" },
    },
    [{ id: documentId, collectionId: id, path: "events.md", kind: "events", origin: "mechanical", contentHash: id }],
    [{
      chunk: {
        id: `chunk-${id}`, collectionId: id, documentId, documentPath: "events.md", ordinal: 0, text, textHash: id,
        origin: "mechanical", ownership: "derived", facets: {},
        sourceRefs: [{ kind: "harness_transcript", harness: "codex", path: `/tmp/${id}.jsonl`, anchor: { mtimeMs: at } } as never],
      },
    }],
    { "events.md": text, "manifest.json": "{}" },
  );
}

function seeded(): SQLiteKnowledgeStore {
  const store = new SQLiteKnowledgeStore(paths.sqlitePath, paths);
  putSession(store, "a", 1_000, "needle once in a long line of other words");
  putSession(store, "b", 2_000, "needle needle needle");
  putSession(store, "c", 3_000, "needle needle in some words");
  return store;
}

const dbOf = (owner: unknown): Database => (owner as { db: Database }).db;

/** The plan of every data read `work` runs. Schema probes are skipped. */
function planReads(db: Database, work: () => unknown, allow: readonly Verdict[] = []): string {
  const reads = [...counted(db, work).tally.sql]
    .filter(([sql]) => /^\s*(?:SELECT|WITH)\b/i.test(sql) && !sql.includes("sqlite_master"));
  expect(reads.length).toBeGreaterThan(0);
  return reads.map(([sql, { params }]) => {
    assertPlan(db, sql, { params, allow });
    return plan(db, sql, params).lines.join(" | ");
  }).join("\n");
}

const ids = (store: SQLiteKnowledgeStore, query: Parameters<SQLiteKnowledgeStore["searchLexical"]>[0]) =>
  store.searchLexical(query).map((hit) => hit.collectionId);

test("active jobs across states use one ordered range without a temporary sort", () => {
  const store = new SQLiteKnowledgeStore(paths.sqlitePath, paths);
  try {
    expect(planReads(dbOf(store), () => store.listActiveJobs())).toContain("SEARCH index_jobs USING INDEX idx_index_jobs_recent");
  } finally {
    store.close();
  }
});

test("search takes matches best first from FTS5 and joins them by rowid", () => {
  const store = seeded();
  try {
    expect(ids(store, { q: "needle" })).toEqual(["b", "c", "a"]);
    expect(ids(store, { q: "needle", limit: 1, offset: 1 })).toEqual(["c"]);

    for (const query of [
      { q: "needle" },
      { q: "needle", sourceKinds: ["sessions" as const], facets: { harness: "codex" }, sourceUpdatedAfterMs: 1_500, limit: 5 },
    ]) {
      const plans = planReads(dbOf(store), () => store.searchLexical(query));
      expect(plans).toContain("SEARCH c USING INDEX idx_chunks_fts_rowid (fts_rowid=?)");
    }
  } finally {
    store.close();
  }
});

test("chunks an older Scout stored without fts_rowid stay searchable, and the next writer fills them in", () => {
  seeded().close();
  const raw = new Database(paths.sqlitePath);
  raw.exec("DROP INDEX idx_chunks_fts_rowid; ALTER TABLE chunks DROP COLUMN fts_rowid;");
  const search = (readonly: boolean) => {
    const store = new SQLiteKnowledgeStore(paths.sqlitePath, paths, { readonly });
    try { return ids(store, { q: "needle" }); } finally { store.close(); }
  };
  const stored = () => raw.query("SELECT id, CAST(fts_rowid AS TEXT) AS fts_rowid FROM chunks ORDER BY id").all();
  const keyed = ["a", "b", "c"].map((id) => ({ id: `chunk-${id}`, fts_rowid: String(ftsRowidForChunk(`chunk-${id}`)) }));
  try {
    expect(search(true)).toEqual(["b", "c", "a"]);
    expect(search(false)).toEqual(["b", "c", "a"]);
    expect(stored()).toEqual(keyed);

    // An older writer can still add a chunk after the upgrade.
    raw.exec("UPDATE chunks SET fts_rowid = NULL WHERE id = 'chunk-c'");
    expect(search(true)).toEqual(["b", "c", "a"]);
    expect(search(false)).toEqual(["b", "c", "a"]);
    expect(stored()).toEqual(keyed);
  } finally {
    raw.close();
  }
});

test("coverage, eviction and routing read their indexes in order", () => {
  const store = seeded();
  const routing = new RoutingChunks(paths.sqlitePath, true);
  try {
    store.recordWarmSpan({
      source: "sessions", harness: "codex", lookbackMs: 3_600_000, cutoffMs: 0, completedAt: Date.now(), jobId: "job", discovered: 1, indexed: 1, failed: 0,
    });
    const coverage = planReads(dbOf(store), () => expect(store.assessCoverage().kind).toBe("warmed"), ["walk", "unbounded"]);
    expect(coverage).toContain("idx_warm_spans_completed");

    // Routing's connection is a proxy that counted() cannot patch.
    const queries = spyOn(Database.prototype, "query");
    let listed: string;
    try {
      expect(routing.collections()).toHaveLength(3);
      listed = queries.mock.calls[0]![0];
    } finally {
      queries.mockRestore();
    }
    expect(plan(dbOf(store), listed).lines).toEqual(["SEARCH collections USING INDEX idx_collections_kind_id (kind=?)"]);

    const evict = () => (store as unknown as { evictOldest(): number | false }).evictOldest();
    expect(planReads(dbOf(store), evict, ["walk"])).toContain("idx_collections_updated");
    expect(store.getCollection("a")).toBeNull();
    expect(store.getCollection("b")).not.toBeNull();
  } finally {
    routing.close();
    store.close();
  }
});
