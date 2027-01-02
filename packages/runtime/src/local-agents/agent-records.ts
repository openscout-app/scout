import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionState } from "@openscout/agent-sessions";
import type {
  AgentCapability,
  ActorIdentity,
  AgentDefinition,
  AgentEndpoint,
  AgentHarness,
  ScoutPermissionProfile,
} from "@openscout/protocol";
import { BUILT_IN_AGENT_DEFINITION_IDS, epochMs } from "@openscout/protocol";
import {
  type ManagedAgentHarness,
  type RelayHarnessProfiles,
  type RelayAgentCardLifecycle,
  type RelayRuntimeTransport,
  type RelayAgentOverride,
} from "../setup.js";
import { type CodexApprovalPolicy, type CodexSandboxMode } from "../permission-policy.js";
import type { InPlaceCheckpoint } from "../in-place/checkpoint.js";
import type { CodexAppServerInvocationOptions } from "./broker-replies.js";

export type LocalAgentRecord = {
  definitionId?: string;
  registrationSource?: RelayAgentOverride["source"];
  project: string;
  projectRoot?: string;
  tmuxSession: string;
  cwd: string;
  startedAt: number;
  systemPrompt?: string;
  harness?: AgentHarness;
  defaultHarness?: AgentHarness;
  harnessProfiles?: RelayHarnessProfiles;
  transport: RelayRuntimeTransport;
  capabilities?: AgentCapability[];
  launchArgs?: string[];
  crewRole?: string;
  permissionProfile?: ScoutPermissionProfile;
  card?: RelayAgentCardLifecycle;
};

export type LocalAgentConfigState = {
  agentId: string;
  editable: boolean;
  model: string | null;
  permissionProfile: ScoutPermissionProfile | null;
  systemPrompt: string;
  runtime: {
    cwd: string;
    harness: AgentHarness;
    transport: RelayRuntimeTransport;
    sessionId: string;
    wakePolicy: "on_demand";
  };
  launchArgs: string[];
  capabilities: AgentCapability[];
  applyMode: "restart";
  templateHint: string;
};

export type UpdateLocalAgentCardInput = {
  harness?: AgentHarness | string;
  model?: string | null;
  reasoningEffort?: string | null;
  permissionProfile?: ScoutPermissionProfile | string | null;
};

export type LocalAgentContextPolicy = {
  maxTurns: number;
  maxAgeMs: number;
  agingRatio: number;
};

export type LocalAgentContextWindowUsage = {
  contextInputTokens: number | null;
  totalTokens: number | null;
  contextWindowTokens: number | null;
  usedPercent: number | null;
};

export type LocalAgentContextState = {
  agentId: string;
  state: "fresh" | "aging" | "stale";
  reason: string | null;
  generatedAt: number;
  activeSessionId: string | null;
  sessionStartedAt: number | null;
  sessionAgeMs: number | null;
  turnCount: number;
  currentTurnActive: boolean;
  contextWindow: LocalAgentContextWindowUsage | null;
  canAutoReset: boolean;
  policy: LocalAgentContextPolicy;
  model: string | null;
  harness: AgentHarness;
  transport: RelayRuntimeTransport;
};

export type LocalAgentBinding = {
  actor: ActorIdentity;
  agent: AgentDefinition;
  endpoint: AgentEndpoint;
};

export type ScoutLocalAgentStatus = {
  agentId: string;
  definitionId: string;
  projectName: string;
  projectRoot: string;
  sessionId: string;
  startedAt: number;
  harness: AgentHarness;
  transport: RelayRuntimeTransport;
  isOnline: boolean;
  source: "configured" | "manual";
};

export type StartLocalAgentInput = {
  projectPath: string;
  agentName?: string;
  displayName?: string;
  harness?: AgentHarness;
  currentDirectory?: string;
  model?: string;
  provider?: string;
  reasoningEffort?: string;
  permissionProfile?: ScoutPermissionProfile | string;
  branch?: string;
  /** Override the agent's working directory (e.g., for git worktrees). */
  cwdOverride?: string;
  /** When false, only register/update the agent identity without warming a live session. */
  ensureOnline?: boolean;
  card?: LocalAgentCardLifecycleInput;
};

export type LocalAgentCardLifecycleInput = Partial<RelayAgentCardLifecycle> & {
  kind?: RelayAgentCardLifecycle["kind"];
};

export type PruneOneTimeLocalAgentCardsInput = {
  now?: number;
  maxAgeMs?: number;
  maxCount?: number;
  createdById?: string;
  projectRoot?: string;
  excludeAgentIds?: string[];
};

export type PruneOneTimeLocalAgentCardsResult = {
  inspected: number;
  remaining: number;
  retired: ScoutLocalAgentStatus[];
};

export const DEFAULT_LOCAL_AGENT_CAPABILITIES: AgentCapability[] = ["chat", "invoke", "deliver"];

export const DEFAULT_ONE_TIME_LOCAL_AGENT_CARD_TTL_MS = 24 * 60 * 60 * 1000;

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Like `parsePositiveInteger`, but 0 is a meaningful value (means "off"). */
export function parseNonNegativeInteger(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function resolveLocalAgentContextPolicy(): LocalAgentContextPolicy {
  return {
    maxTurns: parsePositiveInteger(process.env.OPENSCOUT_RANGER_CONTEXT_MAX_TURNS, 12),
    maxAgeMs: parsePositiveInteger(process.env.OPENSCOUT_RANGER_CONTEXT_MAX_AGE_MS, 2 * 60 * 60 * 1000),
    agingRatio: 0.75,
  };
}

export function normalizeContextTimestamp(value: number | undefined): number | null {
  return epochMs(value);
}

export function metadataRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteMetadataNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function resolveLocalAgentContextWindowUsage(
  snapshot: SessionState | null | undefined,
): LocalAgentContextWindowUsage | null {
  const providerMeta = metadataRecord(snapshot?.session.providerMeta);
  const observeUsage = metadataRecord(providerMeta?.observeUsage);
  if (!observeUsage) {
    return null;
  }

  const observedContextInputTokens = finiteMetadataNumber(observeUsage.contextInputTokens);
  const totalTokens = finiteMetadataNumber(observeUsage.totalTokens);
  const contextWindowTokens = finiteMetadataNumber(observeUsage.contextWindowTokens);
  if (observedContextInputTokens === null && totalTokens === null && contextWindowTokens === null) {
    return null;
  }

  const fallbackContextInputTokens = totalTokens !== null
    && contextWindowTokens !== null
    && totalTokens <= contextWindowTokens
    ? totalTokens
    : null;
  const contextInputTokens = observedContextInputTokens ?? fallbackContextInputTokens;
  const usedPercent = contextInputTokens !== null
    && contextWindowTokens !== null
    && contextWindowTokens > 0
    ? Math.max(0, Math.min(100, Math.round((contextInputTokens / contextWindowTokens) * 100)))
    : null;

  return {
    contextInputTokens,
    totalTokens,
    contextWindowTokens,
    usedPercent,
  };
}

export function classifyLocalAgentContextState(input: {
  turnCount: number;
  sessionAgeMs: number | null;
  currentTurnActive: boolean;
  policy: LocalAgentContextPolicy;
}): Pick<LocalAgentContextState, "state" | "reason" | "canAutoReset"> {
  const staleReasons: string[] = [];
  if (input.turnCount >= input.policy.maxTurns) {
    staleReasons.push(`${input.turnCount}/${input.policy.maxTurns} turns`);
  }
  if (input.sessionAgeMs !== null && input.sessionAgeMs >= input.policy.maxAgeMs) {
    staleReasons.push(`${Math.floor(input.sessionAgeMs / 60000)}m old`);
  }
  if (staleReasons.length > 0) {
    return {
      state: "stale",
      reason: staleReasons.join(", "),
      canAutoReset: !input.currentTurnActive,
    };
  }

  const agingTurnLimit = Math.max(1, Math.floor(input.policy.maxTurns * input.policy.agingRatio));
  const agingAgeLimit = Math.max(1, Math.floor(input.policy.maxAgeMs * input.policy.agingRatio));
  const agingReasons: string[] = [];
  if (input.turnCount >= agingTurnLimit) {
    agingReasons.push(`${input.turnCount}/${input.policy.maxTurns} turns`);
  }
  if (input.sessionAgeMs !== null && input.sessionAgeMs >= agingAgeLimit) {
    agingReasons.push(`${Math.floor(input.sessionAgeMs / 60000)}m old`);
  }

  return {
    state: agingReasons.length > 0 ? "aging" : "fresh",
    reason: agingReasons.length > 0 ? agingReasons.join(", ") : null,
    canAutoReset: false,
  };
}

export function expandHomePath(value: string): string {
  if (value === "~") {
    return process.env.HOME ?? process.cwd();
  }
  if (value.startsWith("~/")) {
    return join(process.env.HOME ?? process.cwd(), value.slice(2));
  }
  return value;
}

export function normalizeProjectPath(value: string): string {
  return resolve(expandHomePath(value.trim() || "."));
}

export function compactHomePath(value: string): string {
  const home = process.env.HOME;
  if (!home) {
    return value;
  }
  return value.startsWith(home) ? value.replace(home, "~") : value;
}

export function normalizeTmuxSessionName(value: string | undefined, agentId: string): string {
  const fallback = `relay-${agentId}`;
  const trimmed = value?.trim() ?? "";
  if (!trimmed) {
    return fallback.replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "") || "relay-agent";
  }

  const normalized = trimmed.replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || fallback.replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "") || "relay-agent";
}

export function normalizeLocalAgentCapabilities(value: unknown): AgentCapability[] {
  const allowed = new Set<AgentCapability>([
    "chat",
    "invoke",
    "deliver",
    "speak",
    "listen",
    "bridge",
    "summarize",
    "review",
    "execute",
  ]);
  const list = Array.isArray(value)
    ? value.map((entry) => String(entry).trim())
    : [];
  const normalized = Array.from(new Set(list.filter((entry): entry is AgentCapability => allowed.has(entry as AgentCapability))));
  return normalized.length > 0 ? normalized : [...DEFAULT_LOCAL_AGENT_CAPABILITIES];
}

function normalizeCardTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export function normalizeLocalAgentCardLifecycle(
  value: LocalAgentCardLifecycleInput | RelayAgentCardLifecycle | undefined,
  now = Date.now(),
): RelayAgentCardLifecycle | undefined {
  if (!value) {
    return undefined;
  }
  const kind = value.kind === "one_time"
    ? "one_time"
    : value.kind === "persistent"
      ? "persistent"
      : undefined;
  if (!kind) {
    return undefined;
  }
  const createdAt = normalizeCardTimestamp(value.createdAt) ?? now;
  const expiresAt = normalizeCardTimestamp(value.expiresAt);
  const maxUses = typeof value.maxUses === "number" && Number.isFinite(value.maxUses) && value.maxUses > 0
    ? Math.floor(value.maxUses)
    : undefined;
  const createdById = value.createdById?.trim();
  const inboxConversationId = value.inboxConversationId?.trim();

  return {
    kind,
    createdAt,
    ...(createdById ? { createdById } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(maxUses ? { maxUses } : {}),
    ...(inboxConversationId ? { inboxConversationId } : {}),
  };
}

export function localAgentStatusSource(
  agentId: string,
  overrides: Record<string, RelayAgentOverride>,
): ScoutLocalAgentStatus["source"] {
  return overrides[agentId]?.source === "manual" ? "manual" : "configured";
}

export function providerSessionIdFromMetadata(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  for (const key of ["externalSessionId", "threadId", "nativeSessionId"] as const) {
    const value = metadata?.[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/** Carry only the introduction when rebuilding a binding to the same conversation.
 * The prompt renderer still checks the version and actual delivery method. */
export function preserveSessionIntroduction(previous: AgentEndpoint | undefined, next: AgentEndpoint): AgentEndpoint {
  const intro = previous?.metadata?.scoutIntroduction;
  const sessionId = providerSessionIdFromMetadata(next.metadata);
  if (!intro || typeof intro !== "object" || !sessionId || next.metadata?.pendingExternalSession === true
    || previous?.harness !== next.harness || providerSessionIdFromMetadata(previous.metadata) !== sessionId
    || !("sessionId" in intro) || intro.sessionId !== sessionId) return next;
  return { ...next, metadata: { ...next.metadata, scoutIntroduction: intro } };
}

export function clearEndpointFailureMetadata(
  metadata: AgentEndpoint["metadata"] | undefined,
): NonNullable<AgentEndpoint["metadata"]> {
  const { lastError: _lastError, lastFailedAt: _lastFailedAt, ...baseMetadata } = metadata ?? {};
  return baseMetadata;
}

export function endpointStateAfterSuccessfulSessionWarmup(
  state: AgentEndpoint["state"],
): AgentEndpoint["state"] {
  return state === "active" ? "active" : "idle";
}

export function oneTimeCardCreatedAt(lifecycle: RelayAgentCardLifecycle): number {
  return normalizeCardTimestamp(lifecycle.createdAt) ?? 0;
}

export function shouldPruneOneTimeCard(
  lifecycle: RelayAgentCardLifecycle,
  now: number,
  maxAgeMs: number,
): boolean {
  if (lifecycle.kind !== "one_time") {
    return false;
  }
  if (lifecycle.expiresAt !== undefined && lifecycle.expiresAt <= now) {
    return true;
  }
  const createdAt = oneTimeCardCreatedAt(lifecycle);
  return createdAt > 0 && createdAt + maxAgeMs <= now;
}

export function oneTimeCardMatchesScope(
  agentId: string,
  override: RelayAgentOverride,
  input: PruneOneTimeLocalAgentCardsInput,
): boolean {
  if (BUILT_IN_AGENT_DEFINITION_IDS.has(agentId)) {
    return false;
  }
  const lifecycle = normalizeLocalAgentCardLifecycle(override.card);
  if (lifecycle?.kind !== "one_time") {
    return false;
  }
  if (input.createdById?.trim() && lifecycle.createdById !== input.createdById.trim()) {
    return false;
  }
  if (input.projectRoot?.trim()) {
    const scopedRoot = normalizeProjectPath(input.projectRoot);
    const cardRoot = normalizeProjectPath(override.projectRoot || override.runtime?.cwd || ".");
    if (cardRoot !== scopedRoot) {
      return false;
    }
  }
  return true;
}

export function endpointMetadataString(endpoint: AgentEndpoint, key: string): string | undefined {
  const value = endpoint.metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function endpointMetadataStringArray(endpoint: AgentEndpoint, key: string): string[] {
  const value = endpoint.metadata?.[key];
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return [value.trim()];
  }
  return [];
}

export function endpointAgentName(endpoint: AgentEndpoint): string {
  return endpointMetadataString(endpoint, "agentName")
    ?? endpointMetadataString(endpoint, "definitionId")
    ?? endpoint.agentId;
}

export function endpointRuntimeInstanceId(endpoint: AgentEndpoint): string {
  return endpointMetadataString(endpoint, "runtimeInstanceId")
    ?? endpointMetadataString(endpoint, "runtimeSessionId")
    ?? endpoint.sessionId
    ?? `relay-${endpointAgentName(endpoint)}`;
}

export function endpointCwd(endpoint: AgentEndpoint): string {
  return endpoint.cwd ?? endpoint.projectRoot ?? process.cwd();
}

export function attachedLocalSessionSystemPrompt(endpoint: AgentEndpoint): string {
  const explicit = endpointMetadataString(endpoint, "systemPrompt");
  if (explicit) {
    return explicit;
  }

  return "Resume the existing session without changing its identity or prior context.";
}

export function attachedCodexApprovalPolicy(endpoint: AgentEndpoint): CodexApprovalPolicy | undefined {
  const value = endpointMetadataString(endpoint, "approvalPolicy");
  return value === "untrusted"
    || value === "on-request"
    || value === "on-failure"
    || value === "never"
    ? value
    : undefined;
}

export function attachedCodexSandbox(endpoint: AgentEndpoint): CodexSandboxMode | undefined {
  const value = endpointMetadataString(endpoint, "sandbox");
  return value === "read-only"
    || value === "workspace-write"
    || value === "danger-full-access"
    ? value
    : undefined;
}

/**
 * The Codex thread a launch of this endpoint must resume, or undefined when
 * the launch may start its own thread (Scoutbot owns its threads). With a
 * thread id the launch uses requireExistingThread, so it never starts a
 * different thread in its place.
 */
export function codexEndpointResumeThreadId(endpoint: AgentEndpoint): string | undefined {
  if (endpoint.metadata?.source === "scoutbot") return undefined;
  return endpointMetadataString(endpoint, "threadId")
    ?? endpointMetadataString(endpoint, "externalSessionId")
    ?? undefined;
}

export type ResolvedAgentName = {
  agentId: string;
  definitionId: string;
  projectRoot: string;
};

export type ResolveLocalAgentByNameOptions = {
  matchProjectName?: boolean;
};

export function resolvedAgentNameFromOverride(
  agentId: string,
  override: RelayAgentOverride,
): ResolvedAgentName {
  return {
    agentId,
    definitionId: override.definitionId ?? agentId,
    projectRoot: override.projectRoot,
  };
}

export type ResolvedAgentIdentity = {
  definitionId: string;
  displayName: string;
  instanceId: string;
  branch: string | null;
  nodeQualifier: string;
  harness: ManagedAgentHarness;
  projectRoot: string;
  projectName: string;
  source: "existing" | "new" | "config";
};

export function readPersistedSessionCatalogId(runtimeDir: string): string | null {
  try {
    const catalogPath = join(runtimeDir, "session-catalog.json");
    if (existsSync(catalogPath)) {
      const raw = readFileSync(catalogPath, "utf8").trim();
      if (raw) {
        const catalog = JSON.parse(raw) as { activeSessionId?: string | null };
        if (typeof catalog.activeSessionId === "string" && catalog.activeSessionId.trim()) {
          return catalog.activeSessionId.trim();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function readPersistedLegacySessionId(runtimeDir: string, filename: string): string | null {
  try {
    const legacyPath = join(runtimeDir, filename);
    if (existsSync(legacyPath)) {
      const value = readFileSync(legacyPath, "utf8").trim();
      return value || null;
    }
    return null;
  } catch {
    return null;
  }
}

export type LocalAgentInvocationResult = {
  output: string;
  externalSessionId?: string | null;
  metadata?: Record<string, unknown>;
};

export type LocalAgentInvocationHooks = {
  /**
   * Harness identity observed before the turn ends. The caller persists it at
   * once so a turn that never completes cleanly still leaves the endpoint bound.
   */
  onSessionObserved?: (metadata: Record<string, unknown>) => Promise<void> | void;
  /** What the delivery is waiting on, in one sentence, for the task's record. */
  onProgress?: (summary: string) => Promise<void> | void;
  onCodexSubmission?: CodexAppServerInvocationOptions["onSubmission"];
  /** False once the task was cancelled or finished another way; delivery stops. */
  shouldContinue?: () => boolean;
  /** Where an earlier runtime left a delivery into an open session, if one started it. */
  inPlaceCheckpoint?: () => InPlaceCheckpoint | null;
  /** Record where that delivery stands on the task; null clears it. */
  saveInPlaceCheckpoint?: (checkpoint: InPlaceCheckpoint | null) => Promise<void> | void;
};
