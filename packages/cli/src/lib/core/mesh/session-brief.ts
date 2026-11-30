import {
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_FLEET_RADAR_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  scoutSessionHostForNode,
  type NodeDefinition,
  type ObservedSessionBrief,
  type ObservedSessionFleetCantSee,
  type ObservedSessionFleetFinishedGroup,
  type ObservedSessionFleetMachineSummary,
  type ObservedSessionFleetParentRef,
  type ObservedSessionFleetRadar,
  type ObservedSessionFleetSession,
  type ObservedSessionRadar,
  type ObservedSessionRadarRow,
  type TrustedPeerRecord,
} from "@openscout/protocol";
import { visibleMeshNodes } from "@openscout/runtime/mesh";
import { redactDiagnosticText } from "@openscout/runtime/diagnostic-report";
import { createMeshPeerFetch, isMeshPeerTrustError, trustedMeshPeerForBrokerUrl } from "@openscout/runtime/mesh-peer-client";

import { checkAskAccess, diagnoseLocalTrust, diagnoseRefusal } from "./access.ts";
import { stripTerminalControls } from "../../ui/terminal/plain.ts";
import { resolveScoutMachines } from "./machine-selector.ts";
import { loadTrustedPeers, renderMeshFix } from "./overview.ts";
import {
  MeshPeerHttpError,
  isTimeoutError,
  loadScoutMachineInventory,
  readMeshPeerJson,
  withinDeadline,
  type ScoutRecentDeps,
} from "./recent.ts";

export const MESH_SESSION_RADAR_PATH = "/v1/mesh/observed-sessions/radar";
export const MESH_SESSION_BRIEF_PATH = "/v1/mesh/observed-sessions/brief";
export const MESH_SESSION_BRIEF_TIMEOUT_MS = 10_000;
/** Short default per-machine cap for one-call all-hosts radar. */
export const ALL_HOSTS_RADAR_DEFAULT_LIMIT = 8;
/** Per-machine deadline during parallel all-hosts radar fan-out. */
export const ALL_HOSTS_RADAR_TIMEOUT_MS = 5_000;
const ALL_HOSTS_ASK_CHECK_TIMEOUT_MS = 1_500;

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

/** A peer's error text reaches the screen and an interpreter's prompt: one line, no secrets, redacted before it is cut. */
function peerErrorText(error: unknown): string {
  const text = stripTerminalControls(error instanceof Error ? error.message : String(error));
  return redactDiagnosticText(text).replace(/\s+/g, " ").trim().slice(0, 240);
}

function formatPeerError(node: NodeDefinition, _label: string, timeoutMs: number, error: unknown): Error {
  if (error instanceof MeshPeerHttpError) {
    const refusal = diagnoseRefusal(error);
    if (refusal) {
      return new Error(`${node.name ?? node.id} (${node.id}): ${refusal.cause}. Next: ${renderMeshFix(refusal)}.`);
    }
  }
  const reported = isTimeoutError(error) ? new Error(`no answer in ${timeoutMs / 1_000}s`) : error;
  const message = peerErrorText(reported);
  const hint = error instanceof MeshPeerHttpError && (error.status === 401 || error.status === 403)
    ? " Next: `scout mesh doctor`."
    : "";
  return new Error(`${node.name ?? node.id} (${node.id}): ${message}.${hint}`);
}

/** Concrete missing harness sources for a `partial` or `unavailable` radar answer. */
export function describePartialRadarSources(radar: Pick<ObservedSessionRadar, "sources">): string[] {
  if (radar.sources === undefined) {
    return ["unspecified harness sources (older Scout did not report which sources failed)"];
  }
  if (radar.sources.length === 0) {
    return ["no harness session sources reported"];
  }
  const missing: string[] = [];
  for (const source of radar.sources) {
    if (source.availability !== "available") {
      missing.push(`${source.harness} (${source.availability})`);
    }
  }
  if (missing.length === 0) {
    for (const source of radar.sources) {
      if (source.processes !== "available") {
        missing.push(`${source.harness} processes (${source.processes})`);
      }
    }
  }
  return missing;
}

function requireRadarResult(value: unknown, expectedNodeId: string): ObservedSessionRadar {
  const result = value as ObservedSessionRadar | undefined;
  if (result?.schema !== OBSERVED_SESSION_RADAR_SCHEMA || !Array.isArray(result.sessions)) {
    throw new Error("invalid or unsupported session radar response");
  }
  if (result.nodeId !== expectedNodeId) {
    throw new Error(`session radar identity mismatch: expected ${expectedNodeId}, received ${String(result.nodeId)}`);
  }
  // A peer's answer is data from another machine: a part we can't read makes that machine unreadable, not the fleet.
  const count = (field: unknown) => typeof field === "number";
  if (!HOST_AVAILABILITY.has(result.availability) || !count(result.totalMatched) || typeof result.truncated !== "boolean"
    || !(result.scannedAt === null || count(result.scannedAt))
    || !(result.sources === undefined || (Array.isArray(result.sources) && result.sources.every((source) =>
      typeof source?.harness === "string" && SOURCE_AVAILABILITY.has(source.availability) && SOURCE_AVAILABILITY.has(source.processes))))) {
    throw new Error("session radar response is malformed or from a newer Scout");
  }
  if (!result.sessions.every((row) => isRadarRow(row, expectedNodeId))) {
    throw new Error("session radar response has a malformed session, or one from a newer Scout");
  }
  return result;
}

const SOURCE_AVAILABILITY: ReadonlySet<unknown> = new Set(["not_scanned", "available", "unavailable", "unknown"]);
const HOST_AVAILABILITY: ReadonlySet<unknown> = new Set([...SOURCE_AVAILABILITY, "partial"]);
const ACTIVITY_STATES: ReadonlySet<unknown> = new Set(["working", "waiting_for_approval", "idle", "errored", "unknown"]);
const LINK_KINDS: ReadonlySet<unknown> = new Set(["agent", "conversation", "terminal"]);

/** As strict as the MCP output schema, so a row that passes here is never refused there. */
function isRadarRow(value: unknown, nodeId: string): value is ObservedSessionRadarRow {
  const row = value as ObservedSessionRadarRow | null;
  const text = (field: unknown) => typeof field === "string";
  const nullableText = (field: unknown) => field === null || text(field);
  const nullableNumber = (field: unknown) => field === null || typeof field === "number";
  const optionalText = (field: unknown) => field === undefined || nullableText(field);
  const optionalTexts = (field: unknown) => field === undefined || (Array.isArray(field) && field.every(text));
  return typeof row === "object" && row !== null
    && row.identity?.nodeId === nodeId
    && text(row.identity.harness) && text(row.identity.nativeSessionId)
    && Array.isArray(row.links) && row.links.every((link) => LINK_KINDS.has(link?.kind) && text(link.id))
    && typeof row.activity === "object" && row.activity !== null && ACTIVITY_STATES.has(row.activity.state)
    && nullableNumber(row.activity.lastActivityAt) && nullableNumber(row.activity.ageSeconds)
    && [row.title, row.cwd, row.repoName, row.branch, row.headline, row.activity.activeTool].every(nullableText)
    && [row.goal, row.parentSessionId, row.subagentId, row.agentNickname].every(optionalText)
    && typeof row.changedFileCount === "number" && typeof row.hasBlocker === "boolean"
    && optionalTexts(row.blockers) && optionalTexts(row.files);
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

export type FleetMachineRadarOutcome = {
  host: string;
  nodeId: string;
  local: boolean;
} & (
  | { status: "ok"; radar: ObservedSessionRadar }
  | { status: "error"; cantSee: ObservedSessionFleetCantSee }
);

function cleanErrorMessage(error: unknown, timeoutMs: number): string {
  const reported = isTimeoutError(error) ? new Error(`no answer in ${timeoutMs / 1_000}s`) : error;
  return peerErrorText(reported);
}

function sessionLookupKey(nodeId: string, harness: string, nativeSessionId: string): string {
  return `${nodeId}\0${harness}\0${nativeSessionId}`;
}

function compareFleetSessions(a: ObservedSessionFleetSession, b: ObservedSessionFleetSession): number {
  const timeA = a.activity.lastActivityAt ?? -1;
  const timeB = b.activity.lastActivityAt ?? -1;
  if (timeB !== timeA) return timeB - timeA;
  return a.host.localeCompare(b.host)
    || a.identity.harness.localeCompare(b.identity.harness)
    || a.identity.nativeSessionId.localeCompare(b.identity.nativeSessionId);
}

function toFleetSession(
  row: ObservedSessionRadarRow,
  host: string,
  local: boolean,
  agentCounts: ReadonlyMap<string, number>,
): ObservedSessionFleetSession {
  const agentLink = row.links.find((link) => link.kind === "agent");
  const useAgentHandle = Boolean(agentLink && (agentCounts.get(agentLink.id) ?? 0) === 1);
  const nickname = row.agentNickname?.trim() || null;
  const handle = useAgentHandle ? agentLink!.id : (nickname ?? row.identity.nativeSessionId);
  const blockers = Array.isArray(row.blockers) ? row.blockers : [];
  const approval = row.activity.state === "waiting_for_approval"
    ? (blockers[0]
      ?? (row.activity.activeTool ? `Awaiting approval for ${row.activity.activeTool}` : null)
      ?? row.headline
      ?? "Waiting for operator approval")
    : null;
  const rawParent = row.parentSessionId?.trim() || null;
  const parentSessionId = rawParent && rawParent !== row.identity.nativeSessionId ? rawParent : null;

  return {
    host,
    local,
    identity: row.identity,
    links: row.links,
    handle,
    title: row.title,
    cwd: row.cwd,
    repoName: row.repoName,
    branch: row.branch,
    activity: row.activity,
    goal: row.goal ?? null,
    headline: row.headline,
    files: Array.isArray(row.files) ? row.files : [],
    changedFileCount: row.changedFileCount,
    hasBlocker: row.hasBlocker,
    blockers,
    approval,
    parentSessionId,
    subagentId: row.subagentId?.trim() || null,
    agentNickname: nickname,
  };
}

function cantSeeForRadarCoverage(
  outcome: { host: string; nodeId: string; local: boolean; radar: ObservedSessionRadar },
  perMachineLimit: number,
): ObservedSessionFleetCantSee | null {
  const { host, nodeId, local, radar } = outcome;
  const fixOn: "this machine" | "that machine" = local ? "this machine" : "that machine";

  if (radar.availability === "not_scanned") {
    return {
      host,
      nodeId,
      local,
      kind: "not_scanned",
      why: "session cache has not scanned yet",
      fix: "scout doctor",
      fixOn,
    };
  }
  if (radar.availability === "unavailable" || radar.availability === "unknown") {
    const missing = describePartialRadarSources(radar);
    return {
      host,
      nodeId,
      local,
      kind: "unavailable",
      why: missing.length > 0 ? `session sources unavailable: ${missing.join(", ")}` : `session discovery ${radar.availability}`,
      ...(missing.length > 0 ? { missing } : {}),
      fix: "scout doctor",
      fixOn,
    };
  }

  const missing: string[] = [];
  if (radar.availability === "partial") {
    missing.push(...describePartialRadarSources(radar));
  }
  if (radar.truncated) {
    if (radar.totalMatched > radar.sessions.length) {
      const omitted = radar.totalMatched - radar.sessions.length;
      missing.push(
        `${omitted} more matching session${omitted === 1 ? "" : "s"} omitted (showing ${radar.sessions.length} of ${radar.totalMatched}; per-machine limit ${perMachineLimit})`,
      );
    } else {
      missing.push("older sessions omitted by runtime scan cap");
    }
  }
  if (missing.length === 0) return null;

  if (radar.availability === "partial") {
    const olderPeer = !local && radar.sources === undefined;
    return {
      host,
      nodeId,
      local,
      kind: "partial",
      why: `partial: missing ${missing.join("; ")}`,
      missing,
      fix: olderPeer ? "update Scout there" : "scout doctor",
      fixOn: olderPeer ? "that machine" : fixOn,
    };
  }

  const widerLimit = Math.min(100, Math.max(radar.totalMatched, perMachineLimit + 1));
  const targetFlag = local ? "" : ` --on ${host}`;
  const fix = radar.totalMatched > radar.sessions.length
    ? `scout radar${targetFlag} --limit ${widerLimit}`
    : `scout radar${targetFlag} --project <repo>`;
  return {
    host,
    nodeId,
    local,
    kind: "truncated",
    why: `partial: ${missing.join("; ")}`,
    missing,
    fix,
    fixOn: "this machine",
  };
}

/**
 * Assemble live per-machine radar reads into the four-section cross-machine
 * scan: waiting on the operator, working now, recently finished (with
 * subagents nested under their parent), and can't see.
 */
export function buildObservedSessionFleetRadar(input: {
  outcomes: readonly FleetMachineRadarOutcome[];
  perMachineLimit: number;
  scannedAt: number;
}): ObservedSessionFleetRadar {
  const { outcomes, perMachineLimit, scannedAt } = input;
  const machines: ObservedSessionFleetMachineSummary[] = [];
  const allSessions: ObservedSessionFleetSession[] = [];
  const cantSee: ObservedSessionFleetCantSee[] = [];

  for (const outcome of outcomes) {
    if (outcome.status === "error") {
      machines.push({
        host: outcome.host,
        nodeId: outcome.nodeId,
        local: outcome.local,
        status: "unavailable",
        availability: null,
        scannedAt: null,
        returned: 0,
        totalMatched: 0,
        truncated: false,
      });
      cantSee.push(outcome.cantSee);
      continue;
    }

    const { radar } = outcome;
    const coverageGap = cantSeeForRadarCoverage(outcome, perMachineLimit);
    if (coverageGap) cantSee.push(coverageGap);

    const machineStatus: ObservedSessionFleetMachineSummary["status"] =
      radar.availability === "unavailable" || radar.availability === "not_scanned" || radar.availability === "unknown"
        ? "unavailable"
        : coverageGap
          ? "partial"
          : "ok";
    machines.push({
      host: outcome.host,
      nodeId: outcome.nodeId,
      local: outcome.local,
      status: machineStatus,
      availability: radar.availability,
      scannedAt: radar.scannedAt,
      returned: radar.sessions.length,
      totalMatched: radar.totalMatched,
      truncated: radar.truncated,
    });

    const agentCounts = new Map<string, number>();
    for (const row of radar.sessions) {
      const agentLink = row.links.find((link) => link.kind === "agent");
      if (agentLink) {
        agentCounts.set(agentLink.id, (agentCounts.get(agentLink.id) ?? 0) + 1);
      }
    }
    for (const row of radar.sessions) {
      allSessions.push(toFleetSession(row, outcome.host, outcome.local, agentCounts));
    }
  }

  machines.sort((a, b) =>
    Number(b.local) - Number(a.local)
    || Number(b.status !== "unavailable") - Number(a.status !== "unavailable")
    || a.host.localeCompare(b.host));
  cantSee.sort((a, b) => Number(b.local) - Number(a.local) || a.host.localeCompare(b.host));

  const waitingOnOperator: ObservedSessionFleetSession[] = [];
  const workingNow: ObservedSessionFleetSession[] = [];
  const finishedRaw: ObservedSessionFleetSession[] = [];

  const byKey = new Map<string, ObservedSessionFleetSession>();
  const byNodeAndId = new Map<string, ObservedSessionFleetSession>();
  for (const session of allSessions) {
    byKey.set(sessionLookupKey(session.identity.nodeId, session.identity.harness, session.identity.nativeSessionId), session);
    byNodeAndId.set(`${session.identity.nodeId}\0${session.identity.nativeSessionId}`, session);
    if (session.activity.state === "waiting_for_approval") {
      waitingOnOperator.push(session);
    } else if (session.activity.state === "working") {
      workingNow.push(session);
    } else {
      finishedRaw.push(session);
    }
  }

  waitingOnOperator.sort(compareFleetSessions);
  workingNow.sort(compareFleetSessions);

  // Group recently finished subagents under their root parent session on the same machine.
  const finishedKeys = new Set(
    finishedRaw.map((session) =>
      sessionLookupKey(session.identity.nodeId, session.identity.harness, session.identity.nativeSessionId)),
  );
  const groups = new Map<string, ObservedSessionFleetFinishedGroup>();

  const ensureGroupForFinishedParent = (parent: ObservedSessionFleetSession): ObservedSessionFleetFinishedGroup => {
    const key = sessionLookupKey(parent.identity.nodeId, parent.identity.harness, parent.identity.nativeSessionId);
    let group = groups.get(key);
    if (!group) {
      group = { session: parent, parent: null, subagents: [] };
      groups.set(key, group);
    }
    return group;
  };

  const ensureGroupForParentRef = (
    ref: ObservedSessionFleetParentRef,
  ): ObservedSessionFleetFinishedGroup => {
    const key = sessionLookupKey(ref.nodeId, ref.harness, ref.nativeSessionId);
    let group = groups.get(key);
    if (!group) {
      group = { session: null, parent: ref, subagents: [] };
      groups.set(key, group);
    }
    return group;
  };

  const resolveRootParent = (
    session: ObservedSessionFleetSession,
  ): { parentSession: ObservedSessionFleetSession | null; parentId: string | null } => {
    if (!session.parentSessionId) return { parentSession: null, parentId: null };
    const visited = new Set<string>([session.identity.nativeSessionId]);
    let currentParentId = session.parentSessionId;
    let currentParent: ObservedSessionFleetSession | null = null;

    for (let depth = 0; depth < 8; depth += 1) {
      if (visited.has(currentParentId)) break;
      visited.add(currentParentId);
      const found = byKey.get(sessionLookupKey(session.identity.nodeId, session.identity.harness, currentParentId))
        ?? byNodeAndId.get(`${session.identity.nodeId}\0${currentParentId}`)
        ?? null;
      if (!found) {
        return { parentSession: null, parentId: currentParentId };
      }
      currentParent = found;
      if (!found.parentSessionId || visited.has(found.parentSessionId)) {
        return { parentSession: found, parentId: found.identity.nativeSessionId };
      }
      currentParentId = found.parentSessionId;
    }
    return { parentSession: currentParent, parentId: currentParent?.identity.nativeSessionId ?? currentParentId };
  };

  // Seed finished top-level parents first.
  for (const session of finishedRaw) {
    if (!session.parentSessionId) {
      ensureGroupForFinishedParent(session);
    }
  }

  // Attach finished subagents under their parent (finished, active, or unseen).
  for (const session of finishedRaw) {
    if (!session.parentSessionId) continue;
    const { parentSession, parentId } = resolveRootParent(session);
    if (parentSession) {
      const parentKey = sessionLookupKey(
        parentSession.identity.nodeId,
        parentSession.identity.harness,
        parentSession.identity.nativeSessionId,
      );
      if (finishedKeys.has(parentKey)) {
        ensureGroupForFinishedParent(parentSession).subagents.push(session);
      } else {
        ensureGroupForParentRef({
          host: parentSession.host,
          local: parentSession.local,
          nodeId: parentSession.identity.nodeId,
          harness: parentSession.identity.harness,
          nativeSessionId: parentSession.identity.nativeSessionId,
          handle: parentSession.handle,
          state: parentSession.activity.state,
          title: parentSession.title,
          repoName: parentSession.repoName,
          branch: parentSession.branch,
        }).subagents.push(session);
      }
    } else if (parentId) {
      ensureGroupForParentRef({
        host: session.host,
        local: session.local,
        nodeId: session.identity.nodeId,
        harness: session.identity.harness,
        nativeSessionId: parentId,
        handle: parentId,
        state: "unseen",
        title: null,
        repoName: session.repoName,
        branch: session.branch,
      }).subagents.push(session);
    } else {
      ensureGroupForFinishedParent(session);
    }
  }

  const groupLatestActivity = (group: ObservedSessionFleetFinishedGroup): number => {
    let latest = group.session?.activity.lastActivityAt ?? -1;
    for (const sub of group.subagents) {
      latest = Math.max(latest, sub.activity.lastActivityAt ?? -1);
    }
    return latest;
  };

  const groupSortId = (group: ObservedSessionFleetFinishedGroup): string => {
    if (group.session) {
      return `${group.session.host}\0${group.session.identity.harness}\0${group.session.identity.nativeSessionId}`;
    }
    const ref = group.parent!;
    return `${ref.host}\0${ref.harness}\0${ref.nativeSessionId}`;
  };

  const recentlyFinished = [...groups.values()];
  for (const group of recentlyFinished) {
    group.subagents.sort(compareFleetSessions);
  }
  recentlyFinished.sort((a, b) => {
    const diff = groupLatestActivity(b) - groupLatestActivity(a);
    if (diff !== 0) return diff;
    return groupSortId(a).localeCompare(groupSortId(b));
  });

  return {
    schema: OBSERVED_SESSION_FLEET_RADAR_SCHEMA,
    scannedAt,
    perMachineLimit,
    machines,
    waitingOnOperator,
    workingNow,
    recentlyFinished,
    cantSee,
  };
}

/**
 * Read observed-session radar live across every visible mesh machine in one
 * call, with a short per-machine limit. Never stores a copy and never runs a
 * model summary. Reuses `diagnoseRefusal` and `checkAskAccess` to report why a
 * machine cannot be seen and how to fix it.
 */
export async function readObservedSessionRadarAllHosts(
  query: URLSearchParams,
  deps: ScoutRecentDeps & {
    readLocalRadar: (effectiveQuery: URLSearchParams) => Promise<ObservedSessionRadar>;
    trustedPeers?: readonly TrustedPeerRecord[] | null;
    now?: () => number;
  },
): Promise<ObservedSessionFleetRadar> {
  const timeoutMs = deps.timeoutMs ?? ALL_HOSTS_RADAR_TIMEOUT_MS;
  const effectiveQuery = new URLSearchParams(query);
  const rawLimit = effectiveQuery.get("limit");
  const parsedLimit = rawLimit !== null ? Number(rawLimit) : NaN;
  const perMachineLimit = Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 100
    ? parsedLimit
    : ALL_HOSTS_RADAR_DEFAULT_LIMIT;
  effectiveQuery.set("limit", String(perMachineLimit));
  // Every machine would compare this text against its own folders and match nothing.
  const project = effectiveQuery.get("project")?.trim();
  if (project && /^(?:\.{1,2}|~)(?:\/|$)/.test(project)) {
    throw new Error(`project "${project}" names a folder on this machine; across all hosts use a repository name or an absolute path`);
  }

  const [{ localNode, knownNodes }, peers] = await Promise.all([
    loadScoutMachineInventory({ ...deps, timeoutMs: Math.min(timeoutMs, 3_000) }),
    deps.trustedPeers !== undefined
      ? Promise.resolve(deps.trustedPeers)
      : loadTrustedPeers(deps, Math.min(timeoutMs, 3_000)),
  ]);

  const allNodes = Object.values({ ...knownNodes, [localNode.id]: localNode });
  const selected = Object.values(visibleMeshNodes(
    Object.fromEntries(allNodes.map((node) => [node.id, node])),
    { localNodeId: localNode.id },
  ));
  const qs = effectiveQuery.toString();
  const path = `${MESH_SESSION_RADAR_PATH}${qs ? `?${qs}` : ""}`;

  const outcomes = await Promise.all(selected.map(async (node): Promise<FleetMachineRadarOutcome> => {
    const host = scoutSessionHostForNode(node);
    const local = node.id === localNode.id;

    if (local) {
      try {
        const radar = await withinDeadline(timeoutMs, () => deps.readLocalRadar(effectiveQuery));
        return { host, nodeId: node.id, local, status: "ok", radar };
      } catch (error) {
        return {
          host,
          nodeId: node.id,
          local,
          status: "error",
          cantSee: {
            host,
            nodeId: node.id,
            local,
            kind: "unavailable",
            why: cleanErrorMessage(error, timeoutMs),
            fix: "scout doctor",
            fixOn: "this machine",
          },
        };
      }
    }

    const localTrust = peers ? diagnoseLocalTrust(node, allNodes, peers) : null;
    if (localTrust) {
      return {
        host,
        nodeId: node.id,
        local,
        status: "error",
        cantSee: {
          host,
          nodeId: node.id,
          local,
          kind: "refused",
          why: localTrust.cause,
          fix: localTrust.next,
          ...(localTrust.then ? { then: localTrust.then } : {}),
          fixOn: localTrust.fixOn,
        },
      };
    }

    const trusted = (url: string) => peers ? trustedMeshPeerForBrokerUrl(url, allNodes, peers) : undefined;
    const peerFetch = deps.peerFetch ?? createMeshPeerFetch({
      log: () => {},
      expectedPeerKeyId: (url) => trusted(url)?.keyId,
      expectedPeerTlsPin: (url) => trusted(url)?.tlsSpkiFingerprint,
    });

    try {
      const radar = await withinDeadline(timeoutMs, (signal) =>
        readMeshPeerJson(node, path, {
          peerFetch,
          signal,
          timeoutMs,
          label: "session radar",
          errorDetail: true,
          parse: (value) => requireRadarResult(value, node.id),
        }));
      return { host, nodeId: node.id, local, status: "ok", radar };
    } catch (error) {
      if (error instanceof MeshPeerHttpError) {
        const refusal = diagnoseRefusal(error);
        if (refusal) {
          return {
            host,
            nodeId: node.id,
            local,
            status: "error",
            cantSee: {
              host,
              nodeId: node.id,
              local,
              kind: "refused",
              why: refusal.cause,
              fix: refusal.next,
              ...(refusal.then ? { then: refusal.then } : {}),
              fixOn: refusal.fixOn,
            },
          };
        }
      }

      if (isTimeoutError(error)) {
        return {
          host,
          nodeId: node.id,
          local,
          status: "error",
          cantSee: {
            host,
            nodeId: node.id,
            local,
            kind: "unreachable",
            why: `no answer in ${timeoutMs / 1_000}s`,
            fix: "scout mesh doctor",
            fixOn: "this machine",
          },
        };
      }

      const ask = await checkAskAccess(node, {
        nodes: allNodes,
        peers,
        peerFetch: deps.peerFetch,
        timeoutMs: Math.min(timeoutMs, ALL_HOSTS_ASK_CHECK_TIMEOUT_MS),
      });
      if (ask.status === "blocked") {
        return {
          host,
          nodeId: node.id,
          local,
          status: "error",
          cantSee: {
            host,
            nodeId: node.id,
            local,
            kind: "refused",
            why: ask.cause,
            fix: ask.next,
            ...(ask.then ? { then: ask.then } : {}),
            fixOn: ask.fixOn,
          },
        };
      }

      if (isMeshPeerTrustError(error)) {
        return {
          host,
          nodeId: node.id,
          local,
          status: "error",
          cantSee: {
            host,
            nodeId: node.id,
            local,
            kind: "refused",
            why: "its identity does not match the key this machine trusts",
            fix: "scout mesh doctor",
            fixOn: "this machine",
          },
        };
      }

      return {
        host,
        nodeId: node.id,
        local,
        status: "error",
        cantSee: {
          host,
          nodeId: node.id,
          local,
          kind: error instanceof MeshPeerHttpError ? "refused" : "unreachable",
          why: cleanErrorMessage(error, timeoutMs),
          fix: "scout mesh doctor",
          fixOn: "this machine",
        },
      };
    }
  }));

  return buildObservedSessionFleetRadar({
    outcomes,
    perMachineLimit,
    scannedAt: (deps.now ?? Date.now)(),
  });
}
