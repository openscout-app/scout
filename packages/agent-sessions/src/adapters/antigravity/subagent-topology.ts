import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ObservedHarnessAgent,
  ObservedHarnessGroup,
  ObservedHarnessRelationship,
  ObservedHarnessSourceRef,
  ObservedHarnessTask,
  ObservedHarnessTopology,
} from "../../protocol/primitives.js";

export type AntigravitySubagentTopologyOptions = {
  homeDir?: string;
  brainRoot?: string;
  cwd?: string;
  conversationId?: string | null;
  maxConversations?: number;
  maxReadBytes?: number;
  now?: () => Date;
  /** Local inputs selected by this scan, including empty logs. */
  onTranscript?: (path: string) => void;
};

type ParsedSubagentSpawn = {
  index: number;
  toolName: "invoke_subagent" | "run_workflow";
  role: string;
  typeName: string;
  prompt?: string;
  model?: string;
  workspaceMode?: string;
  createdAt?: string;
  childConversationId?: string;
  status: "running" | "completed" | "failed";
  resultPreview?: string;
};

type ConversationTopologyRecord = {
  conversationId: string;
  transcriptPath: string;
  mtimeMs: number;
  parentModel?: string;
  cwd?: string;
  spawns: ParsedSubagentSpawn[];
};

const TOPOLOGY_SCHEMA_VERSION = "openscout.observed-harness-topology.v1" as const;
const ANTIGRAVITY_SUBAGENT_TOPOLOGY_SOURCE = "antigravity-subagents";
const DEFAULT_MAX_CONVERSATIONS = 40;
const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;
const PREVIEW_LIMIT = 280;
const CONVERSATION_UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Antigravity transcript tool_calls encode scalar arguments as JSON-quoted strings. */
function decodeTranscriptArg(value: unknown): string | undefined {
  const raw = stringValue(value);
  if (!raw) return undefined;
  if (raw.startsWith("\"") && raw.endsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string" && parsed.trim()) {
        return parsed.trim();
      }
    } catch {
      // Fall back to the trimmed raw text when not valid JSON string syntax.
    }
  }
  return raw;
}

function stableSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function sourceRefId(kind: string, value: string): string {
  return `${kind}:${stableSegment(value)}`;
}

function statMtimeMs(path: string): number | null {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function truncatePreview(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= PREVIEW_LIMIT) return compact;
  return `${compact.slice(0, PREVIEW_LIMIT - 1)}…`;
}

function summarizePromptTitle(prompt: string | undefined, fallback: string): string {
  if (!prompt) return fallback;
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return fallback;
  return firstLine.length <= 120 ? firstLine : `${firstLine.slice(0, 119)}…`;
}

function readBoundedUtf8(path: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    const stat = statSync(path);
    const size = stat.size;
    if (size <= 0) return "";
    const length = Math.min(size, maxBytes);
    const offset = Math.max(0, size - length);
    const buffer = Buffer.allocUnsafe(length);
    fd = openSync(path, "r");
    const bytesRead = readSync(fd, buffer, 0, length, offset);
    let text = buffer.toString("utf8", 0, bytesRead);
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }
    return text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

function resolveBrainRoots(options: AntigravitySubagentTopologyOptions): string[] {
  if (options.brainRoot?.trim()) {
    return [options.brainRoot.trim()];
  }
  const configuredBrain = process.env.OPENSCOUT_ANTIGRAVITY_BRAIN_DIR?.trim();
  if (configuredBrain) {
    return [configuredBrain];
  }
  const configuredRoot = process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT?.trim();
  if (configuredRoot) {
    return [join(configuredRoot, "brain")];
  }
  const home = options.homeDir ?? homedir();
  return [
    join(home, ".gemini", "antigravity-cli", "brain"),
    join(home, ".gemini", "antigravity", "brain"),
    join(home, ".gemini", "antigravity-ide", "brain"),
  ];
}

function extractChildConversationId(content: string, parentConversationId: string): string | undefined {
  const explicitMatch = /conversation[_ ]?id["'\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(content);
  if (explicitMatch?.[1] && explicitMatch[1].toLowerCase() !== parentConversationId.toLowerCase()) {
    return explicitMatch[1];
  }
  const uuidMatch = CONVERSATION_UUID_RE.exec(content);
  if (uuidMatch?.[1] && uuidMatch[1].toLowerCase() !== parentConversationId.toLowerCase()) {
    return uuidMatch[1];
  }
  return undefined;
}

function parseConversationTranscript(
  conversationId: string,
  transcriptPath: string,
  mtimeMs: number,
  maxReadBytes: number,
): ConversationTopologyRecord | null {
  const raw = readBoundedUtf8(transcriptPath, maxReadBytes);
  if (!raw || (!raw.includes("invoke_subagent") && !raw.includes("run_workflow"))) {
    return null;
  }

  let parentModel: string | undefined;
  let cwd: string | undefined;
  const spawns: ParsedSubagentSpawn[] = [];
  const spawnsByChildId = new Map<string, ParsedSubagentSpawn>();
  // GENERIC results follow batch order, including non-spawn calls.
  let pendingResponses: (ParsedSubagentSpawn | undefined)[] = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isObject(parsed)) continue;

    const model = stringValue(parsed.model);
    if (model) parentModel = model;

    const content = typeof parsed.content === "string" ? parsed.content : "";
    if (!cwd && content.includes("Command Working Directory:")) {
      const cwdMatch = /Command Working Directory:\s*([^\r\n<]+)/.exec(content);
      if (cwdMatch?.[1]?.trim()) {
        cwd = cwdMatch[1].trim();
      }
    }

    if (content.includes("sender=")) {
      const senderMatch = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(content);
      const senderId = senderMatch?.[1]?.toLowerCase();
      if (senderId) {
        const matched = spawnsByChildId.get(senderId);
        if (matched) {
          matched.status = "completed";
          const bodyMatch = /content=([\s\S]*)$/.exec(content);
          if (bodyMatch?.[1]) {
            matched.resultPreview = truncatePreview(bodyMatch[1]);
          }
        }
      }
    }

    const target = parsed.type === "GENERIC" ? pendingResponses.shift() : undefined;
    if (target && content) {
      if (/error|failed/i.test(content) && !content.includes("conversation")) {
        target.status = "failed";
        target.resultPreview = truncatePreview(content);
      } else {
        const childId = extractChildConversationId(content, conversationId);
        if (childId) {
          target.childConversationId = childId;
          spawnsByChildId.set(childId.toLowerCase(), target);
        } else if (target.toolName === "run_workflow") {
          target.status = content.includes("background task") ? "running" : "completed";
          target.resultPreview = truncatePreview(content);
        }
      }
    }

    const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
    if (toolCalls.length === 0) continue;

    pendingResponses = [];
    const createdAt = stringValue(parsed.created_at);
    for (const [position, rawCall] of toolCalls.entries()) {
      if (!isObject(rawCall)) continue;
      const name = stringValue(rawCall.name);
      const args = isObject(rawCall.args) ? rawCall.args : {};
      if (name === "invoke_subagent") {
        const role = decodeTranscriptArg(args.Role) ?? decodeTranscriptArg(args.TypeName) ?? `subagent-${spawns.length + 1}`;
        const typeName = decodeTranscriptArg(args.TypeName) ?? "self";
        const prompt = decodeTranscriptArg(args.Prompt);
        const requestedModel = decodeTranscriptArg(args.Model);
        const workspaceMode = decodeTranscriptArg(args.Workspace);
        const spawn: ParsedSubagentSpawn = {
          index: spawns.length,
          toolName: "invoke_subagent",
          role,
          typeName,
          prompt,
          model: requestedModel && requestedModel !== "inherit" ? requestedModel : parentModel,
          workspaceMode,
          createdAt,
          status: "running",
        };
        spawns.push(spawn);
        pendingResponses[position] = spawn;
      } else if (name === "run_workflow") {
        const description = decodeTranscriptArg(args.Description) ?? "Workflow run";
        const spawn: ParsedSubagentSpawn = {
          index: spawns.length,
          toolName: "run_workflow",
          role: description,
          typeName: "workflow",
          prompt: description,
          model: parentModel,
          workspaceMode: decodeTranscriptArg(args.Cwd),
          createdAt,
          status: "running",
        };
        spawns.push(spawn);
        pendingResponses[position] = spawn;
      }
    }
  }

  if (spawns.length === 0) return null;
  return {
    conversationId,
    transcriptPath,
    mtimeMs,
    parentModel,
    cwd,
    spawns,
  };
}

export function readAntigravitySubagentTopology(
  options: AntigravitySubagentTopologyOptions = {},
): ObservedHarnessTopology | null {
  const now = options.now ?? (() => new Date());
  const maxConversations = options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS;
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const targetConversationId = options.conversationId?.trim() || null;

  const candidates: Array<{ conversationId: string; transcriptPath: string; mtimeMs: number }> = [];
  const seenConversations = new Set<string>();

  for (const brainRoot of resolveBrainRoots(options)) {
    if (!existsSync(brainRoot)) continue;
    let entries: string[];
    try {
      entries = targetConversationId ? [targetConversationId] : readdirSync(brainRoot);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry || entry.startsWith(".") || seenConversations.has(entry)) continue;
      const transcriptPath = join(brainRoot, entry, ".system_generated", "logs", "transcript.jsonl");
      const mtimeMs = statMtimeMs(transcriptPath);
      if (mtimeMs === null) continue;
      seenConversations.add(entry);
      candidates.push({ conversationId: entry, transcriptPath, mtimeMs });
    }
  }

  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);

  const records: ConversationTopologyRecord[] = [];
  for (const candidate of candidates.slice(0, maxConversations)) {
    options.onTranscript?.(candidate.transcriptPath);
    const record = parseConversationTranscript(
      candidate.conversationId,
      candidate.transcriptPath,
      candidate.mtimeMs,
      maxReadBytes,
    );
    if (!record) continue;
    if (options.cwd && record.cwd && record.cwd !== options.cwd && !record.cwd.startsWith(`${options.cwd}/`)) {
      continue;
    }
    records.push(record);
  }

  if (records.length === 0) return null;

  const groups: ObservedHarnessGroup[] = [];
  const agents: ObservedHarnessAgent[] = [];
  const tasks: ObservedHarnessTask[] = [];
  const relationships: ObservedHarnessRelationship[] = [];
  const sourceRefs: ObservedHarnessSourceRef[] = [];

  for (const record of records) {
    const convSeg = stableSegment(record.conversationId);
    const groupId = `antigravity-subagents:${convSeg}`;
    const leadId = `antigravity-subagent-lead:${convSeg}`;
    const transcriptRefId = sourceRefId("antigravity-transcript", record.transcriptPath);

    sourceRefs.push({
      id: transcriptRefId,
      kind: "file",
      ref: record.transcriptPath,
      label: `Antigravity conversation ${record.conversationId.slice(0, 8)} transcript`,
    });

    groups.push({
      id: groupId,
      kind: "subagents",
      name: `Antigravity session ${record.conversationId.slice(0, 8)} subagents`,
      sourceRef: transcriptRefId,
      providerMeta: {
        harness: "antigravity",
        parentSessionId: record.conversationId,
        subagentCount: record.spawns.length,
        ...(record.cwd ? { cwd: record.cwd } : {}),
      },
    });

    const hasRunning = record.spawns.some((spawn) => spawn.status === "running");
    agents.push({
      id: leadId,
      name: `Antigravity ${record.conversationId.slice(0, 8)}`,
      role: "lead",
      type: "antigravity-session",
      status: hasRunning ? "active" : "completed",
      model: record.parentModel,
      cwd: record.cwd,
      externalSessionId: record.conversationId,
      sourceRef: transcriptRefId,
      providerMeta: {
        harness: "antigravity",
        subagentCount: record.spawns.length,
      },
    });

    relationships.push({
      id: `antigravity-rel:${convSeg}:lead-member-of`,
      kind: "member_of",
      fromId: leadId,
      toId: groupId,
    });

    for (const spawn of record.spawns) {
      const childSeg = stableSegment(spawn.childConversationId ?? `spawn-${spawn.index + 1}`);
      const agentId = `antigravity-subagent:${convSeg}:${childSeg}`;
      const taskId = `antigravity-subagent-task:${convSeg}:${childSeg}`;

      agents.push({
        id: agentId,
        name: spawn.role,
        role: "subagent",
        type: spawn.typeName,
        status: spawn.status,
        model: spawn.model,
        cwd: record.cwd,
        externalSessionId: spawn.childConversationId,
        sourceRef: transcriptRefId,
        providerMeta: {
          harness: "antigravity",
          parentSessionId: record.conversationId,
          toolName: spawn.toolName,
          ...(spawn.workspaceMode ? { workspaceMode: spawn.workspaceMode } : {}),
          ...(spawn.createdAt ? { createdAt: spawn.createdAt } : {}),
        },
      });

      tasks.push({
        id: taskId,
        title: summarizePromptTitle(spawn.prompt, spawn.role),
        state: spawn.status,
        assigneeId: agentId,
        sourceRef: transcriptRefId,
        providerMeta: {
          harness: "antigravity",
          parentSessionId: record.conversationId,
          ...(spawn.prompt ? { promptPreview: truncatePreview(spawn.prompt) } : {}),
          ...(spawn.resultPreview ? { resultPreview: spawn.resultPreview } : {}),
          ...(spawn.createdAt ? { createdAt: spawn.createdAt } : {}),
        },
      });

      relationships.push(
        {
          id: `antigravity-rel:${convSeg}:${childSeg}:member-of`,
          kind: "member_of",
          fromId: agentId,
          toId: groupId,
        },
        {
          id: `antigravity-rel:${convSeg}:${childSeg}:spawned`,
          kind: "spawned",
          fromId: leadId,
          toId: agentId,
        },
        {
          id: `antigravity-rel:${convSeg}:${childSeg}:assigned-to`,
          kind: "assigned_to",
          fromId: taskId,
          toId: agentId,
        },
      );
    }
  }

  return {
    schemaVersion: TOPOLOGY_SCHEMA_VERSION,
    ownership: "harness_observed",
    source: ANTIGRAVITY_SUBAGENT_TOPOLOGY_SOURCE,
    observedAt: now().toISOString(),
    groups,
    agents,
    tasks,
    relationships,
    sourceRefs,
    limitations: [
      "Antigravity subagent and workflow calls are observed read-only from conversation transcripts.",
      "Scout projects observed Antigravity subagents without importing transcripts or mutating brain directories.",
    ],
  };
}
