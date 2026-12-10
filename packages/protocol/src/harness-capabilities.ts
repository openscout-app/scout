import { AGENT_HARNESSES, type AgentHarness } from "./actors.js";

/**
 * Single, import-safe declarative capability matrix for every Scout harness.
 *
 * This module carries pure data and lookup helpers with zero runtime, Node, or
 * filesystem imports so `@openscout/protocol`, `@openscout/runtime`, the CLI,
 * Web, Mac, and iOS surfaces can all query the exact same source of truth
 * instead of scattering `if (harness === "codex")` checks across repositories.
 */

export type HarnessIntegrationMode =
  | "native_stream"
  | "app_server"
  | "acp"
  | "rpc"
  | "tmux"
  | "bridge"
  | "http";

export type HarnessElicitationMode =
  | "hook"
  | "acp"
  | "app_server"
  | "tmux_menu"
  | "none";

export type HarnessResumeMode =
  | "session_id"
  | "thread_id"
  | "acp_resume"
  | "none";

export type HarnessForkMode = "native" | "copy" | "none";

export type HarnessSteerMode = "live_turn" | "queued" | "none";

export type HarnessEffortFamily = "claude" | "openai" | "generic" | "none";

export interface HarnessCapabilityDescriptor {
  readonly id: AgentHarness;
  readonly displayLabel: string;
  readonly aliases: readonly string[];
  readonly integration: HarnessIntegrationMode;
  readonly elicitation: HarnessElicitationMode;
  readonly resume: HarnessResumeMode;
  readonly fork: HarnessForkMode;
  readonly steer: HarnessSteerMode;
  readonly effortFamily: HarnessEffortFamily;
  readonly launchable: boolean;
  readonly supportsHooks: boolean;
  readonly supportsTranscriptObserve: boolean;
}

export const HARNESS_CAPABILITIES: Readonly<Record<AgentHarness, HarnessCapabilityDescriptor>> = {
  claude: {
    id: "claude",
    displayLabel: "Claude Code",
    aliases: ["claude-code", "claude_code"],
    integration: "native_stream",
    elicitation: "hook",
    resume: "session_id",
    fork: "native",
    steer: "queued",
    effortFamily: "claude",
    launchable: true,
    supportsHooks: true,
    supportsTranscriptObserve: true,
  },
  codex: {
    id: "codex",
    displayLabel: "Codex",
    aliases: ["codex-cli", "openai-codex"],
    integration: "app_server",
    elicitation: "app_server",
    resume: "thread_id",
    fork: "native",
    steer: "live_turn",
    effortFamily: "openai",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: true,
  },
  antigravity: {
    id: "antigravity",
    displayLabel: "Antigravity",
    aliases: ["agy", "antigravity-acp"],
    integration: "acp",
    elicitation: "hook",
    resume: "acp_resume",
    fork: "none",
    steer: "live_turn",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: true,
    supportsTranscriptObserve: true,
  },
  opencode: {
    id: "opencode",
    displayLabel: "OpenCode",
    aliases: ["open-code", "oc"],
    integration: "acp",
    elicitation: "acp",
    resume: "acp_resume",
    fork: "none",
    steer: "queued",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: true,
  },
  pi: {
    id: "pi",
    displayLabel: "Pi",
    aliases: ["pi-rpc", "pi_rpc"],
    integration: "rpc",
    elicitation: "none",
    resume: "session_id",
    fork: "none",
    steer: "queued",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: true,
  },
  cursor: {
    id: "cursor",
    displayLabel: "Cursor",
    aliases: ["cursor-agent"],
    integration: "acp",
    elicitation: "acp",
    resume: "acp_resume",
    fork: "none",
    steer: "queued",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: true,
  },
  grok: {
    id: "grok",
    displayLabel: "Grok",
    aliases: ["grok-cli"],
    integration: "acp",
    elicitation: "acp",
    resume: "acp_resume",
    fork: "none",
    steer: "queued",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: true,
  },
  "grok-acp": {
    id: "grok-acp",
    displayLabel: "Grok ACP",
    aliases: ["grok_acp"],
    integration: "acp",
    elicitation: "acp",
    resume: "acp_resume",
    fork: "none",
    steer: "queued",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: true,
  },
  kimi: {
    id: "kimi",
    displayLabel: "Kimi",
    aliases: ["kimi-cli", "kimi_acp"],
    integration: "acp",
    elicitation: "acp",
    resume: "acp_resume",
    fork: "none",
    steer: "queued",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: true,
  },
  devin: {
    id: "devin",
    displayLabel: "Devin",
    aliases: ["devin-cli", "devin_acp"],
    integration: "acp",
    elicitation: "acp",
    resume: "acp_resume",
    fork: "none",
    steer: "queued",
    effortFamily: "generic",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: false,
  },
  flue: {
    id: "flue",
    displayLabel: "Flue",
    aliases: [],
    integration: "tmux",
    elicitation: "tmux_menu",
    resume: "none",
    fork: "none",
    steer: "none",
    effortFamily: "none",
    launchable: true,
    supportsHooks: false,
    supportsTranscriptObserve: false,
  },
  native: {
    id: "native",
    displayLabel: "Native",
    aliases: [],
    integration: "tmux",
    elicitation: "tmux_menu",
    resume: "none",
    fork: "none",
    steer: "none",
    effortFamily: "none",
    launchable: false,
    supportsHooks: false,
    supportsTranscriptObserve: false,
  },
  worker: {
    id: "worker",
    displayLabel: "Worker",
    aliases: [],
    integration: "bridge",
    elicitation: "none",
    resume: "none",
    fork: "none",
    steer: "none",
    effortFamily: "none",
    launchable: false,
    supportsHooks: false,
    supportsTranscriptObserve: false,
  },
  bridge: {
    id: "bridge",
    displayLabel: "Bridge",
    aliases: [],
    integration: "bridge",
    elicitation: "none",
    resume: "none",
    fork: "none",
    steer: "none",
    effortFamily: "none",
    launchable: false,
    supportsHooks: false,
    supportsTranscriptObserve: false,
  },
  http: {
    id: "http",
    displayLabel: "HTTP",
    aliases: [],
    integration: "http",
    elicitation: "none",
    resume: "none",
    fork: "none",
    steer: "none",
    effortFamily: "none",
    launchable: false,
    supportsHooks: false,
    supportsTranscriptObserve: false,
  },
};

const ALIAS_INDEX: ReadonlyMap<string, AgentHarness> = (() => {
  const map = new Map<string, AgentHarness>();
  for (const id of AGENT_HARNESSES) {
    const entry = HARNESS_CAPABILITIES[id];
    map.set(id.toLowerCase(), id);
    for (const alias of entry.aliases) {
      map.set(alias.toLowerCase(), id);
    }
  }
  return map;
})();

/** Resolve a canonical `AgentHarness` id from an id or known alias. */
export function canonicalizeHarnessId(value: string | null | undefined): AgentHarness | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  return ALIAS_INDEX.get(normalized);
}

/** Look up the declarative capability descriptor for a harness id or alias. */
export function harnessCapabilitiesFor(value: string | null | undefined): HarnessCapabilityDescriptor | undefined {
  const canonical = canonicalizeHarnessId(value);
  return canonical ? HARNESS_CAPABILITIES[canonical] : undefined;
}

export type HarnessBooleanCapability =
  | "launchable"
  | "hooks"
  | "transcriptObserve"
  | "resume"
  | "fork"
  | "liveSteer"
  | "elicitation"
  | "effort";

/** Query whether a harness (by id or alias) supports a high-level capability. */
export function harnessSupports(value: string | null | undefined, capability: HarnessBooleanCapability): boolean {
  const entry = harnessCapabilitiesFor(value);
  if (!entry) return false;
  switch (capability) {
    case "launchable":
      return entry.launchable;
    case "hooks":
      return entry.supportsHooks;
    case "transcriptObserve":
      return entry.supportsTranscriptObserve;
    case "resume":
      return entry.resume !== "none";
    case "fork":
      return entry.fork !== "none";
    case "liveSteer":
      return entry.steer === "live_turn";
    case "elicitation":
      return entry.elicitation !== "none";
    case "effort":
      return entry.effortFamily !== "none";
  }
}

/** Return every harness descriptor matching `predicate`, in canonical order. */
export function listHarnessesByCapability(
  predicate: (entry: HarnessCapabilityDescriptor) => boolean,
): HarnessCapabilityDescriptor[] {
  return AGENT_HARNESSES
    .map((id) => HARNESS_CAPABILITIES[id])
    .filter(predicate);
}

// ---------------------------------------------------------------------------
// Narrowable per-session input capabilities
// ---------------------------------------------------------------------------

/** What happens to words sent while a turn is running. Sessions may narrow this ceiling, never widen it. */
export type SessionSteeringCapability = "inject" | "queue" | "none";

export type SessionInputCorrelation = "id" | "text";

export type SessionInputTurnState = "active" | "idle" | "blocked" | "unknown";

export interface SessionInputCapabilities {
  /** What happens to words sent during an active turn (`inject` = mid-turn steer, `queue` = next turn, `none` = cannot send). */
  steering: SessionSteeringCapability;
  /** Whether this input route can open a new turn when idle. */
  start: boolean;
  /** Whether the transport echoes `clientMessageId` (`id`) or requires text-hash reconciliation (`text`). */
  correlation: SessionInputCorrelation;
  /** Observed turn state at probe time. */
  turn: SessionInputTurnState;
  /** Present when `turn === "blocked"` (e.g. awaiting approval or interactive question). */
  blocked?: { code: string; reason: string };
  /** Human/display label of the chosen input route (never used for control flow). */
  via: string;
  /** Opaque binding token that `submit` must present to guard against stale probes. */
  token: string;
}

const STEERING_RANK: Record<SessionSteeringCapability, number> = {
  none: 0,
  queue: 1,
  inject: 2,
};

/** Map a static `HarnessSteerMode` ceiling to its `SessionSteeringCapability`. */
export function harnessSteerModeToSessionSteering(mode: HarnessSteerMode): SessionSteeringCapability {
  switch (mode) {
    case "live_turn":
      return "inject";
    case "queued":
      return "queue";
    case "none":
      return "none";
  }
}

/** Static upper bound on mid-turn steering for a harness id or alias. */
export function sessionSteeringCeilingFor(value: string | null | undefined): SessionSteeringCapability {
  const entry = harnessCapabilitiesFor(value);
  return entry ? harnessSteerModeToSessionSteering(entry.steer) : "none";
}

/** Narrow a session's steering capability against its harness ceiling (never widens). */
export function narrowSessionSteering(
  ceiling: SessionSteeringCapability,
  actual: SessionSteeringCapability,
): SessionSteeringCapability {
  return STEERING_RANK[actual] <= STEERING_RANK[ceiling] ? actual : ceiling;
}
