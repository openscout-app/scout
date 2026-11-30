import {
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  type NodeDefinition,
  type ObservedSessionBrief,
  type ObservedSessionRadar,
} from "@openscout/protocol";
import { createMeshPeerFetch } from "@openscout/runtime/mesh-peer-client";

import { resolveScoutMachines } from "./machine-selector.ts";
import {
  isTimeoutError,
  loadScoutMachineInventory,
  readMeshPeerJson,
  withinDeadline,
  type ScoutRecentDeps,
} from "./recent.ts";

export const MESH_SESSION_RADAR_PATH = "/v1/mesh/observed-sessions/radar";
export const MESH_SESSION_BRIEF_PATH = "/v1/mesh/observed-sessions/brief";
export const MESH_SESSION_BRIEF_TIMEOUT_MS = 10_000;

const HARNESS_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type CanonicalObservedSessionRef = {
  nodeId: string;
  harness: string;
  nativeSessionId: string;
};

/**
 * Parse `<nodeId>/<harness>/<nativeSessionId>` (the exact identity string
 * printed by `scout peek`) so callers can copy-paste a session identity across
 * hosts without repeating `--on` or `--harness`.
 */
export function parseCanonicalSessionRef(ref: string | undefined): CanonicalObservedSessionRef | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith(".") || /\s/.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split("/");
  if (parts.length !== 3) return null;
  const [nodeId, harness, nativeSessionId] = parts;
  if (!nodeId || !harness || !nativeSessionId) return null;
  if (!HARNESS_SEGMENT_RE.test(harness)) return null;
  return { nodeId, harness, nativeSessionId };
}

function resolveSingleMachine(nodes: readonly NodeDefinition[], reference: string): NodeDefinition {
  const matches = resolveScoutMachines(nodes, reference);
  if (matches.length === 1) return matches[0]!;
  throw new Error(
    `Machine "${reference}" matches ${matches.length} nodes; use an exact node id: ${matches.map((node) => node.id).join(", ")}.`,
  );
}

function formatPeerError(node: NodeDefinition, label: string, timeoutMs: number, error: unknown): Error {
  const reported = isTimeoutError(error) ? new Error(`no answer in ${timeoutMs / 1_000}s`) : error;
  const message = (reported instanceof Error ? reported.message : String(reported)).replace(/\s+/g, " ").slice(0, 240);
  const hint = /HTTP 404|local-only/.test(message)
    ? ` That host's runtime predates cross-host ${label}; update Scout there.`
    : /HTTP 403/.test(message)
      ? " This host needs a control grant there: scout mesh trust."
      : "";
  return new Error(`${node.name ?? node.id} (${node.id}): ${message}.${hint}`);
}

function requireRadarResult(value: unknown, expectedNodeId: string): ObservedSessionRadar {
  const result = value as ObservedSessionRadar | undefined;
  if (result?.schema !== OBSERVED_SESSION_RADAR_SCHEMA || !Array.isArray(result.sessions)) {
    throw new Error("invalid or unsupported session radar response");
  }
  if (result.nodeId !== expectedNodeId) {
    throw new Error(`session radar identity mismatch: expected ${expectedNodeId}, received ${String(result.nodeId)}`);
  }
  return result;
}

function requireBriefResult(value: unknown, expectedNodeId: string): ObservedSessionBrief {
  const result = value as ObservedSessionBrief | undefined;
  if (
    result?.schema !== OBSERVED_SESSION_BRIEF_SCHEMA
    || !result.identity?.nodeId
    || !result.identity?.harness
    || !result.identity?.nativeSessionId
  ) {
    throw new Error("invalid or unsupported session brief response");
  }
  if (result.identity.nodeId !== expectedNodeId) {
    throw new Error(`session brief identity mismatch: expected ${expectedNodeId}, received ${String(result.identity.nodeId)}`);
  }
  return result;
}

export async function readObservedSessionRadarOnMachine(
  machine: string,
  query: URLSearchParams,
  deps: ScoutRecentDeps & {
    readLocalRadar: () => Promise<ObservedSessionRadar>;
  },
): Promise<ObservedSessionRadar> {
  const timeoutMs = deps.timeoutMs ?? MESH_SESSION_BRIEF_TIMEOUT_MS;
  const { localNode, knownNodes } = await loadScoutMachineInventory({
    ...deps,
    timeoutMs: Math.min(timeoutMs, 3_000),
  });
  const node = resolveSingleMachine(Object.values({ ...knownNodes, [localNode.id]: localNode }), machine);
  if (node.id === localNode.id) {
    return deps.readLocalRadar();
  }
  const peerFetch = deps.peerFetch ?? createMeshPeerFetch({ log: () => {} });
  const qs = query.toString();
  const path = `${MESH_SESSION_RADAR_PATH}${qs ? `?${qs}` : ""}`;
  try {
    return await withinDeadline(timeoutMs, (signal) =>
      readMeshPeerJson(node, path, {
        peerFetch,
        signal,
        timeoutMs,
        label: "session radar",
        errorDetail: true,
        parse: (value) => requireRadarResult(value, node.id),
      }));
  } catch (error) {
    throw formatPeerError(node, "radar", timeoutMs, error);
  }
}

export async function readObservedSessionBriefOnMachine(
  machine: string,
  query: URLSearchParams,
  deps: ScoutRecentDeps & {
    readLocalBrief: () => Promise<ObservedSessionBrief>;
  },
): Promise<ObservedSessionBrief> {
  const timeoutMs = deps.timeoutMs ?? MESH_SESSION_BRIEF_TIMEOUT_MS;
  const { localNode, knownNodes } = await loadScoutMachineInventory({
    ...deps,
    timeoutMs: Math.min(timeoutMs, 3_000),
  });
  const node = resolveSingleMachine(Object.values({ ...knownNodes, [localNode.id]: localNode }), machine);
  if (node.id === localNode.id) {
    return deps.readLocalBrief();
  }
  const peerFetch = deps.peerFetch ?? createMeshPeerFetch({ log: () => {} });
  const path = `${MESH_SESSION_BRIEF_PATH}?${query.toString()}`;
  try {
    return await withinDeadline(timeoutMs, (signal) =>
      readMeshPeerJson(node, path, {
        peerFetch,
        signal,
        timeoutMs,
        label: "session brief",
        errorDetail: true,
        parse: (value) => requireBriefResult(value, node.id),
      }));
  } catch (error) {
    throw formatPeerError(node, "peek", timeoutMs, error);
  }
}

/**
 * When a caller passes a remote nodeId (directly via `--node` or inside a
 * canonical `<nodeId>/<harness>/<nativeSessionId>` ref) without `--on`, check
 * whether that nodeId is a known remote mesh peer so `scout peek` routes there
 * automatically. Returns `null` when it is the local node or unknown.
 */
export async function findRemoteMachineForNodeId(
  nodeId: string,
  deps: ScoutRecentDeps = {},
): Promise<NodeDefinition | null> {
  try {
    const { localNode, knownNodes } = await loadScoutMachineInventory({
      ...deps,
      timeoutMs: Math.min(deps.timeoutMs ?? MESH_SESSION_BRIEF_TIMEOUT_MS, 3_000),
    });
    if (nodeId === localNode.id) return null;
    return knownNodes[nodeId] ?? null;
  } catch {
    return null;
  }
}
