export type RadarSession = {
  id?: string;
  ref?: string;
  sessionId?: string;
  nativeSessionId?: string;
  linkedAgentId?: string;
  agentId?: string;
  agentNickname?: string | null;
  handle?: string;
  harness?: string;
  host?: string;
  nodeId?: string;
  machine?: string;
  state?: string;
  activity?: string;
  status?: string;
  repo?: string;
  repoName?: string | null;
  cwd?: string | null;
  project?: string;
  branch?: string | null;
  title?: string | null;
  headline?: string | null;
  summary?: string | null;
  goal?: string | null;
  latestIntent?: string | null;
  hasBlocker?: boolean;
  blockers?: string[];
  changedFiles?: string[];
  touchedFiles?: string[];
  files?: string[];
  updatedAt?: number;
  lastActivityAt?: number;
  ageSeconds?: number;
};

export type MeshMachine = {
  id?: string;
  nodeId?: string;
  host?: string;
  name?: string;
  hostName?: string;
  reachable?: boolean;
  online?: boolean;
  local?: boolean;
  isLocal?: boolean;
  status?: string;
  availability?: string | null;
  reason?: string;
  activeCount?: number;
  returned?: number;
  totalMatched?: number;
  projects?: Array<string | { name?: string; path?: string }>;
};

export function pathBasename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * Normalizes a single session row across:
 * - `scout.session-radar/v1` (nested `identity`, `activity`, `links`, `repoName`, `cwd`, `title`)
 * - `scout.session-fleet-radar/v1` (`waitingOnOperator`, `workingNow`, `recentlyFinished` entries)
 * - legacy flat session objects
 */
export function normalizeRadarSession(raw: Record<string, any>): RadarSession {
  if (!raw || typeof raw !== "object") return {};
  const identity = raw.identity && typeof raw.identity === "object" ? raw.identity : {};
  const activityObj = raw.activity && typeof raw.activity === "object" ? raw.activity : {};
  const workspace = raw.workspace && typeof raw.workspace === "object" ? raw.workspace : {};
  const links = Array.isArray(raw.links) ? raw.links : [];
  const agentLink = links.find((l: any) => l && typeof l === "object" && l.kind === "agent" && typeof l.id === "string");

  const nodeId = typeof raw.nodeId === "string" ? raw.nodeId : typeof identity.nodeId === "string" ? identity.nodeId : undefined;
  const harness = typeof raw.harness === "string" ? raw.harness : typeof identity.harness === "string" ? identity.harness : undefined;
  const nativeSessionId =
    typeof raw.nativeSessionId === "string"
      ? raw.nativeSessionId
      : typeof identity.nativeSessionId === "string"
        ? identity.nativeSessionId
        : undefined;
  const linkedAgentId =
    typeof raw.linkedAgentId === "string"
      ? raw.linkedAgentId
      : typeof agentLink?.id === "string"
        ? agentLink.id
        : undefined;

  const canonicalRef =
    typeof raw.ref === "string" && raw.ref
      ? raw.ref
      : nodeId && harness && nativeSessionId
        ? `${nodeId}/${harness}/${nativeSessionId}`
        : typeof raw.id === "string" && raw.id
          ? raw.id
          : typeof raw.sessionId === "string" && raw.sessionId
            ? raw.sessionId
            : linkedAgentId || nativeSessionId;

  const state =
    typeof raw.state === "string"
      ? raw.state
      : typeof activityObj.state === "string"
        ? activityObj.state
        : typeof raw.activity === "string"
          ? raw.activity
          : typeof raw.status === "string"
            ? raw.status
            : "idle";

  const repo =
    (typeof raw.repo === "string" && raw.repo)
    || (typeof raw.repoName === "string" && raw.repoName)
    || (typeof workspace.repoName === "string" && workspace.repoName)
    || (typeof raw.project === "string" && raw.project)
    || (typeof raw.cwd === "string" && raw.cwd)
    || (typeof workspace.repoRoot === "string" && workspace.repoRoot)
    || undefined;

  const lastActivityAt =
    typeof raw.updatedAt === "number"
      ? raw.updatedAt
      : typeof raw.lastActivityAt === "number"
        ? raw.lastActivityAt
        : typeof activityObj.lastActivityAt === "number"
          ? activityObj.lastActivityAt
          : undefined;

  const ageSeconds = typeof activityObj.ageSeconds === "number" ? activityObj.ageSeconds : undefined;
  const blockers = Array.isArray(raw.blockers) ? raw.blockers.filter((b: unknown): b is string => typeof b === "string") : [];
  const approval = typeof raw.approval === "string" && raw.approval.trim() ? raw.approval.trim() : null;
  if (approval && !blockers.includes(approval)) {
    blockers.unshift(approval);
  }

  return {
    ...raw,
    ref: canonicalRef,
    nativeSessionId,
    linkedAgentId,
    harness,
    nodeId,
    host: (typeof raw.host === "string" && raw.host) || (typeof raw.machine === "string" && raw.machine) || nodeId,
    state,
    activity: state,
    repo,
    repoName: typeof raw.repoName === "string" ? raw.repoName : typeof workspace.repoName === "string" ? workspace.repoName : undefined,
    branch: typeof raw.branch === "string" ? raw.branch : typeof workspace.branch === "string" ? workspace.branch : undefined,
    title: typeof raw.title === "string" ? raw.title : undefined,
    headline: typeof raw.headline === "string" ? raw.headline : undefined,
    summary: typeof raw.summary === "string" ? raw.summary : undefined,
    goal: typeof raw.goal === "string" ? raw.goal : undefined,
    latestIntent: typeof raw.latestIntent === "string" ? raw.latestIntent : undefined,
    hasBlocker: Boolean(raw.hasBlocker) || blockers.length > 0,
    blockers,
    touchedFiles: Array.isArray(raw.touchedFiles) ? raw.touchedFiles : Array.isArray(raw.files) ? raw.files : raw.changedFiles,
    updatedAt: lastActivityAt,
    lastActivityAt,
    ageSeconds,
  };
}

export function sessionRef(s: RadarSession): string {
  return s.ref || s.id || s.sessionId || s.linkedAgentId || s.nativeSessionId || "session";
}

export function sessionState(s: RadarSession): string {
  return String(s.state || (typeof s.activity === "string" ? s.activity : "") || s.status || "idle").toLowerCase();
}

export function sessionLabel(s: RadarSession): string {
  if (s.agentNickname) return s.agentNickname;
  if (s.linkedAgentId) return s.linkedAgentId;
  if (s.handle) return s.handle;
  if (s.agentId) return s.agentId;
  const repoShort = s.repoName || (s.repo ? pathBasename(s.repo) : "");
  if (s.harness && repoShort) return `${s.harness} · ${repoShort}`;
  if (s.harness) return s.harness;
  if (repoShort) return repoShort;
  return sessionRef(s).slice(0, 14);
}

export function sessionHeadline(s: RadarSession): string {
  const repoShort = s.repoName || (s.repo ? pathBasename(s.repo) : "");
  return (
    s.headline
    || s.goal
    || s.title
    || s.latestIntent
    || s.summary
    || (repoShort ? `${repoShort}${s.branch ? ` (${s.branch})` : ""}` : "—")
  );
}

export function extractRadarSessions(data: Record<string, any>): {
  waiting: RadarSession[];
  working: RadarSession[];
  recent: RadarSession[];
} {
  const waiting: RadarSession[] = [];
  const working: RadarSession[] = [];
  const recent: RadarSession[] = [];

  if (Array.isArray(data.waitingOnOperator) || Array.isArray(data.workingNow) || Array.isArray(data.recentlyFinished)) {
    if (Array.isArray(data.waitingOnOperator)) {
      waiting.push(...data.waitingOnOperator.map((item: any) => normalizeRadarSession(item)));
    }
    if (Array.isArray(data.workingNow)) {
      working.push(...data.workingNow.map((item: any) => normalizeRadarSession(item)));
    }
    if (Array.isArray(data.recentlyFinished)) {
      for (const entry of data.recentlyFinished) {
        if (entry && typeof entry === "object" && ("session" in entry || "subagents" in entry)) {
          if (entry.session && typeof entry.session === "object") {
            recent.push(normalizeRadarSession(entry.session));
          }
          if (Array.isArray(entry.subagents)) {
            for (const sub of entry.subagents) {
              if (sub && typeof sub === "object") recent.push(normalizeRadarSession(sub));
            }
          }
        } else if (entry && typeof entry === "object") {
          recent.push(normalizeRadarSession(entry));
        }
      }
    }
    return { waiting, working, recent };
  }

  const rawList: any[] = Array.isArray(data.sessions)
    ? data.sessions
    : Array.isArray(data.items)
      ? data.items
      : [];

  for (const raw of rawList) {
    const s = normalizeRadarSession(raw);
    const st = sessionState(s);
    const hasBlocker = Boolean(s.hasBlocker) || (Array.isArray(s.blockers) && s.blockers.length > 0);
    if (hasBlocker || st.includes("wait") || st.includes("block") || st.includes("approval")) {
      waiting.push(s);
    } else if (st.includes("work") || st.includes("run") || st.includes("active")) {
      working.push(s);
    } else {
      recent.push(s);
    }
  }
  return { waiting, working, recent };
}

export function formatRadarAge(ts?: number, ageSeconds?: number): string {
  let sec: number | null = null;
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  } else if (typeof ageSeconds === "number" && Number.isFinite(ageSeconds) && ageSeconds >= 0) {
    sec = Math.round(ageSeconds);
  }
  if (sec === null) return "—";
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400 * 3) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

type BriefAction = { kind: string; tool: string; text: string; status: string; count: number; detailed: boolean };

/** Keep the broker's chronological order. Group only adjacent repetitions with the same outcome. */
export function briefActionRows(actions: unknown[]): BriefAction[] {
  const rows: BriefAction[] = [];
  const clean = (value: unknown) => typeof value === "string" ? value.trim() : "";
  for (const action of actions) {
    const a = (action && typeof action === "object" ? action : {}) as Record<string, unknown>;
    const kind = clean(a.kind) || "action";
    const tool = clean(a.tool);
    const summary = clean(action) || clean(a.summary);
    const detail = (summary !== tool && summary) || clean(a.target);
    const text = detail || tool || clean(a.kind);
    if (!text) continue;
    const status = clean(a.status);
    const last = rows.at(-1);
    if (last && last.kind === kind && last.tool === tool && last.text === text && last.status === status) {
      last.count++;
    } else {
      rows.push({ kind, tool, text, status, count: 1, detailed: Boolean(detail) });
    }
  }
  return rows;
}
