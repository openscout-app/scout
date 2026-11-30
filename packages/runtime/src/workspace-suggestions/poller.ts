/**
 * Deterministic read-only Gmail and Google Chat MCP poller.
 *
 * Enforces a hardcoded read-only MCP tool allowlist so the poller can never
 * invoke send, reply, draft, create, modify, delete, or filter mutations.
 * Watermarks advance monotonically with a small overlap window; catch-up after
 * sleep is strictly bounded (`maxResultsPerRule <= 20`).
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkspaceAllowRule, WorkspaceWatchConfigFile } from "@openscout/protocol";
import type {
  RawGmailMessageInput,
  RawGoogleChatMessageInput,
  RawWorkspaceInboundInput,
} from "./extract.js";
import type { WorkspaceSuggestionStore } from "./store.js";

const MAX_RESULTS_PER_RULE_CEILING = 20;
const GMAIL_OVERLAP_MS = 120_000;
const CHAT_OVERLAP_MS = 60_000;

/**
 * Exact set of read-only MCP tool names (suffix after optional server prefix)
 * permitted inside the workspace poller. Any write/mutate/send tool throws.
 */
export const WORKSPACE_READ_ONLY_MCP_TOOLS = new Set([
  "list_messages",
  "get_message",
  "list_threads",
  "get_thread",
  "list_labels",
  "get_profile",
  "list_spaces",
  "get_space",
  "gmail_list_messages",
  "gmail_get_message",
  "gmail_list_threads",
  "gmail_get_thread",
  "gmail_get_profile",
  "chat_list_spaces",
  "chat_list_messages",
  "chat_get_message",
]);

const WRITE_VERB_RE = /(?:^|[_.:-])(?:send|reply|draft|create|post|update|patch|modify|delete|trash|remove|archive|batch_modify|set|watch|forward)(?:$|[_.:-])/i;

export class WorkspaceReadOnlyViolationError extends Error {
  constructor(toolName: string) {
    super(`Refused non-read-only workspace MCP tool: ${toolName}`);
    this.name = "WorkspaceReadOnlyViolationError";
  }
}

export function assertReadOnlyWorkspaceMcpTool(toolName: string): void {
  const trimmed = toolName.trim();
  const base = trimmed.includes("__") ? trimmed.split("__").pop()! : trimmed.includes("/") ? trimmed.split("/").pop()! : trimmed;
  if (WRITE_VERB_RE.test(base) || !WORKSPACE_READ_ONLY_MCP_TOOLS.has(base.toLowerCase())) {
    throw new WorkspaceReadOnlyViolationError(toolName);
  }
}

export type WorkspaceMcpToolCaller = (
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface WorkspacePollSummary {
  readonly polledRules: number;
  readonly fetchedItems: number;
  readonly submittedItems: number;
  readonly errors: Array<{ ruleId: string; error: string }>;
}

function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function extractMessageList(raw: unknown): Array<{ id: string; threadId?: string }> {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  const list = asArray<Record<string, unknown>>(obj.messages ?? obj.items ?? (Array.isArray(raw) ? raw : []));
  return list
    .map((entry) => ({
      id: typeof entry.id === "string" ? entry.id.trim() : "",
      ...(typeof entry.threadId === "string" ? { threadId: entry.threadId.trim() } : {}),
    }))
    .filter((entry) => entry.id.length > 0);
}

function extractChatMessages(raw: unknown): Array<Record<string, unknown>> {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  return asArray<Record<string, unknown>>(obj.messages ?? obj.items ?? (Array.isArray(raw) ? raw : []));
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export async function pollWorkspaceMcpOnce(options: {
  config: WorkspaceWatchConfigFile;
  store?: Pick<WorkspaceSuggestionStore, "getWatermark" | "setWatermark">;
  callTool: WorkspaceMcpToolCaller;
  onItem: (item: RawWorkspaceInboundInput) => Promise<void>;
  maxResultsPerRule?: number;
  toolNames?: {
    gmailList?: string;
    gmailGet?: string;
    chatList?: string;
  };
  now?: () => number;
  signal?: AbortSignal;
}): Promise<WorkspacePollSummary> {
  const maxResults = Math.max(1, Math.min(options.maxResultsPerRule ?? MAX_RESULTS_PER_RULE_CEILING, MAX_RESULTS_PER_RULE_CEILING));
  const now = options.now ? options.now() : Date.now();
  const gmailListTool = options.toolNames?.gmailList ?? "gmail_list_messages";
  const gmailGetTool = options.toolNames?.gmailGet ?? "gmail_get_message";
  const chatListTool = options.toolNames?.chatList ?? "chat_list_messages";

  const safeCall = async (toolName: string, args: Record<string, unknown>): Promise<unknown> => {
    assertReadOnlyWorkspaceMcpTool(toolName);
    return options.callTool(toolName, args, options.signal);
  };

  let polledRules = 0;
  let fetchedItems = 0;
  let submittedItems = 0;
  const errors: Array<{ ruleId: string; error: string }> = [];

  for (const rule of options.config.rules) {
    if (!rule.enabled) continue;
    polledRules += 1;
    try {
      if (rule.source === "gmail") {
        const result = await pollGmailRule(rule, {
          store: options.store,
          safeCall,
          gmailListTool,
          gmailGetTool,
          maxResults,
          now,
          onItem: options.onItem,
        });
        fetchedItems += result.fetched;
        submittedItems += result.submitted;
      } else {
        const result = await pollChatRule(rule, {
          store: options.store,
          safeCall,
          chatListTool,
          maxResults,
          now,
          onItem: options.onItem,
        });
        fetchedItems += result.fetched;
        submittedItems += result.submitted;
      }
    } catch (error) {
      errors.push({ ruleId: rule.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return { polledRules, fetchedItems, submittedItems, errors };
}

async function pollGmailRule(
  rule: Extract<WorkspaceAllowRule, { source: "gmail" }>,
  ctx: {
    store?: Pick<WorkspaceSuggestionStore, "getWatermark" | "setWatermark">;
    safeCall: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
    gmailListTool: string;
    gmailGetTool: string;
    maxResults: number;
    now: number;
    onItem: (item: RawWorkspaceInboundInput) => Promise<void>;
  },
): Promise<{ fetched: number; submitted: number }> {
  const scopeKey = `rule:${rule.id}`;
  const prevCursor = Number(ctx.store?.getWatermark("gmail", rule.accountId, scopeKey) ?? "0");
  const afterEpochSec = prevCursor > 0 ? Math.max(0, Math.floor((prevCursor - GMAIL_OVERLAP_MS) / 1000)) : Math.floor((ctx.now - 24 * 3600_000) / 1000);
  const queryParts = [`after:${afterEpochSec}`, "-in:spam", "-in:trash"];
  const listRaw = await ctx.safeCall(ctx.gmailListTool, {
    q: queryParts.join(" "),
    ...(rule.labelIds?.length ? { labelIds: rule.labelIds } : {}),
    maxResults: ctx.maxResults,
  });

  const stubs = extractMessageList(listRaw).slice(0, ctx.maxResults);
  let maxSeenMs = prevCursor;
  let fetched = 0;
  let submitted = 0;

  for (const stub of stubs) {
    const full = await ctx.safeCall(ctx.gmailGetTool, { id: stub.id, format: "full" }) as Record<string, unknown> | null;
    if (!full || typeof full !== "object") continue;
    fetched += 1;
    const msg: RawGmailMessageInput = {
      source: "gmail",
      accountId: rule.accountId,
      id: typeof full.id === "string" ? full.id : stub.id,
      threadId: typeof full.threadId === "string" ? full.threadId : stub.threadId ?? stub.id,
      ...(Array.isArray(full.labelIds) ? { labelIds: full.labelIds.filter((v): v is string => typeof v === "string") } : {}),
      ...(full.internalDate !== undefined ? { internalDate: full.internalDate as string | number } : {}),
      ...(typeof full.snippet === "string" ? { snippet: full.snippet } : {}),
      ...(full.payload && typeof full.payload === "object" ? { payload: full.payload as RawGmailMessageInput["payload"] } : {}),
      ...(typeof full.plainText === "string" ? { plainText: full.plainText } : {}),
    };
    const ts = parseTimestampMs(msg.internalDate);
    if (ts > maxSeenMs) maxSeenMs = ts;
    await ctx.onItem(msg);
    submitted += 1;
  }

  if (ctx.store && maxSeenMs > prevCursor) {
    ctx.store.setWatermark("gmail", rule.accountId, scopeKey, String(maxSeenMs), ctx.now);
  }
  return { fetched, submitted };
}

async function pollChatRule(
  rule: Extract<WorkspaceAllowRule, { source: "google-chat" }>,
  ctx: {
    store?: Pick<WorkspaceSuggestionStore, "getWatermark" | "setWatermark">;
    safeCall: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
    chatListTool: string;
    maxResults: number;
    now: number;
    onItem: (item: RawWorkspaceInboundInput) => Promise<void>;
  },
): Promise<{ fetched: number; submitted: number }> {
  let fetched = 0;
  let submitted = 0;

  for (const spaceId of rule.spaceIds) {
    const scopeKey = `rule:${rule.id}:${spaceId}`;
    const prevCursor = Number(ctx.store?.getWatermark("google-chat", rule.accountId, scopeKey) ?? "0");
    const sinceIso = new Date(
      prevCursor > 0 ? Math.max(0, prevCursor - CHAT_OVERLAP_MS) : ctx.now - 24 * 3600_000,
    ).toISOString();

    const raw = await ctx.safeCall(ctx.chatListTool, {
      parent: spaceId,
      pageSize: ctx.maxResults,
      filter: `createTime > "${sinceIso}"`,
    });

    const entries = extractChatMessages(raw).slice(0, ctx.maxResults);
    let maxSeenMs = prevCursor;

    for (const entry of entries) {
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (!name) continue;
      fetched += 1;
      const sender = (entry.sender && typeof entry.sender === "object" ? entry.sender : {}) as Record<string, unknown>;
      const thread = (entry.thread && typeof entry.thread === "object" ? entry.thread : {}) as Record<string, unknown>;
      const msg: RawGoogleChatMessageInput = {
        source: "google-chat",
        accountId: rule.accountId,
        name,
        spaceId,
        ...(typeof thread.name === "string" ? { threadId: thread.name } : typeof entry.threadId === "string" ? { threadId: entry.threadId } : {}),
        ...(typeof sender.displayName === "string" ? { senderName: sender.displayName } : typeof entry.senderName === "string" ? { senderName: entry.senderName } : {}),
        ...(typeof sender.type === "string" ? { senderType: sender.type } : typeof entry.senderType === "string" ? { senderType: entry.senderType } : {}),
        mentionedOperator: entry.mentionedOperator === true,
        ...(entry.createTime !== undefined ? { createTime: entry.createTime as string | number } : {}),
        ...(typeof entry.text === "string" ? { text: entry.text } : {}),
      };
      const ts = parseTimestampMs(msg.createTime);
      if (ts > maxSeenMs) maxSeenMs = ts;
      await ctx.onItem(msg);
      submitted += 1;
    }

    if (ctx.store && maxSeenMs > prevCursor) {
      ctx.store.setWatermark("google-chat", rule.accountId, scopeKey, String(maxSeenMs), ctx.now);
    }
  }

  return { fetched, submitted };
}

export interface DiscoveredWorkspaceMcpServer {
  readonly name: string;
  readonly transport: "http" | "stdio" | "unknown";
  readonly target: string;
  readonly kind: "gmail" | "google-chat" | "google-workspace";
}

/**
 * Inspect Antigravity's `~/.gemini/config/mcp_config.json` (read-only) for
 * configured Google Workspace / Gmail / Chat MCP servers.
 */
export function discoverWorkspaceMcpServers(
  mcpConfigPath = join(homedir(), ".gemini", "config", "mcp_config.json"),
): { foundConfig: boolean; servers: DiscoveredWorkspaceMcpServer[] } {
  if (!existsSync(mcpConfigPath)) return { foundConfig: false, servers: [] };
  try {
    const parsed = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as { mcpServers?: Record<string, unknown> };
    const serversObj = parsed?.mcpServers;
    if (!serversObj || typeof serversObj !== "object") return { foundConfig: true, servers: [] };

    const servers: DiscoveredWorkspaceMcpServer[] = [];
    for (const [name, rawDef] of Object.entries(serversObj)) {
      if (!rawDef || typeof rawDef !== "object") continue;
      const def = rawDef as Record<string, unknown>;
      const url = typeof def.serverUrl === "string" ? def.serverUrl : typeof def.url === "string" ? def.url : "";
      const cmd = typeof def.command === "string" ? def.command : "";
      const haystack = `${name} ${url} ${cmd}`.toLowerCase();
      if (!/(?:gmail|chatmcp|google[_-]?chat|google[_-]?workspace|workspace[_-]?mcp)/.test(haystack)) continue;

      const kind: DiscoveredWorkspaceMcpServer["kind"] =
        haystack.includes("gmail")
          ? "gmail"
          : haystack.includes("chat")
            ? "google-chat"
            : "google-workspace";
      servers.push({
        name,
        transport: url ? "http" : cmd ? "stdio" : "unknown",
        target: url || cmd || "(unconfigured)",
        kind,
      });
    }
    return { foundConfig: true, servers };
  } catch {
    return { foundConfig: true, servers: [] };
  }
}
