export type WorkTopologyKind = "solo" | "relay" | "swarm" | "threads";

export type WorkTopologyMemberPhase =
  | "queued"
  | "waking"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkTopologyMember {
  flightId?: string | null;
  workId?: string | null;
  label: string;
  agentId?: string | null;
  harness?: string | null;
  role?: string | null;
  state: string;
  phase: WorkTopologyMemberPhase;
  terminal: boolean;
  round?: number | null;
  summary?: string | null;
  error?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  durationMs?: number | null;
  /**
   * Set when this member runs in an agent thread: the DM the thread belongs
   * to. Members that all share one value are separate errands of one agent,
   * not a swarm.
   */
  threadParentConversationId?: string | null;
}

export interface WorkTopology {
  kind: WorkTopologyKind;
  isSwarm: boolean;
  rootWorkId?: string | null;
  sweepRunId?: string | null;
  boardChannel?: string | null;
  roomId?: string | null;
  memberCount: number;
  activeCount: number;
  completedCount: number;
  failedCount: number;
  waitingCount: number;
  members: WorkTopologyMember[];
}

export interface DeriveWorkTopologyInput {
  rootWorkId?: string | null;
  sweepRunId?: string | null;
  boardChannel?: string | null;
  roomId?: string | null;
  /** True when the root work item spawns child work items or coordinates a multi-task plan. */
  hasChildWorkItems?: boolean;
  members: readonly WorkTopologyMember[];
}

const TERMINAL_PHASES = new Set<WorkTopologyMemberPhase>(["completed", "failed", "cancelled"]);
const ACTIVE_PHASES = new Set<WorkTopologyMemberPhase>(["queued", "waking", "running"]);

export function normalizeWorkTopologyPhase(state?: string | null): WorkTopologyMemberPhase {
  const s = (state ?? "queued").trim().toLowerCase();
  if (s === "completed" || s === "done" || s === "approved" || s === "accepted") return "completed";
  if (s === "failed" || s === "error" || s === "timed_out") return "failed";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (s === "waiting" || s === "blocked" || s === "review" || s === "pending_review" || s === "paused") return "waiting";
  if (s === "running" || s === "working" || s === "active" || s === "in_progress") return "running";
  if (s === "waking" || s === "starting" || s === "dispatching") return "waking";
  return "queued";
}

export function isTerminalWorkTopologyPhase(phase: WorkTopologyMemberPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

/**
 * Compute whether a work item represents a solo flight, a sequential relay,
 * or a multi-worker swarm. Shared across Scout CLI/MCP and web views so every
 * surface agrees on `isSwarm` and member counts.
 */
export function deriveWorkTopology(input: DeriveWorkTopologyInput): WorkTopology {
  const members = input.members.map((member) => {
    const phase = member.phase ?? normalizeWorkTopologyPhase(member.state);
    const terminal = typeof member.terminal === "boolean" ? member.terminal : isTerminalWorkTopologyPhase(phase);
    const durationMs =
      typeof member.durationMs === "number"
        ? member.durationMs
        : member.startedAt
          ? Math.max(0, (member.completedAt ?? Date.now()) - member.startedAt)
          : null;
    return {
      ...member,
      phase,
      terminal,
      durationMs,
    };
  });

  let activeCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let waitingCount = 0;
  const distinctAgents = new Set<string>();
  const distinctWorkIds = new Set<string>();

  for (const m of members) {
    if (ACTIVE_PHASES.has(m.phase)) activeCount += 1;
    else if (m.phase === "completed") completedCount += 1;
    else if (m.phase === "failed") failedCount += 1;
    else if (m.phase === "waiting") waitingCount += 1;
    if (m.agentId?.trim()) distinctAgents.add(m.agentId.trim());
    if (m.workId?.trim()) distinctWorkIds.add(m.workId.trim());
  }

  const hasParallelOverlap = (() => {
    if (members.length < 2) return false;
    let runningNow = 0;
    for (const m of members) {
      if (!m.terminal) runningNow += 1;
    }
    if (runningNow >= 2) return true;
    const intervals = members
      .filter((m) => typeof m.startedAt === "number" && m.startedAt > 0)
      .map((m) => ({
        start: m.startedAt!,
        end: m.completedAt ?? Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => a.start - b.start);
    for (let i = 1; i < intervals.length; i += 1) {
      if (intervals[i]!.start < intervals[i - 1]!.end) return true;
    }
    return false;
  })();

  // Threads of one agent run side by side but share no goal: a sweep, board
  // or child plan still makes them a swarm, overlap and fan-out do not.
  const threadParents = new Set(members.map((m) => m.threadParentConversationId?.trim() || ""));
  const isThreads = members.length >= 1
    && threadParents.size === 1
    && !threadParents.has("")
    && !input.sweepRunId
    && !input.boardChannel
    && !input.hasChildWorkItems;

  const isSwarm = !isThreads && Boolean(
    input.sweepRunId
    || (input.boardChannel && members.length >= 2)
    || (input.hasChildWorkItems && members.length >= 2)
    || distinctWorkIds.size >= 2
    || (members.length >= 2 && (distinctAgents.size >= 2 || hasParallelOverlap)),
  );

  const kind: WorkTopologyKind = isThreads
    ? "threads"
    : isSwarm
    ? "swarm"
    : members.length >= 2
      ? "relay"
      : "solo";

  return {
    kind,
    isSwarm,
    rootWorkId: input.rootWorkId ?? null,
    sweepRunId: input.sweepRunId ?? null,
    boardChannel: input.boardChannel ?? null,
    roomId: input.roomId ?? null,
    memberCount: members.length,
    activeCount,
    completedCount,
    failedCount,
    waitingCount,
    members,
  };
}
