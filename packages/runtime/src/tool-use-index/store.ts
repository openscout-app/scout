import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  classifyToolCategory,
  discoverToolUseSessionFiles,
  extractCommandBin,
  extractToolUseFromJsonRecord,
  normalizeToolName,
  normalizeToolUseHarness,
  RAW_HARNESS_CLI_BINS,
  readHarnessSidecarMetadata,
  summarizeToolCallSafe,
  type DiscoveredToolUseFile,
  type FileExtractionContext,
  type ToolUseHarness,
  type ToolUseSessionRoot,
} from "../harness-adapter/tool-use-extractor.js";
import type { RuntimeEnv } from "../portable-types.js";
import { assertTestIsolatedUserData, resolveOpenScoutSupportPaths } from "../support-paths.js";
import {
  DEFAULT_TOOL_USE_LOOKBACK_DAYS,
  parseTimeBound,
  ToolUseQueryInputSchema,
  ToolUseQueryResultSchema,
  ToolUseSummaryResultSchema,
  type RevealedPreferenceSummary,
  type ToolCallRecord,
  type ToolUseGroupBucket,
  type ToolUseGroupBy,
  type ToolUseIndexStats,
  type ToolUseQueryInput,
  type ToolUseQueryResult,
  type ToolUseSampleRef,
  type ToolUseSummaryResult,
} from "./schema.js";

type SQLiteBinding = string | number | bigint | boolean | null | Uint8Array;

type SQLiteTransactionalDatabase = Database & {
  transaction<TArgs extends unknown[], TResult>(
    callback: (...args: TArgs) => TResult
  ): (...args: TArgs) => TResult;
};

type IndexedFileRow = {
  file_path: string;
  harness: string;
  session_id: string;
  project_root: string | null;
  mtime_ms: number;
  byte_size: number;
  indexed_at: number;
  line_count: number;
  last_model: string | null;
};

type ToolCallDbRow = {
  id: string;
  session_id: string;
  harness: string;
  project_root: string | null;
  model: string | null;
  ts: number;
  tool_name: string;
  tool_category: ToolCallRecord["toolCategory"];
  mcp_server: string | null;
  command_bin: string | null;
  status: ToolCallRecord["status"];
  raw_ref_path: string;
  raw_ref_line: number;
  raw_ref_offset: number;
  raw_ref_bytes: number;
  summary: string | null;
};

type PendingCallRow = {
  id: string;
  callId: string | null;
  sessionId: string;
  harness: string;
  projectRoot: string | null;
  model: string | null;
  ts: number;
  toolName: string;
  toolCategory: ToolCallRecord["toolCategory"];
  mcpServer: string | null;
  commandBin: string | null;
  status: ToolCallRecord["status"];
  rawRefPath: string;
  rawRefLine: number;
  rawRefOffset: number;
  rawRefBytes: number;
  summary: string | null;
};

export type ToolUseSyncOptions = {
  sinceMs?: number;
  harnesses?: readonly string[];
  roots?: readonly ToolUseSessionRoot[];
  homeDir?: string;
  env?: RuntimeEnv;
  reindex?: boolean;
};

export type ToolUseSyncStats = Omit<ToolUseIndexStats, "queryDurationMs">;

export type ToolUseIndexOpenOptions = {
  indexPath?: string;
  readonly?: boolean;
};

export type ToolUseQueryExecutionOptions = {
  roots?: readonly ToolUseSessionRoot[];
  homeDir?: string;
  env?: RuntimeEnv;
  nowMs?: number;
};

export type ToolUseExplainPlanEntry = {
  name: string;
  sql: string;
  details: string[];
  hasTableScan: boolean;
};

const READ_CHUNK_BYTES = 64 * 1024;
const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;

export function defaultToolUseIndexPath(): string {
  return join(resolveOpenScoutSupportPaths().knowledgeDirectory, "tool-use-index.sqlite");
}

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 10;
}

function shortFileHash(filePath: string): string {
  return createHash("sha256").update(filePath).digest("hex").slice(0, 16);
}

function rowToToolCall(row: ToolCallDbRow): ToolCallRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    harness: row.harness,
    projectRoot: row.project_root,
    model: row.model,
    ts: row.ts,
    toolName: row.tool_name,
    toolCategory: row.tool_category,
    mcpServer: row.mcp_server,
    commandBin: row.command_bin,
    status: row.status,
    summary: row.summary,
    rawRef: {
      kind: "jsonl_span",
      harness: row.harness,
      nativeSessionId: row.session_id,
      path: row.raw_ref_path,
      line: row.raw_ref_line,
      byteOffset: row.raw_ref_offset,
      byteLength: row.raw_ref_bytes,
      byteStart: row.raw_ref_offset,
      byteEnd: row.raw_ref_offset + row.raw_ref_bytes,
    },
  };
}

function rowToSampleRef(row: ToolCallDbRow): ToolUseSampleRef {
  return {
    id: row.id,
    ts: row.ts,
    harness: row.harness,
    sessionId: row.session_id,
    toolName: row.tool_name,
    commandBin: row.command_bin,
    summary: row.summary,
    rawRef: {
      kind: "jsonl_span",
      harness: row.harness,
      nativeSessionId: row.session_id,
      path: row.raw_ref_path,
      line: row.raw_ref_line,
      byteOffset: row.raw_ref_offset,
      byteLength: row.raw_ref_bytes,
      byteStart: row.raw_ref_offset,
      byteEnd: row.raw_ref_offset + row.raw_ref_bytes,
    },
  };
}

function byteEndsWithNewline(filePath: string, offset: number): boolean {
  if (offset <= 0) return false;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const probe = Buffer.allocUnsafe(1);
    const read = readSync(fd, probe, 0, 1, offset - 1);
    return read === 1 && probe[0] === NEWLINE_BYTE;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Stream-parse a JSONL file from `startOffset` using raw Buffers so every
 * emitted `rawRef` carries the exact UTF-8 byte offset and byte length of its
 * source JSON line (excluding `\r?\n`). Never throws on malformed/truncated lines.
 */
function parseJsonlFileIncremental(
  file: DiscoveredToolUseFile,
  startOffset: number,
  startLineNumber: number,
  initialCtx: FileExtractionContext,
): {
  calls: PendingCallRow[];
  statusUpdates: Array<{ callId: string; status: ToolCallRecord["status"] }>;
  finalLineCount: number;
  finalByteSize: number;
  malformedLines: number;
  ctx: FileExtractionContext;
} {
  const fileHash = shortFileHash(file.path);
  const calls: PendingCallRow[] = [];
  const callByNativeId = new Map<string, PendingCallRow>();
  const unresolvedStatusUpdates: Array<{ callId: string; status: ToolCallRecord["status"] }> = [];
  let malformedLines = 0;
  let lineNumber = startLineNumber;
  let currentLineOffset = startOffset;

  const ctx: FileExtractionContext = { ...initialCtx };

  const processLineBuffer = (lineBuf: Buffer, lineOffset: number, lineNum: number) => {
    // Strip trailing \r if CRLF.
    let byteLen = lineBuf.length;
    if (byteLen > 0 && lineBuf[byteLen - 1] === CR_BYTE) {
      byteLen -= 1;
    }
    if (byteLen === 0) return;

    const rawSlice = byteLen === lineBuf.length ? lineBuf : lineBuf.subarray(0, byteLen);
    const text = rawSlice.toString("utf8");
    if (!text.trim()) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      malformedLines += 1;
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const extracted = extractToolUseFromJsonRecord(
      file.harness,
      parsed as Record<string, unknown>,
      ctx,
    );

    if (extracted.sessionId) ctx.sessionId = extracted.sessionId;
    if (extracted.projectRoot) ctx.projectRoot = extracted.projectRoot;
    if (extracted.model) ctx.model = extracted.model;

    for (let idx = 0; idx < extracted.calls.length; idx += 1) {
      const call = extracted.calls[idx]!;
      const sessionId = call.sessionId ?? ctx.sessionId;
      const row: PendingCallRow = {
        id: `${fileHash}:${lineNum}:${idx}`,
        callId: call.callId,
        sessionId,
        harness: file.harness,
        projectRoot: call.projectRoot ?? ctx.projectRoot,
        model: call.model ?? ctx.model,
        ts: call.ts,
        toolName: call.toolName,
        toolCategory: call.toolCategory,
        mcpServer: call.mcpServer,
        commandBin: call.commandBin,
        status: call.status,
        rawRefPath: file.path,
        rawRefLine: lineNum,
        rawRefOffset: lineOffset,
        rawRefBytes: byteLen,
        summary: call.summary,
      };
      calls.push(row);
      if (call.callId) {
        callByNativeId.set(call.callId, row);
      }
    }

    for (const update of extracted.statusUpdates) {
      const existing = callByNativeId.get(update.callId);
      if (existing) {
        existing.status = update.status;
      } else {
        unresolvedStatusUpdates.push(update);
      }
    }
  };

  let fd: number | null = null;
  let position = startOffset;
  let remainder: Buffer = Buffer.alloc(0);

  try {
    fd = openSync(file.path, "r");
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);

    while (true) {
      const bytesRead = readSync(fd, chunk, 0, READ_CHUNK_BYTES, position);
      if (bytesRead <= 0) break;
      position += bytesRead;

      const active = remainder.length > 0
        ? Buffer.concat([remainder, chunk.subarray(0, bytesRead)])
        : chunk.subarray(0, bytesRead);

      let cursor = 0;
      while (cursor < active.length) {
        const nlIdx = active.indexOf(NEWLINE_BYTE, cursor);
        if (nlIdx === -1) break;
        const lineBuf = active.subarray(cursor, nlIdx);
        lineNumber += 1;
        processLineBuffer(lineBuf, currentLineOffset, lineNumber);
        currentLineOffset += (nlIdx - cursor) + 1;
        cursor = nlIdx + 1;
      }

      remainder = cursor < active.length
        ? Buffer.from(active.subarray(cursor))
        : Buffer.alloc(0);
    }

    if (remainder.length > 0) {
      lineNumber += 1;
      processLineBuffer(remainder, currentLineOffset, lineNumber);
      currentLineOffset += remainder.length;
    }
  } catch {
    malformedLines += 1;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  return {
    calls,
    statusUpdates: unresolvedStatusUpdates,
    finalLineCount: lineNumber,
    finalByteSize: position,
    malformedLines,
    ctx,
  };
}

/**
 * Optional read-only extraction for SQLite-backed OpenCode session databases.
 * Never creates or writes to the source database and silently skips locked DBs.
 */
function parseOpenCodeSqliteFile(file: DiscoveredToolUseFile): {
  calls: PendingCallRow[];
  sessionId: string;
  projectRoot: string | null;
} {
  const calls: PendingCallRow[] = [];
  const fileHash = shortFileHash(file.path);
  let sourceDb: Database | null = null;
  let lastSessionId = file.path;
  let lastProjectRoot: string | null = null;

  try {
    sourceDb = new Database(file.path, { readonly: true, create: false });
    sourceDb.exec("PRAGMA busy_timeout = 100");
    const tables = new Set(
      (sourceDb.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map((row) => row.name),
    );

    if (tables.has("session") && tables.has("part") && tables.has("message")) {
      const sessions = new Map<string, string | null>();
      for (const s of sourceDb.query("SELECT id, directory FROM session").all() as Array<{ id: string; directory?: string | null }>) {
        sessions.set(s.id, typeof s.directory === "string" ? s.directory : null);
      }
      const rows = sourceDb.query(
        "SELECT p.id, p.session_id, p.time_created, p.data, m.data AS msg_data FROM part p LEFT JOIN message m ON p.message_id = m.id",
      ).all() as Array<{
        id: string;
        session_id: string;
        time_created: number;
        data: string;
        msg_data?: string | null;
      }>;
      let idx = 0;
      for (const row of rows) {
        let partData: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(row.data);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            partData = parsed as Record<string, unknown>;
          }
        } catch {
          continue;
        }
        if (!partData || partData.type !== "tool") continue;
        const rawTool = typeof partData.tool === "string" ? partData.tool : "tool";
        const state = partData.state && typeof partData.state === "object" && !Array.isArray(partData.state)
          ? (partData.state as Record<string, unknown>)
          : null;
        const rawInput = state?.input ?? {};
        const normalized = normalizeToolName(rawTool, rawInput);
        const category = classifyToolCategory(normalized.toolName, normalized.mcpServer);
        const commandBin = extractCommandBin(normalized.toolName, normalized.mcpServer, rawInput);
        const rawStatus = typeof state?.status === "string" ? state.status.toLowerCase() : "";
        const status: ToolCallRecord["status"] = rawStatus === "completed"
          ? "ok"
          : rawStatus === "error" || rawStatus === "failed"
            ? "error"
            : "invoked";
        const ts = typeof row.time_created === "number" && row.time_created > 0
          ? (row.time_created < 1e12 ? row.time_created * 1000 : row.time_created)
          : file.mtimeMs;
        let model: string | null = null;
        if (typeof row.msg_data === "string") {
          try {
            const msg = JSON.parse(row.msg_data) as Record<string, unknown>;
            if (typeof msg.modelID === "string") model = msg.modelID;
          } catch {
            // ignore
          }
        }
        const projectRoot = sessions.get(row.session_id) ?? null;
        lastSessionId = row.session_id;
        lastProjectRoot = projectRoot ?? lastProjectRoot;
        idx += 1;
        calls.push({
          id: `${fileHash}:oc:${row.id || idx}`,
          callId: row.id || null,
          sessionId: row.session_id,
          harness: file.harness,
          projectRoot,
          model,
          ts: Math.floor(ts),
          toolName: normalized.toolName,
          toolCategory: category,
          mcpServer: normalized.mcpServer,
          commandBin,
          status,
          rawRefPath: file.path,
          rawRefLine: 0,
          rawRefOffset: 0,
          rawRefBytes: 0,
          summary: summarizeToolCallSafe(normalized.toolName, rawInput),
        });
      }
    }
  } catch {
    // Source SQLite may be busy, unreadable, or using an unsupported schema; skip gracefully.
  } finally {
    try {
      sourceDb?.close();
    } catch {
      // ignore
    }
  }

  return { calls, sessionId: lastSessionId, projectRoot: lastProjectRoot };
}

type BuiltWhereClause = {
  sql: string;
  params: SQLiteBinding[];
};

/**
 * Every name `--project <name>` matches a root by: the root itself, and each
 * tail after one of its slashes, so `scout`, `openscout/scout` and the full
 * path all name `/Users/me/dev/openscout/scout`. This is the old
 * `project_root = ? OR project_root LIKE '%/' || ?` match, made exact.
 */
export function projectRootSuffixes(projectRoot: string): string[] {
  const suffixes = new Set<string>([projectRoot]);
  for (let at = projectRoot.indexOf("/"); at !== -1; at = projectRoot.indexOf("/", at + 1)) {
    const tail = projectRoot.slice(at + 1);
    if (tail) suffixes.add(tail);
  }
  return [...suffixes];
}

export const TOOL_USE_PROJECT_SQL = {
  /** The roots one `--project` name matches, by primary key. */
  resolve: "SELECT project_root FROM tool_call_project_suffixes WHERE suffix = ?1 LIMIT 10000",
  record: "INSERT OR IGNORE INTO tool_call_project_suffixes (suffix, project_root) VALUES (?1, ?2)",
  /** A readonly index from an older build has no suffix table: match on the column, case-sensitively. */
  legacyResolve: `SELECT DISTINCT project_root FROM tool_calls
    WHERE project_root IS NOT NULL AND (project_root = ?1 OR substr(project_root, -length(?2)) = ?2) LIMIT 10000`,
} as const;

function buildBaseWhereClause(filters: {
  sinceMs: number;
  untilMs: number;
  harnesses: string[];
  tool: string | null;
  mcpServer: string | null;
  commandBin: string | null;
  sessionId: string | null;
  /** The project roots `project` names, from `tool_call_project_suffixes`; null when no project filter. */
  projectRoots: readonly string[] | null;
}): BuiltWhereClause {
  const clauses: string[] = [];
  const params: SQLiteBinding[] = [];

  // Put selective equality predicates first so SQLite immediately picks the
  // composite `(col, ts DESC)` covering index.
  if (filters.tool) {
    clauses.push("tool_name = ?");
    params.push(filters.tool);
  }
  if (filters.mcpServer) {
    clauses.push("mcp_server = ?");
    params.push(filters.mcpServer);
  }
  if (filters.commandBin) {
    clauses.push("command_bin = ?");
    params.push(filters.commandBin.toLowerCase());
  }
  if (filters.sessionId) {
    clauses.push("session_id = ?");
    params.push(filters.sessionId);
  }
  if (filters.harnesses.length === 1) {
    clauses.push("harness = ?");
    params.push(filters.harnesses[0]!);
  } else if (filters.harnesses.length > 1) {
    clauses.push(`harness IN (${filters.harnesses.map(() => "?").join(", ")})`);
    params.push(...filters.harnesses);
  }

  // Always bound on `ts` so SQLite ALWAYS uses an index range (`idx_tool_calls_ts`
  // or a composite `(*, ts DESC)` index) and NEVER performs a full-table scan.
  clauses.push("ts >= ? AND ts <= ?");
  params.push(filters.sinceMs, filters.untilMs);

  // Exact, case-sensitive roots, resolved by primary key first: a suffix
  // LIKE cannot use an index and folds ASCII case.
  if (filters.projectRoots) {
    clauses.push("project_root IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filters.projectRoots));
  }

  return {
    sql: clauses.join(" AND "),
    params,
  };
}

export class SQLiteToolUseIndex {
  readonly indexPath: string;
  private readonly db: SQLiteTransactionalDatabase;
  private readonly readonlyMode: boolean;

  constructor(options: ToolUseIndexOpenOptions = {}) {
    const explicitPath = options.indexPath?.trim();
    if (!explicitPath && !options.readonly) {
      assertTestIsolatedUserData("open tool-use index", "OPENSCOUT_SUPPORT_DIRECTORY");
    }
    this.indexPath = explicitPath || defaultToolUseIndexPath();
    this.readonlyMode = Boolean(options.readonly);

    if (this.readonlyMode) {
      if (!existsSync(this.indexPath)) {
        throw new Error(`Tool-use index does not exist at ${this.indexPath}`);
      }
      this.db = new Database(this.indexPath, { readonly: true, create: false }) as SQLiteTransactionalDatabase;
      this.db.exec("PRAGMA busy_timeout = 5000");
    } else {
      mkdirSync(dirname(this.indexPath), { recursive: true });
      this.db = new Database(this.indexPath, { create: true }) as SQLiteTransactionalDatabase;
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.ensureSchema();
    }
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_session_files (
        file_path TEXT PRIMARY KEY,
        harness TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_root TEXT,
        mtime_ms INTEGER NOT NULL,
        byte_size INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL,
        line_count INTEGER NOT NULL DEFAULT 0,
        last_model TEXT
      );

      CREATE TABLE IF NOT EXISTS tool_calls (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        project_root TEXT,
        model TEXT,
        ts INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        tool_category TEXT NOT NULL,
        mcp_server TEXT,
        command_bin TEXT,
        status TEXT NOT NULL,
        raw_ref_path TEXT NOT NULL,
        raw_ref_line INTEGER NOT NULL,
        raw_ref_offset INTEGER NOT NULL,
        raw_ref_bytes INTEGER NOT NULL,
        summary TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tool_calls_ts
        ON tool_calls (ts DESC, tool_name, harness, session_id);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_name_ts
        ON tool_calls (tool_name, ts DESC, session_id);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_harness_ts
        ON tool_calls (harness, ts DESC, tool_name, session_id);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_mcp_server_ts
        ON tool_calls (mcp_server, ts DESC, tool_name, session_id);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_session_id_ts
        ON tool_calls (session_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_command_bin_ts
        ON tool_calls (command_bin, ts DESC, session_id);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_raw_ref_path
        ON tool_calls (raw_ref_path);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_project_root_ts
        ON tool_calls (project_root, ts DESC, session_id, tool_name, harness);

      CREATE TABLE IF NOT EXISTS tool_call_project_suffixes (
        suffix TEXT NOT NULL,
        project_root TEXT NOT NULL,
        PRIMARY KEY (suffix, project_root)
      ) WITHOUT ROWID;
    `);
    // An index written before the suffix table: one walk of the distinct roots.
    if (!this.db.query("SELECT 1 FROM tool_call_project_suffixes LIMIT 1").get()) {
      const roots = this.db.query(
        "SELECT DISTINCT project_root FROM tool_calls WHERE project_root IS NOT NULL",
      ).all() as Array<{ project_root: string }>;
      this.recordProjectRoots(roots.map((row) => row.project_root));
    }
  }

  private recordProjectRoots(projectRoots: Iterable<string | null>): void {
    const record = this.db.query(TOOL_USE_PROJECT_SQL.record);
    this.db.transaction(() => {
      for (const root of new Set(projectRoots)) {
        if (!root) continue;
        for (const suffix of projectRootSuffixes(root)) record.run(suffix, root);
      }
    })();
  }

  /** The exact roots `project` names; null when there is no project filter. */
  private resolveProjectRoots(project: string | null): string[] | null {
    if (!project) return null;
    const hasSuffixTable = Boolean(this.db.query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_call_project_suffixes'",
    ).get());
    const rows = hasSuffixTable
      ? this.db.query(TOOL_USE_PROJECT_SQL.resolve).all(project)
      : this.db.query(TOOL_USE_PROJECT_SQL.legacyResolve).all(project, `/${project}`);
    return (rows as Array<{ project_root: string }>).map((row) => row.project_root);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Incrementally sync discovered session files into the derived SQLite index.
   * Files whose `(mtime_ms, byte_size)` match are skipped in O(1) without reading.
   * Appended JSONL files are parsed starting at the previous byte offset.
   */
  sync(options: ToolUseSyncOptions = {}): ToolUseSyncStats {
    if (this.readonlyMode) {
      throw new Error("Cannot sync a readonly SQLiteToolUseIndex");
    }

    const startedAt = performance.now();
    const discovered = discoverToolUseSessionFiles({
      sinceMs: options.sinceMs,
      harnesses: options.harnesses,
      roots: options.roots,
      homeDir: options.homeDir,
      env: options.env,
    });

    const selectFileStmt = this.db.query(
      "SELECT file_path, harness, session_id, project_root, mtime_ms, byte_size, indexed_at, line_count, last_model FROM indexed_session_files WHERE file_path = ?",
    );
    const deleteFileCallsStmt = this.db.query(
      "DELETE FROM tool_calls WHERE raw_ref_path = ?",
    );
    const insertCallStmt = this.db.query(`
      INSERT OR REPLACE INTO tool_calls (
        id, session_id, harness, project_root, model, ts,
        tool_name, tool_category, mcp_server, command_bin, status,
        raw_ref_path, raw_ref_line, raw_ref_offset, raw_ref_bytes, summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsertFileStmt = this.db.query(`
      INSERT INTO indexed_session_files (
        file_path, harness, session_id, project_root, mtime_ms, byte_size, indexed_at, line_count, last_model
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        harness = excluded.harness,
        session_id = excluded.session_id,
        project_root = excluded.project_root,
        mtime_ms = excluded.mtime_ms,
        byte_size = excluded.byte_size,
        indexed_at = excluded.indexed_at,
        line_count = excluded.line_count,
        last_model = excluded.last_model
    `);

    // Roots whose suffixes are already recorded in this sync, so each is written once.
    const recordedRoots = new Set<string>();
    const recordRootStmt = this.db.query(TOOL_USE_PROJECT_SQL.record);
    const applyFileTransaction = this.db.transaction((
      mode: "replace" | "append",
      file: DiscoveredToolUseFile,
      sessionId: string,
      projectRoot: string | null,
      lastModel: string | null,
      lineCount: number,
      byteSize: number,
      calls: PendingCallRow[],
    ) => {
      if (mode === "replace") {
        deleteFileCallsStmt.run(file.path);
      }
      const newRoots = new Set<string>();
      for (const call of calls) {
        if (call.projectRoot && !recordedRoots.has(call.projectRoot)) newRoots.add(call.projectRoot);
      }
      for (const root of newRoots) {
        recordedRoots.add(root);
        for (const suffix of projectRootSuffixes(root)) recordRootStmt.run(suffix, root);
      }
      for (const call of calls) {
        insertCallStmt.run(
          call.id,
          call.sessionId,
          call.harness,
          call.projectRoot,
          call.model,
          call.ts,
          call.toolName,
          call.toolCategory,
          call.mcpServer,
          call.commandBin,
          call.status,
          call.rawRefPath,
          call.rawRefLine,
          call.rawRefOffset,
          call.rawRefBytes,
          call.summary,
        );
      }
      upsertFileStmt.run(
        file.path,
        file.harness,
        sessionId,
        projectRoot,
        file.mtimeMs,
        byteSize,
        Date.now(),
        lineCount,
        lastModel,
      );
    });

    let skippedUnchangedFiles = 0;
    let indexedFiles = 0;
    let appendedFiles = 0;
    let reindexedFiles = 0;
    let indexedCalls = 0;
    let malformedLines = 0;

    for (const file of discovered) {
      const existing = selectFileStmt.get(file.path) as IndexedFileRow | null;
      if (
        !options.reindex
        && existing
        && existing.mtime_ms === file.mtimeMs
        && existing.byte_size === file.size
      ) {
        skippedUnchangedFiles += 1;
        continue;
      }

      if (file.format === "opencode_sqlite") {
        const parsed = parseOpenCodeSqliteFile(file);
        applyFileTransaction(
          "replace",
          file,
          parsed.sessionId,
          parsed.projectRoot,
          null,
          0,
          file.size,
          parsed.calls,
        );
        indexedFiles += 1;
        if (existing) reindexedFiles += 1;
        indexedCalls += parsed.calls.length;
        continue;
      }

      const canAppend = !options.reindex
        && existing != null
        && existing.byte_size > 0
        && file.size > existing.byte_size
        && byteEndsWithNewline(file.path, existing.byte_size);

      if (canAppend && existing) {
        const initialCtx: FileExtractionContext = {
          harness: file.harness,
          filePath: file.path,
          sessionId: existing.session_id,
          projectRoot: existing.project_root,
          model: existing.last_model,
          fallbackTs: file.mtimeMs,
        };
        const parsed = parseJsonlFileIncremental(
          file,
          existing.byte_size,
          existing.line_count,
          initialCtx,
        );
        applyFileTransaction(
          "append",
          file,
          parsed.ctx.sessionId,
          parsed.ctx.projectRoot,
          parsed.ctx.model,
          parsed.finalLineCount,
          parsed.finalByteSize,
          parsed.calls,
        );
        indexedFiles += 1;
        appendedFiles += 1;
        indexedCalls += parsed.calls.length;
        malformedLines += parsed.malformedLines;
      } else {
        const sidecar = readHarnessSidecarMetadata(file.harness, file.path);
        const initialCtx: FileExtractionContext = {
          harness: file.harness,
          filePath: file.path,
          sessionId: sidecar.sessionId ?? file.path,
          projectRoot: sidecar.projectRoot,
          model: sidecar.model,
          fallbackTs: file.mtimeMs,
        };
        const parsed = parseJsonlFileIncremental(file, 0, 0, initialCtx);
        applyFileTransaction(
          "replace",
          file,
          parsed.ctx.sessionId,
          parsed.ctx.projectRoot,
          parsed.ctx.model,
          parsed.finalLineCount,
          parsed.finalByteSize,
          parsed.calls,
        );
        indexedFiles += 1;
        if (existing) reindexedFiles += 1;
        indexedCalls += parsed.calls.length;
        malformedLines += parsed.malformedLines;
      }
    }

    return {
      indexPath: this.indexPath,
      discoveredFiles: discovered.length,
      skippedUnchangedFiles,
      indexedFiles,
      appendedFiles,
      reindexedFiles,
      indexedCalls,
      malformedLines,
      indexDurationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  private computeRevealedPreference(where: BuiltWhereClause): RevealedPreferenceSummary {
    // Put indexed equality / prefix-range predicates before the time window so
    // SQLite uses `idx_tool_calls_mcp_server_ts` and `idx_tool_calls_command_bin_ts`
    // directly (sub-millisecond even over 100k+ indexed calls).
    const scoutMcpPred = "(mcp_server = 'scout' OR (mcp_server >= 'scout-' AND mcp_server < 'scout.') OR (mcp_server >= 'scout_' AND mcp_server < 'scout`'))";

    const scoutMcpTotals = (this.db.query(`
      SELECT COUNT(*) AS calls, COUNT(DISTINCT session_id) AS sessions
      FROM tool_calls
      WHERE ${scoutMcpPred} AND ${where.sql}
    `).get(...where.params) as { calls: number; sessions: number } | null) ?? { calls: 0, sessions: 0 };

    const scoutCliTotals = (this.db.query(`
      SELECT COUNT(*) AS calls, COUNT(DISTINCT session_id) AS sessions
      FROM tool_calls
      WHERE command_bin = 'scout' AND ${where.sql}
    `).get(...where.params) as { calls: number; sessions: number } | null) ?? { calls: 0, sessions: 0 };

    const rawBinPlaceholders = RAW_HARNESS_CLI_BINS.map(() => "?").join(", ");
    const rawBinParams: SQLiteBinding[] = [...RAW_HARNESS_CLI_BINS, ...where.params];

    const rawCliTotals = (this.db.query(`
      SELECT COUNT(*) AS calls, COUNT(DISTINCT session_id) AS sessions
      FROM tool_calls
      WHERE command_bin IN (${rawBinPlaceholders}) AND ${where.sql}
    `).get(...rawBinParams) as { calls: number; sessions: number } | null) ?? { calls: 0, sessions: 0 };

    const scoutMcpByTool = (this.db.query(`
      SELECT tool_name, COUNT(*) AS count, COUNT(DISTINCT session_id) AS distinct_sessions
      FROM tool_calls
      WHERE ${scoutMcpPred} AND ${where.sql}
      GROUP BY tool_name
      ORDER BY count DESC, tool_name ASC
      LIMIT 20
    `).all(...where.params) as Array<{ tool_name: string; count: number; distinct_sessions: number }>).map((row) => ({
      toolName: row.tool_name,
      count: row.count,
      distinctSessions: row.distinct_sessions,
    }));

    const rawHarnessCliByBin = (this.db.query(`
      SELECT command_bin, COUNT(*) AS count, COUNT(DISTINCT session_id) AS distinct_sessions
      FROM tool_calls
      WHERE command_bin IN (${rawBinPlaceholders}) AND ${where.sql}
      GROUP BY command_bin
      ORDER BY count DESC, command_bin ASC
      LIMIT 20
    `).all(...rawBinParams) as Array<{ command_bin: string; count: number; distinct_sessions: number }>).map((row) => ({
      commandBin: row.command_bin,
      count: row.count,
      distinctSessions: row.distinct_sessions,
    }));

    const scoutTotalCalls = scoutMcpTotals.calls + scoutCliTotals.calls;
    const combinedTotal = scoutTotalCalls + rawCliTotals.calls;

    return {
      scoutMcpCalls: scoutMcpTotals.calls,
      scoutMcpSessions: scoutMcpTotals.sessions,
      scoutCliCalls: scoutCliTotals.calls,
      scoutCliSessions: scoutCliTotals.sessions,
      scoutTotalCalls,
      rawHarnessCliCalls: rawCliTotals.calls,
      rawHarnessCliSessions: rawCliTotals.sessions,
      scoutSharePct: combinedTotal > 0 ? roundPct(scoutTotalCalls, combinedTotal) : null,
      scoutMcpByTool,
      rawHarnessCliByBin,
    };
  }

  query(
    rawInput: ToolUseQueryInput = {},
    options: ToolUseQueryExecutionOptions = {},
  ): ToolUseQueryResult {
    const parsedInput = ToolUseQueryInputSchema.parse(rawInput);
    const nowMs = options.nowMs ?? Date.now();
    const untilMs = parseTimeBound(parsedInput.until, {
      nowMs,
      defaultMs: nowMs,
      label: "until",
    });
    const defaultSinceMs = Math.max(0, untilMs - DEFAULT_TOOL_USE_LOOKBACK_DAYS * 86_400_000);
    const sinceMs = parseTimeBound(parsedInput.since, {
      nowMs,
      defaultMs: defaultSinceMs,
      label: "since",
    });
    if (sinceMs > untilMs) {
      throw new Error(`Invalid time window: since (${new Date(sinceMs).toISOString()}) is after until (${new Date(untilMs).toISOString()})`);
    }

    const rawHarnessList = parsedInput.harness === undefined
      ? []
      : (Array.isArray(parsedInput.harness) ? parsedInput.harness : [parsedInput.harness])
        .flatMap((entry) => entry.split(","))
        .map((entry) => entry.trim())
        .filter(Boolean);

    const harnesses: string[] = [];
    for (const rawHarness of rawHarnessList) {
      const normalized = normalizeToolUseHarness(rawHarness);
      if (!normalized) {
        throw new Error(`Unknown harness filter: "${rawHarness}"`);
      }
      if (!harnesses.includes(normalized)) harnesses.push(normalized);
    }

    const syncStats: ToolUseSyncStats = parsedInput.noIndex || this.readonlyMode
      ? {
        indexPath: this.indexPath,
        discoveredFiles: 0,
        skippedUnchangedFiles: 0,
        indexedFiles: 0,
        appendedFiles: 0,
        reindexedFiles: 0,
        indexedCalls: 0,
        malformedLines: 0,
        indexDurationMs: 0,
      }
      : this.sync({
        sinceMs,
        harnesses: harnesses.length > 0 ? harnesses : undefined,
        roots: options.roots,
        homeDir: options.homeDir,
        env: options.env,
        reindex: Boolean(parsedInput.reindex),
      });

    const queryStartedAt = performance.now();
    const groupBy: ToolUseGroupBy = parsedInput.groupBy ?? "tool";
    const limit = parsedInput.limit ?? 50;
    const samplesLimit = parsedInput.samples ?? 5;

    const filters = {
      sinceMs,
      untilMs,
      harnesses,
      tool: parsedInput.tool ?? null,
      mcpServer: parsedInput.mcpServer ?? null,
      commandBin: parsedInput.commandBin ? parsedInput.commandBin.toLowerCase() : null,
      sessionId: parsedInput.sessionId ?? null,
      project: parsedInput.project ?? null,
      projectRoots: this.resolveProjectRoots(parsedInput.project ?? null),
    };

    const where = buildBaseWhereClause(filters);

    const totalsRow = (this.db.query(`
      SELECT
        COUNT(*) AS calls,
        COUNT(DISTINCT session_id) AS distinct_sessions,
        COUNT(DISTINCT tool_name) AS distinct_tools,
        COUNT(DISTINCT harness) AS distinct_harnesses
      FROM tool_calls
      WHERE ${where.sql}
    `).get(...where.params) as {
      calls: number;
      distinct_sessions: number;
      distinct_tools: number;
      distinct_harnesses: number;
    } | null) ?? {
      calls: 0,
      distinct_sessions: 0,
      distinct_tools: 0,
      distinct_harnesses: 0,
    };

    const groupExprMap: Record<ToolUseGroupBy, { expr: string; extraWhere?: string; orderBy: string }> = {
      tool: {
        expr: "tool_name",
        orderBy: "count DESC, group_key ASC",
      },
      harness: {
        expr: "harness",
        orderBy: "count DESC, group_key ASC",
      },
      day: {
        expr: "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')",
        orderBy: "group_key DESC",
      },
      mcp_server: {
        expr: "mcp_server",
        extraWhere: "mcp_server IS NOT NULL",
        orderBy: "count DESC, group_key ASC",
      },
      command_bin: {
        expr: "command_bin",
        extraWhere: "command_bin IS NOT NULL",
        orderBy: "count DESC, group_key ASC",
      },
    };

    const groupSpec = groupExprMap[groupBy];
    const groupWhereSql = groupSpec.extraWhere
      ? `${where.sql} AND ${groupSpec.extraWhere}`
      : where.sql;

    const groupRows = this.db.query(`
      SELECT
        ${groupSpec.expr} AS group_key,
        COUNT(*) AS count,
        COUNT(DISTINCT session_id) AS distinct_sessions
      FROM tool_calls
      WHERE ${groupWhereSql}
      GROUP BY group_key
      ORDER BY ${groupSpec.orderBy}
      LIMIT ?
    `).all(...where.params, limit) as Array<{ group_key: string; count: number; distinct_sessions: number }>;

    const groupDenominator = groupSpec.extraWhere
      ? ((this.db.query(`
          SELECT COUNT(*) AS total
          FROM tool_calls
          WHERE ${groupWhereSql}
        `).get(...where.params) as { total: number } | null)?.total ?? 0)
      : totalsRow.calls;

    const groups: ToolUseGroupBucket[] = groupRows.map((row) => {
      let samples: ToolUseSampleRef[] = [];
      if (samplesLimit > 0) {
        const sampleWhere = groupBy === "day"
          ? `${where.sql} AND strftime('%Y-%m-%d', ts / 1000, 'unixepoch') = ?`
          : `${groupSpec.expr} = ? AND ${where.sql}`;
        const sampleParams: SQLiteBinding[] = groupBy === "day"
          ? [...where.params, row.group_key, samplesLimit]
          : [row.group_key, ...where.params, samplesLimit];
        const sampleRows = this.db.query(`
          SELECT *
          FROM tool_calls
          WHERE ${sampleWhere}
          ORDER BY ts DESC
          LIMIT ?
        `).all(...sampleParams) as ToolCallDbRow[];
        samples = sampleRows.map(rowToSampleRef);
      }

      return {
        key: row.group_key,
        count: row.count,
        distinctSessions: row.distinct_sessions,
        sharePct: roundPct(row.count, groupDenominator),
        samples,
      };
    });

    const revealedPreference = this.computeRevealedPreference(where);

    const hasNarrowFilter = Boolean(
      filters.tool || filters.mcpServer || filters.commandBin || filters.sessionId,
    );
    const shouldIncludeCalls = parsedInput.includeCalls ?? hasNarrowFilter;
    const calls: ToolCallRecord[] = shouldIncludeCalls
      ? (this.db.query(`
          SELECT *
          FROM tool_calls
          WHERE ${where.sql}
          ORDER BY ts DESC
          LIMIT ?
        `).all(...where.params, limit) as ToolCallDbRow[]).map(rowToToolCall)
      : [];

    const queryDurationMs = Math.round((performance.now() - queryStartedAt) * 100) / 100;

    return ToolUseQueryResultSchema.parse({
      schema: "scout.tool-use-query/v1",
      window: {
        sinceMs,
        untilMs,
        sinceIso: new Date(sinceMs).toISOString(),
        untilIso: new Date(untilMs).toISOString(),
      },
      filters: {
        harness: harnesses,
        tool: filters.tool,
        mcpServer: filters.mcpServer,
        commandBin: filters.commandBin,
        sessionId: filters.sessionId,
        project: filters.project,
      },
      totals: {
        calls: totalsRow.calls,
        distinctSessions: totalsRow.distinct_sessions,
        distinctTools: totalsRow.distinct_tools,
        distinctHarnesses: totalsRow.distinct_harnesses,
      },
      groupBy,
      groups,
      revealedPreference,
      calls,
      index: {
        ...syncStats,
        queryDurationMs,
      },
    });
  }

  summary(
    rawInput: Pick<ToolUseQueryInput, "since" | "until" | "harness" | "project" | "limit" | "reindex" | "noIndex" | "indexPath"> = {},
    options: ToolUseQueryExecutionOptions = {},
  ): ToolUseSummaryResult {
    const toolResult = this.query(
      {
        ...rawInput,
        groupBy: "tool",
        samples: 0,
        includeCalls: false,
        limit: rawInput.limit ?? 15,
      },
      options,
    );

    const harnessResult = this.query(
      {
        ...rawInput,
        groupBy: "harness",
        samples: 0,
        includeCalls: false,
        noIndex: true,
        limit: 20,
      },
      options,
    );

    return ToolUseSummaryResultSchema.parse({
      schema: "scout.tool-use-summary/v1",
      window: toolResult.window,
      totals: toolResult.totals,
      topTools: toolResult.groups.map((bucket) => ({
        toolName: bucket.key,
        count: bucket.count,
        distinctSessions: bucket.distinctSessions,
        sharePct: bucket.sharePct,
      })),
      byHarness: harnessResult.groups.map((bucket) => ({
        harness: bucket.key,
        count: bucket.count,
        distinctSessions: bucket.distinctSessions,
        sharePct: bucket.sharePct,
      })),
      revealedPreference: toolResult.revealedPreference,
      index: toolResult.index,
    });
  }

  /**
   * Run `EXPLAIN QUERY PLAN` on all hot query shapes to verify zero full-table scans.
   */
  explainHotQueryPlans(sample: {
    sinceMs: number;
    untilMs: number;
    toolName: string;
    harness: string;
    mcpServer: string;
    commandBin: string;
    sessionId: string;
    /** A `--project` name; defaults to "repo". */
    project?: string;
  }): ToolUseExplainPlanEntry[] {
    const project = sample.project ?? "repo";
    const projectRoots = JSON.stringify(this.resolveProjectRoots(project) ?? []);
    const queries: Array<{ name: string; sql: string; params: SQLiteBinding[] }> = [
      {
        name: "resolve_project_suffix",
        sql: TOOL_USE_PROJECT_SQL.resolve,
        params: [project],
      },
      {
        name: "filter_project_window_totals",
        sql: `SELECT COUNT(*), COUNT(DISTINCT session_id), COUNT(DISTINCT tool_name), COUNT(DISTINCT harness) FROM tool_calls
          WHERE ts >= ? AND ts <= ? AND project_root IN (SELECT value FROM json_each(?))`,
        params: [sample.sinceMs, sample.untilMs, projectRoots],
      },
      {
        name: "window_recent_calls",
        sql: "SELECT * FROM tool_calls WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 50",
        params: [sample.sinceMs, sample.untilMs],
      },
      {
        name: "window_group_by_tool",
        sql: "SELECT tool_name, COUNT(*), COUNT(DISTINCT session_id) FROM tool_calls WHERE ts >= ? AND ts <= ? GROUP BY tool_name",
        params: [sample.sinceMs, sample.untilMs],
      },
      {
        name: "filter_tool_name_window",
        sql: "SELECT * FROM tool_calls WHERE tool_name = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 50",
        params: [sample.toolName, sample.sinceMs, sample.untilMs],
      },
      {
        name: "filter_harness_window",
        sql: "SELECT * FROM tool_calls WHERE harness = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 50",
        params: [sample.harness, sample.sinceMs, sample.untilMs],
      },
      {
        name: "filter_mcp_server_window",
        sql: "SELECT * FROM tool_calls WHERE mcp_server = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 50",
        params: [sample.mcpServer, sample.sinceMs, sample.untilMs],
      },
      {
        name: "filter_command_bin_window",
        sql: "SELECT * FROM tool_calls WHERE command_bin = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 50",
        params: [sample.commandBin, sample.sinceMs, sample.untilMs],
      },
      {
        name: "filter_session_id_window",
        sql: "SELECT * FROM tool_calls WHERE session_id = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 50",
        params: [sample.sessionId, sample.sinceMs, sample.untilMs],
      },
      {
        name: "delete_by_raw_ref_path",
        sql: "DELETE FROM tool_calls WHERE raw_ref_path = ?",
        params: ["/tmp/sample.jsonl"],
      },
    ];

    return queries.map(({ name, sql, params }) => {
      const rows = this.db.query(
        `EXPLAIN QUERY PLAN ${sql}`,
      ).all(...params) as Array<{ detail: string }>;
      const details = rows.map((row) => row.detail);
      const hasTableScan = details.some((detail) => /\bSCAN\s+tool_calls\b/u.test(detail));
      return { name, sql, details, hasTableScan };
    });
  }
}

export function queryToolUseIndex(
  input: ToolUseQueryInput = {},
  options: ToolUseQueryExecutionOptions = {},
): ToolUseQueryResult {
  const index = new SQLiteToolUseIndex({
    indexPath: input.indexPath,
    readonly: Boolean(input.noIndex),
  });
  try {
    return index.query(input, options);
  } finally {
    index.close();
  }
}

export function summarizeToolUseIndex(
  input: Pick<ToolUseQueryInput, "since" | "until" | "harness" | "project" | "limit" | "reindex" | "noIndex" | "indexPath"> = {},
  options: ToolUseQueryExecutionOptions = {},
): ToolUseSummaryResult {
  const index = new SQLiteToolUseIndex({
    indexPath: input.indexPath,
    readonly: Boolean(input.noIndex),
  });
  try {
    return index.summary(input, options);
  } finally {
    index.close();
  }
}
