import { hostname as osHostname } from "node:os";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/broker-api";
import type { LiveActivityTrackedItem } from "@openscout/runtime/mobile-push";

import { liveMobileRuns } from "../../../../db/mobile/fleet.ts";
import { liveActivityQuestions } from "../../../attention/runtime-permissions.ts";
import { resolveScoutBrokerUrl } from "../../../broker/service.ts";
import {
  computeLiveActivityView,
  projectNameFromWorkspaceRoot,
  tracksAsk,
  unaccountedSessions,
  type LiveActivitySession,
  type LiveActivitySummaryInput,
  type LiveActivityView,
} from "./live-activity.ts";
import type { MobileInboxItem } from "./router.ts";

type Tracked = readonly LiveActivityTrackedItem[] | null;

export type LiveActivityWork = {
  /** The host's read, narrowed to what one phone tracks. */
  inputFor: (tracked: Tracked) => LiveActivitySummaryInput;
  viewFor: (tracked: Tracked) => LiveActivityView;
};

const SESSION_READ_TIMEOUT_MS = 4_000;
/** A session read opens its transcript, so bursts of events share one answer. */
const SESSION_READ_TTL_MS = 15_000;
const MAX_SESSION_READS = 8;

type SessionBrief = {
  title?: string | null;
  cwd?: string | null;
  goal?: string | null;
  activity?: { state?: string; lastActivityAt?: number | null };
  workspace?: { repoName?: string | null };
  blockers?: string[];
};

const sessionReads = new Map<string, { at: number; session: LiveActivitySession }>();

export function resetLiveActivitySessionReadsForTests(): void {
  sessionReads.clear();
}

function unreadSession(target: { sessionId: string; harness: string | null }): LiveActivitySession {
  return { ...target, title: null, project: null, state: "unknown", waitingFor: null, lastActivityAt: null };
}

/**
 * Whether one harness session is mid-turn, from the runtime's own read of it.
 * This covers a session the operator started in a terminal, which has no run.
 */
export async function readLiveActivitySession(
  target: { sessionId: string; harness: string | null },
  baseUrl = resolveScoutBrokerUrl(),
  now = Date.now(),
): Promise<LiveActivitySession> {
  const key = `${target.harness ?? ""}:${target.sessionId}`;
  const held = sessionReads.get(key);
  if (held && now - held.at < SESSION_READ_TTL_MS) return held.session;
  const session = unreadSession(target);
  try {
    const query = new URLSearchParams({ ref: target.sessionId });
    if (target.harness) query.set("harness", target.harness);
    const brief = await requestScoutBrokerJson<SessionBrief>(baseUrl, `/v1/observed-sessions/brief?${query}`, {
      signal: AbortSignal.timeout(SESSION_READ_TIMEOUT_MS),
    });
    const state = brief.activity?.state;
    session.state = state === "working" ? "working" : state === "waiting_for_approval" ? "waiting" : "idle";
    session.title = brief.title?.trim() || brief.goal?.trim() || null;
    session.project = brief.workspace?.repoName?.trim() || projectNameFromWorkspaceRoot(brief.cwd);
    session.waitingFor = brief.blockers?.[0]?.trim() || null;
    session.lastActivityAt = brief.activity?.lastActivityAt ?? null;
  } catch (error) {
    // The runtime answered that it has no such session, or more than one.
    if (!(error instanceof ScoutBrokerHttpError) || error.status >= 500) return session;
    session.state = "idle";
  }
  for (const [id, entry] of sessionReads) if (now - entry.at >= SESSION_READ_TTL_MS) sessionReads.delete(id);
  sessionReads.set(key, { at: now, session });
  return session;
}

function liveActivityHostName(): string {
  return process.env.OPENSCOUT_NODE_NAME?.trim() || osHostname().replace(/\.local$/i, "");
}

/**
 * One read of this host for every phone in `audiences`: its working runs, its
 * open asks, and the tracked harness sessions neither accounts for. Declared
 * needs, permission requests, and session approvals and questions count as
 * asks. Herdr terminal prompts do not, as the phone leaves them out too.
 */
export async function readLiveActivityWork(
  sessionInbox: readonly MobileInboxItem[],
  audiences: readonly Tracked[],
  baseUrl = resolveScoutBrokerUrl(),
): Promise<LiveActivityWork> {
  const questions = await liveActivityQuestions(baseUrl, audiences.map((tracked) =>
    (item) => !tracked || tracked.some((entry) => tracksAsk(entry, item))));
  const inbox = [...questions, ...sessionInbox];
  const { runs, projects } = liveMobileRuns();
  const targets = unaccountedSessions(audiences.flatMap((tracked) => tracked ?? []), runs, inbox);
  const sessions = await Promise.all(targets.map((target, index) =>
    index < MAX_SESSION_READS ? readLiveActivitySession(target, baseUrl) : unreadSession(target)));
  const readAt = Date.now();
  const inputFor = (tracked: Tracked): LiveActivitySummaryInput => ({
    runs,
    inbox,
    sessions,
    tracked,
    hostName: liveActivityHostName(),
    projectForAgent: (agentId) => projectNameFromWorkspaceRoot(projects.get(agentId)),
    readAt,
  });
  return { inputFor, viewFor: (tracked) => computeLiveActivityView(inputFor(tracked)) };
}
