import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  WORKSPACE_SUGGESTION_ENGINES,
  WORKSPACE_SUGGESTION_STATUSES,
  type WorkspaceAllowRule,
  type WorkspaceLane,
  type WorkspaceSuggestionEngineId,
  type WorkspaceSuggestionRecord,
  type WorkspaceSuggestionStatus,
  type WorkspaceSuggestionStatusSummary,
  type WorkspaceWatchConfigFile,
} from "@openscout/protocol";
import {
  defaultWorkspaceWatchConfig,
  discoverWorkspaceMcpServers,
  loadWorkspaceWatchConfig,
  saveWorkspaceWatchConfig,
  workspaceWatchConfigPath,
} from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/service.ts";

const WORKSPACE_USAGE = `Usage:
  scout workspace [status]
  scout workspace init [--account <id>] [--allow <a@b.com,c@d.com>] [--labels <Bugs,VIP>] [--spaces <spaces/AAA,...>] [--lane <id:Name>] [--engine local-subscription|vercel-gateway-zdr|cf-workers-ai] [--jev] [--enable]
  scout workspace doctor
  scout workspace list [--status open|copied|dismissed|superseded] [--limit <n>]
  scout workspace ingest --file <path>
  scout workspace dismiss <id> [--version <ver>]
  scout workspace copy <id> [--version <ver>]
  scout workspace steer <id> --note <text> [--version <ver>]`;

export const WORKSPACE_HELP = `${WORKSPACE_USAGE}

Manage the zero-authority workspace suggestion appliance (allowlisted Gmail & Google Chat -> inert cards):
  - init      Create or update ~/.openscout/workspace-watch.json (0600) with strict allowlist rules.
  - doctor    Verify allowlist config, engine availability, and Antigravity Workspace MCP servers (0 write scopes).
  - status    Inspect local config and live runtime suggestion counts.
  - list      List inert suggestion cards from the local runtime.
  - ingest    Submit one raw Gmail/Chat JSON envelope (or array) to the local runtime.
  - copy      Mark a suggestion copied and print its inert plain text for manual review.
  - steer     Send a 1-line feedback note to draft a revised suggestion version.
  - dismiss   Dismiss an open suggestion card.`;

function normalizeFlagArgs(args: string[]): string[] {
  return args.flatMap((arg) => {
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 2) return [arg.slice(0, eq), arg.slice(eq + 1)];
    return [arg];
  });
}

function splitCsv(raw: string): string[] {
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export interface WorkspaceCliDeps {
  fetchJson?: <T>(path: string, init?: RequestInit) => Promise<T>;
  configPath?: string;
  mcpConfigPath?: string;
  env?: NodeJS.ProcessEnv;
}

async function defaultFetchWorkspaceJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(new URL(path, resolveScoutBrokerUrl()), init);
  const payload = await response.json().catch(() => ({})) as T & { error?: string; detail?: string };
  if (!response.ok) {
    throw new ScoutCliError(
      payload.detail ? `${payload.error}: ${payload.detail}` : payload.error || `workspace request failed (${response.status})`,
    );
  }
  return payload;
}

async function resolveVersionForSuggestion(
  id: string,
  explicitVersion: string | undefined,
  fetchJson: <T>(path: string, init?: RequestInit) => Promise<T>,
): Promise<string> {
  if (explicitVersion) return explicitVersion;
  const { suggestions } = await fetchJson<{ suggestions: WorkspaceSuggestionRecord[] }>("/v1/workspace/suggestions?limit=100");
  const found = suggestions.find((s) => s.id === id);
  if (!found) throw new ScoutCliError(`suggestion not found: ${id}`);
  return found.version;
}

async function runInit(context: ScoutCommandContext, rawArgs: string[], deps: WorkspaceCliDeps): Promise<void> {
  const args = normalizeFlagArgs(rawArgs);
  const configPath = deps.configPath ?? workspaceWatchConfigPath();
  const existing = loadWorkspaceWatchConfig(configPath);
  let accountId = "default";
  const allowEmails: string[] = [];
  const labelIds: string[] = [];
  const spaceIds: string[] = [];
  const lanes: WorkspaceLane[] = [...existing.lanes];
  let engine: WorkspaceSuggestionEngineId = existing.engine;
  let useJevGate = existing.useJevGate;
  let enable = existing.enabled;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const next = () => {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new ScoutCliError(WORKSPACE_USAGE);
      return value;
    };
    if (arg === "--account") accountId = next().trim();
    else if (arg === "--allow") allowEmails.push(...splitCsv(next()));
    else if (arg === "--labels") labelIds.push(...splitCsv(next()));
    else if (arg === "--spaces") spaceIds.push(...splitCsv(next()));
    else if (arg === "--lane") {
      const spec = next();
      const [id, ...rest] = spec.split(":");
      const laneId = (id ?? "").trim().toLowerCase();
      const displayName = (rest.join(":") || laneId).trim();
      if (!laneId) throw new ScoutCliError(`invalid --lane value: ${spec} (expected id:Display Name)`);
      if (!lanes.some((l) => l.id === laneId)) lanes.push({ id: laneId, displayName });
    } else if (arg === "--engine") {
      const value = next();
      if (!(WORKSPACE_SUGGESTION_ENGINES as readonly string[]).includes(value)) {
        throw new ScoutCliError(`invalid --engine: ${value} (expected ${WORKSPACE_SUGGESTION_ENGINES.join(", ")})`);
      }
      engine = value as WorkspaceSuggestionEngineId;
    } else if (arg === "--jev") useJevGate = true;
    else if (arg === "--no-jev") useJevGate = false;
    else if (arg === "--enable") enable = true;
    else if (arg === "--disable") enable = false;
    else throw new ScoutCliError(WORKSPACE_USAGE);
  }

  const rules: WorkspaceAllowRule[] = [...existing.rules];
  if (allowEmails.length > 0 || labelIds.length > 0) {
    const gmailRule: WorkspaceAllowRule = {
      id: "gmail-allowlist",
      enabled: true,
      source: "gmail",
      accountId,
      ...(allowEmails.length > 0 ? { fromAddresses: allowEmails } : {}),
      ...(labelIds.length > 0 ? { labelIds } : {}),
      ignoreBulkHeaders: true,
      ...(lanes[0] ? { defaultLaneId: lanes[0].id } : {}),
    };
    const idx = rules.findIndex((r) => r.id === gmailRule.id);
    if (idx >= 0) rules[idx] = gmailRule;
    else rules.push(gmailRule);
  }

  if (spaceIds.length > 0) {
    const chatRule: WorkspaceAllowRule = {
      id: "chat-allowlist",
      enabled: true,
      source: "google-chat",
      accountId,
      spaceIds,
      requireMention: true,
      ignoreBots: true,
      ...(lanes[0] ? { defaultLaneId: lanes[0].id } : {}),
    };
    const idx = rules.findIndex((r) => r.id === chatRule.id);
    if (idx >= 0) rules[idx] = chatRule;
    else rules.push(chatRule);
  }

  const nextConfig: WorkspaceWatchConfigFile = {
    ...defaultWorkspaceWatchConfig(),
    ...existing,
    enabled: enable,
    engine,
    useJevGate,
    lanes,
    rules,
  };
  const saved = saveWorkspaceWatchConfig(nextConfig, configPath);

  context.output.writeValue({ path: configPath, config: saved }, () => [
    `Saved workspace-watch config to ${configPath}`,
    `  enabled: ${saved.enabled}  engine: ${saved.engine}  jev: ${saved.useJevGate}`,
    `  rules: ${saved.rules.length}  lanes: ${saved.lanes.length}`,
  ].join("\n"));
}

async function runDoctor(context: ScoutCommandContext, deps: WorkspaceCliDeps): Promise<void> {
  const env = deps.env ?? process.env;
  const configPath = deps.configPath ?? workspaceWatchConfigPath();
  const config = loadWorkspaceWatchConfig(configPath);
  const mcp = discoverWorkspaceMcpServers(deps.mcpConfigPath);

  const engineReady =
    config.engine === "vercel-gateway-zdr"
      ? Boolean(env.VERCEL_AI_GATEWAY_API_KEY?.trim())
      : config.engine === "cf-workers-ai"
        ? Boolean(env.OPENSCOUT_SUGGEST_WORKER_URL?.trim())
        : true;

  const jevReady = Boolean(env.TYPESAFE_API_KEY?.trim());
  const checks = {
    configPath,
    enabled: config.enabled,
    activeRules: config.rules.filter((r) => r.enabled).length,
    lanes: config.lanes.length,
    engine: config.engine,
    engineReady,
    useJevGate: config.useJevGate,
    jevReady,
    writeAuthority: "none (v0.1 display-only cards)",
    antigravityMcpConfigFound: mcp.foundConfig,
    workspaceMcpServers: mcp.servers,
  };

  context.output.writeValue(checks, () => [
    `Workspace Suggestion Box Doctor`,
    `  config:   ${checks.configPath} (${checks.enabled ? "enabled" : "disabled"}, ${checks.activeRules} active rule(s), ${checks.lanes} lane(s))`,
    `  engine:   ${checks.engine} (${checks.engineReady ? "ready" : "missing env config"})`,
    `  jev gate: ${checks.useJevGate ? (checks.jevReady ? "enabled & ready" : "enabled (missing TYPESAFE_API_KEY)") : "off"}`,
    `  posture:  ${checks.writeAuthority}`,
    `  mcp:      ${mcp.servers.length > 0 ? mcp.servers.map((s) => `${s.name} [${s.kind}]`).join(", ") : "no Gmail/Chat MCP server found in ~/.gemini/config/mcp_config.json"}`,
  ].join("\n"));
}

async function runStatus(context: ScoutCommandContext, fetchJson: <T>(path: string, init?: RequestInit) => Promise<T>): Promise<void> {
  const summary = await fetchJson<WorkspaceSuggestionStatusSummary>("/v1/workspace/status");
  context.output.writeValue(summary, () => [
    `Workspace Suggestion Box (${summary.enabled ? "enabled" : "disabled"})`,
    `  engine: ${summary.engine}  jev: ${summary.useJevGate}  open: ${summary.openCount}`,
    `  daily:  ${summary.dailyCount}/${summary.dailyItemCap}  rules: ${summary.ruleCount}  lanes: ${summary.laneCount}`,
    ...(summary.lastError ? [`  last error: ${summary.lastError}`] : []),
  ].join("\n"));
}

async function runList(context: ScoutCommandContext, rawArgs: string[], fetchJson: <T>(path: string, init?: RequestInit) => Promise<T>): Promise<void> {
  const args = normalizeFlagArgs(rawArgs);
  let status: WorkspaceSuggestionStatus | undefined;
  let limit: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const next = () => {
      const v = args[++i];
      if (!v || v.startsWith("--")) throw new ScoutCliError(WORKSPACE_USAGE);
      return v;
    };
    if (arg === "--status") {
      const value = next();
      if (!(WORKSPACE_SUGGESTION_STATUSES as readonly string[]).includes(value)) {
        throw new ScoutCliError(`invalid --status: ${value}`);
      }
      status = value as WorkspaceSuggestionStatus;
    } else if (arg === "--limit") {
      limit = Number.parseInt(next(), 10);
      if (!Number.isFinite(limit) || limit < 1) throw new ScoutCliError("invalid --limit");
    } else throw new ScoutCliError(WORKSPACE_USAGE);
  }

  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (limit !== undefined) params.set("limit", String(limit));
  const suffix = params.toString() ? `?${params.toString()}` : "";
  const result = await fetchJson<{ suggestions: WorkspaceSuggestionRecord[] }>(`/v1/workspace/suggestions${suffix}`);

  context.output.writeValue(result, () => {
    if (result.suggestions.length === 0) return "No workspace suggestions.";
    return result.suggestions
      .map((s) => {
        const warn = s.provenance.replyToMismatch ? " [REPLY-TO MISMATCH]" : "";
        const lane = s.suggestion.agentCategory ? ` · ${s.suggestion.agentCategory}` : "";
        return `${s.id} [${s.status}] ${s.provenance.source} · ${s.provenance.fromDisplay}${warn}${lane}\n  ${s.suggestion.title}\n  ${s.suggestion.text}`;
      })
      .join("\n\n");
  });
}

async function runIngest(context: ScoutCommandContext, rawArgs: string[], fetchJson: <T>(path: string, init?: RequestInit) => Promise<T>): Promise<void> {
  const args = normalizeFlagArgs(rawArgs);
  let filePath: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new ScoutCliError(WORKSPACE_USAGE);
      filePath = resolve(value);
    } else throw new ScoutCliError(WORKSPACE_USAGE);
  }
  if (!filePath) throw new ScoutCliError(WORKSPACE_USAGE);

  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const outcomes: Array<Record<string, unknown>> = [];
  for (const item of items) {
    const outcome = await fetchJson<Record<string, unknown>>("/v1/workspace/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(item),
    });
    outcomes.push(outcome);
  }

  context.output.writeValue({ count: outcomes.length, outcomes }, () =>
    outcomes
      .map((o) => {
        if (o.status === "suggested" && o.record && typeof o.record === "object") {
          const rec = o.record as WorkspaceSuggestionRecord;
          return `suggested ${rec.id}: ${rec.suggestion.title}`;
        }
        return `${String(o.status)}${o.reason ? ` (${String(o.reason)})` : ""}`;
      })
      .join("\n"),
  );
}

async function runCardAction(
  context: ScoutCommandContext,
  action: "dismiss" | "copy" | "steer",
  rawArgs: string[],
  fetchJson: <T>(path: string, init?: RequestInit) => Promise<T>,
): Promise<void> {
  const args = normalizeFlagArgs(rawArgs);
  let id: string | undefined;
  let version: string | undefined;
  let note: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--version") {
      version = args[++i];
      if (!version || version.startsWith("--")) throw new ScoutCliError(WORKSPACE_USAGE);
    } else if (arg === "--note") {
      note = args[++i];
      if (!note || note.startsWith("--")) throw new ScoutCliError(WORKSPACE_USAGE);
    } else if (arg.startsWith("--")) {
      throw new ScoutCliError(WORKSPACE_USAGE);
    } else if (!id) {
      id = arg;
    } else {
      throw new ScoutCliError(WORKSPACE_USAGE);
    }
  }
  if (!id) throw new ScoutCliError(WORKSPACE_USAGE);
  if (action === "steer" && !note) throw new ScoutCliError("`scout workspace steer` requires --note <text>");

  const resolvedVersion = await resolveVersionForSuggestion(id, version, fetchJson);
  const endpointAction = action === "copy" ? "copied" : action;
  const result = await fetchJson<{ ok: boolean; suggestion: WorkspaceSuggestionRecord }>(
    `/v1/workspace/suggestions/${encodeURIComponent(id)}/${endpointAction}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: resolvedVersion, ...(note ? { note } : {}) }),
    },
  );

  context.output.writeValue(result, () => {
    if (action === "copy") {
      return [
        `Marked ${result.suggestion.id} copied. Review carefully before sending:`,
        "",
        result.suggestion.suggestion.text,
      ].join("\n");
    }
    if (action === "steer") {
      return `Revised suggestion ${result.suggestion.id}: ${result.suggestion.suggestion.title}\n${result.suggestion.suggestion.text}`;
    }
    return `Dismissed ${result.suggestion.id}`;
  });
}

export async function runWorkspaceCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: WorkspaceCliDeps = {},
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(WORKSPACE_HELP);
    return;
  }
  const fetchJson = deps.fetchJson ?? defaultFetchWorkspaceJson;
  const [sub = "status", ...rest] = args;

  if (sub === "init") return runInit(context, rest, deps);
  if (sub === "doctor") return runDoctor(context, deps);
  if (sub === "status") return runStatus(context, fetchJson);
  if (sub === "list" || sub === "ls") return runList(context, rest, fetchJson);
  if (sub === "ingest") return runIngest(context, rest, fetchJson);
  if (sub === "dismiss") return runCardAction(context, "dismiss", rest, fetchJson);
  if (sub === "copy") return runCardAction(context, "copy", rest, fetchJson);
  if (sub === "steer") return runCardAction(context, "steer", rest, fetchJson);

  throw new ScoutCliError(WORKSPACE_USAGE);
}
