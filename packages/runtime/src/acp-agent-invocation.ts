import { basename } from "node:path";
import { warmWorkerContinuation } from "./host-launch-admission.js";
import {
  createLocalAgentClient,
  type LocalAgentClient,
  type LocalAgentHarness,
  type LocalAgentTransport,
} from "@openscout/agent-sessions/local";
import type { Action, AgentSessionStreamEvent } from "@openscout/agent-sessions";
import type { TailEvent } from "./tail/types.js";

import type { RuntimeTimer } from "./portable-types.js";
import { buildManagedAgentEnvironment } from "./managed-agent-environment.js";
import { bindManagedPermissionRequester } from "./managed-permission.js";
import { describeNativePermission } from "./native-permission.js";
import { decideNativeToolSupervisor, type PermissionSupervisorVerdict } from "./permission-supervisor.js";
import { capContinuationLevel, loadContinuationPolicy } from "./continuation/grants.js";
import type { PermissionSignals } from "./continuation/signals.js";

/** The runtime's escalation signals, so ACP calls are read like native ones. */
let acpPermissionSignals: PermissionSignals | undefined;
export function configureAcpPermissionSignals(signals: PermissionSignals | undefined): void {
  acpPermissionSignals = signals;
}

/** The watcher's verdict on an ACP call. One that throws never approves: the call waits for the operator. */
export function acpSupervisorVerdict(
  tool: Parameters<typeof decideNativeToolSupervisor>[0],
  sessionId: string,
  signals: PermissionSignals | undefined = acpPermissionSignals,
  policy?: Parameters<typeof decideNativeToolSupervisor>[1],
): PermissionSupervisorVerdict {
  try {
    return decideNativeToolSupervisor({ ...tool, sessionId }, policy, signals);
  } catch {
    return { act: "notify", reason: "watcher error", risk: "unknown", grant: "error" };
  }
}
import { acpPermissionDescription, acpPermissionPresentation, acpPermissionTool } from "./acp-permission-tool.js";
import {
  ANTIGRAVITY_ACP_DESCRIPTOR,
  acpHarnessForAdapter,
  acpTransportForAdapter,
  type AcpAdapterType,
} from "./harness-adapter/runtime-descriptors.js";
import { RequesterWaitTimeoutError } from "./requester-timeout.js";

export interface AcpAgentInvocationOptions {
  adapterType: AcpAdapterType;
  label: string;
  /** Stable broker/runtime session id. It is not an ACP provider session id. */
  sessionId: string;
  /** Stable resolved endpoint key used to own one live ACP process. */
  poolKey?: string;
  /** Provider-native ACP session id used only when attaching a cold process. */
  resumeSessionId?: string;
  cwd: string;
  prompt: string;
  captureInitialContext?: () => string | Promise<string>;
  name?: string;
  timeoutMs?: number;
  hardCeilingMs?: number;
  crewRole?: string;
  adapterOptions?: Record<string, unknown>;
  /**
   * Called with the provider-native ACP session id as soon as the session
   * exists, before the prompt runs. Without it the id is only known when the
   * turn returns, so a long turn has no native identity while it works.
   */
  onNativeSession?: (nativeSessionId: string) => Promise<void> | void;
}

export interface AcpAgentInvocationResult {
  output: string;
  /** Provider-native ACP session id, suitable for a later cold resume. */
  sessionId: string;
  metadata?: Record<string, unknown>;
  /** Token counts as reported by the provider, when it reports any. */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    totalTokens?: number;
  };
}

type AcpPoolEntry = {
  client: LocalAgentClient;
  fingerprint: string;
  nativeSessionId?: string;
};

// Env-tunable like the OPENSCOUT_TMUX_VERIFY_* deadlines — a VARIANT, not a
// one-way door. 60 min: 30 min was below a realistic multi-chapter turn and
// capped every ACP turn on every node regardless of what the ask declared.
const DEFAULT_ACP_HARD_CEILING_MS = 60 * 60_000;
const DEFAULT_ACP_HARD_CEILING_MAX_MS = 6 * 60 * 60_000;

function configuredAcpHardCeilingMs(): number {
  const parsed = Number.parseInt(process.env.OPENSCOUT_ACP_HARD_CEILING_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ACP_HARD_CEILING_MS;
}

function configuredAcpHardCeilingMaxMs(): number {
  const parsed = Number.parseInt(process.env.OPENSCOUT_ACP_HARD_CEILING_MAX_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ACP_HARD_CEILING_MAX_MS;
}

/**
 * The turn deadline passed to the local agent client. The requester's wait
 * (options.timeoutMs) deliberately does not feed it — a caller willing to
 * wait hours does not license an hours-long turn. An explicit execution
 * budget (invocation.execution.turnBudgetMs → hardCeilingMs) is the only
 * per-invocation override. Whatever the source, the result is clamped to the
 * administrator maximum OPENSCOUT_ACP_HARD_CEILING_MAX_MS (default 6 h) —
 * a defense-in-depth bound independent of the HTTP schema's own 6 h limit.
 */
export function acpTurnCeilingMs(
  options: Pick<AcpAgentInvocationOptions, "hardCeilingMs">,
): number {
  return Math.min(
    options.hardCeilingMs ?? configuredAcpHardCeilingMs(),
    configuredAcpHardCeilingMaxMs(),
  );
}

let tailModule: Promise<typeof import("./tail/index.js")> | undefined;
const activeAcpSessions = new Map<string, Promise<AcpPoolEntry>>();
const sleepingAcpSessions = new Map<string, Promise<void>>();

/** Only a native idle observation proves this pool entry can accept another turn. */
export async function hasLiveAcpWorker(poolKey: string): Promise<boolean> {
  const pending = activeAcpSessions.get(poolKey);
  if (!pending) return false;
  const entry = await pending.catch(() => undefined);
  return activeAcpSessions.get(poolKey) === pending && entry?.client.nativeAttention?.observe().state === "idle";
}

function harnessForAdapter(adapterType: AcpAgentInvocationOptions["adapterType"]): LocalAgentHarness {
  return acpHarnessForAdapter(adapterType);
}

function transportForAdapter(adapterType: AcpAgentInvocationOptions["adapterType"]): LocalAgentTransport {
  return acpTransportForAdapter(adapterType);
}

function resolvedPoolKey(options: AcpAgentInvocationOptions): string {
  return options.poolKey?.trim() || `${options.adapterType}\u0000${options.sessionId}`;
}

function sessionFingerprint(options: AcpAgentInvocationOptions): string {
  const requestedModel = typeof options.adapterOptions?.model === "string"
    ? options.adapterOptions.model.trim()
    : "";
  const requestedEffort = typeof options.adapterOptions?.reasoningEffort === "string"
    ? options.adapterOptions.reasoningEffort.trim()
    : "";
  const requestedRole = options.crewRole?.trim() ?? "";
  // Adapter model selection happens when the ACP process/session is created.
  // Reusing the same pool entry after the requested model changes would keep
  // prompting the old model while reporting the new request as resolved. The
  // same holds for reasoning effort, which rides on that one set_model call.
  const permissionMode = typeof options.adapterOptions?.permissionMode === "string"
    ? options.adapterOptions.permissionMode
    : "";
  return [options.adapterType, options.sessionId, options.cwd, requestedModel, requestedEffort, requestedRole, permissionMode].join("\u0000");
}

async function createPoolEntry(options: AcpAgentInvocationOptions): Promise<AcpPoolEntry> {
  const client = await createLocalAgentClient({
    harness: harnessForAdapter(options.adapterType),
    transport: transportForAdapter(options.adapterType),
    cwd: options.cwd,
    sessionId: options.sessionId,
    reuseKey: options.resumeSessionId,
    adapterOptions: options.captureInitialContext
      ? { ...options.adapterOptions, captureInitialContext: options.captureInitialContext }
      : options.adapterOptions,
    // ACP shells need the same exact Scout identity as Claude/Codex shells.
    // Provider session ids are separate; the runtime session owns the sender.
    env: buildManagedAgentEnvironment({
      agentName: options.sessionId,
      currentDirectory: options.cwd,
      harness: harnessForAdapter(options.adapterType),
      ...(options.crewRole ? { crewRole: options.crewRole } : {}),
      baseEnv: process.env,
    }),
    warmth: "lazy",
  });
  return {
    client,
    fingerprint: sessionFingerprint(options),
    nativeSessionId: options.resumeSessionId,
  };
}

async function closeEntry(entryPromise: Promise<AcpPoolEntry>): Promise<void> {
  const entry = await entryPromise.catch(() => null);
  if (entry) {
    await entry.client.close().catch(() => undefined);
  }
}

async function entryForInvocation(options: AcpAgentInvocationOptions): Promise<AcpPoolEntry> {
  const key = resolvedPoolKey(options);
  const sleeping = sleepingAcpSessions.get(key);
  if (sleeping) await sleeping.catch(() => undefined);
  const fingerprint = sessionFingerprint(options);
  let detachedNativeSessionId: string | undefined;
  const continuation = warmWorkerContinuation.getStore();
  const existingPromise = activeAcpSessions.get(key);
  if (existingPromise) {
    const existing = await existingPromise;
    const requestedNativeId = options.resumeSessionId?.trim();
    const nativeIdConflict = Boolean(
      requestedNativeId
      && existing.nativeSessionId
      && requestedNativeId !== existing.nativeSessionId,
    );
    const live = continuation?.endpointId === key
      ? existing.client.nativeAttention?.observe().state === "idle" : existing.client.isAlive?.() !== false;
    if (existing.fingerprint === fingerprint && !nativeIdConflict && live) {
      return existing;
    }
    if (continuation?.endpointId === key) await continuation.reserve();
    detachedNativeSessionId = existing.nativeSessionId;
    if (activeAcpSessions.get(key) === existingPromise) {
      activeAcpSessions.delete(key);
    }
    await closeEntry(existingPromise);
  } else if (continuation?.endpointId === key) {
    await continuation.reserve();
  }

  const createdPromise = createPoolEntry({
    ...options,
    resumeSessionId: options.resumeSessionId ?? detachedNativeSessionId,
  });
  activeAcpSessions.set(key, createdPromise);
  try {
    return await createdPromise;
  } catch (error) {
    if (activeAcpSessions.get(key) === createdPromise) {
      activeAcpSessions.delete(key);
    }
    throw error;
  }
}

function describeAcpAction(action: Action): string {
  switch (action.kind) {
    case "command":
      return action.command ? `Shell · ${action.command.slice(0, 140)}` : "Shell";
    case "file_change":
      return action.path ? `File · ${action.path}` : "File change";
    case "tool_call":
      return action.toolName ? `Tool · ${action.toolName}` : "Tool call";
    case "subagent":
      return action.agentName ? `Subagent · ${action.agentName}` : "Subagent";
  }
}

/**
 * Translate a live ACP adapter stream event into a TailEvent for immediate
 * zero-disk-latency streaming on the runtime tail bus. Returns null for
 * high-frequency token chunks so the bus stays crisp.
 */
export function acpStreamEventToTailEvent(input: {
  source: string;
  sessionId: string;
  cwd: string;
  seq: number;
  event: AgentSessionStreamEvent;
  ts?: number;
}): TailEvent | null {
  const { source, sessionId, cwd, seq, event } = input;
  const ts = input.ts ?? Date.now();
  const base = {
    id: `acp-live:${source}:${sessionId}:${seq}`,
    ts,
    source,
    sessionId,
    pid: process.pid,
    parentPid: process.ppid || null,
    project: cwd ? basename(cwd) : "",
    cwd,
    harness: "scout-managed" as const,
  };

  switch (event.event) {
    case "turn:start":
      return { ...base, kind: "system", summary: "turn started", raw: { event: event.event, turnId: event.turn.id } };
    case "turn:end":
      return { ...base, kind: "system", summary: `turn ${event.status}`, raw: { event: event.event, turnId: event.turnId, status: event.status } };
    case "turn:error":
      return { ...base, kind: "system", summary: `turn error · ${event.message.slice(0, 200)}`, raw: { event: event.event, turnId: event.turnId } };
    case "block:start": {
      const { block } = event;
      if (block.type === "action") {
        return {
          ...base,
          kind: "tool",
          summary: describeAcpAction(block.action),
          raw: { event: event.event, turnId: event.turnId, blockId: block.id, actionKind: block.action.kind },
        };
      }
      if (block.type === "reasoning") {
        return {
          ...base,
          kind: "system",
          summary: "thinking",
          raw: { event: event.event, turnId: event.turnId, blockId: block.id },
        };
      }
      if (block.type === "question") {
        return {
          ...base,
          kind: "assistant",
          summary: block.question.slice(0, 240),
          raw: { event: event.event, turnId: event.turnId, blockId: block.id },
        };
      }
      if (block.type === "error") {
        return {
          ...base,
          kind: "system",
          summary: `error · ${block.message.slice(0, 200)}`,
          raw: { event: event.event, turnId: event.turnId, blockId: block.id },
        };
      }
      return null;
    }
    case "block:action:status":
      if (event.status === "completed" || event.status === "failed") {
        return {
          ...base,
          kind: "tool-result",
          summary: `tool ${event.status}`,
          raw: { event: event.event, turnId: event.turnId, blockId: event.blockId, status: event.status },
        };
      }
      return null;
    case "block:action:approval":
      return {
        ...base,
        kind: "system",
        summary: `permission requested · ${(event.approval.description ?? "approval required").slice(0, 200)}`,
        raw: { event: event.event, turnId: event.turnId, blockId: event.blockId, version: event.approval.version },
      };
    default:
      return null;
  }
}

export async function invokeAcpAgent(
  options: AcpAgentInvocationOptions,
): Promise<AcpAgentInvocationResult> {
  // Bind now. The permission answer arrives later, outside this async context.
  const requestPermission = bindManagedPermissionRequester();
  const key = resolvedPoolKey(options);
  // Resolve before starting the turn so event delivery stays synchronous and ordered.
  const { ingestLiveTailEvent } = await (tailModule ??= import("./tail/index.js"));
  const entry = await entryForInvocation(options);
  const onNativeSession = options.onNativeSession;
  const tailSource = harnessForAdapter(options.adapterType);
  let liveSessionId = entry.nativeSessionId ?? options.resumeSessionId ?? options.sessionId;
  const turn = entry.client.turn({
    input: options.prompt,
    timeoutMs: acpTurnCeilingMs(options),
    onEvent: (seqEntry) => {
      const tailEvent = acpStreamEventToTailEvent({
        source: tailSource,
        sessionId: entry.nativeSessionId ?? liveSessionId,
        cwd: options.cwd,
        seq: seqEntry.seq,
        event: seqEntry.event,
      });
      if (tailEvent) ingestLiveTailEvent(tailEvent);
    },
    onPermission: async (request) => {
      const tool = await acpPermissionTool(options.cwd, request.acpToolCall);
      const verdict = tool ? acpSupervisorVerdict(tool, options.sessionId) : null;
      const presentation = acpPermissionPresentation(options.cwd, options.label, request.acpToolCall);
      // Say what the call does and to which file whether or not the supervisor
      // settled it; the harness's own description is often a bare path.
      const description = acpPermissionDescription(presentation.display, verdict)
        ?? (tool ? describeNativePermission(tool) : request.description);
      let open = true;
      let decision: "approve" | "approve_always" | "deny" = "deny";
      const offersAlways = request.acpToolCall?.offersAllowAlways === true;
      const accepted = await requestPermission({
        sessionId: options.sessionId,
        harness: tailSource,
        ...(entry.nativeSessionId ? { harnessSessionId: entry.nativeSessionId } : {}),
        ...presentation,
        projectRoot: options.cwd,
        text: `${options.label} asks permission: ${description}`,
        supervisorVerdict: verdict,
        version: `${request.turnId}:${request.blockId}:${request.version}`,
        decisions: offersAlways ? ["once", "project", "deny"] : ["once", "deny"],
        decisionLabels: offersAlways
          ? { once: "Allow once", project: "Always allow", deny: "Deny" }
          : { once: "Allow once", deny: "Deny" },
        isCurrent: async () => open,
        answer: async (choice) => {
          open = false;
          decision = choice === "deny" ? "deny" : (choice === "project" && offersAlways ? "approve_always" : "approve");
        },
      });
      if (!accepted) {
        throw new Error(`${options.label} has no permission surface for this request.`);
      }
      return decision;
    },
    onSessionReady: (session: { nativeId?: string }) => {
      const nativeSessionId = session.nativeId?.trim();
      if (!nativeSessionId) return;
      entry.nativeSessionId = nativeSessionId;
      liveSessionId = nativeSessionId;
      if (onNativeSession) {
        void Promise.resolve().then(() => onNativeSession(nativeSessionId)).catch(() => undefined);
      }
    },
  }).then((result) => {
    const nativeSessionId = result.session.nativeId?.trim()
      || entry.nativeSessionId
      || options.resumeSessionId?.trim();
    if (!nativeSessionId) {
      throw new Error(`${options.label} did not expose a provider-native ACP session id.`);
    }
    entry.nativeSessionId = nativeSessionId;
    return {
      output: result.text,
      sessionId: nativeSessionId,
      metadata: result.metadata,
      usage: result.usage,
    };
  }).catch(async (error) => {
    const current = activeAcpSessions.get(key);
    if (current && await current.catch(() => null) === entry) {
      activeAcpSessions.delete(key);
    }
    await entry.client.close().catch(() => undefined);
    throw error;
  });

  return await waitForRequesterResult(turn, options.timeoutMs, options.label);
}

/** Only sleep the exact idle incarnation whose native id the broker can resume. */
export async function idleAcpWorker(poolKey: string, nativeSessionId: string) {
  const pending = activeAcpSessions.get(poolKey);
  if (!pending) return undefined;
  const entry = await pending.catch(() => undefined);
  if (!entry?.client.nativeAttention?.canResume?.()) return undefined;
  const idle = () => {
    const state = entry.client.nativeAttention?.observe();
    return activeAcpSessions.get(poolKey) === pending && state?.state === "idle" && state.sessionId === nativeSessionId;
  };
  if (!idle()) return undefined;
  return async (stillCurrent: () => boolean) => {
    if (!idle() || !stillCurrent()) return false;
    activeAcpSessions.delete(poolKey);
    const sleeping = entry.client.close().finally(() => { sleepingAcpSessions.delete(poolKey); });
    sleepingAcpSessions.set(poolKey, sleeping);
    await sleeping;
    return true;
  };
}

export async function interruptAcpAgentSession(input: {
  adapterType?: AcpAgentInvocationOptions["adapterType"];
  sessionId?: string;
  poolKey?: string;
}): Promise<boolean> {
  const keys = new Set<string>();
  if (input.poolKey?.trim()) keys.add(input.poolKey.trim());
  if (input.adapterType && input.sessionId?.trim()) {
    keys.add(`${input.adapterType}\u0000${input.sessionId.trim()}`);
  }
  for (const key of keys) {
    const pending = activeAcpSessions.get(key);
    if (!pending) continue;
    const entry = await pending.catch(() => null);
    if (!entry || activeAcpSessions.get(key) !== pending) continue;
    if (entry.client.isAlive?.() === false) continue;
    entry.client.interrupt?.();
    return true;
  }
  return false;
}

export async function steerAcpAgentSession(input: {
  adapterType?: AcpAgentInvocationOptions["adapterType"];
  sessionId?: string;
  poolKey?: string;
  prompt: string;
}): Promise<{ ok: boolean; reason?: string; detail?: string }> {
  const keys = new Set<string>();
  if (input.poolKey?.trim()) keys.add(input.poolKey.trim());
  if (input.adapterType && input.sessionId?.trim()) {
    keys.add(`${input.adapterType}\u0000${input.sessionId.trim()}`);
  }
  for (const key of keys) {
    const pending = activeAcpSessions.get(key);
    if (!pending) continue;
    const entry = await pending.catch(() => null);
    if (!entry || activeAcpSessions.get(key) !== pending) continue;
    if (entry.client.isAlive?.() === false) continue;
    if (!entry.client.steer) {
      return {
        ok: false,
        reason: "steer_unsupported",
        detail: "This ACP session client does not support mid-turn steering.",
      };
    }
    const result = entry.client.steer(input.prompt);
    if (result.accepted) {
      return { ok: true, detail: result.evidence };
    }
    return {
      ok: false,
      reason: result.evidence === "steer_unsupported" ? "steer_unsupported" : result.evidence,
      detail: result.evidence === "steer_unsupported"
        ? "This ACP adapter does not support mid-turn steering."
        : `ACP steer was not accepted (${result.evidence}).`,
    };
  }
  return {
    ok: false,
    reason: "no_active_turn",
    detail: "No active ACP session is running for this endpoint.",
  };
}

export async function shutdownAcpAgentSession(input: {
  adapterType: AcpAgentInvocationOptions["adapterType"];
  sessionId: string;
  poolKey?: string;
}): Promise<void> {
  const key = input.poolKey?.trim() || `${input.adapterType}\u0000${input.sessionId}`;
  const entry = activeAcpSessions.get(key);
  if (!entry) return;
  activeAcpSessions.delete(key);
  await closeEntry(entry);
}

export async function shutdownAllAcpAgentSessions(): Promise<void> {
  const entries = [...activeAcpSessions.values()];
  activeAcpSessions.clear();
  await Promise.all(entries.map(closeEntry));
}

function requesterTimeoutMs(timeoutMs: number | undefined): number | null {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return null;
  }
  return Math.floor(timeoutMs);
}

async function waitForRequesterResult<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  label: string,
): Promise<T> {
  const effectiveTimeoutMs = requesterTimeoutMs(timeoutMs);
  if (effectiveTimeoutMs === null) return await promise;

  let timer: RuntimeTimer | null = null;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RequesterWaitTimeoutError({ label, timeoutMs: effectiveTimeoutMs }));
    }, effectiveTimeoutMs);
    timer.unref?.();
  });

  return await Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Read only the existing pool; do not use entryForInvocation (which can spawn). */
export async function existingAcpNativeSession(poolKey: string) {
  const pending = activeAcpSessions.get(poolKey);
  if (!pending) return undefined;
  const entry = await pending.catch(() => null);
  if (!entry || activeAcpSessions.get(poolKey) !== pending) return undefined;
  return entry.client.nativeAttention;
}

/**
 * A host's permission mode for an ACP harness, from its environment.
 * `auto_approve` answers every request without Scout's permission supervisor,
 * so a policy ceiling below `silent` turns it off and the requests come to Scout.
 */
export function acpPermissionModeFromEnvironment(value: string | undefined): { permissionMode?: string } {
  const mode = value?.trim();
  if (!mode || (mode === "auto_approve" && capContinuationLevel(loadContinuationPolicy(), "silent") !== "silent")) return {};
  return { permissionMode: mode };
}

export function invokeAntigravityAcpAgent(options: Omit<AcpAgentInvocationOptions, "adapterType" | "label">) {
  return invokeAcpAgent({
    ...options,
    adapterType: ANTIGRAVITY_ACP_DESCRIPTOR.adapterType,
    label: ANTIGRAVITY_ACP_DESCRIPTOR.label,
    adapterOptions: {
      // agy already allows what its own settings.json allows; what it asks
      // about goes to Scout's permission supervisor, which continues what the
      // operator's rules and grants allow and asks the operator about the rest,
      // as the tmux menu does. OPENSCOUT_ANTIGRAVITY_PERMISSION_MODE=auto_approve
      // opts a host into approving everything, unless the policy has a ceiling.
      ...acpPermissionModeFromEnvironment(process.env.OPENSCOUT_ANTIGRAVITY_PERMISSION_MODE),
      ...(options.adapterOptions ?? {}),
    },
  });
}
