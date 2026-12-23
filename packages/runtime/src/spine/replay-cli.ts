import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { decodeLegacyJournalLine as decodeJournalLine, legacyJournalLines as journalLines } from "./legacy-migrator.js";
import type { BrokerJournalEntry } from "../broker-mutations.js";
import { openRuntimeSqliteDatabase } from "../sqlite-adapter.js";
import { SpineBlobStore } from "./blobs.js";
import {
  buildIndexedListQuery,
  encodeSpineCursorForAudit,
  SPINE_CHANGES_LOG_SQL,
  SPINE_CONVERSATION_PARTICIPANTS_PAGE_SQL,
  SPINE_HAS_RECEIPT_SQL,
  SPINE_MEMBER_ACTORS_BY_CONV_PAGE_SQL,
  SPINE_POINT_CONVERSATION_SQL,
  SPINE_POINT_MEMBER_SQL,
  SPINE_POINT_MESSAGE_SQL,
  SPINE_SHADOW_WATERMARK_READ_SQL,
  spinePointByIdSql,
  SpineReaderPool,
} from "./reader.js";
import {
  applySpineReaderPragmas,
  SPINE_HEAD_LOG_SQL,
  SPINE_SHADOW_WATERMARK_OP,
  SPINE_SHADOW_WATERMARK_REQUESTER,
  SPINE_STORE_META_SQL,
} from "./schema.js";
import { SPINE_COLLECTIONS, type SpineCollection } from "./types.js";
import {
  applyEntriesToLegacyState,
  createEmptyLegacyReplayState,
  SpineShadowMirror,
  verifyShadowEquivalence,
  type ShadowVerificationReport,
} from "./shadow.js";
import { buildSpineWriterAuditQueries, SpineWriter, type SpineAuditQueryEntry } from "./writer.js";

export type SpineReplayOptions = {
  journalPath?: string;
  legacyDbPath?: string;
  outDir?: string;
  now?: number;
  benchmarkIterations?: number;
  keepOutDir?: boolean;
};

export type LatencyStatsMs = {
  samples: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
};

export type EndpointGcDryRunStats = {
  totalEndpoints: number;
  activeEndpoints: number;
  offlineEndpoints: number;
  leasedEndpoints: number;
  expiredLeases: number;
};

export type ExplainAuditEntry = {
  name: string;
  passed: boolean;
  violations: string[];
  details: string[];
};

export type SpineReplayScorecard = {
  journalLinesRead: number;
  journalEntriesDecoded: number;
  malformedLinesSkipped: number;
  replayDurationMs: number;
  coldOpenMs: number;
  rssMb: number;
  diskBytes: {
    legacyJournalBytes: number;
    legacyDbBytes: number;
    legacyTotalBytes: number;
    spineDbBytes: number;
    spineBlobsBytes: number;
    spineTotalBytes: number;
  };
  verification: ShadowVerificationReport;
  endpointGcDryRun: EndpointGcDryRunStats;
  explainAudit: {
    passed: boolean;
    violationsCount: number;
    checks: ExplainAuditEntry[];
  };
  latenciesMs: {
    head: LatencyStatsMs;
    conversationList: LatencyStatsMs;
    hottestThreadPage: LatencyStatsMs;
    changesCatchUp: LatencyStatsMs;
  };
  hottestConversationId: string | null;
  spineHeadSeq: number;
  outDir: string;
};

function safeFileSize(path: string | undefined): number {
  if (!path || !existsSync(path)) return 0;
  try { return statSync(path).size; } catch { return 0; }
}

function sqliteFamilyBytes(dbPath: string | undefined): number {
  if (!dbPath) return 0;
  return safeFileSize(dbPath) + safeFileSize(`${dbPath}-wal`) + safeFileSize(`${dbPath}-shm`);
}

function directoryBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isFile()) total += safeFileSize(full);
    else if (entry.isDirectory()) total += directoryBytes(full);
  }
  return total;
}

function canonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try { return realpathSync(abs); } catch { return abs; }
  }
  // Canonicalize deepest existing ancestor so symlinks (e.g. /var -> /private/var) match.
  const parts: string[] = [];
  let current = abs;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return abs;
    parts.unshift(relative(parent, current));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...parts);
  } catch {
    return abs;
  }
}

function isSameOrInside(candidate: string, container: string): boolean {
  const rel = relative(container, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function sameInode(pathA: string, pathB: string): boolean {
  if (!existsSync(pathA) || !existsSync(pathB)) return false;
  try {
    const a = statSync(pathA);
    const b = statSync(pathB);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function assertNoSourceOutputCollision(
  sourcePath: string | undefined,
  label: string,
  outDir: string,
  spineDbPath: string,
): void {
  if (!sourcePath) return;
  const canonSource = canonicalPath(sourcePath);
  const canonOut = canonicalPath(outDir);
  const canonSpine = canonicalPath(spineDbPath);

  if (canonSource === canonSpine || isSameOrInside(canonSource, canonOut)) {
    throw new Error(
      `Refusing to replay: ${label} (${sourcePath}) collides with or resides inside --out (${outDir}).`,
    );
  }
  const sourceFamily = [sourcePath, `${sourcePath}-wal`, `${sourcePath}-shm`];
  const outputFamily = [spineDbPath, `${spineDbPath}-wal`, `${spineDbPath}-shm`];
  for (const src of sourceFamily) {
    const canonSrc = canonicalPath(src);
    if (canonSrc === canonSpine || isSameOrInside(canonSrc, canonOut)) {
      throw new Error(
        `Refusing to replay: ${src} collides with or resides inside --out (${outDir}).`,
      );
    }
    for (const dst of outputFamily) {
      if (sameInode(src, dst)) {
        throw new Error(
          `Refusing to replay: ${src} shares the same inode (hard link) as output path ${dst}.`,
        );
      }
    }
  }
}

function pathExistsOrIsSymlink(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function assertFreshSpineOutput(spineDbPath: string, blobsDir: string): void {
  for (const candidate of [spineDbPath, `${spineDbPath}-wal`, `${spineDbPath}-shm`, blobsDir]) {
    if (pathExistsOrIsSymlink(candidate)) {
      throw new Error(
        `Refusing to overwrite existing Spine output path or symlink (${candidate}); pass a fresh --out directory.`,
      );
    }
  }
}

/**
 * Inspects a legacy SQLite DB by copying it (plus any existing -wal/-shm sidecars) into
 * an isolated private scratch directory first — opening the scratch copy read-write so
 * SQLite can create scratch -shm sidecars for sidecar-free checkpointed WAL DBs while
 * enforcing PRAGMA query_only = ON and guaranteeing 100% source immutability.
 */
function inspectLegacyDbIsolatedCopy(
  legacyDbPath: string,
  outDir: string,
): { tableCount: number; nonEmptyTables: number } {
  const scratchDir = join(outDir, `.legacy-inspect-${process.pid}-${randomBytes(6).toString("hex")}`);
  mkdirSync(scratchDir, { recursive: true });
  const copyDbPath = join(scratchDir, "legacy-copy.sqlite");
  try {
    copyFileSync(legacyDbPath, copyDbPath);
    for (const suffix of ["-wal", "-shm"]) {
      const srcSidecar = `${legacyDbPath}${suffix}`;
      if (existsSync(srcSidecar)) {
        copyFileSync(srcSidecar, `${copyDbPath}${suffix}`);
      }
    }
    const db = openRuntimeSqliteDatabase(copyDbPath, { create: false });
    try {
      applySpineReaderPragmas(db);
      const tables = db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ).all();
      let nonEmptyTables = 0;
      for (const t of tables) {
        const escaped = t.name.replaceAll('"', '""');
        const hasRow = db.query<{ one: number }>(`SELECT 1 AS one FROM "${escaped}" LIMIT 1`).get();
        if (hasRow) nonEmptyTables += 1;
      }
      return { tableCount: tables.length, nonEmptyTables };
    } finally {
      db.close?.();
    }
  } finally {
    try { rmSync(scratchDir, { recursive: true, force: true }); } catch {}
  }
}

function computeLatencyStats(samples: number[]): LatencyStatsMs {
  if (samples.length === 0) return { samples: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]!;
  const round = (v: number) => Number(v.toFixed(3));
  return {
    samples: sorted.length,
    p50: round(pick(0.5)),
    p95: round(pick(0.95)),
    p99: round(pick(0.99)),
    max: round(sorted[sorted.length - 1]!),
  };
}

function measureLatency(iterations: number, fn: () => void): LatencyStatsMs {
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return computeLatencyStats(samples);
}

/**
 * Authoritative live SQL audit inventory covering EVERY SELECT and DML statement
 * executed by SpineWriter, SpineReaderPool, and readSpineHead (both page 1 and
 * cursor-bearing `before` page 2 list queries across all 13 collections).
 */
export function buildSpineLiveSqlInventory(
  options: { now?: number; conversationId?: string } = {},
): SpineAuditQueryEntry[] {
  const now = options.now ?? 1000;
  const convId = options.conversationId ?? "conv_probe";
  const entries: SpineAuditQueryEntry[] = [
    { name: "store_meta", sql: SPINE_STORE_META_SQL, params: [] },
    { name: "head", sql: SPINE_HEAD_LOG_SQL, params: [] },
    { name: "changes.catchup", sql: SPINE_CHANGES_LOG_SQL, params: [0, 500] },
    { name: "reader.has_receipt", sql: SPINE_HAS_RECEIPT_SQL, params: ["anon", "conversation.put", "idem_probe"] },
    { name: "reader.shadow_watermark", sql: SPINE_SHADOW_WATERMARK_READ_SQL, params: [SPINE_SHADOW_WATERMARK_REQUESTER, SPINE_SHADOW_WATERMARK_OP, "idem_probe"] },
    { name: "reader.conversation_participants_page", sql: SPINE_CONVERSATION_PARTICIPANTS_PAGE_SQL, params: ["", 500] },
    { name: "reader.member_actors_by_conv_page", sql: SPINE_MEMBER_ACTORS_BY_CONV_PAGE_SQL, params: [convId, "", 500] },
    { name: "point.message", sql: SPINE_POINT_MESSAGE_SQL, params: ["msg_probe"] },
    { name: "point.member", sql: SPINE_POINT_MEMBER_SQL, params: [convId, "actor_probe"] },
    { name: "point.conversation", sql: SPINE_POINT_CONVERSATION_SQL, params: [convId] },
  ];

  for (const coll of SPINE_COLLECTIONS) {
    if (coll !== "member" && coll !== "conversation" && coll !== "message") {
      entries.push({ name: `point.${coll}`, sql: spinePointByIdSql(coll), params: ["id_probe"] });
    }
  }
  entries.push(...buildSpineWriterAuditQueries());

  const curId = encodeSpineCursorForAudit(["id_cursor"]);
  const curTupleNumId = encodeSpineCursorForAudit([1000, "id_cursor"]);
  const curMemberPair = encodeSpineCursorForAudit(["conv_cursor", "actor_cursor"]);
  const curMsgSeq = encodeSpineCursorForAudit([1000]);
  const curMsgGlobal = encodeSpineCursorForAudit(["conv_cursor", 1000]);

  const listAudits: Array<[string, SpineCollection, Record<string, unknown>, string | null]> = [
    ["node.list", "node", {}, curId],
    ["actor.list", "actor", {}, curId],
    ["actor.by_kind", "actor", { kind: "agent" }, curId],
    ["actor.by_handle", "actor", { handle: "probe" }, curId],
    ["actor.by_authority", "actor", { authorityNodeId: "node_probe" }, curId],
    ["endpoint.list", "endpoint", {}, curId],
    ["endpoint.by_actor", "endpoint", { actorId: "actor_probe" }, curId],
    ["endpoint.by_node", "endpoint", { nodeId: "node_probe" }, curId],
    ["endpoint.by_state", "endpoint", { state: "active" }, curId],
    ["endpoint.expired", "endpoint", { expiredBefore: now }, curTupleNumId],
    ["conversation.list", "conversation", {}, curTupleNumId],
    ["conversation.by_kind", "conversation", { kind: "direct" }, curTupleNumId],
    ["member.list", "member", {}, curMemberPair],
    ["member.by_conv", "member", { conversationId: convId }, curId],
    ["member.by_actor", "member", { actorId: "actor_probe" }, curId],
    ["member.by_conv_actor", "member", { conversationId: convId, actorId: "actor_probe" }, null],
    ["message.list", "message", {}, curMsgGlobal],
    ["message.thread", "message", { conversationId: convId }, curMsgSeq],
    ["message.by_actor", "message", { actorId: "actor_probe" }, curMsgSeq],
    ["invocation.list", "invocation", {}, curTupleNumId],
    ["invocation.by_requester", "invocation", { requesterId: "actor_probe" }, curTupleNumId],
    ["invocation.by_target", "invocation", { targetActorId: "actor_probe" }, curTupleNumId],
    ["invocation.by_parent", "invocation", { parentId: "inv_probe" }, curTupleNumId],
    ["invocation.by_conv", "invocation", { conversationId: convId }, curTupleNumId],
    ["flight.list", "flight", {}, curTupleNumId],
    ["flight.by_invocation", "flight", { invocationId: "inv_probe" }, curTupleNumId],
    ["flight.by_state", "flight", { state: "running" }, curTupleNumId],
    ["flight.by_target", "flight", { targetActorId: "actor_probe" }, curTupleNumId],
    ["flight.by_target_state", "flight", { targetActorId: "actor_probe", state: "running" }, curTupleNumId],
    ["delivery.list", "delivery", {}, curTupleNumId],
    ["delivery.by_status", "delivery", { status: "queued" }, curTupleNumId],
    ["delivery.by_target", "delivery", { targetId: "actor_probe" }, curTupleNumId],
    ["delivery.by_target_status", "delivery", { targetId: "actor_probe", status: "queued" }, curTupleNumId],
    ["delivery.by_invocation", "delivery", { invocationId: "inv_probe" }, curId],
    ["delivery.by_message", "delivery", { messageId: "msg_probe" }, curId],
    ["decision.list", "decision", {}, curTupleNumId],
    ["decision.by_status", "decision", { status: "pending" }, curTupleNumId],
    ["decision.by_flight", "decision", { flightId: "flt_probe" }, curTupleNumId],
    ["decision.without_op", "decision", { decidedWithoutOperator: true }, curTupleNumId],
    ["grant.list", "grant", {}, curId],
    ["grant.by_subject", "grant", { subjectId: "actor_probe" }, curId],
    ["grant.by_status", "grant", { status: "active" }, curId],
    ["grant.by_subject_status", "grant", { subjectId: "actor_probe", status: "active" }, curId],
    ["grant.by_kind_status", "grant", { kind: "workload", status: "active" }, curId],
    ["show.list", "show", {}, curTupleNumId],
    ["show.by_conv", "show", { conversationId: convId }, curTupleNumId],
    ["work.list", "work", {}, curTupleNumId],
    ["work.status", "work", { status: "open" }, curTupleNumId],
    ["work.project", "work", { projectId: "p" }, curTupleNumId],
    ["work.thread", "work", { conversationId: "c" }, curTupleNumId],
    ["events.list", "work_event", {}, curTupleNumId],
    ["events.work", "work_event", { workId: "w" }, curTupleNumId],
    ["quota.list", "quota_observation", {}, curTupleNumId],
    ["quota.by_provider", "quota_observation", { providerId: "provider_probe" }, curTupleNumId],
  ];

  for (const [label, coll, filter, page2Cursor] of listAudits) {
    const p1 = buildIndexedListQuery(coll, filter, null, 51);
    entries.push({ name: label, sql: p1.sql, params: p1.params });
    if (page2Cursor) {
      const p2 = buildIndexedListQuery(coll, filter, page2Cursor, 51);
      entries.push({ name: `${label}.before`, sql: p2.sql, params: p2.params });
    }
  }

  return entries;
}

/**
 * Replays a legacy journal (and optionally inspects a legacy SQLite DB via an isolated copy)
 * into a fresh `spine.sqlite` under `--out`, verifies 100% projected-field hash equivalence,
 * audits EXPLAIN QUERY PLANs against SCAN / USE TEMP B-TREE / AUTOMATIC INDEX, and benchmarks reads.
 */
export async function runSpineReplay(options: SpineReplayOptions): Promise<SpineReplayScorecard> {
  if (!options.journalPath && !options.legacyDbPath) {
    throw new Error("Provide --journal <path> and/or --legacy-db <path>.");
  }

  const createdTempDir = !options.outDir;
  const outDir = options.outDir
    ? resolve(options.outDir)
    : mkdtempSync(join(tmpdir(), "scout-spine-replay-"));
  const spineDbPath = join(outDir, "spine.sqlite");
  const blobsDir = join(outDir, "blobs");

  // Enforce strict source/output separation & fresh output BEFORE creating or opening any writer.
  assertNoSourceOutputCollision(options.journalPath, "--journal", outDir, spineDbPath);
  assertNoSourceOutputCollision(options.legacyDbPath, "--legacy-db", outDir, spineDbPath);
  assertFreshSpineOutput(spineDbPath, blobsDir);

  mkdirSync(outDir, { recursive: true });

  const now = options.now ?? Date.now();
  const iterations = Math.max(5, options.benchmarkIterations ?? 50);

  const legacyJournalBytes = safeFileSize(options.journalPath);
  const legacyDbBytes = sqliteFamilyBytes(options.legacyDbPath);

  const legacyDbInspection = options.legacyDbPath
    ? inspectLegacyDbIsolatedCopy(options.legacyDbPath, outDir)
    : null;

  let journalLinesRead = 0;
  let journalEntriesDecoded = 0;
  let malformedLinesSkipped = 0;

  const legacyState = createEmptyLegacyReplayState();
  const replayStart = performance.now();

  const writer = new SpineWriter({ dbPath: spineDbPath, blobsDir, synchronous: "NORMAL" });
  const liveReader = new SpineReaderPool({ dbPath: spineDbPath, blobs: writer.blobs, poolSize: 1 });
  const mirror = new SpineShadowMirror(writer, liveReader, { idemPrefix: "replay" });

  try {
    if (options.journalPath) {
      const batchBuffer: BrokerJournalEntry[] = [];
      const flushBatch = () => {
        if (batchBuffer.length === 0) return;
        applyEntriesToLegacyState(legacyState, batchBuffer);
        mirror.mirrorEntries(batchBuffer);
        batchBuffer.length = 0;
      };

      const stream = createReadStream(options.journalPath);
      for await (const line of journalLines(stream)) {
        journalLinesRead += 1;
        const text = line.raw.toString("utf8");
        try {
          const decoded = decodeJournalLine(text);
          if (decoded.length > 0) {
            journalEntriesDecoded += decoded.length;
            batchBuffer.push(...decoded);
            if (batchBuffer.length >= 256) flushBatch();
          }
        } catch {
          malformedLinesSkipped += 1;
        }
      }
      flushBatch();
    }
  } finally {
    liveReader.close();
    writer.close();
  }

  const replayDurationMs = Number((performance.now() - replayStart).toFixed(2));

  // Measure cold open from scratch on the freshly built spine.sqlite.
  const coldStart = performance.now();
  const coldBlobs = new SpineBlobStore(blobsDir);
  const coldReader = new SpineReaderPool({ dbPath: spineDbPath, blobs: coldBlobs, poolSize: 2 });
  const head = coldReader.head();
  const coldOpenMs = Number((performance.now() - coldStart).toFixed(3));

  try {
    // 1. Projected-field record-level hash equivalence audit.
    const verification = verifyShadowEquivalence(legacyState, coldReader, {
      retainedHistoricalIds: legacyState.evictedIds,
      purgedMemberCursors: legacyState.purgedMemberCursors,
    });

    const totalRetainedHistorical = Object.values(verification.counts)
      .reduce((acc, c) => acc + (c.retainedHistorical ?? 0), 0);

    if (malformedLinesSkipped > 0) {
      verification.ok = false;
      verification.divergences.push({
        collection: "journal",
        id: "malformed_lines",
        kind: "hash_mismatch",
        legacyRecord: { malformedLinesSkipped },
      });
    }
    const hasNonEmptyLegacySource = (options.journalPath && legacyJournalBytes > 0)
      || (legacyDbInspection !== null && legacyDbInspection.nonEmptyTables > 0)
      || (!options.journalPath && options.legacyDbPath !== undefined);
    if (hasNonEmptyLegacySource && verification.matched === 0 && totalRetainedHistorical === 0) {
      verification.ok = false;
      verification.divergences.push({
        collection: options.journalPath ? "journal" : "legacy_db",
        id: "no_verified_records",
        kind: "missing_in_spine",
        legacyRecord: {
          legacyJournalBytes,
          journalLinesRead,
          journalEntriesDecoded,
          legacyDbNonEmptyTables: legacyDbInspection?.nonEmptyTables ?? 0,
        },
      });
    }

    // 2. Endpoint lease GC dry-run stats.
    let totalEndpoints = 0;
    let activeEndpoints = 0;
    let offlineEndpoints = 0;
    let leasedEndpoints = 0;
    let expiredLeases = 0;
    let epCursor: string | null = null;
    do {
      const page = coldReader.list("endpoint", {}, { before: epCursor, limit: 500 });
      for (const ep of page.items) {
        totalEndpoints += 1;
        if (ep.state === "offline") offlineEndpoints += 1;
        else activeEndpoints += 1;
        if (typeof ep.leaseUntil === "number" && Number.isFinite(ep.leaseUntil)) {
          leasedEndpoints += 1;
          if (ep.leaseUntil <= now) expiredLeases += 1;
        }
      }
      epCursor = page.nextCursor;
    } while (epCursor);

    const endpointGcDryRun: EndpointGcDryRunStats = {
      totalEndpoints, activeEndpoints, offlineEndpoints, leasedEndpoints, expiredLeases,
    };

    // 3. Find hottest conversation (by messageCount) via indexed conversation list.
    const recentConvs = coldReader.list("conversation", {}, { limit: 200 });
    let hottestConversationId: string | null = null;
    let hottestCount = -1;
    for (const conv of recentConvs.items) {
      const count = typeof conv.messageCount === "number" ? conv.messageCount : 0;
      if (count > hottestCount) {
        hottestCount = count;
        hottestConversationId = conv.id as string;
      }
    }

    // 4. Exhaustive EQP + VDBE gate across 100% of live Spine reader and writer SQL statements.
    const explainChecks: ExplainAuditEntry[] = [];
    for (const item of buildSpineLiveSqlInventory({ now, conversationId: hottestConversationId ?? "conv_probe" })) {
      const finding = coldReader.auditQuery(item.sql, item.params);
      explainChecks.push({ name: item.name, passed: finding.passed, violations: finding.violations, details: finding.details });
    }

    const violationsCount = explainChecks.reduce((acc, c) => acc + c.violations.length, 0);

    // 5. Representative indexed read latency benchmarks.
    const catchUpAfter = Math.max(0, head.seq - 500);
    const latenciesMs = {
      head: measureLatency(iterations, () => { coldReader.head(); }),
      conversationList: measureLatency(iterations, () => { coldReader.list("conversation", {}, { limit: 100 }); }),
      hottestThreadPage: measureLatency(iterations, () => {
        if (hottestConversationId) coldReader.list("message", { conversationId: hottestConversationId }, { limit: 50 });
        else coldReader.list("message", {}, { limit: 50 });
      }),
      changesCatchUp: measureLatency(iterations, () => { coldReader.changes({ after: catchUpAfter, limit: 500 }); }),
    };

    const spineDbBytes = sqliteFamilyBytes(spineDbPath);
    const spineBlobsBytes = directoryBytes(blobsDir);
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

    return {
      journalLinesRead,
      journalEntriesDecoded,
      malformedLinesSkipped,
      replayDurationMs,
      coldOpenMs,
      rssMb,
      diskBytes: {
        legacyJournalBytes,
        legacyDbBytes,
        legacyTotalBytes: legacyJournalBytes + legacyDbBytes,
        spineDbBytes,
        spineBlobsBytes,
        spineTotalBytes: spineDbBytes + spineBlobsBytes,
      },
      verification,
      endpointGcDryRun,
      explainAudit: {
        passed: violationsCount === 0,
        violationsCount,
        checks: explainChecks,
      },
      latenciesMs,
      hottestConversationId,
      spineHeadSeq: head.seq,
      outDir,
    };
  } finally {
    coldReader.close();
    if (createdTempDir && !options.keepOutDir) {
      try { rmSync(outDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatReplayScorecard(card: SpineReplayScorecard): string {
  const lines: string[] = [
    "=== Legacy vs Spine Replay Scorecard ===",
    `Journal lines: ${card.journalLinesRead} (decoded entries: ${card.journalEntriesDecoded}, skipped: ${card.malformedLinesSkipped})`,
    `Replay time: ${card.replayDurationMs} ms | Cold open: ${card.coldOpenMs} ms | RSS: ${card.rssMb} MiB | Head seq: ${card.spineHeadSeq}`,
    `Disk: legacy=${formatMiB(card.diskBytes.legacyTotalBytes)} (journal=${formatMiB(card.diskBytes.legacyJournalBytes)}, db=${formatMiB(card.diskBytes.legacyDbBytes)}) -> spine=${formatMiB(card.diskBytes.spineTotalBytes)} (db=${formatMiB(card.diskBytes.spineDbBytes)}, blobs=${formatMiB(card.diskBytes.spineBlobsBytes)})`,
    `Hash verification: ${card.verification.ok ? "PASS" : "FAIL"} (matched=${card.verification.matched}, divergences=${card.verification.divergences.length})`,
    "Collections:",
  ];

  for (const [name, summary] of Object.entries(card.verification.counts)) {
    const retainedSuffix = summary.retainedHistorical ? `, retained_historical=${summary.retainedHistorical}` : "";
    lines.push(
      `  - ${name.padEnd(14)} legacy=${summary.legacy} spine=${summary.spine} matched=${summary.matched} diverged=${summary.diverged}${retainedSuffix}`,
    );
  }

  const gc = card.endpointGcDryRun;
  lines.push(
    `Endpoint GC dry-run: total=${gc.totalEndpoints} active=${gc.activeEndpoints} offline=${gc.offlineEndpoints} leased=${gc.leasedEndpoints} expired=${gc.expiredLeases}`,
  );
  lines.push(
    `EXPLAIN QUERY PLAN audit: ${card.explainAudit.passed ? "PASS" : "FAIL"} (violations=${card.explainAudit.violationsCount})`,
  );
  lines.push("Read latencies (ms):");
  for (const [name, stat] of Object.entries(card.latenciesMs)) {
    lines.push(`  - ${name.padEnd(20)} p50=${stat.p50} p95=${stat.p95} p99=${stat.p99} max=${stat.max}`);
  }
  return lines.join("\n");
}

function parseCliArgs(argv: string[]): SpineReplayOptions & { json?: boolean; help?: boolean } {
  const out: SpineReplayOptions & { json?: boolean; help?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--keep") out.keepOutDir = true;
    else if (arg === "--journal" && argv[i + 1]) out.journalPath = argv[++i];
    else if (arg === "--legacy-db" && argv[i + 1]) out.legacyDbPath = argv[++i];
    else if (arg === "--out" && argv[i + 1]) { out.outDir = argv[++i]; out.keepOutDir = true; }
    else if (arg === "--iterations" && argv[i + 1]) out.benchmarkIterations = Number.parseInt(argv[++i]!, 10);
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Usage: bun run spine:replay -- [--journal <path>] [--legacy-db <path>] [--out <dir>] [--iterations <n>] [--json] [--keep]",
    );
    return;
  }
  const scorecard = await runSpineReplay(args);
  if (args.json) console.log(JSON.stringify(scorecard, null, 2));
  else console.log(formatReplayScorecard(scorecard));
  if (!scorecard.verification.ok || !scorecard.explainAudit.passed) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1]
  && /^replay-cli\.(ts|mts|js|mjs|cjs)$/u.test(basename(fileURLToPath(import.meta.url)))
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
