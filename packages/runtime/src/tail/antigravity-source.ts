import { classifyHarnessPrompt } from "@openscout/agent-sessions/prompt-classifiers";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import type { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { emptyIfMissing } from "./discovery-directory.js";
import {
  parseAntigravityQuestions,
  unwrapAntigravityToolArgs,
} from "@openscout/agent-sessions";
import { redactDiagnosticText } from "../diagnostic-report.js";
import { oneLine } from "./tool-format.js";
import { execSystemFile } from "../system-probes/exec.js";
import { buildParentChain, classifyAttribution, commandBasename, listProcesses, processResourceFields, readCwd } from "./discover.js";
import {
  collectLiveProcessSessionIds,
  passesTailDiscoveryWindow,
  resolveTailDiscoveryLimit,
  resolveTailDiscoveryWindowMs,
  sortAndBoundDiscoveredTranscripts,
} from "./lifecycle-policy.js";
import type { DiscoveredProcess, DiscoveredTranscript, TailContext, TailDiscoveryScope, TailEvent, ParsedTailEvents, AnyTranscriptSource } from "./types.js";

/** bun:sqlite loads on first use, so the Node headless entry can bundle this module. */
function openReadonlySqlite(path: string): Database {
  const { Database: SqliteDatabase } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
  return new SqliteDatabase(path, { readonly: true, create: false });
}

const SOURCE = "antigravity";
const nativeId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

export function antigravityIdFromLogPath(path: string): string | null {
  const logs = dirname(path), generated = dirname(logs), session = dirname(generated);
  const id = basename(session);
  return basename(path) === "transcript.jsonl" && basename(logs) === "logs" &&
    basename(generated) === ".system_generated" && basename(dirname(session)) === "brain" && nativeId.test(id) ? id : null;
}

function dataRoots(): string[] {
  const configured = process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT?.trim();
  if (configured) return [configured];
  const home = homedir();
  return [
    join(home, ".gemini", "antigravity-cli"),
    join(home, ".gemini", "antigravity"),
    join(home, ".gemini", "antigravity-ide"),
  ];
}

function surfaceForRoot(root: string): DiscoveredTranscript["surface"] {
  const name = basename(root);
  if (name === "antigravity-cli") return "cli";
  if (name === "antigravity") return "desktop";
  if (name === "antigravity-ide") return "ide";
  return null;
}

function workspace(uris: unknown): string | null {
  if (typeof uris !== "string" || !uris.trim()) return null;
  try {
    const paths: unknown = JSON.parse(uris);
    if (Array.isArray(paths)) {
      for (const uri of paths) {
        if (typeof uri === "string" && uri.startsWith("file://")) return fileURLToPath(uri);
      }
    }
  } catch { /* An unknown workspace leaves the session unassigned. */ }
  return null;
}

function isTruthySqliteFlag(value: unknown): boolean {
  return value === 1 || value === true || value === "1" || value === "true";
}

/**
 * Open `conversation_summaries.db` read-only. If the directory is read-only or
 * sandboxed so SQLite cannot create WAL `-shm` sidecars (`SQLITE_CANTOPEN`),
 * fall back unconditionally to `?immutable=1`.
 */
function openSummaryDatabase(root: string): Database | null {
  const path = join(root, "conversation_summaries.db");
  if (!existsSync(path)) return null;
  for (const filename of [path, `${pathToFileURL(path).href}?immutable=1`]) {
    try {
      return openReadonlySqlite(filename);
    } catch {
      /* Try immutable URI fallback next. */
    }
  }
  return null;
}

type SummaryRecord = Record<string, unknown>;

function readRootSummaries(root: string): Map<string, SummaryRecord> {
  const out = new Map<string, SummaryRecord>();
  const db = openSummaryDatabase(root);
  if (!db) return out;
  try {
    const rows = db.query("SELECT * FROM conversation_summaries").all() as SummaryRecord[];
    for (const row of rows) {
      const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (nativeId.test(id)) out.set(id, row);
    }
  } catch {
    /* A missing, locked or incompatible index does not block reading files on disk. */
  } finally {
    db.close();
  }
  return out;
}

function readSingleSummary(root: string, id: string): SummaryRecord | null {
  const db = openSummaryDatabase(root);
  if (!db) return null;
  try {
    const row = db.query("SELECT * FROM conversation_summaries WHERE conversation_id = ?").get(id) as SummaryRecord | null;
    return row ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function canonicalTranscriptPath(root: string, id: string): string {
  return join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
}

function projectSummaryFields(
  id: string,
  meta: SummaryRecord | null | undefined,
): {
  title: string | null;
  cwd: string | null;
  project: string;
  status: DiscoveredTranscript["status"];
  statusUpdatedAt: number | null;
  parentSessionId: string | null;
  subagentId: string | null;
  agentName: string | null;
  summaryModifiedMs: number | null;
} {
  if (!meta) {
    return {
      title: null,
      cwd: null,
      project: "",
      status: null,
      statusUpdatedAt: null,
      parentSessionId: null,
      subagentId: null,
      agentName: null,
      summaryModifiedMs: null,
    };
  }
  const title = typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : null;
  const cwd = workspace(meta.workspace_uris);
  const project = cwd ? basename(cwd) : "";
  const killed = isTruthySqliteFlag(meta.killed);
  const hasWaitingSteps = isTruthySqliteFlag(meta.has_waiting_steps);
  const notFullyIdle = isTruthySqliteFlag(meta.not_fully_idle);
  const rawStatus = typeof meta.status === "string" ? meta.status.trim() : "";
  const status: DiscoveredTranscript["status"] = !killed && hasWaitingSteps
    ? "waiting"
    : !killed && (rawStatus === "CASCADE_RUN_STATUS_RUNNING" || rawStatus === "CASCADE_RUN_STATUS_BUSY" || notFullyIdle)
      ? "busy"
      : killed || rawStatus === "CASCADE_RUN_STATUS_IDLE"
        ? "idle"
        : null;
  const parsedTime = typeof meta.last_modified_time === "string"
    ? Date.parse(meta.last_modified_time)
    : Number.NaN;
  const summaryModifiedMs = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : null;
  const statusUpdatedAt = status && summaryModifiedMs !== null ? summaryModifiedMs : null;

  const rawParent = (typeof meta.parent_conversation_id === "string" && meta.parent_conversation_id.trim())
    || (typeof meta.spawner_conversation_id === "string" && meta.spawner_conversation_id.trim())
    || "";
  const parentSessionId = rawParent && nativeId.test(rawParent) && rawParent.toLowerCase() !== id.toLowerCase()
    ? rawParent
    : null;
  const subagentId = parentSessionId ? id : null;
  const agentName = typeof meta.agent_name === "string" && meta.agent_name.trim()
    ? meta.agent_name.trim()
    : null;

  return {
    title,
    cwd,
    project,
    status,
    statusUpdatedAt,
    parentSessionId,
    subagentId,
    agentName,
    summaryModifiedMs,
  };
}

function buildConversationRow(input: {
  root: string;
  id: string;
  meta: SummaryRecord | null | undefined;
  jsonlStat: { mtimeMs: number; size: number } | null;
  convDbStat: { mtimeMs: number; size: number } | null;
  isOpen: boolean;
  now: number;
}): DiscoveredTranscript | null {
  const { root, id, meta, jsonlStat, convDbStat, isOpen, now } = input;
  if (!nativeId.test(id)) return null;
  const projected = projectSummaryFields(id, meta);
  const hasJsonl = Boolean(jsonlStat && jsonlStat.size > 0);
  const hasConvDb = Boolean(convDbStat && convDbStat.size > 0);
  const isLiveStatus = projected.status === "busy" || projected.status === "waiting";

  // Exclude unstarted `+ New Chat` empty drafts and summary rows whose backing
  // files were deleted on disk once idle and closed.
  if (!hasJsonl && !hasConvDb && !isOpen && !isLiveStatus) {
    return null;
  }

  // The JSONL transcript is the primary activity clock once flushed; before it
  // flushes, fall back to the per-conversation SQLite DB or summary timestamp.
  const mtimeMs = hasJsonl
    ? jsonlStat!.mtimeMs
    : convDbStat?.mtimeMs ?? projected.summaryModifiedMs ?? now;

  return {
    source: SOURCE,
    sessionId: id,
    transcriptPath: canonicalTranscriptPath(root, id),
    title: projected.title,
    agentName: projected.agentName,
    parentSessionId: projected.parentSessionId,
    subagentId: projected.subagentId,
    cwd: projected.cwd,
    project: projected.project,
    harness: "unattributed",
    status: projected.status,
    statusUpdatedAt: projected.statusUpdatedAt,
    isOpen,
    surface: surfaceForRoot(root),
    ...(hasJsonl ? {} : { transcriptPending: true }),
    mtimeMs,
    size: hasJsonl ? jsonlStat!.size : 0,
  };
}

function preferDiscoveredRow(candidate: DiscoveredTranscript, existing: DiscoveredTranscript): boolean {
  if (Boolean(candidate.isOpen) !== Boolean(existing.isOpen)) return Boolean(candidate.isOpen);
  if (Boolean(!candidate.transcriptPending) !== Boolean(!existing.transcriptPending)) {
    return !candidate.transcriptPending;
  }
  return candidate.mtimeMs > existing.mtimeMs;
}

function discover(processes: DiscoveredProcess[], scope: TailDiscoveryScope = "shallow"): DiscoveredTranscript[] {
  const now = Date.now();
  const windowMs = resolveTailDiscoveryWindowMs(scope);
  const limit = resolveTailDiscoveryLimit(scope);
  const lockedIds = collectLiveProcessSessionIds(processes, SOURCE);
  const byId = new Map<string, DiscoveredTranscript>();

  for (const root of dataRoots()) {
    const jsonlById = new Map<string, { mtimeMs: number; size: number }>();
    const convDbById = new Map<string, { mtimeMs: number; size: number }>();
    const candidateIds = new Set<string>();

    let brainEntries;
    try { brainEntries = readdirSync(join(root, "brain"), { withFileTypes: true }); }
    catch (error) { brainEntries = emptyIfMissing(error); }
    for (const entry of brainEntries) {
      if (!entry.isDirectory() || !nativeId.test(entry.name)) continue;
      const stat = statSync(canonicalTranscriptPath(root, entry.name), { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size > 0) {
        jsonlById.set(entry.name, { mtimeMs: stat.mtimeMs, size: stat.size });
        candidateIds.add(entry.name);
      }
    }

    let convEntries;
    try { convEntries = readdirSync(join(root, "conversations"), { withFileTypes: true }); }
    catch (error) { convEntries = emptyIfMissing(error); }
    for (const entry of convEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".db")) continue;
      const id = basename(entry.name, ".db");
      if (!nativeId.test(id)) continue;
      const stat = statSync(join(root, "conversations", entry.name), { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size > 0) {
        convDbById.set(id, { mtimeMs: stat.mtimeMs, size: stat.size });
        candidateIds.add(id);
      }
    }

    const summaryById = readRootSummaries(root);
    for (const id of summaryById.keys()) candidateIds.add(id);

    const presenceDir = join(root, "presence");
    for (const id of lockedIds) {
      if (nativeId.test(id) && existsSync(join(presenceDir, `${id}.lock`))) {
        candidateIds.add(id);
      }
    }

    for (const id of candidateIds) {
      const isOpen = lockedIds.has(id);
      const row = buildConversationRow({
        root,
        id,
        meta: summaryById.get(id),
        jsonlStat: jsonlById.get(id) ?? null,
        convDbStat: convDbById.get(id) ?? null,
        isOpen,
        now,
      });
      if (!row) continue;
      if (!passesTailDiscoveryWindow({ mtimeMs: row.mtimeMs, windowMs, now, status: row.status, isOpen: row.isOpen })) {
        continue;
      }
      const existing = byId.get(id);
      if (!existing || preferDiscoveredRow(row, existing)) {
        byId.set(id, row);
      }
    }
  }

  return sortAndBoundDiscoveredTranscripts([...byId.values()], limit);
}

function isAntigravityProcess(command: string): boolean {
  const base = commandBasename(command).toLowerCase();
  if (base === "agy" || base === "antigravity") return true;
  return (base === "language_server" || base.startsWith("language_server_"))
    && command.toLowerCase().includes("antigravity");
}

async function processes(): Promise<DiscoveredProcess[]> {
  const all = await listProcesses();
  const clients = all.filter(p => isAntigravityProcess(p.command));
  if (!clients.length) return [];
  const byPid = new Map(all.map(p => [p.pid, p]));
  const presenceDirs = new Set(dataRoots().map(root => join(root, "presence")).filter(dir => existsSync(dir)));
  const held = new Map<number, Set<string>>();
  // Old lock files can survive an exit. Only an open native lock identifies this process's session.
  if (presenceDirs.size > 0) {
    try {
      const { stdout } = await execSystemFile("lsof", ["-nP", "-p", clients.map(p => p.pid).join(","), "-Fpn"],
        { timeoutMs: 1500, maxStdoutBytes: 512 * 1024 });
      let pid = 0;
      for (const field of stdout.split("\n")) {
        if (field.startsWith("p")) pid = Number(field.slice(1));
        if (!pid || !field.startsWith("n") || !presenceDirs.has(dirname(field.slice(1))) || !field.endsWith(".lock")) continue;
        const id = basename(field.slice(1), ".lock");
        if (!nativeId.test(id)) continue;
        const ids = held.get(pid) ?? new Set<string>();
        ids.add(id);
        held.set(pid, ids);
      }
    } catch { /* No lock evidence: report the client without binding it to a conversation. */ }
  }
  return Promise.all(clients.map(async p => {
    const parentChain = buildParentChain(p.pid, byPid);
    const ids = held.get(p.pid);
    const sortedIds = ids && ids.size > 0 ? [...ids].sort() : null;
    const base = commandBasename(p.command);
    return {
      pid: p.pid,
      ppid: p.ppid,
      command: base.toLowerCase() === "agy" ? "agy" : base,
      etime: p.etime,
      ...processResourceFields(p),
      cwd: await readCwd(p.pid, p.etime),
      harness: classifyAttribution(parentChain),
      parentChain,
      source: SOURCE,
      nativeSessionId: sortedIds?.length === 1 ? sortedIds[0]! : null,
      nativeSessionIds: sortedIds,
    };
  }));
}

type ToolDiffSummary = { add: number; del: number; preview: string };

function cleanStr(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cleanInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function singleLine(value: string, max = 240): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function computeEditDiff(target: string, replacement: string): ToolDiffSummary | undefined {
  const oldLines = target.split(/\r?\n/u);
  const newLines = replacement.split(/\r?\n/u);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const removed = oldLines.slice(prefix, oldEnd);
  const added = newLines.slice(prefix, newEnd);
  if (removed.length === 0 && added.length === 0) return undefined;
  const preview = [
    ...removed.slice(0, 8).map((line) => `-${line.slice(0, 160)}`),
    ...added.slice(0, 8).map((line) => `+${line.slice(0, 160)}`),
  ].join("\n");
  return { add: added.length, del: removed.length, preview };
}

function computeWriteDiff(fileContent: string): ToolDiffSummary | undefined {
  if (!fileContent) return undefined;
  const lines = fileContent.split(/\r?\n/u);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return undefined;
  const preview = lines.slice(0, 10).map((line) => `+${line.slice(0, 160)}`).join("\n");
  return { add: lines.length, del: 0, preview };
}

const SAFE_MCP_HINT_KEYS = [
  "query",
  "sessionRef",
  "target",
  "agent",
  "path",
  "uri",
  "Uri",
  "where",
  "channel",
  "id",
] as const;

function formatAntigravityToolEvent(
  rawName: string,
  rawArgs: unknown,
): { summary: string; raw: Record<string, unknown> } {
  const name = rawName.trim();
  const lower = name.toLowerCase();
  const args = unwrapAntigravityToolArgs(rawArgs);
  const path = cleanStr(args.Path)
    ?? cleanStr(args.TargetFile)
    ?? cleanStr(args.file_path)
    ?? cleanStr(args.path);

  switch (lower) {
    case "run_command":
    case "shell_exec": {
      const command = cleanStr(args.CommandLine) ?? cleanStr(args.command);
      const description = cleanStr(args.toolSummary) ?? cleanStr(args.description);
      const bypass = args.BypassSandbox === true || args.BypassSandbox === "true";
      const summary = command
        ? singleLine(command, 400)
        : description
          ? `Bash ${singleLine(description, 300)}`
          : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: "Bash",
          toolName: name,
          ...(command ? { command: command.slice(0, 1000), arg: singleLine(command, 400) } : description ? { arg: singleLine(description, 300) } : {}),
          ...(description ? { description: singleLine(description, 300) } : {}),
          ...(bypass ? { bypassSandbox: true } : {}),
        },
      };
    }
    case "read_file":
    case "view_file": {
      const startLine = cleanInt(args.StartLine);
      const endLine = cleanInt(args.EndLine);
      const range = startLine && endLine ? `:${startLine}-${endLine}` : startLine ? `:${startLine}` : "";
      const arg = path ? `${path}${range}` : null;
      const summary = arg ? `Read ${arg}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: "Read",
          toolName: name,
          ...(path ? { path } : {}),
          ...(arg ? { arg } : {}),
          ...(startLine ? { startLine } : {}),
          ...(endLine ? { endLine } : {}),
        },
      };
    }
    case "edit_file":
    case "file_change":
    case "code_action": {
      const target = typeof args.Target === "string" ? args.Target : null;
      const replacement = typeof args.Replacement === "string" ? args.Replacement : null;
      const diff = target !== null && replacement !== null ? computeEditDiff(target, replacement) : undefined;
      const summary = path ? `Edit ${path}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: "Edit",
          toolName: name,
          ...(path ? { path, arg: path } : {}),
          ...(diff ? { diff } : {}),
        },
      };
    }
    case "write_file": {
      const fileContent = typeof args.Content === "string" ? args.Content : null;
      const diff = fileContent !== null ? computeWriteDiff(fileContent) : undefined;
      const summary = path ? `Write ${path}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: "Write",
          toolName: name,
          ...(path ? { path, arg: path } : {}),
          ...(diff ? { diff } : {}),
        },
      };
    }
    case "search_web": {
      const query = cleanStr(args.query);
      const domain = cleanStr(args.domain);
      const arg = query ? (domain ? `${query} (${domain})` : query) : null;
      const summary = arg ? `WebSearch ${singleLine(arg, 300)}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: "WebSearch",
          toolName: name,
          ...(arg ? { arg: singleLine(arg, 300) } : {}),
          ...(domain ? { domain } : {}),
        },
      };
    }
    case "read_url_content":
    case "open_browser_url": {
      const url = cleanStr(args.Url) ?? cleanStr(args.url);
      const summary = url ? `WebFetch ${url}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: "WebFetch",
          toolName: name,
          ...(url ? { arg: url } : {}),
        },
      };
    }
    case "call_mcp_tool":
    case "mcp_tool": {
      const server = cleanStr(args.ServerName);
      const mcpTool = cleanStr(args.ToolName);
      const mcpArgs = unwrapAntigravityToolArgs(args.Arguments);
      let hint: string | null = null;
      for (const key of SAFE_MCP_HINT_KEYS) {
        const candidate = cleanStr(mcpArgs[key]);
        if (candidate) {
          hint = singleLine(candidate, 200);
          break;
        }
      }
      const toolId = server && mcpTool
        ? `mcp__${server}__${mcpTool}`
        : mcpTool
          ? `mcp__${mcpTool}`
          : name;
      const summary = hint ? `${toolId} ${hint}` : toolId;
      return {
        summary,
        raw: {
          content: summary,
          tool: toolId,
          toolName: name,
          ...(server ? { mcpServer: server } : {}),
          ...(mcpTool ? { mcpTool } : {}),
          ...(hint ? { arg: hint } : {}),
        },
      };
    }
    case "read_resource":
    case "list_resources": {
      const server = cleanStr(args.ServerName);
      const uri = cleanStr(args.Uri);
      const arg = uri ? (server ? `${server}:${uri}` : uri) : server;
      const tool = lower === "list_resources" ? "LS" : "Read";
      const summary = arg ? `${tool} ${arg}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool,
          toolName: name,
          ...(arg ? { arg } : {}),
        },
      };
    }
    case "invoke_subagent": {
      const role = cleanStr(args.Role) ?? cleanStr(args.TypeName);
      const prompt = cleanStr(args.Prompt);
      const arg = [role, prompt ? singleLine(prompt, 140) : null].filter(Boolean).join(" · ") || null;
      const summary = arg ? `Agent ${arg}` : "Agent subagent";
      return {
        summary,
        raw: {
          content: summary,
          tool: "Agent",
          toolName: name,
          ...(arg ? { arg } : {}),
        },
      };
    }
    case "define_subagent":
    case "manage_subagents":
    case "send_message": {
      const head = cleanStr(args.Name) ?? cleanStr(args.Action) ?? cleanStr(args.Recipient);
      const body = cleanStr(args.Description) ?? cleanStr(args.Message);
      const arg = [head, body ? singleLine(body, 120) : null].filter(Boolean).join(" · ") || null;
      const summary = arg ? `Agent ${arg}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: "Agent",
          toolName: name,
          ...(arg ? { arg } : {}),
        },
      };
    }
    case "update_steps": {
      const rawSteps = Array.isArray(args.steps) ? args.steps : [];
      const cleanSteps = rawSteps
        .slice(0, 12)
        .flatMap((entry): Array<{ title: string; status: string }> => {
          const item = unwrapAntigravityToolArgs(entry);
          const title = cleanStr(item.title);
          const status = cleanStr(item.status) ?? "pending";
          return title ? [{ title: singleLine(title, 120), status }] : [];
        });
      const done = cleanSteps.filter((item) => item.status === "done").length;
      const active = cleanSteps.find((item) => item.status === "in_progress")
        ?? cleanSteps.find((item) => item.status !== "done")
        ?? cleanSteps.at(-1);
      const arg = cleanSteps.length > 0
        ? `${done}/${cleanSteps.length}${active ? ` · ${active.title}` : ""}`
        : null;
      const summary = arg ? `TodoWrite ${arg}` : "TodoWrite steps";
      return {
        summary,
        raw: {
          content: summary,
          tool: "TodoWrite",
          toolName: name,
          ...(arg ? { arg } : {}),
          ...(cleanSteps.length ? { steps: cleanSteps } : {}),
        },
      };
    }
    case "ask_question": {
      const questions = parseAntigravityQuestions(args.questions);
      const first = questions[0]?.question ?? cleanStr(args.question);
      const arg = first ? singleLine(first, 240) : null;
      const summary = arg ? `AskUserQuestion ${arg}` : "AskUserQuestion";
      return {
        summary,
        raw: {
          content: summary,
          tool: "AskUserQuestion",
          toolName: name,
          ...(arg ? { arg } : {}),
          ...(questions.length ? { questions } : {}),
        },
      };
    }
    case "manage_task":
    case "schedule":
    case "run_workflow":
    case "swarm": {
      const action = cleanStr(args.Action) ?? cleanStr(args.action) ?? cleanStr(args.Description) ?? cleanStr(args.Prompt);
      const target = cleanStr(args.TaskId) ?? cleanStr(args.name) ?? cleanStr(args.ScriptPath) ?? cleanStr(args.CronExpression);
      const arg = [action, target].filter(Boolean).map((item) => singleLine(item!, 120)).join(" · ") || null;
      const summary = arg ? `${name} ${arg}` : name;
      return {
        summary,
        raw: {
          content: summary,
          tool: name,
          toolName: name,
          ...(arg ? { arg } : {}),
        },
      };
    }
    default: {
      const searchDir = path
        ?? cleanStr(args.SearchPath)
        ?? cleanStr(args.SearchDirectory)
        ?? cleanStr(args.DirectoryPath);
      const query = cleanStr(args.Query) ?? cleanStr(args.Pattern) ?? cleanStr(args.query) ?? cleanStr(args.pattern);
      if (query) {
        const arg = searchDir ? `${singleLine(query, 120)} ${searchDir}` : singleLine(query, 200);
        const summary = `Grep ${arg}`;
        return { summary, raw: { content: summary, tool: "Grep", toolName: name, arg } };
      }
      if (searchDir) {
        const tool = /list|dir/iu.test(name) ? "LS" : "Read";
        const summary = `${tool} ${searchDir}`;
        return { summary, raw: { content: summary, tool, toolName: name, path: searchDir, arg: searchDir } };
      }
      return { summary: name, raw: { content: name, tool: name } };
    }
  }
}

function makeTailEvent(
  ctx: TailContext,
  id: string,
  ts: number,
  sessionId: string,
  kind: TailEvent["kind"],
  summary: string,
  raw: Record<string, unknown>,
): TailEvent {
  return {
    id,
    ts,
    sessionId,
    source: SOURCE,
    kind,
    summary: summary.slice(0, 500),
    raw,
    pid: ctx.process.pid,
    parentPid: ctx.process.ppid || null,
    cwd: ctx.transcript.cwd ?? "",
    project: ctx.transcript.project,
    harness: ctx.process.harness,
  };
}

type ToolCall = { id: string; name: string; summary: string };

// Keep only fields that describe the action. Edit bodies, MCP payloads and
// private planner fields are not part of a displayed tool call.
const actionKeys = [
  "CommandLine", "Path", "StartLine", "EndLine", "ByteOffset", "ToolName", "ServerName",
  "query", "domain", "Action", "TaskId", "Recipient", "Role", "ImageName", "CronExpression", "toolSummary",
] as const;

function cleanToolText(text: string): string {
  return redactDiagnosticText(redactSecrets(text));
}

// Plain Tail describes the outcome. File bodies, arbitrary stdout and MCP
// response payloads belong in the bounded, scrubbed raw details.
function resultSummary(name: string, status: string, output: string, error: string): string {
  if (status === "RUNNING") return "running";
  if (status === "ERROR") {
    const reason = /\b(?:ENOENT|EACCES|ETIMEDOUT|missing file|file not found|permission denied)\b/iu.exec(error || output);
    return reason ? `error · ${reason[0]}` : "error";
  }
  if (name === "run_command") {
    const command = /^Command exited with code (-?\d+)\.\s*(?:Command output:\s*)?/u.exec(output);
    if (command) {
      const stdout = output.slice(command[0].length).trim();
      if (!stdout) return `exit ${command[1]}`;
      const lines = stdout.split("\n");
      const diff = /^(?:\d+ files? changed)(?:, \d+ (?:insertions?\(\+\)|deletions?\(-\))){0,2}$/u.exec(lines.at(-1)!.trim());
      return `exit ${command[1]} · ${diff?.[0] ?? `${lines.length} output line${lines.length === 1 ? "" : "s"}`}`;
    }
  }
  if (name === "read_file") {
    const range = /^Showing lines (\d+)-(\d+)\b/u.exec(output);
    if (range) return `read lines ${range[1]}–${range[2]}`;
  }
  if (name === "edit_file") {
    const edits = /^Made (\d+) replacements?\b/u.exec(output);
    if (edits) return `${edits[1]} replacement${edits[1] === "1" ? "" : "s"}`;
  }
  if (name === "write_file" && output.startsWith("Created file")) return "created file";
  return status === "DONE" ? "done" : "result received";
}

function describeCall(name: string, args: Record<string, unknown>) {
  const input: Record<string, string | number> = {};
  for (const key of actionKeys) {
    const value = args[key];
    if (typeof value === "string") input[key] = cleanToolText(value);
    else if (typeof value === "number" && Number.isFinite(value)) input[key] = value;
  }
  let subject = input.CommandLine ?? input.Path ?? input.query ?? input.Action ?? input.Recipient
    ?? input.Role ?? input.ImageName ?? input.CronExpression ?? input.toolSummary;
  if (input.ToolName) subject = [input.ServerName, input.ToolName].filter(Boolean).join(".");
  if (input.Path && input.StartLine != null) {
    subject = `${input.Path}:${input.StartLine}${input.EndLine != null ? `-${input.EndLine}` : ""}`;
  }
  return { input, summary: subject ? oneLine(`${name} · ${subject}`) : name };
}

const MAX_EXPANDED_QUOTES = 8;
const MAX_EXPANDED_QUOTE_TOTAL_CHARS = 1_200;

function extractPickedQuotes(content: string): Array<string | null> {
  const metaMatch = /<ADDITIONAL_METADATA>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/u.exec(content);
  if (!metaMatch?.[1]) return [];
  const meta = metaMatch[1];
  const quotes: Array<string | null> = [];
  const blockPattern = /Picked\s+(?:<[^>]+>|[\w:-]+)\s+element\b[\s\S]*?(?=Picked\s+(?:<[^>]+>|[\w:-]+)\s+element\b|$)/giu;
  for (const match of meta.matchAll(blockPattern)) {
    const block = match[0];
    const nameMatch = /\baccessible[ \t]+name:[ \t]*([^\r\n]*)/iu.exec(block);
    let quote = (nameMatch?.[1] ?? "").trim();
    if (
      quote.length >= 2
      && ((quote.startsWith('"') && quote.endsWith('"') && !quote.slice(1, -1).includes('"'))
        || (quote.startsWith("'") && quote.endsWith("'") && !quote.slice(1, -1).includes("'")))
    ) {
      quote = quote.slice(1, -1).trim();
    }
    quotes.push(quote ? singleLine(redactSecrets(quote), 240) : null);
  }
  return quotes;
}

function expandAntigravityQuotes(text: string, content: string): string {
  if (!text.includes("@[Quote]")) return text;
  const quotes = extractPickedQuotes(content);
  if (quotes.length === 0) return text;
  let index = 0;
  let expandedCount = 0;
  let expandedChars = 0;
  return text.replace(/@\[Quote\]/gu, () => {
    const quote = quotes[index] ?? null;
    index += 1;
    if (!quote || expandedCount >= MAX_EXPANDED_QUOTES) return "@[Quote]";
    if (expandedChars + quote.length > MAX_EXPANDED_QUOTE_TOTAL_CHARS) return "@[Quote]";
    expandedCount += 1;
    expandedChars += quote.length;
    return `> ${quote}`;
  });
}

function parseLine(line: string, ctx: TailContext): ParsedTailEvents {
  let step;
  try { step = JSON.parse(line); } catch { return null; }
  if (!step || !Number.isSafeInteger(step.step_index) || step.step_index < 0) return null;
  const ts = Date.parse(step.created_at);
  const sessionId = ctx.transcript.sessionId;
  if (!sessionId || !Number.isFinite(ts)) return null;
  const content = typeof step.content === "string" ? step.content.trim() : "";
  const id = `${SOURCE}:${sessionId}:${step.step_index}`;
  const event = (kind: TailEvent["kind"], summary: string, raw: unknown, eventId = id): TailEvent => ({
    id: eventId, ts, sessionId, source: SOURCE, kind, summary: stripVTControlCharacters(redactSecrets(summary)).slice(0, 500), raw,
    pid: ctx.process.pid, parentPid: ctx.process.ppid || null,
    cwd: ctx.transcript.cwd ?? "", project: ctx.transcript.project, harness: ctx.process.harness,
  });

  // The N tool calls in a planner step own the next N native step indexes.
  // Key by index so a missing line cannot shift a result onto another call.
  const state = ctx.state;
  if (state && step.type !== "GENERIC") delete state.pendingAntigravityCalls;
  switch (step.type) {
    case "USER_INPUT": {
      if (step.source !== "USER_EXPLICIT") return null;
      const request = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|<ADDITIONAL_METADATA>|$)/u.exec(content);
      const rawText = (request?.[1] ?? content.split("<ADDITIONAL_METADATA>", 1)[0]).trim();
      const text = expandAntigravityQuotes(rawText, content);
      if (!text) return null;
      const prompt = classifyHarnessPrompt(SOURCE, text);
      const row = event("user", prompt?.words ?? text, { content: text });
      return prompt ? { ...row, prompt } : row;
    }
    case "PLANNER_RESPONSE": {
      const events = content ? [event("assistant", content, { content })] : [];
      if (!Array.isArray(step.tool_calls)) return events;
      const pending = new Map<number, ToolCall>();
      for (const [i, call] of step.tool_calls.entries()) {
        if (typeof call?.name !== "string" || !call.name.trim()) continue;
        const name = redactSecrets(call.name.trim());
        const unwrapped = unwrapAntigravityToolArgs(call.args ?? {});
        const { summary, input } = describeCall(name, unwrapped);
        const structured = formatAntigravityToolEvent(name, call.args ?? {});
        // Preserve the existing cursor on the first visible event of a step.
        const callId = events.length ? `${id}:call:${String(i).padStart(6, "0")}` : id;
        pending.set(step.step_index + i + 1, { id: callId, name, summary });
        events.push(event("tool", summary, { ...structured.raw, tool_name: name, tool_use_id: callId, input }, callId));
      }
      if (state) state.pendingAntigravityCalls = pending;
      return events;
    }
    case "GENERIC": {
      // Tool results are MODEL steps with a native timestamp envelope. A
      // bounded replay can start here, before the planner line is available.
      if (step.source !== "MODEL" || !/^Created At: \d{4}-\d{2}-\d{2}T/u.test(content)) return null;
      const pending = state?.pendingAntigravityCalls as Map<number, ToolCall> | undefined;
      const call = pending?.get(step.step_index);
      pending?.delete(step.step_index);
      const body = content.replace(/^(?:(?:Created|Completed) At: [^\n]*(?:\n|$))+/u, "").trim();
      const output = cleanToolText(body);
      const error = typeof step.error === "string" ? cleanToolText(step.error) : "";
      const status = typeof step.status === "string" ? step.status : "";
      const name = call?.name ?? "tool";
      const preview = resultSummary(name, status, output, error);
      return event("tool-result", `${name} → ${preview}`, {
        status, output, ...(error && { error }), ...(call && { tool_name: name, tool_use_id: call.id, call: call.summary }),
      });
    }
    case "ERROR_MESSAGE": {
      const text = typeof step.error === "string" ? step.error : "Antigravity reported an error";
      return event("system", text, { content: text });
    }
    default: return null;
  }
}

export const AntigravitySource: AnyTranscriptSource = {
  name: SOURCE, discoverProcesses: processes, discoverTranscripts: discover, parseLine,
  findTranscript(id) {
    const trimmed = id.trim();
    if (!nativeId.test(trimmed)) return null;
    const now = Date.now();
    let best: DiscoveredTranscript | null = null;
    for (const root of dataRoots()) {
      const jsonlStat = statSync(canonicalTranscriptPath(root, trimmed), { throwIfNoEntry: false });
      const convDbStat = statSync(join(root, "conversations", `${trimmed}.db`), { throwIfNoEntry: false });
      const meta = readSingleSummary(root, trimmed);
      const row = buildConversationRow({
        root,
        id: trimmed,
        meta,
        jsonlStat: jsonlStat?.isFile() ? { mtimeMs: jsonlStat.mtimeMs, size: jsonlStat.size } : null,
        convDbStat: convDbStat?.isFile() ? { mtimeMs: convDbStat.mtimeMs, size: convDbStat.size } : null,
        isOpen: false,
        now,
      });
      if (row && (!best || preferDiscoveredRow(row, best))) {
        best = row;
      }
    }
    return best;
  },
};
