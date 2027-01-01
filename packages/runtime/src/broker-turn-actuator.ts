import {
  inspectLoadedCodexThread,
  interruptLoadedCodexThread,
  steerLoadedCodexThread,
  type LoadedCodexInterruptDetail,
  type LoadedCodexSendDetail,
  type LoadedCodexThread,
} from "@openscout/agent-sessions/local";
import type { AgentEndpoint, FlightRecord, InvocationRequest } from "@openscout/protocol";

import {
  interruptAcpAgentSession,
  steerAcpAgentSession,
} from "./acp-agent-invocation.js";
import {
  interruptClaudeStreamJsonAgent,
  isClaudeStreamJsonAgentAlive,
} from "./claude-stream-json.js";
import {
  interruptCodexAppServerAgent,
  isCodexAppServerAgentAlive,
  steerCodexAppServerAgent,
} from "./codex-app-server.js";
import { callComputerAgent, type ComputerAgentCall } from "./computer-use/index.js";
import { SUPPORTED_LOCAL_AGENT_HARNESS_IDS } from "./harness-adapter/catalog-descriptors.js";
import type { AcpAdapterType } from "./harness-adapter/runtime-descriptors.js";
import { inPlaceReceipt, sameOwner, surfaceReceipt, type SessionSurfaceKind } from "./in-place/ladder.js";
import { deliverInPlace, probeInPlace, readTmuxComposerDraft } from "./in-place/deliver.js";
import { CODEX_APP_BUNDLE_ID, interruptComputerAgentComposer } from "./in-place/computer-agent-composer.js";
import { CLAUDE_APP_BUNDLE_ID } from "./in-place/claude-desktop.js";
import { canResumeOneOffTmuxWorker } from "./broker-cardless-session-reaper.js";
import type { ManagedLocalSessionHarness } from "./harness-adapter/runtime-descriptors.js";
import { inPlaceSessionForEndpoint } from "./in-place/invoke.js";
import {
  buildClaudeAgentSessionOptions,
  buildClaudeEndpointSessionOptions,
  buildCodexAgentSessionOptions,
  buildCodexEndpointSessionOptions,
  buildPiAgentSessionOptions,
  buildPiEndpointSessionOptions,
  codexAgentLocation,
  endpointRuntimeInstanceId,
  isLocalAgentEndpointAliveAsync,
  localAgentAcpPoolKey,
  normalizeLocalAgentRecord,
  readLocalAgentRegistry,
  sendTmuxPrompt,
  type LocalAgentRecord,
} from "./local-agents.js";
import {
  interruptManagedAgentsSession,
  steerManagedAgentsSession,
} from "./hub/managed-agents.js";
import { steerCodexCloudSession } from "./hub/codex-cloud.js";
import { CLOUD_STEER_APPROVAL_REQUIRED_CODE } from "./cloud-steer-approvals.js";
export { makeCodexCloudSessionEndpoint } from "./harness-adapter/runtime-descriptors.js";
import { interruptPiRpcAgent, steerPiRpcAgent } from "./pi-rpc.js";
import { execSystemFile } from "./system-probes/exec.js";

export type TurnActuationMethod =
  | "abort_controller"
  | "protocol:codex_turn_interrupt"
  | "protocol:codex_turn_steer"
  | "protocol:claude_stream_interrupt"
  | "protocol:acp_session_cancel"
  | "protocol:acp_turn_steer"
  | "protocol:pi_rpc_abort"
  | "protocol:pi_rpc_steer"
  | "protocol:managed_agents_interrupt"
  | "protocol:managed_agents_steer"
  | "protocol:codex_cloud_steer"
  | "tmux:ctrl_c"
  | "tmux:send_keys"
  | "process:sigint"
  | "process:sigterm"
  | "ui:escape"
  | "ui:steer"
  | "terminal:steer"
  | "protocol:in_place_steer";

export type TurnActuationResult = {
  surface?: SessionSurfaceKind;
  ladderAttempted?: SessionSurfaceKind[];
  ok: boolean;
  acted: boolean;
  method: TurnActuationMethod | null;
  transport: string | null;
  reason?: string;
  detail?: string;
};

export type ActiveTurnFilter = {
  flightId?: string;
  invocationId?: string;
  endpointId?: string;
  sessionId?: string;
  agentId?: string;
};

export type ActiveTurnEntry = ActiveTurnFilter & {
  controller: AbortController;
  pid?: number;
};

export type ActiveTurnHandle = {
  setPid: (pid: number | undefined) => void;
  dispose: () => void;
};

export class ActiveTurnTracker {
  private readonly entries = new Set<ActiveTurnEntry>();

  register(entry: ActiveTurnEntry): ActiveTurnHandle {
    this.entries.add(entry);
    return {
      setPid: (pid: number | undefined) => {
        if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) {
          entry.pid = pid;
        }
      },
      dispose: () => {
        this.entries.delete(entry);
      },
    };
  }

  private matches(entry: ActiveTurnEntry, filter: ActiveTurnFilter): boolean {
    if (filter.flightId !== undefined || filter.invocationId !== undefined) {
      return (filter.flightId === undefined || entry.flightId === filter.flightId)
        && (filter.invocationId === undefined || entry.invocationId === filter.invocationId)
        && (!filter.endpointId || !entry.endpointId || entry.endpointId === filter.endpointId)
        && (!filter.sessionId || !entry.sessionId || entry.sessionId === filter.sessionId);
    }
    if (filter.endpointId && entry.endpointId === filter.endpointId) return true;
    if (filter.sessionId && entry.sessionId === filter.sessionId) return true;
    if (filter.agentId && entry.agentId === filter.agentId && !filter.endpointId && !filter.sessionId) {
      return true;
    }
    return false;
  }

  // Protocol, terminal and UI actions target a whole surface, not one controller.
  hasConflict(endpoint: AgentEndpoint, options: SteerEndpointTurnOptions): boolean {
    const { flightId, invocationId } = options;
    if (flightId === undefined && invocationId === undefined) return false;
    const surface = { endpointId: endpoint.id, sessionId: endpoint.sessionId };
    for (const entry of this.entries) {
      const relevant = this.matches(entry, surface)
        || (flightId !== undefined && entry.flightId === flightId)
        || (invocationId !== undefined && entry.invocationId === invocationId);
      if (relevant && !this.matches(entry, { ...surface, flightId, invocationId })) return true;
    }
    return false;
  }

  hasActive(filter: ActiveTurnFilter): boolean {
    for (const entry of this.entries) {
      if (this.matches(entry, filter)) return true;
    }
    return false;
  }

  pidsMatching(filter: ActiveTurnFilter): number[] {
    const pids = new Set<number>();
    for (const entry of this.entries) {
      if (this.matches(entry, filter) && isSafeTargetPid(entry.pid)) {
        pids.add(entry.pid);
      }
    }
    return [...pids];
  }

  abortMatching(filter: ActiveTurnFilter, reason?: string): { aborted: boolean; pids: number[] } {
    let aborted = false;
    const pids = new Set<number>();
    for (const entry of [...this.entries]) {
      if (!this.matches(entry, filter)) continue;
      if (isSafeTargetPid(entry.pid)) {
        pids.add(entry.pid);
      }
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error(reason ?? "Turn interrupted by broker."));
        aborted = true;
      }
    }
    return { aborted, pids: [...pids] };
  }
}

export type InPlaceSurfaceTarget = {
  sessionId: string;
  harness: ManagedLocalSessionHarness;
};

export type InPlaceActuationOutcome = {
  ok: boolean;
  reason?: string;
  detail?: string;
};

export type BrokerTurnActuatorDeps = {
  tracker?: ActiveTurnTracker;
  readRegistry?: () => Promise<Record<string, LocalAgentRecord>>;
  isCodexAlive?: typeof isCodexAppServerAgentAlive;
  interruptCodex?: (options: Parameters<typeof interruptCodexAppServerAgent>[0]) => Promise<boolean | void>;
  steerCodex?: typeof steerCodexAppServerAgent;
  inspectLoadedCodex?: (threadId: string) => Promise<LoadedCodexThread | null>;
  steerLoadedCodex?: (threadId: string, expectedTurnId: string, text: string) => Promise<LoadedCodexSendDetail>;
  interruptLoadedCodex?: (threadId: string, expectedTurnId?: string) => Promise<LoadedCodexInterruptDetail>;
  isClaudeAlive?: typeof isClaudeStreamJsonAgentAlive;
  interruptClaude?: typeof interruptClaudeStreamJsonAgent;
  interruptAcp?: typeof interruptAcpAgentSession;
  steerAcp?: typeof steerAcpAgentSession;
  interruptPiRpc?: typeof interruptPiRpcAgent;
  steerPiRpc?: typeof steerPiRpcAgent;
  interruptManagedAgents?: typeof interruptManagedAgentsSession;
  steerManagedAgents?: typeof steerManagedAgentsSession;
  steerCodexCloud?: typeof steerCodexCloudSession;
  /** Why this prompt may not reach the cloud session, or null. Asking uses up a matching approval. */
  externalCloudSteerRefusal?: (endpoint: AgentEndpoint, sessionId: string, prompt: string) => string | null;
  sendTmuxCtrlC?: (sessionTarget: string) => Promise<boolean>;
  sendTmuxSteer?: (sessionTarget: string, prompt: string) => Promise<void>;
  readTmuxComposerDraft?: (sessionTarget: string) => Promise<string | null | undefined>;
  /** Return a stable identity for a verified live agent child, or null to deny. */
  verifyProcess?: (pid: number, endpoint: AgentEndpoint) => Promise<string | null>;
  signalProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void>;
  forceWaitMs?: number;
  probeSession?: typeof probeInPlace;
  isManagedAlive?: typeof isLocalAgentEndpointAliveAsync;
  isUiFallbackAllowed?: () => boolean;
  computerAgentCall?: ComputerAgentCall;
  interruptInPlaceSession?: (
    endpoint: AgentEndpoint,
    target: InPlaceSurfaceTarget | null,
  ) => Promise<InPlaceActuationOutcome>;
  steerInPlaceSession?: (
    endpoint: AgentEndpoint,
    prompt: string,
    target: InPlaceSurfaceTarget | null,
  ) => Promise<InPlaceActuationOutcome>;
};

export type InterruptEndpointTurnOptions = {
  flightId?: string;
  invocationId?: string;
  expectedTurnId?: string;
  force?: boolean;
  reason?: string;
};

export type SteerEndpointTurnOptions = {
  flightId?: string;
  invocationId?: string;
  expectedTurnId?: string;
};

/**
 * Synthesize an in-place `AgentEndpoint` facade for an observed external
 * session (for example Codex Desktop or Claude Desktop started outside Scout)
 * so universal control routes share one actuation spine without inventing a
 * parallel actuator.
 */
export function makeObservedSessionEndpoint(input: {
  sessionId: string;
  harness: "claude" | "codex";
  nodeId: string;
  cwd?: string;
}): AgentEndpoint {
  return {
    id: `observed:${input.harness}:${input.sessionId}`,
    agentId: `observed:${input.sessionId}`,
    nodeId: input.nodeId,
    harness: input.harness,
    transport: "in_place" as AgentEndpoint["transport"],
    state: "active",
    sessionId: input.sessionId,
    ...(input.cwd ? { cwd: input.cwd, projectRoot: input.cwd } : {}),
    metadata: {
      inPlace: true,
      flatDispatch: true,
      observedExternal: true,
      nativeSessionId: input.sessionId,
    },
  };
}

export function makeManagedAgentsSessionEndpoint(input: {
  sessionId: string;
  nodeId: string;
  origin?: "scout" | "external";
}): AgentEndpoint {
  return {
    id: `managed-agents:${input.sessionId}`,
    agentId: `managed-agents:${input.sessionId}`,
    nodeId: input.nodeId,
    harness: "managed-agents" as AgentEndpoint["harness"],
    transport: "managed_agents" as AgentEndpoint["transport"],
    state: "active",
    sessionId: input.sessionId,
    metadata: {
      observedExternal: input.origin !== "scout",
      cloud: true,
      managedAgents: true,
      cloudProvider: "managed-agents",
      origin: input.origin ?? "external",
      externalSessionId: input.sessionId,
      nativeSessionId: input.sessionId,
    },
  };
}

const ACP_ADAPTER_BY_TRANSPORT: Record<string, AcpAdapterType> = {
  antigravity_acp: "antigravity-acp",
  grok_acp: "grok-acp",
  kimi_acp: "kimi-acp",
  cursor_acp: "cursor-acp",
  opencode_acp: "opencode-acp",
  devin_acp: "devin-acp",
};

const INTERRUPTIBLE_TRANSPORTS = new Set([
  "codex_app_server",
  "claude_stream_json",
  "pi_rpc",
  "tmux",
  "acp",
  "antigravity_acp",
  "grok_acp",
  "kimi_acp",
  "cursor_acp",
  "opencode_acp",
  "devin_acp",
  "openclaw_acp",
  "managed_agents",
  "in_place",
]);

export function isSafeTargetPid(pid: unknown): pid is number {
  return typeof pid === "number"
    && Number.isInteger(pid)
    && pid > 1 && pid <= 0x7fffffff
    && pid !== process.pid;
}

export function isAcpTransport(transport: string | null | undefined): boolean {
  if (!transport) return false;
  return transport === "acp" || transport.endsWith("_acp");
}

function endpointMetadataString(endpoint: AgentEndpoint, key: string): string | undefined {
  const value = endpoint.metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function endpointMetadataPid(endpoint: AgentEndpoint): number | undefined {
  const candidates = [endpoint.metadata?.pid, endpoint.metadata?.processId];
  for (const candidate of candidates) {
    if (isSafeTargetPid(candidate)) {
      return candidate;
    }
    if (typeof candidate === "string" && /^\d+$/.test(candidate.trim())) {
      const parsed = Number.parseInt(candidate.trim(), 10);
      if (isSafeTargetPid(parsed)) return parsed;
    }
  }
  return undefined;
}

export function resolveTmuxSessionTarget(
  endpoint: AgentEndpoint,
  record?: LocalAgentRecord | null,
): string | null {
  if (record?.tmuxSession?.trim()) {
    return record.tmuxSession.trim();
  }
  const fromMeta = endpointMetadataString(endpoint, "tmuxSession")
    ?? endpointMetadataString(endpoint, "pane");
  if (fromMeta) return fromMeta;
  if (typeof endpoint.pane === "string" && endpoint.pane.trim()) {
    return endpoint.pane.trim();
  }
  if (typeof endpoint.address === "string" && endpoint.address.startsWith("tmux:")) {
    const rest = endpoint.address.slice("tmux:".length).trim();
    if (rest) return rest;
  }
  if (endpoint.transport === "tmux" && typeof endpoint.sessionId === "string" && endpoint.sessionId.trim()) {
    return endpoint.sessionId.trim();
  }
  return null;
}

export function isInPlaceEndpoint(endpoint: AgentEndpoint): boolean {
  if ((endpoint.transport as string | undefined) === "in_place") return true;
  if (endpoint.metadata?.inPlace === true) return true;
  if (inPlaceSessionForEndpoint(endpoint) !== null) return true;
  return false;
}

export function isInterruptibleLocalEndpoint(endpoint: AgentEndpoint): boolean {
  if (endpoint.transport && INTERRUPTIBLE_TRANSPORTS.has(endpoint.transport)) {
    return true;
  }
  if (isAcpTransport(endpoint.transport)) {
    return true;
  }
  if (isInPlaceEndpoint(endpoint)) {
    return true;
  }
  if (endpointMetadataPid(endpoint) !== undefined) {
    return true;
  }
  return false;
}

async function resolveRegistryRecord(
  endpoint: AgentEndpoint,
  readRegistry: () => Promise<Record<string, LocalAgentRecord>>,
): Promise<LocalAgentRecord | null> {
  if (endpoint.metadata?.isolatedExecution === true) {
    return null;
  }
  try {
    const registry = await readRegistry();
    const record = registry[endpoint.agentId];
    return record ? normalizeLocalAgentRecord(endpoint.agentId, record) : null;
  } catch {
    return null;
  }
}

async function defaultSendTmuxCtrlC(sessionTarget: string): Promise<boolean> {
  try {
    await execSystemFile("tmux", ["send-keys", "-t", sessionTarget, "C-c"], { timeoutMs: 2_000 });
    return true;
  } catch {
    return false;
  }
}

async function verifyAgentChild(pid: number, endpoint: AgentEndpoint): Promise<string | null> {
  const uid = process.getuid?.();
  if (uid === undefined || !SUPPORTED_LOCAL_AGENT_HARNESS_IDS.includes(endpoint.harness)) return null;
  const { stdout, exitCode } = await execSystemFile(
    "/bin/ps", ["-p", String(pid), "-o", "ppid=,uid=,stat=,lstart=,comm="],
    { timeoutMs: 1_000, env: { ...process.env, LC_ALL: "C" } },
  );
  if (exitCode !== 0) return null;
  const [parent, owner, state, ...fields] = stdout.trim().split(/\s+/);
  if (Number(parent) !== process.pid || Number(owner) !== uid || !state || /^[ZX]/.test(state)) return null;
  // Include the five lstart fields to detect PID reuse between signals.
  const command = fields.slice(5).join(" ");
  if (command.split("/").pop() !== endpoint.harness) return null;
  return fields.join(" ");
}

function turnConflict(transport: string | null): TurnActuationResult {
  return {
    ok: false, acted: false, method: null, transport, reason: "no_active_turn",
    detail: "The requested turn does not uniquely own this endpoint. Refresh the active turn before retrying.",
  };
}

function defaultSignalProcess(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// Protocol liveness was checked first. A flat endpoint's transport describes
// how it would resume, not necessarily the surface currently holding it.
async function actuateObserved(
  endpoint: AgentEndpoint,
  deps: BrokerTurnActuatorDeps,
  options: InterruptEndpointTurnOptions | SteerEndpointTurnOptions,
  prompt?: string,
): Promise<TurnActuationResult | null> {
  const resumable = canResumeOneOffTmuxWorker(endpoint);
  if (!resumable && !isInPlaceEndpoint(endpoint)) return null;
  const target = inPlaceSessionForEndpoint(resumable || endpoint.metadata?.inPlace === true
    ? { ...endpoint, metadata: { ...endpoint.metadata, flatDispatch: true } } : endpoint);
  if (endpoint.transport === "tmux" && await (deps.isManagedAlive ?? isLocalAgentEndpointAliveAsync)(endpoint)) return null;
  const probe = target ? await (deps.probeSession ?? probeInPlace)(
    { ...target, requireExactHarness: true }, { computerAgentCall: deps.computerAgentCall },
  ).catch(() => null) : null;
  const live = probe?.live ? probe : null;
  const transport = live?.via === "scout-app" && prompt !== undefined ? "scout-computer" : live?.via ?? "in_place";
  const surface = live ? inPlaceReceipt(live).surface : "gui";
  const receipt = surfaceReceipt(surface);
  const fail = (reason: string, detail?: string): TurnActuationResult =>
    ({ ok: false, acted: false, method: null, transport, reason, detail });
  const success = (method: TurnActuationMethod, detail?: string): TurnActuationResult =>
    ({ ok: true, acted: true, ...receipt, method, transport, detail });
  const conflict = () => deps.tracker?.hasConflict(endpoint, options);
  if (conflict()) return turnConflict(transport);

  // Rung 2 (structured local daemon): if the thread is loaded in the local
  // Codex managed daemon (`app-server-control.sock`), steer/interrupt via
  // native JSON-RPC before ever touching GUI or tmux fallbacks.
  if (target?.harness === "codex" && (live?.via === "codex-daemon" || deps.inspectLoadedCodex)) {
    const loaded = await (deps.inspectLoadedCodex ?? inspectLoadedCodexThread)(target.sessionId).catch(() => null);
    if (loaded) {
      const daemonReceipt = surfaceReceipt("protocol");
      const daemonFail = (reason: string, detail?: string): TurnActuationResult =>
        ({ ok: false, acted: false, method: null, transport: "codex-daemon", reason, detail });
      if (loaded.state === "blocked") {
        return daemonFail("session_blocked", `Codex managed daemon thread is blocked (${loaded.reason}).`);
      }
      if (prompt === undefined) {
        if (loaded.state !== "active") {
          return daemonFail("no_active_turn", "Codex managed daemon thread has no active turn to interrupt.");
        }
        const expectedTurnId = "expectedTurnId" in options ? options.expectedTurnId : undefined;
        const res = await (deps.interruptLoadedCodex ?? interruptLoadedCodexThread)(target.sessionId, expectedTurnId);
        if (res.status === "accepted") {
          return {
            ok: true,
            acted: true,
            ...daemonReceipt,
            method: "protocol:codex_turn_interrupt",
            transport: "codex-daemon",
            detail: res.turnId ? `Interrupted turn ${res.turnId} via Codex managed daemon.` : "Interrupted turn via Codex managed daemon.",
          };
        }
        if (res.status === "not_active") return daemonFail("no_active_turn", res.detail);
        if (res.status === "changed") return daemonFail("turn_changed", res.detail ?? "Active turn changed before interrupt.");
        if (res.status === "refused") return daemonFail(res.detail?.startsWith("session_blocked") ? "session_blocked" : "interrupt_failed", res.detail);
        return daemonFail("interrupt_unconfirmed", res.detail ?? "Codex managed daemon did not confirm turn/interrupt.");
      }
      if (loaded.state !== "active") {
        return daemonFail("no_active_turn", "Codex managed daemon thread has no active turn to steer.");
      }
      const expectedTurnId = options.expectedTurnId ?? loaded.turnId;
      if (expectedTurnId !== loaded.turnId) {
        return daemonFail("turn_changed", "Active turn changed before steer.");
      }
      const res = await (deps.steerLoadedCodex ?? steerLoadedCodexThread)(target.sessionId, expectedTurnId, prompt);
      if (res.status === "accepted") {
        return {
          ok: true,
          acted: true,
          ...daemonReceipt,
          method: "protocol:codex_turn_steer",
          transport: "codex-daemon",
          detail: `Steered turn ${expectedTurnId} via Codex managed daemon.`,
        };
      }
      if (res.status === "changed") return daemonFail("no_active_turn", res.detail ?? "Active turn ended before steer.");
      if (res.status === "refused") return daemonFail(res.detail?.startsWith("session_blocked") ? "session_blocked" : "steer_failed", res.detail);
      return daemonFail("steer_unconfirmed", res.detail ?? "Codex managed daemon did not confirm turn/steer.");
    }
  }

  if ((surface === "gui" || transport === "scout-computer") && deps.isUiFallbackAllowed?.() !== true) {
    return fail("ui_policy_denied", "In-place UI fallback is disabled by computer policy.");
  }
  const method = prompt === undefined ? "ui:escape" : surface === "gui" ? "ui:steer"
    : surface === "protocol" ? "protocol:in_place_steer" : "terminal:steer";
  try {
    if (live?.via === "tmux" && live.tmuxTarget) {
      if (prompt !== undefined) {
        if (live.activity === "composing") {
          return fail("user_draft_present", "The tmux composer holds unsent text. Nothing was typed.");
        }
        if (deps.readTmuxComposerDraft || !deps.sendTmuxSteer) {
          const draft = await (deps.readTmuxComposerDraft ?? readTmuxComposerDraft)(live.tmuxTarget).catch(() => undefined);
          if (draft) {
            return fail("user_draft_present", "The tmux composer holds unsent text. Nothing was typed.");
          }
        }
        await (deps.sendTmuxSteer ?? sendTmuxPrompt)(live.tmuxTarget, prompt);
        return success("tmux:send_keys");
      }
      if (live.activity === "idle" && !("force" in options && options.force)) {
        return fail("no_active_turn", "The tmux session is idle; refusing to send Ctrl-C to avoid exiting it.");
      }
      return await (deps.sendTmuxCtrlC ?? defaultSendTmuxCtrlC)(live.tmuxTarget)
        ? success("tmux:ctrl_c") : fail("interrupt_failed");
    }
    const custom = prompt === undefined
      ? await deps.interruptInPlaceSession?.(endpoint, target)
      : await deps.steerInPlaceSession?.(endpoint, prompt, target);
    if (custom) return custom.ok ? success(method, custom.detail) : fail(custom.reason ?? "no_live_surface", custom.detail);
    if (!target || !live) return fail("no_live_surface", "No verified live surface for this session.");
    if (prompt === undefined) {
      if (surface !== "gui") return fail("interrupt_unsupported", "This session surface cannot accept a GUI interrupt.");
      if (live.activity === "blocked") {
        return fail("session_blocked", "The session is waiting on a permission prompt or question; refusing GUI interrupt.");
      }
      const bundleId = target.harness === "codex" ? CODEX_APP_BUNDLE_ID : CLAUDE_APP_BUNDLE_ID;
      const reply = await interruptComputerAgentComposer({
        bundleId,
        sessionId: target.sessionId,
        harness: target.harness,
        surface: live.location,
      }, deps.computerAgentCall);
      return reply.ok ? success(method, reply.detail) : fail("interrupt_failed", reply.detail);
    }
    const delivered = await deliverInPlace({
      ...target, body: prompt, requireExactHarness: true, mode: "steer",
      beforeKeystroke(at) {
        if (conflict() || !sameOwner(live, at)) {
          throw new Error("Session owner changed before steering.");
        }
      },
    }, { computerAgentCall: deps.computerAgentCall });
    return delivered.ok ? success(method) : fail("reason" in delivered && delivered.reason ? delivered.reason : delivered.code, "detail" in delivered ? delivered.detail : undefined);
  } catch (error) {
    return fail(prompt === undefined ? "interrupt_failed" : "steer_failed", errorText(error));
  }
}

function acpPoolKeysForEndpoint(
  endpoint: AgentEndpoint,
  record: LocalAgentRecord | null,
): { poolKeys: string[]; adapterType?: AcpAdapterType; sessionId: string } {
  const adapterType = endpoint.transport ? ACP_ADAPTER_BY_TRANSPORT[endpoint.transport] : undefined;
  const sessionId = record?.tmuxSession?.trim() || endpointRuntimeInstanceId(endpoint);
  const poolKeys: string[] = [];
  if (record) {
    poolKeys.push(localAgentAcpPoolKey(endpoint.agentId, record));
  }
  if (endpoint.id && !poolKeys.includes(endpoint.id)) {
    poolKeys.push(endpoint.id);
  }
  return { poolKeys, adapterType, sessionId };
}

function piSessionIdsForEndpoint(endpoint: AgentEndpoint, record: LocalAgentRecord | null): Set<string> {
  return new Set([
    ...(record ? [buildPiAgentSessionOptions(endpoint.agentId, record).sessionId] : []),
    buildPiEndpointSessionOptions(endpoint).sessionId,
  ]);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stop an active turn on a local endpoint using the deterministic 3-rung
 * escalation ladder:
 * - Immediate in-flight AbortController signaling (if registered)
 * - Rung 1: Structured protocol (codex_app_server, claude_stream_json, *_acp, pi_rpc)
 * - Rung 2: Process / terminal level (tmux C-c, then safe child PID SIGINT/SIGTERM)
 * - Rung 3: In-place UI fallback (Escape via HostAgentComputer when allowed by policy)
 */
export async function interruptEndpointTurn(
  endpoint: AgentEndpoint,
  options: InterruptEndpointTurnOptions = {},
  deps: BrokerTurnActuatorDeps = {},
): Promise<TurnActuationResult> {
  const transport = endpoint.transport ?? null;
  const tracker = deps.tracker;
  const filter: ActiveTurnFilter = {
    flightId: options.flightId,
    invocationId: options.invocationId,
    endpointId: endpoint.id,
    sessionId: endpoint.sessionId,
    agentId: endpoint.agentId,
  };

  const conflict = tracker?.hasConflict(endpoint, options);
  const tracked = tracker ? tracker.abortMatching(filter, options.reason) : { aborted: false, pids: [] };
  const conflictResult = (): TurnActuationResult => tracked.aborted
    ? { ok: true, acted: true, method: "abort_controller", transport }
    : turnConflict(transport);
  if (conflict) return conflictResult();
  const record = await resolveRegistryRecord(endpoint, deps.readRegistry ?? readLocalAgentRegistry);
  if (tracker?.hasConflict(endpoint, options)) return conflictResult();

  const isCodexAlive = deps.isCodexAlive ?? isCodexAppServerAgentAlive;
  const interruptCodex = deps.interruptCodex ?? interruptCodexAppServerAgent;
  const isClaudeAlive = deps.isClaudeAlive ?? isClaudeStreamJsonAgentAlive;
  const interruptClaude = deps.interruptClaude ?? interruptClaudeStreamJsonAgent;
  const interruptAcp = deps.interruptAcp ?? interruptAcpAgentSession;
  const interruptPi = deps.interruptPiRpc ?? interruptPiRpcAgent;
  const sendTmuxCtrlC = deps.sendTmuxCtrlC ?? defaultSendTmuxCtrlC;
  const verifyProcess = deps.verifyProcess ?? verifyAgentChild;
  const signalProcess = deps.signalProcess ?? defaultSignalProcess;
  const sleep = deps.sleep ?? defaultSleep;
  const forceWaitMs = deps.forceWaitMs ?? 250;

  let lastError: string | undefined;

  // ── Rung 1: Structured protocol ─────────────────────────────────────────
  if (transport === "codex_app_server") {
    const candidates = [
      ...(record ? [codexAgentLocation(endpoint.agentId, record)] : []),
      buildCodexEndpointSessionOptions(endpoint),
    ];
    for (const candidate of candidates) {
      if (tracker?.hasConflict(endpoint, options)) return conflictResult();
      try {
        if (!isCodexAlive(candidate)) continue;
        const interrupted = await interruptCodex(candidate);
        if (interrupted === false) continue;
        return {
          ok: true,
          acted: true,
          method: "protocol:codex_turn_interrupt",
          ...surfaceReceipt("protocol"),
          transport,
          detail: `Interrupted Codex app-server turn for ${candidate.agentName}.`,
        };
      } catch (error) {
        lastError = errorText(error);
      }
    }
  } else if (transport === "claude_stream_json") {
    const candidates = [
      ...(record ? [buildClaudeAgentSessionOptions(endpoint.agentId, record)] : []),
      buildClaudeEndpointSessionOptions(endpoint),
    ];
    for (const candidate of candidates) {
      if (tracker?.hasConflict(endpoint, options)) return conflictResult();
      try {
        if (!isClaudeAlive(candidate)) continue;
        await interruptClaude(candidate);
        return {
          ok: true,
          acted: true,
          method: "protocol:claude_stream_interrupt",
          ...surfaceReceipt("protocol"),
          transport,
          detail: `Interrupted Claude stream-json session for ${candidate.agentName}.`,
        };
      } catch (error) {
        lastError = errorText(error);
      }
    }
  } else if (isAcpTransport(transport)) {
    const { poolKeys, adapterType, sessionId } = acpPoolKeysForEndpoint(endpoint, record);
    for (const poolKey of poolKeys) {
      if (tracker?.hasConflict(endpoint, options)) return conflictResult();
      try {
        const acted = await interruptAcp({ poolKey, adapterType, sessionId });
        if (acted) {
          return {
            ok: true,
            acted: true,
            method: "protocol:acp_session_cancel",
            ...surfaceReceipt("protocol"),
            transport,
            detail: `Sent ACP session/cancel for ${poolKey}.`,
          };
        }
      } catch (error) {
        lastError = errorText(error);
      }
    }
  } else if ((transport as string) === "managed_agents" || (endpoint.harness as string) === "managed-agents") {
    const sessionId = endpoint.sessionId?.trim()
      || endpointMetadataString(endpoint, "externalSessionId")
      || endpointMetadataString(endpoint, "nativeSessionId");
    if (!sessionId) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport: "managed_agents",
        reason: "invalid_session",
        detail: "Managed Agents endpoint is missing a sessionId.",
      };
    }
    const res = await (deps.interruptManagedAgents ?? interruptManagedAgentsSession)(sessionId);
    if (res.ok) {
      return {
        ok: true,
        acted: true,
        method: "protocol:managed_agents_interrupt",
        ...surfaceReceipt("protocol"),
        transport: "managed_agents",
        detail: res.detail,
      };
    }
    return {
      ok: false,
      acted: false,
      method: null,
      transport: "managed_agents",
      reason: res.code,
      detail: res.detail,
    };
  } else if ((transport as string) === "codex_cloud" || (endpoint.harness as string) === "codex-cloud") {
    return {
      ok: false,
      acted: false,
      method: null,
      transport: "codex_cloud",
      reason: "unsupported_transport",
      detail: "Codex Cloud does not expose a mid-turn interrupt API yet; cancel the Scout flight to abort the local CLI wait.",
    };
  } else if (transport === "pi_rpc") {
    for (const sessionId of piSessionIdsForEndpoint(endpoint, record)) {
      try {
        if (interruptPi({ sessionId })) {
          return {
            ok: true,
            acted: true,
            method: "protocol:pi_rpc_abort",
            ...surfaceReceipt("protocol"),
            transport,
            detail: `Sent Pi RPC abort for session ${sessionId}.`,
          };
        }
      } catch (error) {
        lastError = errorText(error);
      }
    }
  }

  if (lastError && (transport === "codex_app_server" || transport === "claude_stream_json")) {
    return tracked.aborted ? conflictResult()
      : { ok: false, acted: false, method: null, transport, reason: "interrupt_failed", detail: lastError };
  }
  const observed = await actuateObserved(endpoint, deps, options);
  if (observed) return tracked.aborted && !observed.acted ? conflictResult() : observed;
  if (tracker?.hasConflict(endpoint, options)) return conflictResult();

  // ── Rung 2: Process / Terminal level ────────────────────────────────────
  if (transport === "tmux") {
    const tmuxTarget = resolveTmuxSessionTarget(endpoint, record);
    if (tmuxTarget) {
      const sent = await sendTmuxCtrlC(tmuxTarget);
      if (sent) {
        return {
          ok: true,
          acted: true,
          method: "tmux:ctrl_c",
          ...surfaceReceipt("terminal"),
          transport,
          detail: `Sent Ctrl-C to tmux session ${tmuxTarget}.`,
        };
      }
      lastError = `tmux send-keys failed for ${tmuxTarget}`;
    }
  }

  const pidSet = new Set<number>(tracked.pids);
  const metadataPid = endpointMetadataPid(endpoint);
  if (metadataPid !== undefined) {
    pidSet.add(metadataPid);
  }
  for (const pid of pidSet) {
    if (!isSafeTargetPid(pid)) continue;
    try {
      const identity = await verifyProcess(pid, endpoint);
      if (!identity || tracker?.hasConflict(endpoint, options)) continue;
      signalProcess(pid, "SIGINT");
      if (options.force) {
        if (forceWaitMs > 0) await sleep(forceWaitMs);
        const current = await verifyProcess(pid, endpoint).catch(() => null);
        if (current === identity && !tracker?.hasConflict(endpoint, options)) {
          signalProcess(pid, "SIGTERM");
          return {
            ok: true,
            acted: true,
            method: "process:sigterm",
            ...surfaceReceipt("terminal"),
            transport,
            detail: `Escalated process ${pid} from SIGINT to SIGTERM.`,
          };
        }
      }
      return {
        ok: true,
        acted: true,
        method: "process:sigint",
        ...surfaceReceipt("terminal"),
        transport,
        detail: `Sent SIGINT to process ${pid}.`,
      };
    } catch (error) {
      lastError = errorText(error);
    }
  }


  if (tracked.aborted) {
    return {
      ok: true,
      acted: true,
      method: "abort_controller",
      transport,
      detail: "Aborted in-flight turn controller.",
    };
  }

  return {
    ok: false,
    acted: false,
    method: null,
    transport,
    reason: "no_active_turn",
    detail: lastError ?? `No active interruptible turn found for ${endpoint.id} (${transport ?? "unknown"}).`,
  };
}

/**
 * Steer an active turn on a local endpoint using the deterministic 3-rung
 * ladder:
 * - Rung 1: Structured protocol (codex_app_server turn/steer, native ACP steer, pi_rpc steer, honest unsupported on claude_stream_json)
 * - Rung 2: Terminal input (tmux send-keys)
 * - Rung 3: In-place UI fallback (when allowed by computer policy)
 */
export async function steerEndpointTurn(
  endpoint: AgentEndpoint,
  prompt: string,
  options: SteerEndpointTurnOptions = {},
  deps: BrokerTurnActuatorDeps = {},
): Promise<TurnActuationResult> {
  const transport = endpoint.transport ?? null;
  const text = prompt.trim();
  if (!text) {
    return {
      ok: false,
      acted: false,
      method: null,
      transport,
      reason: "invalid_prompt",
      detail: "A non-empty steer prompt is required.",
    };
  }

  if (deps.tracker?.hasConflict(endpoint, options)) return turnConflict(transport);
  const record = await resolveRegistryRecord(endpoint, deps.readRegistry ?? readLocalAgentRegistry);
  if (deps.tracker?.hasConflict(endpoint, options)) return turnConflict(transport);
  const isCodexAlive = deps.isCodexAlive ?? isCodexAppServerAgentAlive;
  const steerCodex = deps.steerCodex ?? steerCodexAppServerAgent;
  const isClaudeAlive = deps.isClaudeAlive ?? isClaudeStreamJsonAgentAlive;
  const steerAcp = deps.steerAcp ?? steerAcpAgentSession;
  const steerPi = deps.steerPiRpc ?? steerPiRpcAgent;
  const sendTmuxSteer = deps.sendTmuxSteer ?? sendTmuxPrompt;

  // ── Rung 1: Structured protocol ─────────────────────────────────────────
  if (transport === "codex_app_server") {
    const candidates = [
      ...(record ? [buildCodexAgentSessionOptions(endpoint.agentId, record)] : []),
      buildCodexEndpointSessionOptions(endpoint),
    ];
    let lastError: string | undefined;
    for (const candidate of candidates) {
      if (deps.tracker?.hasConflict(endpoint, options)) return turnConflict(transport);
      if (!isCodexAlive(candidate)) continue;
      try {
        await steerCodex({ ...candidate, prompt: text });
        return {
          ok: true,
          acted: true,
          method: "protocol:codex_turn_steer",
          ...surfaceReceipt("protocol"),
          transport,
          detail: `Steered active Codex app-server turn for ${candidate.agentName}.`,
        };
      } catch (error) {
        lastError = errorText(error);
      }
    }
    if (lastError || !isInPlaceEndpoint(endpoint)) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport,
        reason: lastError ? "steer_failed" : "no_active_turn",
        detail: lastError ?? `No active Codex app-server turn found for ${endpoint.id}.`,
      };
    }
  }

  if (transport === "claude_stream_json") {
    const candidates = [
      ...(record ? [buildClaudeAgentSessionOptions(endpoint.agentId, record)] : []),
      buildClaudeEndpointSessionOptions(endpoint),
    ];
    const brokerManagedLive = candidates.some((candidate) => {
      try {
        return isClaudeAlive(candidate);
      } catch {
        return false;
      }
    });
    if (brokerManagedLive || !isInPlaceEndpoint(endpoint)) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport,
        reason: "steer_unsupported",
        detail: "Not sent: a Claude stream-json session takes no input during a turn.",
      };
    }
  }

  if (isAcpTransport(transport)) {
    const { poolKeys, adapterType, sessionId } = acpPoolKeysForEndpoint(endpoint, record);
    let lastFailure: { reason?: string; detail?: string } | null = null;
    for (const poolKey of poolKeys) {
      if (deps.tracker?.hasConflict(endpoint, options)) return turnConflict(transport);
      const outcome = await steerAcp({ poolKey, adapterType, sessionId, prompt: text });
      if (outcome.ok) {
        return {
          ok: true,
          acted: true,
          method: "protocol:acp_turn_steer",
          ...surfaceReceipt("protocol"),
          transport,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
        };
      }
      lastFailure = outcome;
      if (outcome.reason === "steer_unsupported") break;
    }
    return {
      ok: false,
      acted: false,
      method: null,
      transport,
      reason: lastFailure?.reason ?? "no_active_turn",
      detail: lastFailure?.detail ?? `No active ACP turn could be steered for ${endpoint.id}.`,
    };
  }

  if ((transport as string) === "managed_agents" || (endpoint.harness as string) === "managed-agents") {
    const sessionId = endpoint.sessionId?.trim()
      || endpointMetadataString(endpoint, "externalSessionId")
      || endpointMetadataString(endpoint, "nativeSessionId");
    if (!sessionId) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport: "managed_agents",
        reason: "invalid_session",
        detail: "Managed Agents endpoint is missing a sessionId.",
      };
    }
    const refusal = deps.externalCloudSteerRefusal?.(endpoint, sessionId, text);
    if (refusal) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport: "managed_agents",
        reason: CLOUD_STEER_APPROVAL_REQUIRED_CODE,
        detail: refusal,
      };
    }
    const res = await (deps.steerManagedAgents ?? steerManagedAgentsSession)(sessionId, text);
    if (res.ok) {
      return {
        ok: true,
        acted: true,
        method: "protocol:managed_agents_steer",
        ...surfaceReceipt("protocol"),
        transport: "managed_agents",
        detail: res.detail,
      };
    }
    return {
      ok: false,
      acted: false,
      method: null,
      transport: "managed_agents",
      reason: res.code,
      detail: res.detail,
    };
  }

  if ((transport as string) === "codex_cloud" || (endpoint.harness as string) === "codex-cloud") {
    const sessionId = endpoint.sessionId?.trim()
      || endpointMetadataString(endpoint, "externalSessionId")
      || endpointMetadataString(endpoint, "nativeSessionId");
    if (!sessionId) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport: "codex_cloud",
        reason: "invalid_session",
        detail: "Codex Cloud endpoint is missing a sessionId.",
      };
    }
    const refusal = deps.externalCloudSteerRefusal?.(endpoint, sessionId, text);
    if (refusal) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport: "codex_cloud",
        reason: CLOUD_STEER_APPROVAL_REQUIRED_CODE,
        detail: refusal,
      };
    }
    const res = await (deps.steerCodexCloud ?? steerCodexCloudSession)(sessionId, text);
    if (res.ok) {
      return {
        ok: true,
        acted: true,
        method: "protocol:codex_cloud_steer",
        ...surfaceReceipt("protocol"),
        transport: "codex_cloud",
        detail: "Sent follow-up turn to Codex Cloud session.",
      };
    }
    return {
      ok: false,
      acted: false,
      method: null,
      transport: "codex_cloud",
      reason: res.code,
      detail: res.error,
    };
  }

  if (transport === "pi_rpc") {
    const fail = (reason: string, detail: string): TurnActuationResult =>
      ({ ok: false, acted: false, method: null, transport, reason, detail });
    for (const sessionId of piSessionIdsForEndpoint(endpoint, record)) {
      if (deps.tracker?.hasConflict(endpoint, options)) return turnConflict(transport);
      try {
        const receipt = await steerPi({ sessionId, prompt: text });
        if (receipt.ok) {
          return {
            ok: true,
            acted: true,
            method: "protocol:pi_rpc_steer",
            ...surfaceReceipt("protocol"),
            transport,
            ...(receipt.detail ? { detail: receipt.detail } : {}),
          };
        }
        // Try the other session id only when this one took nothing.
        if (receipt.reason === "no_active_turn") continue;
        return fail(
          receipt.reason === "refused" ? "steer_failed"
            : receipt.reason === "unconfirmed" ? "steer_unconfirmed" : receipt.reason,
          receipt.detail,
        );
      } catch (error) {
        return fail("steer_failed", errorText(error));
      }
    }
    return fail("no_active_turn", `No active Pi turn could be steered for ${endpoint.id}.`);
  }

  const observed = await actuateObserved(endpoint, deps, options, text);
  if (observed) return observed;
  if (deps.tracker?.hasConflict(endpoint, options)) return turnConflict(transport);

  // ── Rung 2: Terminal level (tmux) ───────────────────────────────────────
  if (transport === "tmux") {
    const tmuxTarget = resolveTmuxSessionTarget(endpoint, record);
    if (!tmuxTarget) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport,
        reason: "no_live_surface",
        detail: `No tmux session target is recorded for ${endpoint.id}.`,
      };
    }
    try {
      await sendTmuxSteer(tmuxTarget, text);
      return {
        ok: true,
        acted: true,
        method: "tmux:send_keys",
        ...surfaceReceipt("terminal"),
        transport,
        detail: `Sent steer input to tmux session ${tmuxTarget}.`,
      };
    } catch (error) {
      return {
        ok: false,
        acted: false,
        method: null,
        transport,
        reason: "steer_failed",
        detail: `Failed to send steer input to tmux session ${tmuxTarget}: ${errorText(error)}`,
      };
    }
  }

  return {
    ok: false,
    acted: false,
    method: null,
    transport,
    reason: "steer_unsupported",
    detail: `Not sent: transport ${transport ?? "unknown"} takes no input during a turn.`,
  };
}

/**
 * Determine which remote mesh node is executing a flight (for cancel/steer forwarding).
 *
 * Strictly resolves execution ownership (live session trace -> dispatchAck.nodeId ->
 * invocation.targetNodeId -> agent authorityNodeId -> endpoint nodeId) and deliberately
 * ignores `metadata.taskHomeNodeId`, which identifies the requester/origin node rather
 * than where the turn executes.
 */
export function resolveRemoteFlightExecutionNodeId(input: {
  localNodeId: string;
  flight: Pick<FlightRecord, "targetAgentId" | "metadata">;
  invocation?: Pick<InvocationRequest, "targetAgentId" | "targetNodeId">;
  traceNodeId?: string | null;
  agents?: Record<string, { authorityNodeId?: string | null } | undefined>;
  endpoints?: Record<string, { nodeId?: string | null; agentId?: string | null; sessionId?: string | null } | undefined>;
}): string | null {
  const clean = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  const traceNode = clean(input.traceNodeId);
  const dispatchAck = input.flight.metadata?.dispatchAck as { nodeId?: unknown } | undefined;
  const dispatchAckNode = clean(dispatchAck?.nodeId);
  const targetNode = clean(input.invocation?.targetNodeId);
  const targetAgentId = clean(input.flight.targetAgentId) || clean(input.invocation?.targetAgentId);
  const agentAuthorityNode = targetAgentId
    ? clean(input.agents?.[targetAgentId]?.authorityNodeId)
    : "";
  const endpointNode = targetAgentId && input.endpoints
    ? clean(
        Object.values(input.endpoints).find((endpoint) =>
          endpoint && (endpoint.agentId === targetAgentId || endpoint.sessionId === targetAgentId),
        )?.nodeId,
      )
    : "";
  const executionNode =
    traceNode
    || dispatchAckNode
    || targetNode
    || agentAuthorityNode
    || endpointNode
    || "";
  return executionNode && executionNode !== input.localNodeId ? executionNode : null;
}
