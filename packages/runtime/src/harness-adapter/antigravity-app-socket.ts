/**
 * Client for the Antigravity App delivery-only sidecar socket
 * (`~/.openscout/run/agy-app/<pid>.sock`) plus pure on-disk/OS-lock ownership,
 * activity, and open-thread projection helpers.
 *
 * Architectural boundary:
 *   - Session existence, status (`idle` / `busy` / `blocked`), and lock
 *     ownership come 100% from on-disk SQLite (`conversation_summaries.db`),
 *     `antigravity-sessions/*.json`, `brain/*`, and `lsof` on `presence/*.lock`.
 *   - The Unix socket is strictly for getting in touch (`ping`, `deliver`,
 *     `create`) when `Antigravity.app` (`language_server`) holds the session.
 */

import type { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  isValidAntigravitySessionId,
  readAntigravitySessionWaitingState,
} from "../antigravity-session-records.js";
import type { NativeAppThread } from "../in-place/native-threads.js";
import { deriveOpenScoutInstanceLayout } from "../instance.js";
import { execSystemFile } from "../system-probes/exec.js";
import { commandBasename, listProcesses } from "../tail/discover.js";
export { queueCodexThreadMessage } from "./codex-queue.js";

export const ANTIGRAVITY_APP_SOCKET_SCHEMA = "scout.antigravity-app.request.v1";
export const ANTIGRAVITY_APP_LOCATION = "Antigravity App";

const DEFAULT_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 1_500;
const MAX_SOCKET_PATH_BYTES = 103;
const ANTIGRAVITY_UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

const ANTIGRAVITY_DATA_DIRS = [
  "antigravity",
  "antigravity-ide",
  "antigravity-cli",
] as const;

export type AntigravityAppRequest =
  | { op: "ping" }
  | {
      op: "deliver";
      sessionId: string;
      body: string;
      title?: string;
      /** Defaults to `true` (`--as-user` immediate steer). */
      asUser?: boolean;
      model?: string;
    }
  | {
      op: "create";
      prompt?: string;
      title?: string;
      model?: string;
      projectId?: string;
      tags?: readonly string[];
    };

export type AntigravityAppFailureCode =
  | "bridge_unavailable"
  | "bridge_no_answer"
  | "conversation_not_found"
  | "delivery_failed"
  | "create_failed"
  | "bad_request"
  | "unsupported_op";

export type AntigravityAppReply =
  | {
      ok: true;
      pid?: number;
      ppid?: number;
      hasLsAddress?: boolean;
      hasAgentApi?: boolean;
      sessionId?: string;
      dryRun?: boolean;
    }
  | {
      ok: false;
      code: AntigravityAppFailureCode;
      message: string;
    };

export function antigravityAppSocketDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OPENSCOUT_ANTIGRAVITY_APP_SOCKET_DIR?.trim();
  if (explicit) return explicit;
  return join(deriveOpenScoutInstanceLayout({ env }).openscoutHome, "run", "agy-app");
}

function socketPathFits(path: string): boolean {
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH_BYTES;
}

async function listCandidateSockets(directory: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch {
    return [];
  }
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!name.endsWith(".sock") || name.startsWith(".")) continue;
    const fullPath = join(directory, name);
    if (!socketPathFits(fullPath)) continue;
    const info = await stat(fullPath).catch(() => null);
    if (!info) continue;
    candidates.push({ path: fullPath, mtimeMs: info.mtimeMs });
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return candidates.map((entry) => entry.path);
}

function sendOneSocketRequest(
  socketPath: string,
  request: AntigravityAppRequest,
  timeoutMs: number,
): Promise<{ reply: AntigravityAppReply; staleSocket: boolean }> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let written = false;
    let buffer = "";
    let settled = false;

    const finish = (reply: AntigravityAppReply, staleSocket = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ reply, staleSocket });
    };

    const silent = (): AntigravityAppReply =>
      written && (request.op === "deliver" || request.op === "create")
        ? {
            ok: false,
            code: "bridge_no_answer",
            message: "Antigravity App bridge received the request without confirming completion.",
          }
        : {
            ok: false,
            code: "bridge_unavailable",
            message: "Antigravity App bridge did not answer.",
          };

    const timer = setTimeout(() => finish(silent()), timeoutMs);
    socket.setEncoding("utf8");

    socket.on("connect", () => {
      written = true;
      socket.write(`${JSON.stringify({ schema: ANTIGRAVITY_APP_SOCKET_SCHEMA, ...request })}\n`);
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      try {
        const parsed = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
        if (parsed.ok === true) {
          finish({
            ok: true,
            ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
            ...(typeof parsed.ppid === "number" ? { ppid: parsed.ppid } : {}),
            ...(typeof parsed.hasLsAddress === "boolean" ? { hasLsAddress: parsed.hasLsAddress } : {}),
            ...(typeof parsed.hasAgentApi === "boolean" ? { hasAgentApi: parsed.hasAgentApi } : {}),
            ...(typeof parsed.sessionId === "string" ? { sessionId: parsed.sessionId } : {}),
            ...(typeof parsed.dryRun === "boolean" ? { dryRun: parsed.dryRun } : {}),
          });
          return;
        }
        const rawCode = typeof parsed.code === "string" ? parsed.code : "delivery_failed";
        const code: AntigravityAppFailureCode = (
          [
            "bridge_unavailable",
            "bridge_no_answer",
            "conversation_not_found",
            "delivery_failed",
            "create_failed",
            "bad_request",
            "unsupported_op",
          ] as const
        ).includes(rawCode as AntigravityAppFailureCode)
          ? (rawCode as AntigravityAppFailureCode)
          : "delivery_failed";
        finish({
          ok: false,
          code,
          message: typeof parsed.message === "string" ? parsed.message : "Antigravity App refused the request.",
        });
      } catch {
        finish(silent());
      }
    });

    socket.on("error", (error: NodeJS.ErrnoException) => {
      const stale =
        !written && (error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "ENOTSOCK");
      finish(
        stale
          ? {
              ok: false,
              code: "bridge_unavailable",
              message: "Antigravity App Scout plugin sidecar is not running.",
            }
          : silent(),
        stale,
      );
    });

    socket.on("close", () => finish(silent()));
  });
}

/**
 * Sends a `ping`, `deliver`, or `create` request to the live Antigravity App
 * sidecar socket, pruning stale `<pid>.sock` files left by exited sessions.
 * Never throws.
 */
export async function askAntigravityApp(
  request: AntigravityAppRequest,
  options: {
    timeoutMs?: number;
    socketPath?: string;
    socketDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<AntigravityAppReply> {
  const timeoutMs =
    options.timeoutMs ?? (request.op === "ping" ? PING_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const paths = options.socketPath
    ? [options.socketPath]
    : await listCandidateSockets(options.socketDir ?? antigravityAppSocketDirectory(options.env));

  if (paths.length === 0) {
    return {
      ok: false,
      code: "bridge_unavailable",
      message: "Enable the Scout plugin in Antigravity App to reach open conversations in place.",
    };
  }

  let lastReply: AntigravityAppReply = {
    ok: false,
    code: "bridge_unavailable",
    message: "Enable the Scout plugin in Antigravity App to reach open conversations in place.",
  };

  for (const candidate of paths) {
    if (!socketPathFits(candidate)) continue;
    const { reply, staleSocket } = await sendOneSocketRequest(candidate, request, timeoutMs);
    if (staleSocket && !options.socketPath) {
      await unlink(candidate).catch(() => undefined);
      lastReply = reply;
      continue;
    }
    if (reply.ok) return reply;
    if (reply.code === "conversation_not_found" && paths.length > 1) {
      lastReply = reply;
      continue;
    }
    return reply;
  }

  return lastReply;
}

export type AntigravitySessionLockOwnership = {
  /** Any process (`language_server` or `agy`) currently holds `presence/<id>.lock`. */
  held: boolean;
  /** Specifically held by `Antigravity.app` / IDE (`language_server`). */
  heldByDesktopApp: boolean;
  /** Holder PIDs belonging to `language_server` (Desktop/IDE). */
  desktopPids: number[];
  /** Holder PIDs belonging to `agy` / `antigravity` CLI. */
  cliPids: number[];
  /** App data dir name (`antigravity`, `antigravity-ide`, `antigravity-cli`) where the active lock lives. */
  appDataDir: string | null;
};

function isDesktopLanguageServerCommand(command: string): boolean {
  const base = basename(command.trim()).toLowerCase();
  return base === "language_server" || base.startsWith("language_server_");
}

/**
 * Checks whether a running process holds `presence/<sessionId>.lock` across
 * `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}`.
 *
 * Throws if `lsof` fails unexpectedly so callers fail closed rather than
 * spawning a second writer against a live SQLite conversation DB.
 */
export async function antigravitySessionLockOwner(
  sessionId: string,
  options: {
    home?: string;
    execLsof?: (lockPaths: string[]) => Promise<string>;
  } = {},
): Promise<AntigravitySessionLockOwnership> {
  const empty: AntigravitySessionLockOwnership = {
    held: false,
    heldByDesktopApp: false,
    desktopPids: [],
    cliPids: [],
    appDataDir: null,
  };
  if (!isValidAntigravitySessionId(sessionId)) return empty;

  const home = options.home ?? homedir();
  const normalizedId = sessionId.trim();
  const existingLocks: Array<{ appDataDir: string; path: string }> = [];
  for (const dir of ANTIGRAVITY_DATA_DIRS) {
    const lockPath = join(home, ".gemini", dir, "presence", `${normalizedId}.lock`);
    if (existsSync(lockPath)) {
      existingLocks.push({ appDataDir: dir, path: lockPath });
    }
  }
  if (existingLocks.length === 0) return empty;

  const runLsof =
    options.execLsof
    ?? (async (paths: string[]) => {
      try {
        const res = await execSystemFile("lsof", ["-nP", "-Fpcn", "--", ...paths], {
          timeoutMs: 3_000,
          maxStdoutBytes: 64 * 1024,
        });
        return res.stdout;
      } catch (error) {
        const failure = error as { exitCode?: number; stderr?: string };
        if (failure.exitCode === 1 && !failure.stderr?.trim()) return "";
        throw error;
      }
    });

  const stdout = await runLsof(existingLocks.map((entry) => entry.path));
  if (!stdout.trim()) return empty;

  const desktopPidSet = new Set<number>();
  const cliPidSet = new Set<number>();
  let matchedDir: string | null = null;

  let currentPid: number | null = null;
  let currentCommand = "";
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      currentCommand = "";
    } else if (tag === "c") {
      currentCommand = value;
      if (currentPid !== null) {
        if (isDesktopLanguageServerCommand(currentCommand)) {
          desktopPidSet.add(currentPid);
        } else {
          cliPidSet.add(currentPid);
        }
      }
    } else if (tag === "n" && currentPid !== null && !matchedDir) {
      const match = existingLocks.find((entry) => value === entry.path || value.endsWith(`/presence/${normalizedId}.lock`));
      if (match) matchedDir = match.appDataDir;
    }
  }

  const desktopPids = [...desktopPidSet];
  const cliPids = [...cliPidSet];
  const held = desktopPids.length > 0 || cliPids.length > 0;
  return {
    held,
    heldByDesktopApp: desktopPids.length > 0,
    desktopPids,
    cliPids,
    appDataDir: held ? (matchedDir ?? existingLocks[0]!.appDataDir) : null,
  };
}

function queryConversationSummaryRow(
  dbPath: string,
  conversationId: string,
): Record<string, unknown> | undefined {
  for (const filename of [dbPath, `${pathToFileURL(dbPath).href}?immutable=1`]) {
    try {
      const { Database: SqliteDatabase } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
      const db = new SqliteDatabase(filename, { readonly: true, create: false });
      try {
        return (db
          .query("SELECT * FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
          .get(conversationId) ?? undefined) as Record<string, unknown> | undefined;
      } finally {
        db.close();
      }
    } catch {
      try {
        const db = new DatabaseSync(filename, { readOnly: true });
        try {
          return db
            .prepare("SELECT * FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
            .get(conversationId) as Record<string, unknown> | undefined;
        } finally {
          db.close();
        }
      } catch {
        // Retry with `?immutable=1` when SQLite cannot create `-shm` on WAL databases.
      }
    }
  }
  return undefined;
}

/**
 * Projects an Antigravity conversation's live turn state strictly from on-disk
 * hook records (`antigravity-sessions/<id>.json`) and `conversation_summaries.db`
 * — zero API or CLI interrogation.
 */
export async function readAntigravityDiskActivity(
  sessionId: string,
  options: { home?: string; waitingDirectory?: string } = {},
): Promise<"idle" | "busy" | "blocked" | "unknown"> {
  if (!isValidAntigravitySessionId(sessionId)) return "unknown";
  const normalizedId = sessionId.trim();

  const waiting = await readAntigravitySessionWaitingState(
    normalizedId,
    options.waitingDirectory ? { directory: options.waitingDirectory } : {},
  );
  if (waiting.state === "waiting" || waiting.state === "unreadable") {
    return "blocked";
  }

  const home = options.home ?? homedir();
  let bestUpdatedAt = -1;
  let bestActivity: "idle" | "busy" | "blocked" | null = null;

  for (const dir of ANTIGRAVITY_DATA_DIRS) {
    const dbPath = join(home, ".gemini", dir, "conversation_summaries.db");
    if (!existsSync(dbPath)) continue;
    const row = queryConversationSummaryRow(dbPath, normalizedId);
    if (!row) continue;
    const updatedRaw = typeof row.updated_at === "string" ? Date.parse(row.updated_at) : Number(row.updated_at);
    const updatedAt = Number.isFinite(updatedRaw) ? updatedRaw : 0;
    const status = typeof row.status === "string" ? row.status.toUpperCase() : "";
    const hasWaitingSteps = Boolean(row.has_waiting_steps);
    const notFullyIdle = Boolean(row.not_fully_idle);
    const activity: "idle" | "busy" | "blocked" = hasWaitingSteps
      ? "blocked"
      : status.includes("RUNNING") || status.includes("BUSY") || notFullyIdle
        ? "busy"
        : "idle";
    if (updatedAt >= bestUpdatedAt) {
      bestUpdatedAt = updatedAt;
      bestActivity = activity;
    }
  }

  if (bestActivity) return bestActivity;
  if (waiting.state === "not_waiting") {
    return waiting.record.status === "busy" ? "busy" : "idle";
  }

  for (const dir of ANTIGRAVITY_DATA_DIRS) {
    const root = join(home, ".gemini", dir);
    if (
      existsSync(join(root, "conversations", `${normalizedId}.db`))
      || existsSync(join(root, "brain", normalizedId))
    ) {
      return "idle";
    }
  }
  return "unknown";
}

/**
 * Resolves the canonical on-disk `transcript.jsonl` path for an Antigravity
 * conversation across `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}`.
 */
export function findAntigravityTranscript(sessionId: string, home = homedir()): string | null {
  if (!isValidAntigravitySessionId(sessionId)) return null;
  const normalizedId = sessionId.trim();
  let best: { path: string; mtimeMs: number } | null = null;
  for (const dir of ANTIGRAVITY_DATA_DIRS) {
    const candidate = join(
      home,
      ".gemini",
      dir,
      "brain",
      normalizedId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const info = statSync(candidate, { throwIfNoEntry: false });
    if (info?.isFile() && (!best || info.mtimeMs > best.mtimeMs)) {
      best = { path: candidate, mtimeMs: info.mtimeMs };
    }
  }
  return best?.path ?? null;
}

function antigravityDesktopRoots(): string[] {
  const configured = process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT?.trim();
  if (configured) return [configured];
  const home = homedir();
  return ANTIGRAVITY_DATA_DIRS.map((dir) => join(home, ".gemini", dir));
}

function isAntigravityDesktopLanguageServer(command: string): boolean {
  const base = commandBasename(command).toLowerCase();
  return (base === "language_server" || base.startsWith("language_server_"))
    && command.toLowerCase().includes("antigravity");
}

function parseWorkspaceCwd(rawUris: unknown): string | null {
  if (typeof rawUris !== "string" || !rawUris.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(rawUris);
    if (Array.isArray(parsed)) {
      for (const uri of parsed) {
        if (typeof uri === "string" && uri.startsWith("file://")) {
          return fileURLToPath(uri);
        }
      }
    }
  } catch {
    /* leave workspace null */
  }
  return null;
}

function readAntigravityThreadMetadata(
  root: string,
  ids: readonly string[],
): Map<string, { title?: string; cwd?: string | null; isSubagent?: boolean }> {
  const out = new Map<string, { title?: string; cwd?: string | null; isSubagent?: boolean }>();
  if (ids.length === 0) return out;
  const dbPath = join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return out;
  for (const filename of [dbPath, `${pathToFileURL(dbPath).href}?immutable=1`]) {
    let db: Database | undefined;
    try {
      const { Database: SqliteDatabase } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
      db = new SqliteDatabase(filename, { readonly: true, create: false });
      const query = db.query("SELECT * FROM conversation_summaries WHERE conversation_id = ?");
      for (const id of ids) {
        const row = query.get(id) as Record<string, unknown> | null;
        if (!row) continue;
        const parentId =
          (typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim())
          || (typeof row.spawner_conversation_id === "string" && row.spawner_conversation_id.trim())
          || "";
        const isSubagent = Boolean(
          parentId && ANTIGRAVITY_UUID_RE.test(parentId) && parentId.toLowerCase() !== id.toLowerCase(),
        );
        const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : undefined;
        const cwd = parseWorkspaceCwd(row.workspace_uris);
        out.set(id, { title, cwd, isSubagent });
      }
      break;
    } catch {
      /* try immutable fallback */
    } finally {
      db?.close();
    }
  }
  return out;
}

/**
 * Discover open Antigravity Desktop conversations purely from OS presence locks
 * (`presence/<id>.lock` held by a running `language_server`) and on-disk summary
 * rows — zero live API/CLI interrogation.
 */
export async function discoverOpenAntigravityAppThreads(): Promise<{
  threads: NativeAppThread[];
  truncated: boolean;
}> {
  const roots = antigravityDesktopRoots();
  const presenceDirToRoot = new Map<string, string>();
  for (const root of roots) {
    const dir = join(root, "presence");
    if (existsSync(dir)) presenceDirToRoot.set(dir, root);
  }
  if (presenceDirToRoot.size === 0) return { threads: [], truncated: false };

  const allProcs = await listProcesses();
  const servers = allProcs.filter((proc) => isAntigravityDesktopLanguageServer(proc.command));
  if (servers.length === 0) return { threads: [], truncated: false };

  const idsByRoot = new Map<string, Set<string>>();
  try {
    const { stdout } = await execSystemFile(
      "lsof",
      ["-nP", "-p", servers.map((proc) => proc.pid).join(","), "-Fpn"],
      { timeoutMs: 1_500, maxStdoutBytes: 512 * 1024 },
    );
    let pid = 0;
    for (const field of stdout.split("\n")) {
      if (field.startsWith("p")) {
        pid = Number(field.slice(1));
        continue;
      }
      if (!pid || !field.startsWith("n") || !field.endsWith(".lock")) continue;
      const lockPath = field.slice(1);
      const root = presenceDirToRoot.get(dirname(lockPath));
      if (!root) continue;
      const id = basename(lockPath, ".lock");
      if (!ANTIGRAVITY_UUID_RE.test(id)) continue;
      const bucket = idsByRoot.get(root) ?? new Set<string>();
      bucket.add(id);
      idsByRoot.set(root, bucket);
    }
  } catch {
    return { threads: [], truncated: false };
  }

  const byId = new Map<string, NativeAppThread>();
  let totalIds = 0;
  for (const [root, idSet] of idsByRoot) {
    const ids = [...idSet].sort();
    totalIds += ids.length;
    const capped = ids.slice(0, 128);
    const metaById = readAntigravityThreadMetadata(root, capped);
    for (const sessionId of capped) {
      const meta = metaById.get(sessionId);
      if (meta?.isSubagent) continue;
      if (!byId.has(sessionId)) {
        byId.set(sessionId, {
          sessionId,
          harness: "antigravity",
          title: meta?.title || `Antigravity conversation ${sessionId.slice(0, 8)}`,
          cwd: meta?.cwd ?? null,
          location: "native_antigravity_app",
          deliveryModes: ["steer", "queue"],
        });
      }
    }
  }

  return {
    threads: [...byId.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
    truncated: totalIds > 128,
  };
}
