import { scoutSessionHostForNode, type TrustedPeerRecord } from "@openscout/protocol";
import type { MeshNodeStateProject } from "@openscout/runtime/mesh";
import { checkAskAccess, diagnosePostQuantumRefusal, diagnoseRefusal, type ScoutMeshAskAccess } from "./access.ts";
import { RECENT_TIMEOUT_MS, loadMachineNodeStates, recentReader, withinDeadline, type ScoutRecentDeps } from "./recent.ts";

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
} & ({
  reach: "answering";
  activity: { agents: number; working: number; liveSessions: number; runningWork: number };
  /** Undefined when the machine runs a Scout older than the project list. */
  projects?: { total: number; truncated: boolean; items: MeshNodeStateProject[] };
  /** Copy-paste ask that starts fresh work on this machine. */
  startWork: string;
  /** Whether that ask would be let through. Absent for this machine. */
  ask?: ScoutMeshAskAccess;
} | {
  reach: "no_answer";
  error: string;
  /** The command that explains or fixes the miss. */
  next: string;
  /** Where `next` is run, when the machine said why it refused. */
  fixOn?: "this machine" | "that machine";
  /** A second command, run on the other machine after `next`. */
  then?: string;
});

export type ScoutMeshOverview = {
  machines: ScoutMeshMachine[];
  /** One plain sentence on how to start work on another machine. */
  howTo: string;
};

export const MESH_HOW_TO =
  "Start work on another machine with `scout ask --on <host> --project <path on that host> --harness <claude|codex> \"brief\"` (MCP: ask with `on` + `projectPath`). Never ssh in to launch an agent: Scout carries the brief, the receipt and the replies.";

export function startWorkCommand(host: string, projectRoot?: string): string {
  return `scout ask --on ${host} --project ${projectRoot ?? "<path on " + host + ">"} --harness codex "<brief>"`;
}

/** On top of the state read, so it stays short. A slow check is untested. */
const ASK_CHECK_TIMEOUT_MS = 1_500;

/** The keys this machine trusts, or null when the runtime cannot say. */
export async function loadTrustedPeers(deps: ScoutRecentDeps, timeoutMs: number): Promise<TrustedPeerRecord[] | null> {
  try {
    const answer = await withinDeadline(timeoutMs, (signal) => recentReader(deps)("/v1/trust/peers", signal)) as { peers?: unknown };
    return Array.isArray(answer?.peers) ? answer.peers as TrustedPeerRecord[] : null;
  } catch {
    return null;
  }
}

/** A local refusal of a classical-only peer names the upgrade, not a generic doctor run. */
function postQuantumFix<T extends object>(identity: T, error: string) {
  const fix = diagnosePostQuantumRefusal(error);
  return fix
    ? { ...identity, reach: "no_answer" as const, error: fix.cause, next: fix.next, fixOn: fix.fixOn }
    : { ...identity, reach: "no_answer" as const, error, next: "scout mesh doctor" };
}

export async function loadScoutMeshOverview(
  options: { machine?: string; all?: boolean; askCheck?: boolean } = {},
  deps: ScoutRecentDeps = {},
): Promise<ScoutMeshOverview> {
  const timeoutMs = deps.timeoutMs ?? RECENT_TIMEOUT_MS;
  const [{ machines: states, nodes }, peers] = await Promise.all([
    loadMachineNodeStates(options, deps),
    options.askCheck === false ? null : loadTrustedPeers(deps, timeoutMs),
  ]);
  const machines = await Promise.all(states.map(async (state): Promise<ScoutMeshMachine> => {
    const host = scoutSessionHostForNode(state.node);
    const identity = { host, nodeId: state.nodeId, nodeName: state.nodeName, local: state.local };
    if (state.status === "unavailable") {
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
      ...(projects ? { projects } : {}),
      startWork: startWorkCommand(host, projects?.items[0]?.root),
      ...(state.local || options.askCheck === false ? {} : { ask: await checkAskAccess(state.node, { nodes, peers, peerFetch: deps.peerFetch, timeoutMs: Math.min(timeoutMs, ASK_CHECK_TIMEOUT_MS) }) }),
    };
  }));
  // This machine first, then answering machines, then by name.
  machines.sort((a, b) =>
    Number(b.local) - Number(a.local)
    || Number(b.reach === "answering") - Number(a.reach === "answering")
    || a.host.localeCompare(b.host));
  return { machines, howTo: MESH_HOW_TO };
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
  const lines = overview.machines.map((machine) => {
    const name = machine.local ? `${machine.host} (this machine)` : machine.host;
    if (machine.reach === "no_answer") return `${name}: ${machine.fixOn ? "can't read" : "no answer"} (${machine.error}) · next: ${renderMeshFix(machine)}`;
    const parts: string[] = [];
    const a = machine.activity;
    const activeWork = Math.max(a.working, a.runningWork);
    parts.push(activeWork > 0 ? `${activeWork} working` : "quiet");
    if (a.liveSessions > 0) parts.push(`${a.liveSessions} live session${a.liveSessions === 1 ? "" : "s"}`);
    if (machine.projects) {
      const names = machine.projects.items.slice(0, limit).map((project) => options.roots ? project.root : project.name);
      const more = machine.projects.total - names.length;
      if (names.length > 0) parts.push(`projects: ${names.join(", ")}${more > 0 ? ` +${more}` : ""}`);
    }
    if (machine.ask?.status === "blocked") parts.push(`can't ask (${machine.ask.cause}) · next: ${renderMeshFix(machine.ask)}`);
    return `${name}: ${parts.join(" · ")}`;
  });
  return [...lines, overview.howTo];
}
