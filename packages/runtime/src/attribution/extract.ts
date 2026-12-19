import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { ObservedSessionActivityState, ObservedSessionLink } from "@openscout/protocol";
import { redactSessionText } from "../session-text-redaction.js";
import { modelFromTailRaw } from "../tail/session-model.js";
import {
  SESSION_ATTRIBUTION_LIMITS,
  type SessionAttributionMilestone,
  type SessionAttributionPath,
  type SessionAttributionRecord,
} from "./types.js";

const HOME_DIR = homedir();
const MAX_LINE_BYTES = 128 * 1024;
const SHELL_TOOLS = new Set(["bash", "exec", "exec_command", "shell", "shell_command", "run_command", "run_shell_command"]);
const WRITE_FILE_TOOLS = new Set(["edit", "multiedit", "write", "notebookedit", "apply_patch", "edit_file", "write_file"]);
const READ_FILE_TOOLS = new Set(["read", "view", "grep", "glob", "search", "read_file", "view_file"]);
const SUBAGENT_TOOLS = new Set(["agent", "task", "spawn_agent", "invoke_subagent"]);

const IGNORED_PATH_PREFIXES = ["/usr/", "/bin/", "/sbin/", "/etc/", "/dev/", "/proc/", "/sys/", "/System/", "/Library/", "/opt/"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function foldHomePath(rawPath: string): string {
  if (!HOME_DIR) return rawPath;
  if (rawPath === HOME_DIR) return "~";
  if (rawPath.startsWith(`${HOME_DIR}${sep}`)) {
    return `~${sep}${rawPath.slice(HOME_DIR.length + 1)}`;
  }
  return rawPath;
}

function redactAndClip(text: string | null | undefined, maxChars: number): string | null {
  if (!text) return null;
  const collapsed = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, " ").replace(/\s+/gu, " ").trim();
  if (!collapsed) return null;
  const redacted = redactSessionText(collapsed);
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function parseTimestampMs(record: Record<string, unknown>): number | null {
  for (const key of ["timestamp", "ts", "createdAt", "created_at", "time"]) {
    const raw = record[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return raw > 1_000_000_000_000 ? raw : raw * 1_000;
    }
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function parseMaybeJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return raw;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function extractPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  for (const line of patchText.split(/\r?\n/u)) {
    const match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/u.exec(line)
      ?? /^\*\*\*\s+Move\s+to:\s+(.+)$/u.exec(line);
    if (match?.[1]) {
      const cleaned = match[1].trim().replace(/^["']|["']$/gu, "");
      if (cleaned) paths.push(cleaned);
    }
  }
  return paths;
}

const REPO_INNER_DIRS = new Set([
  "packages", "apps", "src", "docs", "scripts", "crates", "tests", "test", "lib", "bin",
  "public", "assets", "design", "plans", "tools", "skills", "plugins", "integrations",
  "landing", "content", "dist", "build", "node_modules", ".git", ".github", ".agents", ".claude",
]);

function pickRepoSegment(segments: readonly string[]): string | null {
  const first = segments[0];
  if (!first || first.startsWith(".")) return null;
  const second = segments[1];
  // Treat `<umbrella>/<worktree>/...` (e.g. `openscout-app/scout-platform-rune-launch`)
  // as the concrete worktree name when `second` is a directory-like name rather than
  // a standard repository subdir or filename.
  if (second && !second.startsWith(".") && !second.includes(".") && !REPO_INNER_DIRS.has(second.toLowerCase())) {
    return second;
  }
  return first;
}

/**
 * Infer a repo/worktree name for an absolute path outside the primary cwd.
 * Handles common dev layouts like `~/dev/<org>/<worktree>/...` or `~/dev/<repo>/...`
 * as well as sibling directories next to `cwd`.
 */
export function inferRepoNameForPath(absPath: string, primaryCwd: string | null, primaryRepo: string | null): string | null {
  const resolved = resolve(absPath);
  if (primaryCwd) {
    const resolvedCwd = resolve(primaryCwd);
    const rel = relative(resolvedCwd, resolved);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      return primaryRepo ?? basename(resolvedCwd);
    }
    const parent = resolve(resolvedCwd, "..");
    const relFromParent = relative(parent, resolved);
    if (relFromParent && !relFromParent.startsWith("..") && !isAbsolute(relFromParent)) {
      const picked = pickRepoSegment(relFromParent.split(sep).filter(Boolean));
      if (picked) return picked;
    }
  }

  const segments = resolved.split(sep).filter(Boolean);
  const devAnchorIdx = segments.findIndex((seg) => ["dev", "repos", "projects", "worktrees", "src", "code", "workspace"].includes(seg.toLowerCase()));
  if (devAnchorIdx >= 0 && devAnchorIdx + 1 < segments.length) {
    return pickRepoSegment(segments.slice(devAnchorIdx + 1));
  }
  return null;
}

/**
 * Extract cross-repo workspace/file paths mentioned in shell commands
 * (e.g. `git -C /path/to/worktree ...`, `cd /path/...`, `--cwd /path/...`, or absolute dev paths).
 */
export function extractShellPaths(command: string): string[] {
  const found: string[] = [];
  const patterns = [
    /(?:^|\s)git\s+-C\s+["']?([^\s"';&|]+)["']?/gu,
    /(?:^|\s)cd\s+["']?([^\s"';&|]+)["']?/gu,
    /--cwd(?:=|\s+)["']?([^\s"';&|]+)["']?/gu,
    /(?:^|[\s"'=])((?:~|\/Users\/[^/\s"']+|\/home\/[^/\s"']+)\/(?:dev|repos|projects|worktrees|workspace|src|code)\/[^\s"';&|)>]+)/gu,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(command)) !== null) {
      const raw = match[1]?.trim().replace(/[,:]+$/u, "");
      if (!raw || raw.startsWith("-") || raw.includes("$") || raw.length > 512) continue;
      found.push(raw);
    }
  }
  return found;
}

function normalizeObservedPath(
  rawPath: string,
  cwd: string | null,
  primaryRepo: string | null,
): { display: string; repo: string | null } | null {
  const cleaned = rawPath.trim().replace(/^["']|["']$/gu, "");
  if (!cleaned || cleaned.length > 1024 || /[\x00-\x1f]/u.test(cleaned)) return null;
  if (cleaned.startsWith("/tmp/") || cleaned.startsWith("/private/tmp/")) return null;
  if (IGNORED_PATH_PREFIXES.some((prefix) => cleaned.startsWith(prefix))) return null;

  const expanded = cleaned === "~"
    ? HOME_DIR
    : cleaned.startsWith(`~${sep}`)
      ? resolve(HOME_DIR, cleaned.slice(2))
      : cleaned;

  const abs = isAbsolute(expanded)
    ? resolve(expanded)
    : cwd
      ? resolve(cwd, expanded)
      : null;

  if (!abs) {
    return { display: redactSessionText(cleaned), repo: primaryRepo };
  }

  if (cwd) {
    const resolvedCwd = resolve(cwd);
    const rel = relative(resolvedCwd, abs);
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      return { display: redactSessionText(rel), repo: primaryRepo ?? basename(resolvedCwd) };
    }
    if (rel === "") {
      return { display: ".", repo: primaryRepo ?? basename(resolvedCwd) };
    }
  }

  const repo = inferRepoNameForPath(abs, cwd, primaryRepo);
  return { display: redactSessionText(foldHomePath(abs)), repo };
}

function extractTextBlocks(content: unknown, allowedTypes?: Set<string>): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item.trim());
    } else if (isRecord(item)) {
      const type = typeof item.type === "string" ? item.type : "";
      if (allowedTypes && type && !allowedTypes.has(type)) continue;
      if (typeof item.text === "string" && item.text.trim()) parts.push(item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function stripFraming(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("# AGENTS.md instructions") || trimmed.startsWith("<environment_context>") || trimmed.startsWith("<permissions instructions>") || trimmed.startsWith("<INSTRUCTIONS>")) {
    return "";
  }
  return trimmed.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, "").trim();
}

type ParsedDelta = {
  cwd: string | null;
  model: string | null;
  goal: string | null;
  latestIntent: string | null;
  milestones: SessionAttributionMilestone[];
  paths: Map<string, SessionAttributionPath>;
  repos: Set<string>;
  commands: string[];
  blockers: string[];
  lastActivityAt: number | null;
};

function recordPath(
  paths: Map<string, SessionAttributionPath>,
  repos: Set<string>,
  rawPath: string,
  state: "read" | "modified",
  at: number | null,
  cwd: string | null,
  primaryRepo: string | null,
): void {
  const normalized = normalizeObservedPath(rawPath, cwd, primaryRepo);
  if (!normalized) return;
  if (normalized.repo) repos.add(normalized.repo);
  if (normalized.display === ".") return;
  const prior = paths.get(normalized.display);
  if (prior) {
    prior.touches += 1;
    if (state === "modified") prior.state = "modified";
    if (at !== null) prior.lastTouchedAt = Math.max(prior.lastTouchedAt ?? 0, at);
    if (!prior.repo && normalized.repo) prior.repo = normalized.repo;
  } else {
    paths.set(normalized.display, {
      path: normalized.display,
      repo: normalized.repo,
      state,
      touches: 1,
      lastTouchedAt: at,
    });
  }
}

function pushMilestone(list: SessionAttributionMilestone[], kind: SessionAttributionMilestone["kind"], raw: string | null | undefined, at: number | null): void {
  const text = redactAndClip(raw, SESSION_ATTRIBUTION_LIMITS.milestoneChars);
  if (!text || text.length < 4) return;
  const last = list.at(-1);
  if (last && last.kind === kind && last.text === text) return;
  list.push({ kind, text, at });
}

function pushCommand(list: string[], raw: string | null | undefined): void {
  const text = redactAndClip(raw, SESSION_ATTRIBUTION_LIMITS.commandChars);
  if (!text) return;
  if (list.at(-1) === text) return;
  list.push(text);
}

function inspectToolCall(
  name: string,
  rawInput: unknown,
  at: number | null,
  cwd: string | null,
  primaryRepo: string | null,
  out: ParsedDelta,
): void {
  const lower = name.trim().toLowerCase();
  const parsed = parseMaybeJson(rawInput);
  const obj = isRecord(parsed) ? parsed : null;

  if (lower === "apply_patch") {
    const patch = typeof parsed === "string"
      ? parsed
      : obj
        ? firstString(obj, ["patch", "input", "diff"]) ?? ""
        : "";
    for (const p of extractPatchPaths(patch)) {
      recordPath(out.paths, out.repos, p, "modified", at, cwd, primaryRepo);
    }
    return;
  }

  if (SHELL_TOOLS.has(lower)) {
    let command: string | null = null;
    if (obj) {
      command = firstString(obj, ["command", "cmd", "CommandLine", "script"]);
      if (!command && Array.isArray(obj.command ?? obj.cmd)) {
        command = ((obj.command ?? obj.cmd) as unknown[]).filter((p): p is string => typeof p === "string").join(" ").trim() || null;
      }
      const explicitCwd = firstString(obj, ["workdir", "cwd", "Cwd"]);
      if (explicitCwd) {
        recordPath(out.paths, out.repos, explicitCwd, "read", at, cwd, primaryRepo);
      }
    } else if (typeof parsed === "string" && parsed.trim()) {
      command = parsed.trim();
    }
    if (command) {
      pushCommand(out.commands, command);
      for (const p of extractShellPaths(command)) {
        recordPath(out.paths, out.repos, p, "read", at, cwd, primaryRepo);
      }
    }
    return;
  }

  if (SUBAGENT_TOOLS.has(lower)) {
    const desc = obj
      ? firstString(obj, ["description", "agentName", "Role", "name", "prompt", "Prompt"])
      : typeof parsed === "string"
        ? parsed
        : null;
    if (desc) pushMilestone(out.milestones, "subagent", `${name}: ${desc}`, at);
    return;
  }

  const rawPath = obj ? firstString(obj, ["file_path", "filePath", "path", "Path", "notebook_path", "notebookPath"]) : null;
  if (rawPath) {
    const state: "read" | "modified" = WRITE_FILE_TOOLS.has(lower) ? "modified" : READ_FILE_TOOLS.has(lower) ? "read" : "read";
    recordPath(out.paths, out.repos, rawPath, state, at, cwd, primaryRepo);
  }
}

function parseLinesIntoDelta(
  lines: readonly string[],
  harness: string,
  initialCwd: string | null,
  primaryRepo: string | null,
): ParsedDelta {
  const out: ParsedDelta = {
    cwd: initialCwd,
    model: null,
    goal: null,
    latestIntent: null,
    milestones: [],
    paths: new Map(),
    repos: new Set(primaryRepo ? [primaryRepo] : []),
    commands: [],
    blockers: [],
    lastActivityAt: null,
  };

  for (const rawLine of lines) {
    if (!rawLine || rawLine.length > MAX_LINE_BYTES) continue;
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(record)) continue;

    const ts = parseTimestampMs(record);
    if (ts !== null) {
      out.lastActivityAt = out.lastActivityAt === null ? ts : Math.max(out.lastActivityAt, ts);
    }

    const model = modelFromTailRaw(record);
    if (model) out.model = model;

    if (harness === "codex") {
      const type = typeof record.type === "string" ? record.type : "";
      const payload = isRecord(record.payload) ? record.payload : null;
      if (!payload) continue;
      if ((type === "session_meta" || type === "turn_context") && typeof payload.cwd === "string" && isAbsolute(payload.cwd)) {
        out.cwd = out.cwd ?? payload.cwd;
        const repo = inferRepoNameForPath(payload.cwd, out.cwd, primaryRepo);
        if (repo) out.repos.add(repo);
      }
      if (type === "event_msg") {
        const evType = typeof payload.type === "string" ? payload.type : "";
        if (evType === "user_message" && typeof payload.message === "string") {
          const cleaned = stripFraming(payload.message);
          if (cleaned) {
            if (!out.goal) out.goal = cleaned;
            pushMilestone(out.milestones, "user", cleaned, ts);
          }
        } else if (evType === "agent_message" && typeof payload.message === "string") {
          const cleaned = stripFraming(payload.message);
          if (cleaned) {
            out.latestIntent = cleaned;
            pushMilestone(out.milestones, "assistant", cleaned, ts);
          }
        } else if (evType === "error" || (evType === "task_complete" && isRecord(payload.error))) {
          const msg = evType === "error"
            ? firstString(payload, ["message"])
            : firstString(payload.error as Record<string, unknown>, ["message"]);
          if (msg) {
            pushMilestone(out.milestones, "error", msg, ts);
            const clipped = redactAndClip(msg, SESSION_ATTRIBUTION_LIMITS.blockerChars);
            if (clipped) out.blockers.push(clipped);
          }
        }
      } else if (type === "response_item") {
        const itemType = typeof payload.type === "string" ? payload.type : "";
        if (itemType === "message") {
          if (payload.role === "user") {
            const text = stripFraming(extractTextBlocks(payload.content, new Set(["input_text", "text"])));
            if (text) {
              if (!out.goal) out.goal = text;
              pushMilestone(out.milestones, "user", text, ts);
            }
          } else if (payload.role === "assistant") {
            const text = stripFraming(extractTextBlocks(payload.content, new Set(["output_text", "text"])));
            if (text) {
              out.latestIntent = text;
              pushMilestone(out.milestones, "assistant", text, ts);
            }
          }
        } else if (itemType === "function_call" || itemType === "custom_tool_call") {
          const name = firstString(payload, ["name"]) ?? "tool";
          inspectToolCall(name, payload.arguments ?? payload.input, ts, out.cwd, primaryRepo, out);
        }
      }
    } else if (harness === "claude") {
      if (typeof record.cwd === "string" && isAbsolute(record.cwd)) {
        out.cwd = out.cwd ?? record.cwd;
      }
      const type = typeof record.type === "string" ? record.type : "";
      if (type === "user") {
        const msg = isRecord(record.message) ? record.message : null;
        const text = stripFraming(extractTextBlocks(msg?.content ?? record.content, new Set(["text"])));
        if (text) {
          if (!out.goal) out.goal = text;
          pushMilestone(out.milestones, "user", text, ts);
        }
      } else if (type === "assistant") {
        const msg = isRecord(record.message) ? record.message : null;
        const content = msg?.content ?? record.content;
        const text = stripFraming(extractTextBlocks(content, new Set(["text"])));
        if (text) {
          out.latestIntent = text;
          pushMilestone(out.milestones, "assistant", text, ts);
        }
        if (Array.isArray(content)) {
          for (const part of content) {
            if (isRecord(part) && part.type === "tool_use" && typeof part.name === "string") {
              inspectToolCall(part.name, part.input, ts, out.cwd, primaryRepo, out);
            }
          }
        }
      } else if (type === "tool_use" && typeof (record.tool_name ?? record.name) === "string") {
        inspectToolCall(String(record.tool_name ?? record.name), record.input, ts, out.cwd, primaryRepo, out);
      } else if (type === "error" || (type === "result" && record.is_error === true)) {
        const err = isRecord(record.error) ? firstString(record.error, ["message"]) : firstString(record, ["error", "message"]);
        if (err) {
          pushMilestone(out.milestones, "error", err, ts);
          const clipped = redactAndClip(err, SESSION_ATTRIBUTION_LIMITS.blockerChars);
          if (clipped) out.blockers.push(clipped);
        }
      }
    } else if (harness === "pi") {
      if (record.type === "session" && typeof record.cwd === "string" && isAbsolute(record.cwd)) {
        out.cwd = out.cwd ?? record.cwd;
      } else if (record.type === "message" && isRecord(record.message)) {
        const msg = record.message;
        if (msg.role === "user") {
          const text = stripFraming(extractTextBlocks(msg.content, new Set(["text"])));
          if (text) {
            if (!out.goal) out.goal = text;
            pushMilestone(out.milestones, "user", text, ts);
          }
        } else if (msg.role === "assistant") {
          const text = stripFraming(extractTextBlocks(msg.content, new Set(["text"])));
          if (text) {
            out.latestIntent = text;
            pushMilestone(out.milestones, "assistant", text, ts);
          }
          if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
              if (isRecord(part) && (part.type === "toolCall" || part.type === "tool_use") && typeof part.name === "string") {
                inspectToolCall(part.name, part.arguments ?? part.input, ts, out.cwd, primaryRepo, out);
              }
            }
          }
        }
      }
    } else if (harness === "antigravity") {
      if (record.type === "USER_INPUT" && typeof record.content === "string") {
        const match = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|<ADDITIONAL_METADATA>|$)/u.exec(record.content);
        const text = (match?.[1] ?? record.content.split("<ADDITIONAL_METADATA>", 1)[0] ?? "").trim();
        if (text) {
          if (!out.goal) out.goal = text;
          pushMilestone(out.milestones, "user", text, ts);
        }
      } else if (record.type === "ASSISTANT_RESPONSE" && typeof record.content === "string") {
        const text = record.content.trim();
        if (text) {
          out.latestIntent = text;
          pushMilestone(out.milestones, "assistant", text, ts);
        }
      }
    }
  }

  return out;
}

async function readByteRange(fd: Awaited<ReturnType<typeof open>>, offset: number, length: number): Promise<string> {
  if (length <= 0) return "";
  const buffer = Buffer.alloc(length);
  let readTotal = 0;
  while (readTotal < length) {
    const { bytesRead } = await fd.read(buffer, readTotal, length - readTotal, offset + readTotal);
    if (!bytesRead) break;
    readTotal += bytesRead;
  }
  return buffer.subarray(0, readTotal).toString("utf8");
}

function mergeRankedPaths(
  existing: readonly SessionAttributionPath[],
  incoming: Map<string, SessionAttributionPath>,
): SessionAttributionPath[] {
  const merged = new Map<string, SessionAttributionPath>();
  for (const item of existing) {
    merged.set(item.path, { ...item });
  }
  for (const item of incoming.values()) {
    const prior = merged.get(item.path);
    if (prior) {
      prior.touches += item.touches;
      if (item.state === "modified") prior.state = "modified";
      if (item.lastTouchedAt !== null) {
        prior.lastTouchedAt = Math.max(prior.lastTouchedAt ?? 0, item.lastTouchedAt);
      }
      if (!prior.repo && item.repo) prior.repo = item.repo;
    } else {
      merged.set(item.path, { ...item });
    }
  }
  return [...merged.values()]
    .sort((a, b) => {
      const stateRank = (b.state === "modified" ? 1 : 0) - (a.state === "modified" ? 1 : 0);
      if (stateRank !== 0) return stateRank;
      if (b.touches !== a.touches) return b.touches - a.touches;
      const timeDiff = (b.lastTouchedAt ?? 0) - (a.lastTouchedAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return a.path.localeCompare(b.path);
    })
    .slice(0, SESSION_ATTRIBUTION_LIMITS.maxPaths);
}

export type ExtractSessionAttributionInput = {
  sessionKey: string;
  nodeId: string;
  harness: string;
  nativeSessionId: string;
  transcriptPath: string;
  parentSessionId?: string | null;
  subagentId?: string | null;
  agentNickname?: string | null;
  title?: string | null;
  links?: ObservedSessionLink[];
  cwd?: string | null;
  repoName?: string | null;
  branch?: string | null;
  headCommit?: string | null;
  modelHint?: string | null;
  activityState?: ObservedSessionActivityState;
  lastActivityAt?: number | null;
  existing?: SessionAttributionRecord | null;
  now?: number;
};

export type ExtractSessionAttributionResult = {
  record: SessionAttributionRecord;
  mode: "cache_hit" | "incremental" | "full";
};

/**
 * Read a transcript safely (O_NOFOLLOW, bounded or incremental tail delta)
 * and return an updated, redacted SessionAttributionRecord.
 */
export async function extractSessionAttribution(
  input: ExtractSessionAttributionInput,
): Promise<ExtractSessionAttributionResult> {
  const now = input.now ?? Date.now();
  const fd = await open(input.transcriptPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await fd.stat();
    if (!info.isFile()) throw new Error("attribution_source_not_file");
    const sizeBytes = info.size;
    const mtimeMs = Math.trunc(info.mtimeMs);
    const existing = input.existing ?? null;

    const primaryRepo = input.repoName ?? existing?.repoName ?? (input.cwd ? basename(input.cwd) : null);
    const baseCwd = input.cwd ?? existing?.cwd ?? null;

    // Fast path: unchanged file on disk — refresh volatile metadata only.
    if (
      existing
      && existing.transcriptPath === input.transcriptPath
      && existing.mtimeMs === mtimeMs
      && existing.sizeBytes === sizeBytes
    ) {
      const updated: SessionAttributionRecord = {
        ...existing,
        parentSessionId: input.parentSessionId ?? existing.parentSessionId,
        subagentId: input.subagentId ?? existing.subagentId,
        agentNickname: redactAndClip(input.agentNickname ?? existing.agentNickname, SESSION_ATTRIBUTION_LIMITS.nicknameChars),
        title: redactAndClip(input.title ?? existing.title, SESSION_ATTRIBUTION_LIMITS.titleChars),
        links: input.links ?? existing.links,
        repoName: primaryRepo,
        branch: input.branch ?? existing.branch,
        headCommit: input.headCommit ?? existing.headCommit,
        activityState: input.activityState ?? existing.activityState,
        lastActivityAt: input.lastActivityAt ?? existing.lastActivityAt,
        updatedAt: now,
      };
      return { record: updated, mode: "cache_hit" };
    }

    // Incremental path: file grew within bounded delta from our last watermark.
    const canIncremental = Boolean(
      existing
      && existing.transcriptPath === input.transcriptPath
      && existing.lastByteOffset > 0
      && sizeBytes > existing.lastByteOffset
      && sizeBytes - existing.lastByteOffset <= SESSION_ATTRIBUTION_LIMITS.incrementalDeltaMaxBytes,
    );

    if (canIncremental && existing) {
      const deltaText = await readByteRange(fd, existing.lastByteOffset, sizeBytes - existing.lastByteOffset);
      const lastNewline = deltaText.lastIndexOf("\n");
      const completeText = lastNewline >= 0 ? deltaText.slice(0, lastNewline + 1) : deltaText;
      const bytesConsumed = lastNewline >= 0 ? Buffer.byteLength(completeText, "utf8") : Buffer.byteLength(deltaText, "utf8");
      const delta = parseLinesIntoDelta(completeText.split(/\r?\n/u), input.harness, baseCwd, primaryRepo);

      const mergedMilestones = [...existing.milestones];
      for (const m of delta.milestones) {
        pushMilestone(mergedMilestones, m.kind, m.text, m.at);
      }
      const mergedCommands = [...existing.commands];
      for (const cmd of delta.commands) pushCommand(mergedCommands, cmd);

      const mergedRepos = new Set<string>([...existing.touchedRepos, ...delta.repos]);
      if (primaryRepo) mergedRepos.add(primaryRepo);

      const mergedPaths = mergeRankedPaths(existing.touchedPaths, delta.paths);
      const mergedBlockers = delta.blockers.length > 0
        ? [...new Set([...delta.blockers])].slice(0, SESSION_ATTRIBUTION_LIMITS.maxBlockers)
        : existing.blockers;

      const record: SessionAttributionRecord = {
        ...existing,
        parentSessionId: input.parentSessionId ?? existing.parentSessionId,
        subagentId: input.subagentId ?? existing.subagentId,
        agentNickname: redactAndClip(input.agentNickname ?? existing.agentNickname, SESSION_ATTRIBUTION_LIMITS.nicknameChars),
        model: redactAndClip(delta.model ?? input.modelHint ?? existing.model, SESSION_ATTRIBUTION_LIMITS.modelChars),
        title: redactAndClip(input.title ?? existing.title, SESSION_ATTRIBUTION_LIMITS.titleChars),
        links: input.links ?? existing.links,
        cwd: delta.cwd ?? baseCwd,
        repoName: primaryRepo,
        branch: input.branch ?? existing.branch,
        headCommit: input.headCommit ?? existing.headCommit,
        touchedRepos: [...mergedRepos].slice(0, SESSION_ATTRIBUTION_LIMITS.maxRepos),
        touchedPaths: mergedPaths,
        goal: existing.goal ?? redactAndClip(delta.goal, SESSION_ATTRIBUTION_LIMITS.goalChars),
        latestIntent: redactAndClip(delta.latestIntent, SESSION_ATTRIBUTION_LIMITS.intentChars) ?? existing.latestIntent,
        milestones: mergedMilestones.slice(-SESSION_ATTRIBUTION_LIMITS.maxMilestones),
        commands: mergedCommands.slice(-SESSION_ATTRIBUTION_LIMITS.maxCommands),
        blockers: mergedBlockers,
        activityState: input.activityState ?? existing.activityState,
        lastActivityAt: delta.lastActivityAt ?? input.lastActivityAt ?? existing.lastActivityAt ?? mtimeMs,
        mtimeMs,
        sizeBytes,
        lastByteOffset: existing.lastByteOffset + bytesConsumed,
        updatedAt: now,
      };
      return { record, mode: "incremental" };
    }

    // Bounded full/head+tail extract on first sight or large jump.
    let headTailTruncated = false;
    let lines: string[];
    if (sizeBytes <= SESSION_ATTRIBUTION_LIMITS.fullReadMaxBytes) {
      const fullText = await readByteRange(fd, 0, sizeBytes);
      lines = fullText.split(/\r?\n/u);
    } else {
      headTailTruncated = true;
      const headText = await readByteRange(fd, 0, SESSION_ATTRIBUTION_LIMITS.headReadBytes);
      const tailOffset = Math.max(0, sizeBytes - SESSION_ATTRIBUTION_LIMITS.tailReadBytes);
      const rawTail = await readByteRange(fd, tailOffset, sizeBytes - tailOffset);
      const firstNewline = rawTail.indexOf("\n");
      const snappedTail = firstNewline >= 0 ? rawTail.slice(firstNewline + 1) : rawTail;
      lines = [...headText.split(/\r?\n/u), ...snappedTail.split(/\r?\n/u)];
    }

    const parsed = parseLinesIntoDelta(lines, input.harness, baseCwd, primaryRepo);
    const repos = new Set<string>(parsed.repos);
    if (primaryRepo) repos.add(primaryRepo);

    const record: SessionAttributionRecord = {
      sessionKey: input.sessionKey,
      nodeId: input.nodeId,
      harness: input.harness,
      nativeSessionId: input.nativeSessionId,
      parentSessionId: input.parentSessionId ?? null,
      subagentId: input.subagentId ?? null,
      agentNickname: redactAndClip(input.agentNickname, SESSION_ATTRIBUTION_LIMITS.nicknameChars),
      model: redactAndClip(parsed.model ?? input.modelHint, SESSION_ATTRIBUTION_LIMITS.modelChars),
      title: redactAndClip(input.title, SESSION_ATTRIBUTION_LIMITS.titleChars),
      links: input.links ?? [],
      cwd: parsed.cwd ?? baseCwd,
      repoName: primaryRepo,
      branch: input.branch ?? null,
      headCommit: input.headCommit ?? null,
      touchedRepos: [...repos].slice(0, SESSION_ATTRIBUTION_LIMITS.maxRepos),
      touchedPaths: mergeRankedPaths([], parsed.paths),
      goal: redactAndClip(parsed.goal, SESSION_ATTRIBUTION_LIMITS.goalChars),
      latestIntent: redactAndClip(parsed.latestIntent, SESSION_ATTRIBUTION_LIMITS.intentChars),
      milestones: parsed.milestones.slice(-SESSION_ATTRIBUTION_LIMITS.maxMilestones),
      commands: parsed.commands.slice(-SESSION_ATTRIBUTION_LIMITS.maxCommands),
      blockers: [...new Set(parsed.blockers)].slice(0, SESSION_ATTRIBUTION_LIMITS.maxBlockers),
      activityState: input.activityState ?? "unknown",
      lastActivityAt: parsed.lastActivityAt ?? input.lastActivityAt ?? mtimeMs,
      transcriptPath: input.transcriptPath,
      mtimeMs,
      sizeBytes,
      lastByteOffset: sizeBytes,
      headTailTruncated,
      updatedAt: now,
    };
    return { record, mode: "full" };
  } finally {
    await fd.close();
  }
}
