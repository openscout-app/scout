import {
  SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY, compareScoutBuilds, formatScoutNodeBuild, isScoutBuildMismatch, readScoutNodeBuild,
  scoutSessionHostForNode, type HostMachineState, type NodeDefinition, type ScoutBuildDrift, type ScoutNodeBuild, type TrustedPeerRecord,
} from "@openscout/protocol";
import { describeHostMachine, describeHostMachineWork } from "../../machine-context.ts";
import type { MeshNodeStateProject } from "@openscout/runtime/mesh";
import { meshKeyRef, type MeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
import { checkAskAccess, createAskCheckFetch, diagnosePostQuantumRefusal, diagnoseRefusal, type ScoutMeshAskAccess } from "./access.ts";
import { createRelayedPeerFetch } from "./peer-read.ts";
import { RECENT_TIMEOUT_MS, SINGLE_HOST_PROBE_TIMEOUT_MS, loadMachineNodeStates, recentReader, withinDeadline, type ScoutMachineNodeState, type ScoutRecentDeps } from "./recent.ts";

/**
 * The mesh at a glance, for agents first: which machines answer, what they are
 * doing, which repos they hold, and the exact ask that starts work on each.
 * Everything comes from each machine's own node-state answer, read now; a
 * machine that does not answer is reported with the reason, never as idle.
 */
export type ScoutMeshMachine = {
  /** The name `--on` / MCP `on` accepts for this machine. */
  host: string;
  nodeId: string;
  nodeName: string | null;
  local: boolean;
  /**
   * This machine's keys on hold: another of its keys works and is in use.
   * Sends never wait on them; the operator revokes or restores each one.
   */
  heldKeys?: ScoutMeshHeldKey[];
  /** The Scout build the machine reports. Absent when the machine did not answer. */
  build?: ScoutNodeBuild;
  /** Where that build stands relative to `localBuild`. Absent for this machine. */
  drift?: ScoutBuildDrift;
} & ({
  reach: "answering";
  activity: { agents: number; working: number; liveSessions: number; runningWork: number };
  /** Load, memory, disk and heavy agent work. Undefined when the machine runs an older Scout. */
  machine?: HostMachineState;
  /** Undefined when the machine runs a Scout older than the project list. */
  projects?: { total: number; truncated: boolean; items: MeshNodeStateProject[] };
  /** Copy-paste ask that starts fresh work on this machine. */
  startWork: string;
  /** Whether that ask would be let through. Absent for this machine. */
  ask?: ScoutMeshAskAccess;
} | {
  reach: "no_answer";
  directProbe?: "timeout";
  lastSeenAt?: number;
  error: string;
  /** The command that explains or fixes the miss. */
  next: string;
  /** Where `next` is run, when the machine said why it refused. */
  fixOn?: "this machine" | "that machine";
  /** A second command, run on the other machine after `next`. */
  then?: string;
});

export type ScoutMeshHeldKey = {
  keyId: string;
  fingerprint: string;
  /** The key the machine presents, which sends use. */
  inUseKeyId: string;
  /** Drops the held key for good. */
  revoke: string;
  /** Puts the held key back in use. */
  restore: string;
};

export type ScoutMeshOverview = {
  machines: ScoutMeshMachine[];
  /** The Scout build this machine's runtime runs, which `drift` is measured from. */
  localBuild?: ScoutNodeBuild;
  /** One plain sentence on how to start work on another machine. */
  howTo: string;
};

export const MESH_HOW_TO =
  "Start work on another machine with `scout ask --on <host> --project <path on that host> --harness <claude|codex> \"brief\"` (MCP: ask with `on` + `projectPath`). Never ssh in to launch an agent: Scout carries the brief, the receipt and the replies.";

export function startWorkCommand(host: string, projectRoot?: string): string {
  return `scout ask --on ${host} --project ${projectRoot ?? "<path on " + host + ">"} --harness codex "<brief>"`;
}

/** On top of the state read, so it stays short. A slow check is untested. */
const ASK_CHECK_TIMEOUT_MS = 3_000;

/** The keys this machine trusts, or null when the runtime cannot say. */
export async function loadTrustedPeers(deps: ScoutRecentDeps, timeoutMs: number): Promise<TrustedPeerRecord[] | null> {
  return (await loadTrustListing(deps, timeoutMs))?.peers ?? null;
}

/** The trusted keys and the keys on hold, or null when the runtime cannot say. */
async function loadTrustListing(
  deps: ScoutRecentDeps,
  timeoutMs: number,
): Promise<{ peers: TrustedPeerRecord[]; held: TrustedPeerRecord[] } | null> {
  try {
    const answer = await withinDeadline(timeoutMs, (signal) => recentReader(deps)("/v1/trust/peers", signal)) as { peers?: unknown; held?: unknown };
    if (!Array.isArray(answer?.peers)) return null;
    return {
      peers: answer.peers as TrustedPeerRecord[],
      held: Array.isArray(answer.held) ? answer.held as TrustedPeerRecord[] : [],
    };
  } catch {
    return null;
  }
}

function heldKeysFor(nodeId: string, held: readonly TrustedPeerRecord[]): ScoutMeshHeldKey[] {
  return held.filter((peer) => peer.nodeId === nodeId).map((peer) => {
    const ref = meshKeyRef(peer);
    return {
      keyId: peer.keyId,
      fingerprint: peer.fingerprint,
      inUseKeyId: peer.hold?.inUseKeyId ?? "",
      revoke: `scout mesh revoke ${ref}`,
      restore: `scout mesh restore ${ref}`,
    };
  });
}

/** One line on a held key, in the words the operator notice uses. */
export function renderHeldKey(key: ScoutMeshHeldKey): string {
  const ref = meshKeyRef(key);
  return `one key works and is in use, the other (${ref}) is on hold. Check it? \`${key.revoke}\` drops it; \`${key.restore}\` puts it back`;
}

/** A local refusal of a classical-only peer names the upgrade, not a generic doctor run. */
function postQuantumFix<T extends object>(identity: T, error: string) {
  const fix = diagnosePostQuantumRefusal(error);
  return fix
    ? { ...identity, reach: "no_answer" as const, error: fix.cause, next: fix.next, fixOn: fix.fixOn }
    : { ...identity, reach: "no_answer" as const, error, next: "scout mesh doctor" };
}

export async function loadScoutMeshOverview(
  options: { machine?: string; requireUnique?: boolean; skipStale?: boolean; all?: boolean; askCheck?: boolean } = {},
  deps: ScoutRecentDeps = {},
): Promise<ScoutMeshOverview> {
  const timeoutMs = deps.timeoutMs ?? (options.machine ? SINGLE_HOST_PROBE_TIMEOUT_MS : RECENT_TIMEOUT_MS);
  const checkAsks = options.askCheck !== false;
  let trustListing: ReturnType<typeof loadTrustListing> | undefined;
  const readTrust = () => trustListing ??= loadTrustListing(deps, timeoutMs);
  // An ask check costs a signed request of its own. A machine whose state read
  // says what this machine may do there needs none, so it starts only if that
  // read leaves the question open. For an older machine the check needs nothing
  // from the state read, and the two run side by side. A machine that does not
  // answer never has its check read.
  const askChecks = new Map<string, () => Promise<ScoutMeshAskAccess>>();
  let askFetch: MeshPeerFetch | undefined = deps.peerFetch;
  const startAskCheck = async (node: NodeDefinition, nodes: NodeDefinition[]): Promise<ScoutMeshAskAccess> => {
    const peers = (await readTrust())?.peers ?? null;
    askFetch ??= createRelayedPeerFetch(recentReader(deps), () => createAskCheckFetch(nodes, peers), { refused: "throw" });
    return checkAskAccess(node, { nodes, peers, peerFetch: askFetch, timeoutMs: Math.min(timeoutMs, ASK_CHECK_TIMEOUT_MS) });
  };
  // A speculative lookup that matches no machine reads no trust records.
  if (checkAsks && !options.requireUnique) void readTrust();
  const { machines: states, nodes, localNodeId } = await loadMachineNodeStates({
    ...options,
    ...(checkAsks ? { onPeerRead: (node, nodes) => {
      if (node.capabilities?.includes(SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY)) {
        askChecks.set(node.id, () => startAskCheck(node, nodes));
        return;
      }
      const started = startAskCheck(node, nodes);
      askChecks.set(node.id, () => started);
    } } : {}),
  }, deps);
  if (options.requireUnique && states.length === 0) return { machines: [], howTo: MESH_HOW_TO };
  const trust = checkAsks && (!options.requireUnique || states.some((state) => !state.local && state.status === "ok"))
    ? await readTrust()
    : null;
  const localState = states.find((state) => state.local);
  const localBuild = localState ? reportedBuild(localState) : readScoutNodeBuild(nodes.find((node) => node.id === localNodeId));
  const machines = await Promise.all(states.map(async (state): Promise<ScoutMeshMachine> => {
    const host = scoutSessionHostForNode(state.node);
    const heldKeys = heldKeysFor(state.nodeId, trust?.held ?? []);
    const identity = {
      host,
      nodeId: state.nodeId,
      nodeName: state.nodeName,
      local: state.local,
      ...(heldKeys.length > 0 ? { heldKeys } : {}),
      ...buildReadout(state, localBuild),
    };
    if (state.status === "unavailable") {
      if (!state.local && /^no answer in [0-9.]+s$/.test(state.error)) {
        const lastSeenAt = state.node.lastSeenAt;
        const seen = typeof lastSeenAt === "number" && Number.isFinite(new Date(lastSeenAt).getTime());
        return { ...identity, reach: "no_answer" as const, directProbe: "timeout" as const,
          ...(seen ? { lastSeenAt } : {}),
          error: `${state.error}; direct probe timed out, not proof of offline${seen ? '; last seen ' + new Date(lastSeenAt).toISOString() : ''}`,
          next: "Retry the direct probe or check hosted whoami for relay reachability" };
      }
      const refusal = state.http ? diagnoseRefusal(state.http) : null;
      return refusal
        ? { ...identity, reach: "no_answer", error: refusal.cause, next: refusal.next, fixOn: refusal.fixOn, ...(refusal.then ? { then: refusal.then } : {}) }
        : postQuantumFix(identity, state.error);
    }
    const report = state.report;
    const projects = report.projects;
    const workingSessions = report.sessions.items.filter((session) => session.state === "working").length;
    const working = Math.max(report.workload.working, report.work.running, workingSessions);
    return {
      ...identity,
      reach: "answering",
      activity: {
        agents: report.workload.total,
        working,
        liveSessions: report.sessions.total,
        runningWork: report.work.running,
      },
      ...(report.machine ? { machine: report.machine } : {}),
      ...(projects ? { projects } : {}),
      startWork: startWorkCommand(host, projects?.items[0]?.root),
      ...(askChecks.has(state.nodeId) ? {
        ask: state.grantedTier === "control" && trust?.peers
          ? { status: "ready" as const }
          : await askChecks.get(state.nodeId)!(),
      } : {}),
    };
  }));
  // This machine first, then answering machines, then by name.
  machines.sort((a, b) =>
    Number(b.local) - Number(a.local)
    || Number(b.reach === "answering") - Number(a.reach === "answering")
    || a.host.localeCompare(b.host));
  return { machines, localBuild, howTo: MESH_HOW_TO };
}

/** A machine's own answer first. An older one states only the version in its card. */
function reportedBuild(state: ScoutMachineNodeState): ScoutNodeBuild {
  const reported = readScoutNodeBuild(state.status === "ok" ? state.report.build : null);
  return reported.version || reported.buildSha ? reported : readScoutNodeBuild(state.node);
}

/** A machine that sent no answer at all may have changed since, so nothing is said of its build. */
function buildReadout(state: ScoutMachineNodeState, localBuild: ScoutNodeBuild): Pick<ScoutMeshMachine, "build" | "drift"> {
  if (state.status === "unavailable" && !state.http) return {};
  const build = reportedBuild(state);
  return { build, ...(state.local ? {} : { drift: compareScoutBuilds(localBuild, build) }) };
}

/**
 * How a machine's build differs from this one's, or null when it does not or
 * cannot be told. `localFix` adds the fix here, for a view with no row for this machine.
 */
export function describeMachineDrift(
  machine: Pick<ScoutMeshMachine, "build" | "drift">,
  localBuild: ScoutNodeBuild | undefined,
  options: { localFix?: boolean } = {},
): string | null {
  if (!machine.build || !machine.drift || !localBuild || !isScoutBuildMismatch(machine.drift)) return null;
  // Two builds of one version are told apart by their commits.
  const commit = machine.drift === "different";
  const there = `Scout ${formatScoutNodeBuild(machine.build, { commit })}`;
  const here = `this machine's ${formatScoutNodeBuild(localBuild, { commit })}`;
  if (machine.drift === "behind") return `${there} is behind ${here}; run \`scout update\` there`;
  if (machine.drift === "ahead") return `${there} is ahead of ${here}${options.localFix ? "; run `scout update` here" : ""}`;
  return `${there} differs from ${here}`;
}

/** This machine's side of the drift: said once, however many machines are ahead of it. */
export function describeLocalDrift(overview: Pick<ScoutMeshOverview, "machines" | "localBuild">): string | null {
  const ahead = overview.machines.filter((machine) => machine.drift === "ahead").length;
  if (ahead === 0 || !overview.localBuild) return null;
  return `Scout ${formatScoutNodeBuild(overview.localBuild)} is behind ${ahead} machine${ahead === 1 ? "" : "s"}; run \`scout update\` here`;
}

/** A fix, with the machine it is run on. */
export function renderMeshFix(fix: { next: string; fixOn?: "this machine" | "that machine"; then?: string }): string {
  const next = fix.next.startsWith("scout ") ? `\`${fix.next}\`` : fix.next;
  const first = fix.fixOn === "that machine" && fix.next.startsWith("scout ") ? `${next} on that machine` : next;
  return fix.then ? `${first}, then \`${fix.then}\` on that machine` : first;
}

/** Compact one-line-per-machine text, used by the CLI, MCP and the session-start hook. */
export function renderScoutMeshOverviewLines(overview: ScoutMeshOverview, options: { projectsPerMachine?: number; roots?: boolean } = {}): string[] {
  const limit = options.projectsPerMachine ?? 6;
  const localDrift = describeLocalDrift(overview);
  const localFix = !overview.machines.some((machine) => machine.local);
  const lines = overview.machines.map((machine) => {
    const name = machine.local ? `${machine.host} (this machine)` : machine.host;
    const held = (machine.heldKeys ?? []).map((key) => ` · ${renderHeldKey(key)}`).join("");
    const drift = machine.local ? localDrift : describeMachineDrift(machine, overview.localBuild, { localFix });
    const driftNote = drift ? ` · ${drift}` : "";
    if (machine.reach === "no_answer") return `${name}: ${machine.fixOn ? "can't read" : "no answer"} (${machine.error}) · next: ${renderMeshFix(machine)}${driftNote}${held}`;
    const parts: string[] = [];
    const a = machine.activity;
    const activeWork = Math.max(a.working, a.runningWork);
    parts.push(activeWork > 0 ? `${activeWork} working` : "quiet");
    if (a.liveSessions > 0) parts.push(`${a.liveSessions} live session${a.liveSessions === 1 ? "" : "s"}`);
    if (machine.machine) {
      parts.push(describeHostMachine(machine.machine));
      const heavy = describeHostMachineWork(machine.machine, 3);
      if (heavy) parts.push(`running ${heavy}`);
    }
    if (machine.projects) {
      const names = machine.projects.items.slice(0, limit).map((project) => options.roots ? project.root : project.name);
      const more = machine.projects.total - names.length;
      if (names.length > 0) parts.push(`projects: ${names.join(", ")}${more > 0 ? ` +${more}` : ""}`);
    }
    if (machine.ask?.status === "blocked") parts.push(`can't ask (${machine.ask.cause}) · next: ${renderMeshFix(machine.ask)}`);
    return `${name}: ${parts.join(" · ")}${driftNote}${held}`;
  });
  return [...lines, overview.howTo];
}
