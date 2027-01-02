/**
 * Turns each participant reference into one exact target, without starting or
 * sending anything. Harness differences stay in this folder.
 * Callers read `available`, `reason`, `turn`, `continuity` and `separateSession`;
 * `attribution` is for display only.
 */
import type { AgentEndpoint, SessionInputTurnState } from "@openscout/protocol";
import { resolveBillingMode } from "@openscout/agent-sessions/protocol/cost";

import type { PlayContinuity, PlayExpectation, PlayParticipant } from "./document.ts";
import type { PlayRuntime } from "./runtime.ts";

export interface PlayParticipantPreview {
  readonly label: string;
  /** The reference in the play: `agent:<id>` or `profile:<name>`. */
  readonly reference: string;
  /** Whether Scout can send to this participant now. */
  readonly available: boolean;
  /** Why not. When available, a limit to know about. */
  readonly reason?: string;
  /** What a continued session is doing now. Null for a session that does not exist yet. */
  readonly turn: SessionInputTurnState | null;
  readonly continuity: { readonly requested: PlayContinuity; readonly effective: PlayContinuity | null };
  /** A distinct session. File access and prior knowledge may overlap. */
  readonly separateSession: boolean;
  /** Display only. Never branch on these. */
  readonly attribution: {
    readonly harness: string | null;
    readonly model: string | null;
    readonly via: string | null;
    readonly host: string | null;
    readonly session: string | null;
    readonly billing: "subscription" | "api" | "unknown";
  };
}

/** The exact address a run sends to. Never a name that could resolve again. */
export type PlayTarget =
  | { readonly kind: "session"; readonly to: string; readonly sessionId: string }
  | { readonly kind: "profile"; readonly profile: string; readonly model: string | null };

export interface ResolvedPlayParticipant {
  readonly preview: PlayParticipantPreview;
  readonly target: PlayTarget | null;
}

/** States an exact session cannot be continued from. */
const CLOSED_STATES: ReadonlySet<string> = new Set(["superseded", "unreachable"]);

function turnOf(state: string): SessionInputTurnState {
  if (state === "idle") return "idle";
  if (state === "waiting") return "blocked";
  if (["active", "working", "waking", "attaching"].includes(state)) return "busy";
  return ["offline", "stopped", "failed"].includes(state) ? "stopped" : "unknown";
}

const TURN_LIMITS: Partial<Record<SessionInputTurnState, string>> = {
  busy: "Busy now. Scout delivers the brief when the session can take it.",
  blocked: "Waiting for an answer or approval. Scout delivers the brief when the session can take it.",
  stopped: "Not running now. Scout resumes this session, or refuses; it never starts another.",
  unknown: "Scout does not know if this session is running. It continues this session, or refuses; it never starts another.",
};

function metadataText(endpoint: AgentEndpoint, key: string): string | null {
  const value = endpoint.metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function nativeSessionOf(endpoint: AgentEndpoint): string | null {
  return metadataText(endpoint, "nativeSessionId") ?? metadataText(endpoint, "externalSessionId");
}

function modelOf(endpoint: AgentEndpoint): string | null {
  const observed = endpoint.metadata?.observedRuntime as { model?: unknown } | undefined;
  return typeof observed?.model === "string" && observed.model.trim() ? observed.model.trim() : metadataText(endpoint, "model");
}

function billingOf(endpoint: AgentEndpoint): "subscription" | "api" | "unknown" {
  const usage = endpoint.metadata?.usage as { apiKeySource?: unknown; planType?: unknown } | undefined;
  const authMethod = typeof usage?.apiKeySource === "string" ? usage.apiKeySource : null;
  const planType = typeof usage?.planType === "string" ? usage.planType : null;
  // Without an observation, say so. Do not show a harness default as a fact.
  if (!authMethod && !planType) return "unknown";
  const mode = resolveBillingMode({ adapterType: endpoint.harness, authMethod, ...(planType ? { usage: { planType } } : {}) });
  return mode === "subscription" || mode === "api" ? mode : "unknown";
}

/** The play's expectation is an assertion to check, never evidence by itself. */
function mismatch(expect: PlayExpectation, seen: { harness: string | null; model: string | null; session?: string | null }): string | null {
  const differs = (name: string, expected: string | undefined, actual: string | null | undefined): string | null => {
    if (expected === undefined || expected === actual) return null;
    return actual ? `The play expects ${name} ${expected}, but this is ${actual}.` : `The play expects ${name} ${expected}, but Scout cannot confirm it.`;
  };
  return differs("harness", expect.harness, seen.harness)
    ?? differs("model", expect.model, seen.model)
    ?? (seen.session === undefined ? null : differs("session", expect.nativeSession, seen.session));
}

async function resolveContinued(
  participant: Extract<PlayParticipant, { continuity: "continue" }>,
  runtime: PlayRuntime,
  node: { id: string; name: string } | null,
): Promise<ResolvedPlayParticipant> {
  const base = { label: participant.label, reference: `agent:${participant.agent}` };
  const endpoints = await runtime.endpoints(participant.agent);
  const unavailable = (reason: string, endpoint?: AgentEndpoint): ResolvedPlayParticipant => ({
    target: null,
    preview: {
      ...base,
      available: false,
      reason,
      turn: endpoint ? turnOf(endpoint.state) : null,
      continuity: { requested: "continue", effective: null },
      separateSession: false,
      attribution: endpoint ? attribution(endpoint) : { harness: null, model: null, via: null, host: null, session: null, billing: "unknown" },
    },
  });
  const attribution = (endpoint: AgentEndpoint): PlayParticipantPreview["attribution"] => ({
    harness: endpoint.harness,
    model: modelOf(endpoint),
    via: endpoint.transport,
    host: endpoint.nodeId === node?.id ? node.name : endpoint.nodeId,
    session: nativeSessionOf(endpoint),
    billing: billingOf(endpoint),
  });

  if (endpoints.length === 0) {
    return unavailable(`Scout has no agent "${participant.agent}". It will not start a new session in its place.`);
  }
  const wanted = participant.expect.nativeSession;
  const matching = wanted ? endpoints.filter((endpoint) => nativeSessionOf(endpoint) === wanted) : endpoints;
  const candidates = matching.length > 0 ? matching : endpoints;
  const sessions = new Set(candidates.map(nativeSessionOf));
  if (sessions.size > 1) {
    return unavailable(`"${participant.agent}" has ${sessions.size} sessions. Name one with expect.nativeSession.`);
  }
  // Several routes to one session: prefer one that is not closed.
  const endpoint = candidates.find((candidate) => !CLOSED_STATES.has(candidate.state)) ?? candidates[0]!;
  const sessionId = nativeSessionOf(endpoint);
  if (!sessionId) return unavailable("Scout does not know this agent's own session id, so it cannot continue that exact session.", endpoint);
  const problem = mismatch(participant.expect, { harness: endpoint.harness, model: modelOf(endpoint), session: sessionId });
  if (problem) return unavailable(problem, endpoint);
  if (!node || endpoint.nodeId !== node.id) {
    return unavailable(`This session is on ${endpoint.nodeId}. Plays continue sessions on this host only.`, endpoint);
  }
  if (CLOSED_STATES.has(endpoint.state)) return unavailable(`This session is ${endpoint.state}.`, endpoint);

  const turn = turnOf(endpoint.state);
  const reason = TURN_LIMITS[turn];
  return {
    target: { kind: "session", to: `session:${endpoint.harness}:${sessionId}`, sessionId },
    preview: {
      ...base,
      available: true,
      ...(reason ? { reason } : {}),
      turn,
      continuity: { requested: "continue", effective: "continue" },
      separateSession: true,
      attribution: attribution(endpoint),
    },
  };
}

async function resolveFresh(
  participant: Extract<PlayParticipant, { continuity: "fresh" }>,
  runtime: PlayRuntime,
  node: { id: string; name: string } | null,
): Promise<ResolvedPlayParticipant> {
  const launch = await runtime.launch(participant.profile);
  const problem = !launch ? `Scout has no launch profile "${participant.profile}". It will not use another in its place.`
    : !node ? "Scout could not read this host's runtime."
    : mismatch(participant.expect, launch) ?? (launch.readiness?.installed === false ? launch.readiness.detail : null);
  const limit = launch && !launch.model ? "The profile names no model, so the account default applies."
    : launch?.readiness?.ready === false ? launch.readiness.detail : null;
  const reason = problem ?? limit;
  return {
    target: problem ? null : { kind: "profile", profile: participant.profile, model: launch!.model },
    preview: {
      label: participant.label,
      reference: `profile:${participant.profile}`,
      available: !problem,
      ...(reason ? { reason } : {}),
      turn: null,
      continuity: { requested: "fresh", effective: problem ? null : "fresh" },
      separateSession: !problem,
      attribution: {
        harness: launch?.harness ?? null,
        model: launch?.model ?? null,
        via: launch ? "new session" : null,
        host: launch ? node?.name ?? null : null,
        session: null,
        billing: "unknown",
      },
    },
  };
}

function refuse(resolved: ResolvedPlayParticipant, reason: string): ResolvedPlayParticipant {
  return {
    target: null,
    preview: {
      ...resolved.preview,
      available: false,
      reason,
      continuity: { ...resolved.preview.continuity, effective: null },
      separateSession: false,
    },
  };
}

export async function resolvePlayParticipants(
  participants: readonly PlayParticipant[],
  runtime: PlayRuntime,
  options: { callerSessionId?: string } = {},
): Promise<ResolvedPlayParticipant[]> {
  const node = await runtime.node();
  const resolved = await Promise.all(participants.map((participant) => participant.continuity === "continue"
    ? resolveContinued(participant, runtime, node)
    : resolveFresh(participant, runtime, node)));
  return resolved.map((entry) => {
    if (entry.target?.kind !== "session") return entry;
    const { sessionId } = entry.target;
    if (sessionId === options.callerSessionId) {
      return refuse(entry, "This session is running the play, so it would see every answer. Run the play from somewhere else.");
    }
    const twin = resolved.find((other) => other !== entry && other.target?.kind === "session" && other.target.sessionId === sessionId);
    return twin ? refuse(entry, `${twin.preview.label} is the same session, so the two answers would not be independent.`) : entry;
  });
}
