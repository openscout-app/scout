/**
 * Operator-owned allowlist configuration for the workspace suggestion box.
 *
 * Stored at `$OPENSCOUT_HOME/workspace-watch.json`. Malformed entries are
 * dropped rather than widened; missing or unreadable files resolve to a
 * disabled configuration with zero rules.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  WORKSPACE_SUGGESTION_ENGINES,
  WORKSPACE_SUGGESTION_LIMITS,
  type WorkspaceAllowRule,
  type WorkspaceLane,
  type WorkspaceLaneJustBashContext,
  type WorkspaceSuggestionEngineId,
  type WorkspaceWatchConfigFile,
} from "@openscout/protocol";
import { resolveOpenScoutHome } from "../support-paths.js";

const LANE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const RULE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CHAT_SPACE_ID_RE = /^spaces\/[A-Za-z0-9_-]{3,128}$/;

export function workspaceWatchConfigPath(home = resolveOpenScoutHome()): string {
  return join(home, "workspace-watch.json");
}

export function workspaceSuggestionsDbPath(home = resolveOpenScoutHome()): string {
  return join(home, "workspace-suggestions.db");
}

export function defaultWorkspaceWatchConfig(): WorkspaceWatchConfigFile {
  return {
    version: 1,
    enabled: false,
    pollIntervalMs: WORKSPACE_SUGGESTION_LIMITS.defaultPollIntervalMs,
    dailyItemCap: WORKSPACE_SUGGESTION_LIMITS.defaultDailyItemCap,
    engine: "local-subscription",
    useJevGate: false,
    lanes: [],
    rules: [],
  };
}

function normalizeEmailAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 254 || /\s/.test(trimmed)) return null;
  const at = trimmed.indexOf("@");
  if (at <= 0 || at !== trimmed.lastIndexOf("@") || at === trimmed.length - 1) return null;
  return trimmed;
}

function parseJustBashContext(raw: unknown): WorkspaceLaneJustBashContext | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const projectRoot = typeof record.projectRoot === "string" ? record.projectRoot.trim() : "";
  if (!projectRoot || !isAbsolute(projectRoot) || resolve(projectRoot) === resolve(sep)) return undefined;

  const includeGlobs = Array.isArray(record.includeGlobs)
    ? record.includeGlobs
        .filter((g): g is string => typeof g === "string")
        .map((g) => g.trim())
        .filter((g) => g.length > 0 && !g.startsWith("/") && !g.includes(".."))
        .slice(0, 32)
    : [];
  if (includeGlobs.length === 0) return undefined;

  const rawMax = typeof record.maxTotalBytes === "number" && Number.isFinite(record.maxTotalBytes)
    ? Math.floor(record.maxTotalBytes)
    : WORKSPACE_SUGGESTION_LIMITS.maxLaneContextBytes;
  const maxTotalBytes = Math.max(1_024, Math.min(rawMax, WORKSPACE_SUGGESTION_LIMITS.maxLaneContextBytes));

  const rawLog = typeof record.includeGitLogCount === "number" && Number.isFinite(record.includeGitLogCount)
    ? Math.floor(record.includeGitLogCount)
    : undefined;
  const includeGitLogCount = rawLog !== undefined ? Math.max(0, Math.min(rawLog, 50)) : undefined;

  return {
    projectRoot: resolve(projectRoot),
    includeGlobs,
    maxTotalBytes,
    ...(includeGitLogCount !== undefined ? { includeGitLogCount } : {}),
  };
}

function parseLane(raw: unknown): WorkspaceLane | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
  const displayName = typeof record.displayName === "string" ? record.displayName.trim().slice(0, 80) : "";
  if (!LANE_ID_RE.test(id) || !displayName) return null;
  const justBashContext = parseJustBashContext(record.justBashContext);
  return {
    id,
    displayName,
    ...(justBashContext ? { justBashContext } : {}),
  };
}

function parseRule(raw: unknown, validLaneIds: Set<string>): WorkspaceAllowRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
  const accountId = typeof record.accountId === "string" ? record.accountId.trim() : "";
  if (!RULE_ID_RE.test(id) || !accountId || accountId.length > 256) return null;
  const enabled = record.enabled === true;
  const rawDefaultLane = typeof record.defaultLaneId === "string" ? record.defaultLaneId.trim().toLowerCase() : "";
  const defaultLaneId = rawDefaultLane && validLaneIds.has(rawDefaultLane) ? rawDefaultLane : undefined;

  if (record.source === "gmail") {
    const labelIds = Array.isArray(record.labelIds)
      ? [...new Set(record.labelIds.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))]
      : [];
    const fromAddresses = Array.isArray(record.fromAddresses)
      ? [...new Set(record.fromAddresses.map(normalizeEmailAddress).filter((v): v is string => Boolean(v)))]
      : [];
    // Fail closed: a Gmail rule with neither labelIds nor fromAddresses would match the whole mailbox.
    if (labelIds.length === 0 && fromAddresses.length === 0) return null;
    return {
      id,
      enabled,
      source: "gmail",
      accountId,
      ...(labelIds.length ? { labelIds } : {}),
      ...(fromAddresses.length ? { fromAddresses } : {}),
      ignoreBulkHeaders: true,
      ...(defaultLaneId ? { defaultLaneId } : {}),
    };
  }

  if (record.source === "google-chat") {
    const spaceIds = Array.isArray(record.spaceIds)
      ? [...new Set(
          record.spaceIds
            .filter((v): v is string => typeof v === "string")
            .map((v) => v.trim())
            .filter((v) => CHAT_SPACE_ID_RE.test(v)),
        )]
      : [];
    if (spaceIds.length === 0) return null;
    return {
      id,
      enabled,
      source: "google-chat",
      accountId,
      spaceIds,
      requireMention: record.requireMention !== false,
      ignoreBots: true,
      ...(defaultLaneId ? { defaultLaneId } : {}),
    };
  }

  return null;
}

/** Parse a workspace-watch config file. Malformed entries are dropped, never widened. */
export function parseWorkspaceWatchConfig(raw: unknown): WorkspaceWatchConfigFile {
  const empty = defaultWorkspaceWatchConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return empty;

  const lanes: WorkspaceLane[] = [];
  const seenLaneIds = new Set<string>();
  for (const entry of Array.isArray(record.lanes) ? record.lanes : []) {
    if (lanes.length >= WORKSPACE_SUGGESTION_LIMITS.maxLaneCount) break;
    const lane = parseLane(entry);
    if (!lane || seenLaneIds.has(lane.id)) continue;
    seenLaneIds.add(lane.id);
    lanes.push(lane);
  }

  const rules: WorkspaceAllowRule[] = [];
  const seenRuleIds = new Set<string>();
  for (const entry of Array.isArray(record.rules) ? record.rules : []) {
    const rule = parseRule(entry, seenLaneIds);
    if (!rule || seenRuleIds.has(rule.id)) continue;
    seenRuleIds.add(rule.id);
    rules.push(rule);
  }

  const pollRaw = typeof record.pollIntervalMs === "number" && Number.isFinite(record.pollIntervalMs)
    ? Math.floor(record.pollIntervalMs)
    : WORKSPACE_SUGGESTION_LIMITS.defaultPollIntervalMs;
  const pollIntervalMs = Math.max(WORKSPACE_SUGGESTION_LIMITS.minPollIntervalMs, pollRaw);

  const capRaw = typeof record.dailyItemCap === "number" && Number.isFinite(record.dailyItemCap)
    ? Math.floor(record.dailyItemCap)
    : WORKSPACE_SUGGESTION_LIMITS.defaultDailyItemCap;
  const dailyItemCap = Math.max(
    WORKSPACE_SUGGESTION_LIMITS.minDailyItemCap,
    Math.min(capRaw, WORKSPACE_SUGGESTION_LIMITS.maxDailyItemCap),
  );

  const engine: WorkspaceSuggestionEngineId =
    typeof record.engine === "string" && (WORKSPACE_SUGGESTION_ENGINES as readonly string[]).includes(record.engine)
      ? (record.engine as WorkspaceSuggestionEngineId)
      : "local-subscription";

  return {
    version: 1,
    enabled: record.enabled === true,
    pollIntervalMs,
    dailyItemCap,
    engine,
    useJevGate: record.useJevGate === true,
    lanes,
    rules,
  };
}

export function loadWorkspaceWatchConfig(path = workspaceWatchConfigPath()): WorkspaceWatchConfigFile {
  try {
    if (!existsSync(path)) return defaultWorkspaceWatchConfig();
    return parseWorkspaceWatchConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return defaultWorkspaceWatchConfig();
  }
}

export function saveWorkspaceWatchConfig(
  config: WorkspaceWatchConfigFile,
  path = workspaceWatchConfigPath(),
): WorkspaceWatchConfigFile {
  const sanitized = parseWorkspaceWatchConfig(config);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Best-effort permission tightening.
  }
  renameSync(tmp, path);
  return sanitized;
}
