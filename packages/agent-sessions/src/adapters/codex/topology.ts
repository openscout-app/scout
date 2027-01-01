import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type {
  ObservedHarnessAgent,
  ObservedHarnessGroup,
  ObservedHarnessRelationship,
  ObservedHarnessSourceRef,
  ObservedHarnessTask,
  ObservedHarnessTopology,
} from "../../protocol/primitives.js";
import {
  BoundedFileCache,
  extractJsonStringProperty,
  hasAnyBuffer,
  hasUnescapedToken,
  scanJsonHeaderFields,
  runScan,
  runScanAsync,
  streamJsonlLineSteps,
} from "../jsonl-stream.js";

export type CodexObservedTopologyOptions = {
  cwd?: string;
  homeDir?: string;
  sessionsRoot?: string;
  threadId?: string | null;
  threadPath?: string | null;
  sessionName?: string;
  maxRolloutFiles?: number;
  now?: () => Date;
  /** Local inputs selected by this scan, including empty logs. */
  onTranscript?: (path: string) => void;
  /** Reuse only until a directory event or change to a non-selected file. */
  rolloutWindow?: CodexRolloutWindow;
};

const TOPOLOGY_SCHEMA_VERSION = "openscout.observed-harness-topology.v1" as const;
const CODEX_TOPOLOGY_SOURCE = "codex-subagents";

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Codex writes permission checks as child rollouts. Only session metadata identifies them. */
export function isCodexGuardianReview(payload: unknown): boolean {
  if (!isObject(payload)) return false;
  if (payload.thread_source === "guardian_review") return true;
  if (!isObject(payload.source)) return false;
  const subagent = payload.source.subagent ?? payload.source.sub_agent;
  return isObject(subagent) && subagent.other === "guardian";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function stableSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function sourceRefId(kind: string, value: string): string {
  return `${kind}:${stableSegment(value)}`;
}

function statIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function statIsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function stripTomlComment(line: string): string {
  let inQuote = false;
  let quote = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if ((char === "\"" || char === "'") && line[index - 1] !== "\\") {
      if (!inQuote) {
        inQuote = true;
        quote = char;
      } else if (quote === char) {
        inQuote = false;
        quote = "";
      }
    }
    if (char === "#" && !inQuote) {
      return line.slice(0, index);
    }
  }
  return line;
}

function parseTomlScalar(value: string): string | number | boolean | string[] {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1)
      .split(",")
      .map((entry) => String(parseTomlScalar(entry.trim())))
      .filter(Boolean);
  }
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) return numeric;
  return trimmed;
}

function parseTomlKeyValues(raw: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let activeMultilineKey: string | null = null;
  let activeMultilineValue: string[] = [];

  for (const originalLine of raw.split(/\r?\n/)) {
    if (activeMultilineKey) {
      const endIndex = originalLine.indexOf('"""');
      if (endIndex === -1) {
        activeMultilineValue.push(originalLine);
        continue;
      }
      activeMultilineValue.push(originalLine.slice(0, endIndex));
      result[activeMultilineKey] = activeMultilineValue.join("\n");
      activeMultilineKey = null;
      activeMultilineValue = [];
      continue;
    }

    const line = stripTomlComment(originalLine).trim();
    if (!line || line.startsWith("[")) {
      continue;
    }

    const match = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/u.exec(line);
    if (!match) {
      continue;
    }

    const key = match[1] ?? "";
    const rawValue = match[2] ?? "";
    if (rawValue.startsWith('"""')) {
      const afterStart = rawValue.slice(3);
      const endIndex = afterStart.indexOf('"""');
      if (endIndex === -1) {
        activeMultilineKey = key;
        activeMultilineValue = [afterStart];
      } else {
        result[key] = afterStart.slice(0, endIndex);
      }
      continue;
    }

    result[key] = parseTomlScalar(rawValue);
  }

  return result;
}

function readTomlKeyValues(path: string): Record<string, unknown> | null {
  try {
    return parseTomlKeyValues(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = stringValue(record[key]);
    if (value) return value;
  }
  return undefined;
}

function readAgentDefinitions(
  root: string,
  scope: "project" | "user",
): {
  agents: ObservedHarnessAgent[];
  sourceRefs: ObservedHarnessSourceRef[];
} {
  const agentsDir = join(root, ".codex", "agents");
  if (!existsSync(agentsDir) || !statIsDirectory(agentsDir)) {
    return { agents: [], sourceRefs: [] };
  }

  const agents: ObservedHarnessAgent[] = [];
  const sourceRefs: ObservedHarnessSourceRef[] = [];
  for (const entry of readdirSync(agentsDir).sort()) {
    if (!entry.endsWith(".toml")) continue;
    const path = join(agentsDir, entry);
    if (!statIsFile(path)) continue;
    const parsed = readTomlKeyValues(path);
    if (!parsed) continue;

    const name = firstString(parsed, ["name"]) ?? basename(entry, ".toml");
    const description = firstString(parsed, ["description"]);
    const model = firstString(parsed, ["model"]);
    const sandboxMode = firstString(parsed, ["sandbox_mode", "sandbox"]);
    const reasoningEffort = firstString(parsed, ["model_reasoning_effort", "reasoning_effort"]);
    const refId = sourceRefId("codex-agent-definition", `${scope}:${path}`);

    sourceRefs.push({
      id: refId,
      kind: "file",
      ref: path,
      label: `Codex ${scope} agent ${name}`,
    });
    agents.push({
      id: `codex-agent-definition:${scope}:${stableSegment(name)}`,
      name,
      role: "definition",
      type: "custom_agent",
      status: "available",
      model,
      sourceRef: refId,
      providerMeta: {
        scope,
        description,
        sandboxMode,
        reasoningEffort,
      },
    });
  }

  return { agents, sourceRefs };
}

function readProjectAgentsConfig(cwd: string | undefined): {
  group?: ObservedHarnessGroup;
  sourceRef?: ObservedHarnessSourceRef;
} {
  if (!cwd) return {};
  const configPath = join(cwd, ".codex", "config.toml");
  if (!existsSync(configPath) || !statIsFile(configPath)) {
    return {};
  }

  const parsed = readTomlKeyValues(configPath);
  if (!parsed) return {};

  const refId = sourceRefId("codex-config", configPath);
  return {
    sourceRef: {
      id: refId,
      kind: "file",
      ref: configPath,
      label: "Codex project config",
    },
    group: {
      id: `codex-agent-config:${stableSegment(cwd)}`,
      kind: "agent_config",
      name: "Codex agent configuration",
      sourceRef: refId,
      providerMeta: {
        maxThreads: numberValue(parsed.max_threads),
        maxDepth: numberValue(parsed.max_depth),
      },
    },
  };
}

function agentIdForThread(threadId: string): string {
  return `codex-thread-agent:${stableSegment(threadId)}`;
}

function taskStateFromStatus(value: unknown, fallback = "running"): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (isObject(value)) {
    const nested = stringValue(value.type) ?? stringValue(value.status);
    if (nested) return nested;
  }
  return fallback;
}

function itemString(item: Record<string, unknown>, keys: string[]): string | undefined {
  return firstString(item, keys);
}

export class CodexObservedTopologyTracker {
  private threadId: string | null;
  private threadPath: string | null;
  private cwd: string | undefined;
  private sessionName: string | undefined;
  private readonly homeDir: string;
  private readonly now: () => Date;
  private readonly liveAgents = new Map<string, ObservedHarnessAgent>();
  private readonly liveTasks = new Map<string, ObservedHarnessTask>();
  private readonly liveRelationships = new Map<string, ObservedHarnessRelationship>();
  private readonly liveSourceRefs = new Map<string, ObservedHarnessSourceRef>();

  constructor(options: CodexObservedTopologyOptions = {}) {
    this.threadId = options.threadId?.trim() || null;
    this.threadPath = options.threadPath?.trim() || null;
    this.cwd = options.cwd;
    this.sessionName = options.sessionName;
    this.homeDir = options.homeDir ?? homedir();
    this.now = options.now ?? (() => new Date());
  }

  updateThread(thread: Record<string, unknown>): void {
    const threadId = stringValue(thread.id);
    const threadPath = stringValue(thread.path);
    const cwd = stringValue(thread.cwd);
    const name = stringValue(thread.name);
    if (threadId) this.threadId = threadId;
    if (threadPath) this.threadPath = threadPath;
    if (cwd) this.cwd = cwd;
    if (name) this.sessionName = name;
  }

  observeItem(item: Record<string, unknown>, phase: "started" | "completed"): boolean {
    const type = stringValue(item.type);
    if (!type) return false;

    if (type === "subagent") {
      this.observeSubagentItem(item, phase);
      return true;
    }

    if (type === "collabToolCall") {
      this.observeCollabToolCall(item, phase);
      return true;
    }

    return false;
  }

  private ensureThreadAgent(threadId: string, name?: string, sourceRef?: string): string {
    const id = agentIdForThread(threadId);
    if (!this.liveAgents.has(id)) {
      this.liveAgents.set(id, {
        id,
        name,
        role: threadId === this.threadId ? "lead" : "subagent",
        type: "thread",
        status: "observed",
        externalSessionId: threadId,
        cwd: this.cwd,
        sourceRef,
      });
    }
    return id;
  }

  private observeSubagentItem(item: Record<string, unknown>, phase: "started" | "completed"): void {
    const itemId = itemString(item, ["id"]) ?? crypto.randomUUID();
    const itemSourceRef = `codex-item:${stableSegment(itemId)}`;
    this.liveSourceRefs.set(itemSourceRef, {
      id: itemSourceRef,
      kind: "event",
      ref: itemId,
      label: "Codex subagent item",
    });
    const rawAgentId = itemString(item, ["agentId", "agent_id"]) ?? itemId;
    const agentName = itemString(item, ["agentName", "agent_name", "name"]);
    const prompt = itemString(item, ["prompt", "description"]);
    const agentId = `codex-subagent:${stableSegment(rawAgentId)}`;
    const leadId = this.threadId ? this.ensureThreadAgent(this.threadId, this.sessionName) : null;

    this.liveAgents.set(agentId, {
      id: agentId,
      name: agentName,
      role: "subagent",
      type: itemString(item, ["agentType", "agent_type"]) ?? "subagent",
      status: phase === "completed" ? "completed" : taskStateFromStatus(item.status),
      externalSessionId: itemString(item, ["threadId", "newThreadId", "receiverThreadId"]),
      sourceRef: itemSourceRef,
      providerMeta: {
        codexAgentId: rawAgentId,
      },
    });

    const taskId = `codex-task:${stableSegment(itemId)}`;
    this.liveTasks.set(taskId, {
      id: taskId,
      title: prompt ?? agentName ?? "Codex subagent task",
      state: phase === "completed" ? "completed" : taskStateFromStatus(item.status),
      assigneeId: agentId,
      sourceRef: itemSourceRef,
      providerMeta: {
        codexItemId: itemId,
      },
    });

    if (leadId) {
      this.liveRelationships.set(`${leadId}->${agentId}:spawned`, {
        id: `codex-rel:${stableSegment(leadId)}:spawned:${stableSegment(agentId)}`,
        kind: "spawned",
        fromId: leadId,
        toId: agentId,
      });
    }
    this.liveRelationships.set(`${taskId}->${agentId}:assigned`, {
      id: `codex-rel:${stableSegment(taskId)}:assigned-to:${stableSegment(agentId)}`,
      kind: "assigned_to",
      fromId: taskId,
      toId: agentId,
    });
  }

  private observeCollabToolCall(item: Record<string, unknown>, phase: "started" | "completed"): void {
    const itemId = itemString(item, ["id"]) ?? crypto.randomUUID();
    const itemSourceRef = `codex-item:${stableSegment(itemId)}`;
    this.liveSourceRefs.set(itemSourceRef, {
      id: itemSourceRef,
      kind: "event",
      ref: itemId,
      label: "Codex collaboration item",
    });
    const senderThreadId = itemString(item, ["senderThreadId", "sender_thread_id"]) ?? this.threadId ?? "unknown";
    const receiverThreadId = itemString(item, ["receiverThreadId", "receiver_thread_id", "newThreadId", "new_thread_id"]);
    const senderId = this.ensureThreadAgent(senderThreadId, senderThreadId === this.threadId ? this.sessionName : undefined);
    const receiverId = receiverThreadId ? this.ensureThreadAgent(receiverThreadId) : undefined;
    const taskId = `codex-task:${stableSegment(itemId)}`;
    const prompt = itemString(item, ["prompt", "description"]);

    if (receiverId) {
      this.liveRelationships.set(`${senderId}->${receiverId}:spawned`, {
        id: `codex-rel:${stableSegment(senderId)}:spawned:${stableSegment(receiverId)}`,
        kind: "spawned",
        fromId: senderId,
        toId: receiverId,
      });
    }

    this.liveTasks.set(taskId, {
      id: taskId,
      title: prompt ?? itemString(item, ["tool"]) ?? "Codex collaboration task",
      state: phase === "completed" ? "completed" : taskStateFromStatus(item.agentStatus ?? item.status),
      assigneeId: receiverId,
      sourceRef: itemSourceRef,
      providerMeta: {
        codexItemId: itemId,
        tool: itemString(item, ["tool"]),
      },
    });

    if (receiverId) {
      this.liveRelationships.set(`${taskId}->${receiverId}:assigned`, {
        id: `codex-rel:${stableSegment(taskId)}:assigned-to:${stableSegment(receiverId)}`,
        kind: "assigned_to",
        fromId: taskId,
        toId: receiverId,
      });
    }
  }

  toTopology(): ObservedHarnessTopology | null {
    const groups: ObservedHarnessGroup[] = [];
    const sourceRefs: ObservedHarnessSourceRef[] = [...this.liveSourceRefs.values()];
    const relationships: ObservedHarnessRelationship[] = [...this.liveRelationships.values()];

    const projectConfig = readProjectAgentsConfig(this.cwd);
    if (projectConfig.group) groups.push(projectConfig.group);
    if (projectConfig.sourceRef) sourceRefs.push(projectConfig.sourceRef);

    const projectDefinitions = this.cwd ? readAgentDefinitions(this.cwd, "project") : { agents: [], sourceRefs: [] };
    const userDefinitions = readAgentDefinitions(this.homeDir, "user");
    const hasObservedTopology = Boolean(
      projectConfig.group
      || projectDefinitions.agents.length > 0
      || userDefinitions.agents.length > 0
      || this.liveAgents.size > 0
      || this.liveTasks.size > 0
      || this.liveRelationships.size > 0
    );

    if (!hasObservedTopology) {
      return null;
    }

    if (this.threadId) {
      const threadGroupId = `codex-thread:${stableSegment(this.threadId)}`;
      groups.unshift({
        id: threadGroupId,
        kind: "thread",
        name: this.sessionName,
        providerMeta: {
          threadId: this.threadId,
          threadPath: this.threadPath,
        },
      });
      const leadId = this.ensureThreadAgent(this.threadId, this.sessionName);
      relationships.push({
        id: `codex-rel:${stableSegment(leadId)}:member-of:${stableSegment(threadGroupId)}`,
        kind: "member_of",
        fromId: leadId,
        toId: threadGroupId,
      });
    }

    const agents = [
      ...this.liveAgents.values(),
      ...projectDefinitions.agents,
      ...userDefinitions.agents,
    ];
    sourceRefs.push(...projectDefinitions.sourceRefs, ...userDefinitions.sourceRefs);

    return {
      schemaVersion: TOPOLOGY_SCHEMA_VERSION,
      ownership: "harness_observed",
      source: CODEX_TOPOLOGY_SOURCE,
      observedAt: this.now().toISOString(),
      groups,
      agents,
      tasks: [...this.liveTasks.values()],
      relationships,
      sourceRefs,
      limitations: [
        "Codex subagent and collaboration topology is observed from app-server events and Codex-owned config.",
        "Scout reads Codex-owned topology as source material and does not write or repair Codex agent state.",
      ],
    };
  }
}

type CodexRolloutFile = {
  path: string;
  mtimeMs: number;
  size: number;
  ino: number;
};

type CodexParsedSpawn = {
  callId: string;
  toolName: string;
  role: string;
  agentType: string;
  prompt?: string;
  model?: string;
  childThreadId?: string;
  status: "running" | "completed" | "failed";
};

type RolloutInfo = {
  threadId: string;
  path: string;
  cwd?: string;
  model?: string;
  parentThreadId?: string;
  subagentNickname?: string;
  subagentRole?: string;
  taskStatus?: CodexParsedSpawn["status"];
  spawns: CodexParsedSpawn[];
};

const CODEX_ROLLOUT_CACHE_MAX_ENTRIES = 256;
const CODEX_ROLLOUT_MAX_LINE_BYTES = 512 * 1024;

const BUF_SESSION_META = Buffer.from('"session_meta"');
const BUF_SESSION_START = Buffer.from('"session_start"');
const BUF_TURN_CONTEXT = Buffer.from('"turn_context"');
const BUF_TASK_STARTED = Buffer.from('"task_started"');
const BUF_TASK_COMPLETE = Buffer.from('"task_complete');
const BUF_TASK_FAILED = Buffer.from('"task_failed"');
const BUF_TURN_ABORTED = Buffer.from('"turn_aborted"');
const BUF_SUBAGENT = Buffer.from('"subagent"');
const BUF_COLLAB_TOOL_CALL = Buffer.from('"collabToolCall"');
const BUF_SPAWN_AGENT = Buffer.from('"spawn_agent"');
const BUF_CLOSE_AGENT = Buffer.from('"close_agent"');
const BUF_FUNCTION_CALL_OUTPUT = Buffer.from('"function_call_output"');
const BUF_GUARDIAN_REVIEW = Buffer.from('"guardian_review"');
const BUF_KEY_CWD = Buffer.from('"cwd"');
const BUF_KEY_MODEL = Buffer.from('"model"');

const codexRolloutCache = new BoundedFileCache<RolloutInfo | null>(CODEX_ROLLOUT_CACHE_MAX_ENTRIES);

function cloneRolloutInfo(info: RolloutInfo): RolloutInfo {
  return {
    ...info,
    spawns: info.spawns.map((spawn) => ({ ...spawn })),
  };
}

/** Retain only the selected inputs while the caller owns continuous
 * discovery. A write to one of the newest files cannot promote an older
 * file. Re-enumerate on a changed identity or timestamp regression. */
export class CodexRolloutWindow {
  private page?: { root: string; max: number; files: CodexRolloutFile[] };

  *read(root: string, max: number): Generator<void, CodexRolloutFile[]> {
    if (this.page?.root === root && this.page.max === max) {
      const files: CodexRolloutFile[] = [];
      for (const prior of this.page.files) {
        try {
          const stat = statSync(prior.path);
          if (!stat.isFile() || stat.ino !== prior.ino || stat.mtimeMs < prior.mtimeMs) break;
          files.push({ path: prior.path, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino });
        } catch { break; }
        yield;
      }
      if (files.length === this.page.files.length) {
        this.page.files = files.sort((left, right) => right.mtimeMs - left.mtimeMs);
        return this.page.files;
      }
    }
    const files = yield* collectRecentCodexRollouts(root, max);
    this.page = { root, max, files };
    return files;
  }
}

function* collectRecentCodexRollouts(root: string, maxFiles: number): Generator<void, CodexRolloutFile[]> {
  if (!existsSync(root) || !statIsDirectory(root)) return [];
  const results: CodexRolloutFile[] = [];
  function* walk(dir: string, depth: number): Generator<void> {
    if (depth > 4) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry || entry.startsWith(".")) continue;
      const fullPath = join(dir, entry);
      if (entry.endsWith(".jsonl")) {
        try {
          const stat = statSync(fullPath);
          if (stat.isFile()) {
            results.push({
              path: fullPath,
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              ino: stat.ino,
            });
          }
        } catch {
          /* ignore transient file disappearance */
        }
      } else if (statIsDirectory(fullPath)) {
        yield* walk(fullPath, depth + 1);
      }
      yield;
    }
  }
  yield* walk(root, 0);
  results.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return results.slice(0, maxFiles);
}

function matchesRelevantCodexLine(buf: Buffer, pendingCallIdBuffers: readonly Buffer[]): boolean {
  if (
    hasUnescapedToken(buf, BUF_SESSION_META)
    || hasUnescapedToken(buf, BUF_SESSION_START)
    || hasUnescapedToken(buf, BUF_TURN_CONTEXT)
    || hasUnescapedToken(buf, BUF_TASK_STARTED)
    || hasUnescapedToken(buf, BUF_TASK_COMPLETE)
    || hasUnescapedToken(buf, BUF_TASK_FAILED)
    || hasUnescapedToken(buf, BUF_TURN_ABORTED)
    || hasUnescapedToken(buf, BUF_SUBAGENT)
    || hasUnescapedToken(buf, BUF_COLLAB_TOOL_CALL)
    || hasUnescapedToken(buf, BUF_SPAWN_AGENT)
    || hasUnescapedToken(buf, BUF_CLOSE_AGENT)
  ) {
    return true;
  }
  return pendingCallIdBuffers.length > 0
    && hasUnescapedToken(buf, BUF_FUNCTION_CALL_OUTPUT)
    && hasAnyBuffer(buf, pendingCallIdBuffers);
}

function* readCodexRolloutSummary(file: CodexRolloutFile): Generator<void, RolloutInfo | null> {
  const cached = codexRolloutCache.get(file.path, file);
  if (cached !== undefined) {
    return cached ? cloneRolloutInfo(cached) : null;
  }

  if (file.size === 0) {
    codexRolloutCache.set(file.path, file, null);
    return null;
  }

  const uuidFromFilename = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(basename(file.path))?.[1];
  let threadId = uuidFromFilename ?? basename(file.path, ".jsonl");
  let cwd: string | undefined;
  let model: string | undefined;
  let parentThreadId: string | undefined;
  let subagentNickname: string | undefined;
  let subagentRole: string | undefined;
  let guardian = false;
  let sawNonEmptyLine = false;
  let taskStatus: RolloutInfo["taskStatus"];
  const spawnsByCallId = new Map<string, CodexParsedSpawn>();
  const pendingCallIdBuffers: Buffer[] = [];
  const closedAgentIds = new Set<string>();

  const trackCallId = (callId: string): void => {
    if (!spawnsByCallId.has(callId)) {
      pendingCallIdBuffers.push(Buffer.from(JSON.stringify(callId).slice(1, -1)));
    }
  };

  const streamed = yield* streamJsonlLineSteps(
    file.path,
    {
      onLine(lineBuf) {
        sawNonEmptyLine = true;
        if (lineBuf[0] !== 0x7b) return true;

        // Fast O(1) prefix skip for high-volume irrelevant Codex rollout records
        // (reasoning blobs, messages, shell function calls/outputs, token counts, compacted blobs).
        const header = scanJsonHeaderFields(lineBuf, {
          maxScanBytes: 512,
          wantTimestamp: false,
          wantCwd: false,
          wantPayload: true,
        });
        if (
          header.type === "compacted"
          || header.type === "token_usage_record"
          || header.type === "world_state"
        ) {
          return true;
        }
        if (header.type === "response_item" && header.payloadType !== undefined) {
          const pType = header.payloadType;
          if (
            pType === "reasoning"
            || pType === "message"
            || pType === "custom_tool_call"
            || pType === "custom_tool_call_output"
            || pType === "web_search_call"
          ) {
            return true;
          }
          if (pType === "function_call_output") {
            if (pendingCallIdBuffers.length === 0 || !hasAnyBuffer(lineBuf, pendingCallIdBuffers)) {
              return true;
            }
          } else if (
            pType === "function_call"
            && header.payloadName !== undefined
            && header.payloadName !== "spawn_agent"
            && header.payloadName !== "close_agent"
          ) {
            return true;
          }
        } else if (header.type === "event_msg" && header.payloadType !== undefined) {
          const pType = header.payloadType;
          if (
            pType !== "task_started"
            && pType !== "task_complete"
            && pType !== "task_completed"
            && pType !== "task_failed"
            && pType !== "turn_aborted"
            && pType !== "subagent"
            && pType !== "collabToolCall"
            && pType !== "function_call"
            && pType !== "function_call_output"
          ) {
            return true;
          }
        } else if (!matchesRelevantCodexLine(lineBuf, pendingCallIdBuffers)) {
          return true;
        }

        let record: unknown;
        try {
          record = JSON.parse(lineBuf.toString("utf8"));
        } catch {
          return true;
        }
        if (!isObject(record)) return true;
        const type = stringValue(record.type);
        const payload = isObject(record.payload) ? record.payload : record;

        if (type === "session_meta" || type === "session_start") {
          if (isCodexGuardianReview(payload)) {
            guardian = true;
            return false;
          }
          threadId = firstString(payload, ["id", "thread_id", "threadId", "session_id", "sessionId"]) ?? threadId;
          cwd = firstString(payload, ["cwd"]) ?? cwd;
          model = firstString(payload, ["model"]) ?? model;
          parentThreadId = firstString(payload, ["parent_thread_id", "parentThreadId"]) ?? parentThreadId;
          subagentNickname = firstString(payload, ["agent_nickname", "agentNickname"]) ?? subagentNickname;
          subagentRole = firstString(payload, ["agent_role", "agentRole"]) ?? subagentRole;
          const source = isObject(payload.source) ? payload.source : null;
          const subSource = source ? (source.subagent ?? source.sub_agent) : null;
          if (isObject(subSource)) {
            const threadSpawn = isObject(subSource.thread_spawn) ? subSource.thread_spawn : subSource;
            parentThreadId = firstString(threadSpawn, ["parent_thread_id", "parentThreadId"]) ?? parentThreadId;
            subagentNickname = firstString(threadSpawn, ["agent_nickname", "agentNickname"]) ?? subagentNickname;
            subagentRole = firstString(threadSpawn, ["agent_role", "agentRole"]) ?? subagentRole;
          }
          return true;
        }

        if (type === "turn_context") {
          cwd = firstString(payload, ["cwd"]) ?? cwd;
          model = firstString(payload, ["model"]) ?? model;
          return true;
        }

        if (type === "event_msg") {
          switch (payload.type) {
            case "task_started": taskStatus = "running"; break;
            case "task_complete":
            case "task_completed": taskStatus = "completed"; break;
            case "task_failed":
            case "turn_aborted": taskStatus = "failed"; break;
          }
        }

        // Direct app-server item format (`subagent` / `collabToolCall`) persisted in rollout logs
        const itemCandidate = type === "subagent" || type === "collabToolCall"
          ? record
          : (payload.type === "subagent" || payload.type === "collabToolCall" ? payload : null);
        if (itemCandidate) {
          const itemType = stringValue(itemCandidate.type);
          const callId = firstString(itemCandidate, ["id", "call_id", "callId"]) ?? `item-${spawnsByCallId.size + 1}`;
          const tool = firstString(itemCandidate, ["tool"]) ?? itemType ?? "subagent";
          if (itemType === "subagent" || tool === "spawn_agent") {
            const rawStatus = taskStateFromStatus(itemCandidate.status ?? itemCandidate.agentStatus, "completed");
            trackCallId(callId);
            spawnsByCallId.set(callId, {
              callId,
              toolName: tool,
              role: firstString(itemCandidate, ["agentName", "agent_name", "name", "role"]) ?? `subagent-${spawnsByCallId.size + 1}`,
              agentType: firstString(itemCandidate, ["agentType", "agent_type"]) ?? "subagent",
              prompt: firstString(itemCandidate, ["prompt", "description", "message"]),
              model: firstString(itemCandidate, ["model"]) ?? model,
              childThreadId: firstString(itemCandidate, ["receiverThreadId", "receiver_thread_id", "newThreadId", "new_thread_id", "threadId", "agentId", "agent_id"]),
              status: rawStatus === "failed" || rawStatus === "error" ? "failed" : rawStatus === "running" || rawStatus === "in_progress" ? "running" : "completed",
            });
          }
          return true;
        }

        // Codex responses API function_call / function_call_output rollout entries
        const payloadType = stringValue(payload.type);
        if (payloadType === "function_call") {
          const fnName = stringValue(payload.name);
          const callId = firstString(payload, ["call_id", "id"]);
          if (fnName === "spawn_agent" && callId) {
            const args = parseJsonObject(payload.arguments) ?? {};
            const agentType = firstString(args, ["agent_type", "role", "type"]) ?? "default";
            const nickname = firstString(args, ["name", "agent_name", "nickname"]);
            trackCallId(callId);
            spawnsByCallId.set(callId, {
              callId,
              toolName: "spawn_agent",
              role: nickname ?? (agentType !== "default" ? agentType : `subagent-${spawnsByCallId.size + 1}`),
              agentType,
              prompt: firstString(args, ["message", "prompt", "task"]),
              model: firstString(args, ["model"]) ?? model,
              status: "running",
            });
          } else if (fnName === "close_agent") {
            const args = parseJsonObject(payload.arguments) ?? {};
            const target = firstString(args, ["id", "agent_id", "thread_id"]);
            if (target) closedAgentIds.add(target);
          }
        } else if (payloadType === "function_call_output") {
          const callId = firstString(payload, ["call_id", "id"]);
          const spawn = callId ? spawnsByCallId.get(callId) : undefined;
          if (spawn) {
            const outObj = parseJsonObject(payload.output);
            const childId = outObj
              ? firstString(outObj, ["agent_id", "thread_id", "id"])
              : /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(payload.output ?? ""))?.[1];
            if (childId) {
              // The call finished spawning, not executing the child's task.
              spawn.childThreadId = childId;
            } else if (/error|failed/i.test(String(payload.output ?? ""))) {
              spawn.status = "failed";
            }
          }
        }
        return true;
      },
      onOversizedLine(prefix, tail) {
        sawNonEmptyLine = true;
        if (prefix.length === 0 || prefix[0] !== 0x7b) return true;
        const header = scanJsonHeaderFields(prefix, 2048);
        if (header.type === "session_meta" || header.type === "session_start") {
          if (hasUnescapedToken(prefix, BUF_GUARDIAN_REVIEW)) {
            guardian = true;
            return false;
          }
          cwd = extractJsonStringProperty(prefix, BUF_KEY_CWD) ?? extractJsonStringProperty(tail, BUF_KEY_CWD) ?? cwd;
          model = extractJsonStringProperty(prefix, BUF_KEY_MODEL) ?? extractJsonStringProperty(tail, BUF_KEY_MODEL) ?? model;
        } else if (header.type === "turn_context") {
          cwd = extractJsonStringProperty(prefix, BUF_KEY_CWD) ?? extractJsonStringProperty(tail, BUF_KEY_CWD) ?? cwd;
          model = extractJsonStringProperty(prefix, BUF_KEY_MODEL) ?? extractJsonStringProperty(tail, BUF_KEY_MODEL) ?? model;
        } else if (header.type === "event_msg") {
          switch (header.payloadType) {
            case "task_started": taskStatus = "running"; break;
            case "task_complete":
            case "task_completed": taskStatus = "completed"; break;
            case "task_failed":
            case "turn_aborted": taskStatus = "failed"; break;
          }
        }
        return true;
      },
    },
    { maxLineBytes: CODEX_ROLLOUT_MAX_LINE_BYTES },
  );

  if (!streamed) return null;
  if (!sawNonEmptyLine || guardian) {
    codexRolloutCache.set(file.path, file, null);
    return null;
  }

  for (const spawn of spawnsByCallId.values()) {
    if (spawn.childThreadId && closedAgentIds.has(spawn.childThreadId)) {
      spawn.status = "completed";
    }
  }

  const info: RolloutInfo = {
    threadId,
    path: file.path,
    cwd,
    model,
    parentThreadId,
    subagentNickname,
    subagentRole,
    taskStatus,
    spawns: [...spawnsByCallId.values()],
  };
  codexRolloutCache.set(file.path, file, info);
  return cloneRolloutInfo(info);
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (isObject(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function summarizeTitle(text: string | undefined, fallback: string): string {
  if (!text) return fallback;
  const first = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .find((line) => line.length > 0);
  if (!first) return fallback;
  return first.length <= 120 ? first : `${first.slice(0, 119)}…`;
}

/**
 * Read-only disk scanner for Codex subagent and multi-thread collaboration trees
 * recorded in `~/.codex/sessions/YYYY/MM/DD/*.jsonl`, merged with any configured
 * `.codex/agents/*.toml` definitions.
 */
export function readCodexSubagentTopology(
  options: CodexObservedTopologyOptions = {},
): ObservedHarnessTopology | null {
  return runScan(topologySteps(options));
}

export async function readCodexSubagentTopologyAsync(
  options: CodexObservedTopologyOptions = {},
): Promise<ObservedHarnessTopology | null> {
  return runScanAsync(topologySteps(options));
}

function* topologySteps(
  options: CodexObservedTopologyOptions,
): Generator<void, ObservedHarnessTopology | null> {
  const homeDir = options.homeDir ?? homedir();
  const now = options.now ?? (() => new Date());
  const sessionsRoot = options.sessionsRoot?.trim() || join(homeDir, ".codex", "sessions");
  const maxRolloutFiles = options.maxRolloutFiles ?? 40;
  const targetThreadId = options.threadId?.trim() || null;

  const baseTracker = new CodexObservedTopologyTracker(options);
  const baseTopology = baseTracker.toTopology();

  const rollouts = yield* (options.rolloutWindow
    ? options.rolloutWindow.read(sessionsRoot, maxRolloutFiles)
    : collectRecentCodexRollouts(sessionsRoot, maxRolloutFiles));
  const groups: ObservedHarnessGroup[] = [...(baseTopology?.groups ?? [])];
  const agents = new Map<string, ObservedHarnessAgent>(
    (baseTopology?.agents ?? []).map((agent) => [agent.id, agent]),
  );
  const tasks = new Map<string, ObservedHarnessTask>(
    (baseTopology?.tasks ?? []).map((task) => [task.id, task]),
  );
  const relationships = new Map<string, ObservedHarnessRelationship>(
    (baseTopology?.relationships ?? []).map((rel) => [rel.id, rel]),
  );
  const sourceRefs = new Map<string, ObservedHarnessSourceRef>(
    (baseTopology?.sourceRefs ?? []).map((ref) => [ref.id, ref]),
  );

  const parsedRollouts = new Map<string, RolloutInfo>();

  for (const file of rollouts) {
    options.onTranscript?.(file.path);
    const info = yield* readCodexRolloutSummary(file);
    yield; // Also checkpoint cache hits and empty files.
    if (!info) continue;
    parsedRollouts.set(info.threadId, info);
  }

  // Correlate child rollouts that declared `parentThreadId` even when parent rollout wasn't in window or had no output UUID
  for (const info of parsedRollouts.values()) {
    if (!info.parentThreadId) continue;
    let parent = parsedRollouts.get(info.parentThreadId);
    if (!parent) {
      parent = {
        threadId: info.parentThreadId,
        path: info.path,
        cwd: info.cwd,
        model: info.model,
        spawns: [],
      };
      parsedRollouts.set(info.parentThreadId, parent);
    }
    const existing = parent.spawns.find((spawn) => spawn.childThreadId === info.threadId);
    if (existing) {
      if (info.subagentNickname && existing.role.startsWith("subagent-")) {
        existing.role = info.subagentNickname;
      }
      if (info.model && !existing.model) {
        existing.model = info.model;
      }
    } else {
      parent.spawns.push({
        callId: `child-${info.threadId}`,
        toolName: "spawn_agent",
        role: info.subagentNickname ?? info.subagentRole ?? `Codex ${info.threadId.slice(0, 8)}`,
        agentType: info.subagentRole ?? "subagent",
        model: info.model,
        childThreadId: info.threadId,
        status: "running",
      });
    }
  }

  for (const parent of parsedRollouts.values()) {
    if (parent.spawns.length === 0) continue;
    if (targetThreadId && parent.threadId !== targetThreadId) continue;
    if (options.cwd && parent.cwd && parent.cwd !== options.cwd && !parent.cwd.startsWith(`${options.cwd}/`)) {
      continue;
    }

    const threadSeg = stableSegment(parent.threadId);
    const groupId = `codex-subagents:${threadSeg}`;
    const leadId = agentIdForThread(parent.threadId);
    const rolloutRefId = sourceRefId("codex-rollout", parent.path);

    sourceRefs.set(rolloutRefId, {
      id: rolloutRefId,
      kind: "file",
      ref: parent.path,
      label: `Codex session ${parent.threadId.slice(0, 8)} rollout`,
    });

    if (!groups.some((group) => group.id === groupId)) {
      groups.push({
        id: groupId,
        kind: "subagents",
        name: `Codex session ${parent.threadId.slice(0, 8)} subagents`,
        sourceRef: rolloutRefId,
        providerMeta: {
          harness: "codex",
          parentSessionId: parent.threadId,
          threadId: parent.threadId,
          subagentCount: parent.spawns.length,
          ...(parent.cwd ? { cwd: parent.cwd } : {}),
        },
      });
    }

    for (const spawn of parent.spawns) {
      const child = spawn.childThreadId ? parsedRollouts.get(spawn.childThreadId) : undefined;
      if (child?.taskStatus && (spawn.status === "running" || child.taskStatus === "failed")) {
        spawn.status = child.taskStatus;
      }
    }
    const anyRunning = parent.spawns.some((spawn) => spawn.status === "running");
    agents.set(leadId, {
      id: leadId,
      name: `Codex ${parent.threadId.slice(0, 8)}`,
      role: "lead",
      type: "thread",
      status: anyRunning ? "active" : "completed",
      model: parent.model,
      cwd: parent.cwd,
      externalSessionId: parent.threadId,
      sourceRef: rolloutRefId,
      providerMeta: {
        harness: "codex",
        subagentCount: parent.spawns.length,
      },
    });

    const leadMemberRelId = `codex-rel:${threadSeg}:lead-member-of`;
    relationships.set(leadMemberRelId, {
      id: leadMemberRelId,
      kind: "member_of",
      fromId: leadId,
      toId: groupId,
    });

    for (const spawn of parent.spawns) {
      const childInfo = spawn.childThreadId ? parsedRollouts.get(spawn.childThreadId) : undefined;
      const childSeg = stableSegment(spawn.childThreadId ?? spawn.callId);
      const childAgentId = spawn.childThreadId
        ? agentIdForThread(spawn.childThreadId)
        : `codex-subagent:${threadSeg}:${childSeg}`;
      const taskId = `codex-task:${threadSeg}:${stableSegment(spawn.callId)}`;

      agents.set(childAgentId, {
        id: childAgentId,
        name: spawn.role,
        role: "subagent",
        type: spawn.agentType,
        status: spawn.status,
        model: childInfo?.model ?? spawn.model,
        cwd: childInfo?.cwd ?? parent.cwd,
        externalSessionId: spawn.childThreadId,
        sourceRef: rolloutRefId,
        providerMeta: {
          harness: "codex",
          parentSessionId: parent.threadId,
          toolName: spawn.toolName,
        },
      });

      tasks.set(taskId, {
        id: taskId,
        title: summarizeTitle(spawn.prompt, spawn.role),
        state: spawn.status,
        assigneeId: childAgentId,
        sourceRef: rolloutRefId,
        providerMeta: {
          harness: "codex",
          parentSessionId: parent.threadId,
          codexCallId: spawn.callId,
          ...(spawn.prompt ? { promptPreview: spawn.prompt } : {}),
        },
      });

      const memberRelId = `codex-rel:${threadSeg}:${childSeg}:member-of`;
      const spawnRelId = `codex-rel:${threadSeg}:${childSeg}:spawned`;
      const assignRelId = `codex-rel:${threadSeg}:${childSeg}:assigned-to`;
      relationships.set(memberRelId, {
        id: memberRelId,
        kind: "member_of",
        fromId: childAgentId,
        toId: groupId,
      });
      relationships.set(spawnRelId, {
        id: spawnRelId,
        kind: "spawned",
        fromId: leadId,
        toId: childAgentId,
      });
      relationships.set(assignRelId, {
        id: assignRelId,
        kind: "assigned_to",
        fromId: taskId,
        toId: childAgentId,
      });
    }
  }

  if (
    groups.length === 0
    && agents.size === 0
    && tasks.size === 0
    && relationships.size === 0
  ) {
    return null;
  }

  return {
    schemaVersion: TOPOLOGY_SCHEMA_VERSION,
    ownership: "harness_observed",
    source: CODEX_TOPOLOGY_SOURCE,
    observedAt: now().toISOString(),
    groups,
    agents: [...agents.values()],
    tasks: [...tasks.values()],
    relationships: [...relationships.values()],
    sourceRefs: [...sourceRefs.values()],
    limitations: [
      "Codex subagent and collaboration topology is observed read-only from rollout files, app-server events, and Codex-owned config.",
      "Scout reads Codex-owned topology as source material and does not write or repair Codex agent state.",
    ],
  };
}
