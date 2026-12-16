import {
  AGENT_THREAD_METADATA_KEY,
  readAgentThreadPin,
  resolveAgentThreading,
  type AgentEndpoint,
  type AgentThreadPin,
  type AgentThreading,
  type ConversationDefinition,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type ScoutDeliverRequest,
} from "@openscout/protocol";

import { verifiedTmuxSessionObservation } from "./relay-endpoint-session-observation.js";

/**
 * Agent threads: with `threading: fork`, each top-level message the operator
 * sends an agent opens a thread conversation under the DM, and runs in a fork
 * of the agent's current Claude session, one fork per thread. A message posted
 * to that thread continues its fork.
 *
 * This module only decides and rewrites the delivery; routing forks the
 * session (see the `forkKey` session target) and delivery writes the records.
 */

export type AgentThreadDeliveryDeps = {
  operatorActorId: string;
  nodeId: string;
  conversations: () => Record<string, ConversationDefinition>;
  endpoints: () => Record<string, AgentEndpoint>;
  agentMetadata: (agentId: string) => Record<string, unknown> | undefined;
  readAgentThreading: (agentId: string) => Promise<AgentThreading | undefined>;
  ensureDirectConversation: (requesterId: string, agentId: string) => Promise<ConversationDefinition>;
  upsertConversation: (conversation: ConversationDefinition) => Promise<void>;
  /** Same seed, same id: a retried request reopens the same thread. */
  mintConversationId: (seed?: string) => string;
  now: () => number;
};

export type AgentThreadDeliveryPlan =
  | { kind: "unchanged" }
  /** `fork` applies but no thread could open; the delivery goes to the agent as before. */
  | { kind: "not_forked"; reason: string; payload: ScoutDeliverRequest }
  | { kind: "opened"; thread: ConversationDefinition; pin: AgentThreadPin; payload: ScoutDeliverRequest }
  | { kind: "continued"; thread: ConversationDefinition; pin: AgentThreadPin; payload: ScoutDeliverRequest };

const THREAD_TITLE_MAX = 80;

/** The agent the payload addresses by id, if it addresses exactly one agent and nothing narrower. */
function addressedAgentId(payload: ScoutDeliverRequest): string | undefined {
  if (payload.target && payload.target.kind !== "agent_id") return undefined;
  const fromTarget = payload.target?.kind === "agent_id" ? payload.target.agentId?.trim() : undefined;
  const fromField = payload.targetAgentId?.trim();
  if (fromTarget && fromField && fromTarget !== fromField) return undefined;
  return fromTarget || fromField || undefined;
}

/** Anything that already says which session, execution or lifecycle to use is left alone. */
function hasExplicitRouting(payload: ScoutDeliverRequest): boolean {
  const execution = payload.execution;
  return Boolean(
    payload.sessionDelivery
    || payload.task
    || payload.completion
    || payload.relation
    || payload.targetSessionId?.trim()
    || payload.targetLabel?.trim()
    || payload.projectAgent
    || execution?.session
    || execution?.targetSessionId?.trim()
    || execution?.forkFromSessionId
    || execution?.forkFromStateId
    || execution?.placement
    || execution?.sandbox,
  );
}

/** The native Claude session id of the agent's current session on this node. */
export function agentParentSessionId(endpoints: Iterable<AgentEndpoint>, agentId: string, nodeId: string): string | undefined {
  const candidates: Array<{ sessionId: string; at: number }> = [];
  for (const endpoint of endpoints) {
    if (endpoint.agentId !== agentId || endpoint.nodeId !== nodeId || endpoint.harness !== "claude") continue;
    if (endpoint.state === "offline" || endpoint.state === "failed") continue;
    const metadata = endpoint.metadata ?? {};
    const alias = [metadata.nativeSessionId, metadata.externalSessionId]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
    const observed = verifiedTmuxSessionObservation(endpoint);
    const sessionId = alias ?? observed?.sessionId;
    if (!sessionId) continue;
    const at = observed?.observedAt ?? (typeof metadata.lastActiveAt === "number" ? metadata.lastActiveAt : 0);
    candidates.push({ sessionId, at });
  }
  candidates.sort((left, right) => right.at - left.at);
  return candidates[0]?.sessionId;
}

export function threadTitleFromBody(body: string): string {
  const line = body.split(/\r?\n/u).map((part) => part.trim()).find(Boolean) ?? "Thread";
  return line.length <= THREAD_TITLE_MAX ? line : `${line.slice(0, THREAD_TITLE_MAX - 1).trimEnd()}…`;
}

function forkTarget(pin: AgentThreadPin): ScoutDeliverRequest["target"] {
  return { kind: "session_id", sessionId: pin.parentSessionId, harness: pin.harness, forkKey: pin.forkKey };
}

function threadMetadata(pin: AgentThreadPin) {
  return { agentThreadId: pin.forkKey, agentThreadAgentId: pin.agentId, threadParentConversationId: pin.parentConversationId };
}

function rewrite(payload: ScoutDeliverRequest, pin: AgentThreadPin): ScoutDeliverRequest {
  return {
    ...payload,
    target: forkTarget(pin),
    targetAgentId: undefined,
    channel: pin.forkKey,
    messageMetadata: { ...payload.messageMetadata, ...threadMetadata(pin) },
    invocationMetadata: { ...payload.invocationMetadata, ...threadMetadata(pin) },
  };
}

export async function planAgentThreadDelivery(
  payload: ScoutDeliverRequest,
  requesterId: string,
  deps: AgentThreadDeliveryDeps,
): Promise<AgentThreadDeliveryPlan> {
  if (requesterId !== deps.operatorActorId) return { kind: "unchanged" };
  const agentId = addressedAgentId(payload);
  if (!agentId || hasExplicitRouting(payload)) return { kind: "unchanged" };

  const channel = payload.channel?.trim();
  if (channel) {
    // A message in an existing thread continues that thread's fork.
    const thread = deps.conversations()[channel];
    const pin = thread?.kind === "thread" ? readAgentThreadPin(thread.metadata) : undefined;
    if (!thread || !pin || pin.agentId !== agentId) return { kind: "unchanged" };
    return { kind: "continued", thread, pin, payload: rewrite(payload, pin) };
  }
  // A reply to a message stays where that message is.
  if (payload.replyToMessageId?.trim()) return { kind: "unchanged" };

  const dm = await deps.ensureDirectConversation(requesterId, agentId);
  const agentThreading = await deps.readAgentThreading(agentId);
  const threading = resolveAgentThreading({
    conversation: dm,
    agent: { metadata: { ...deps.agentMetadata(agentId), ...(agentThreading ? { threading: agentThreading } : {}) } },
  });
  if (threading.value !== "fork") return { kind: "unchanged" };

  const parentSessionId = agentParentSessionId(Object.values(deps.endpoints()), agentId, deps.nodeId);
  if (!parentSessionId) {
    const reason = `threading is fork (${threading.source}), but ${agentId} has no Claude session on this node to fork; sent to the agent instead`;
    return {
      kind: "not_forked",
      reason,
      payload: { ...payload, messageMetadata: { ...payload.messageMetadata, agentThreadSkipped: reason } },
    };
  }

  const openedAt = deps.now();
  const threadId = deps.mintConversationId(payload.requestId?.trim() ? `agent-thread:${requesterId}:${payload.requestId.trim()}` : undefined);
  const pin: AgentThreadPin = {
    agentId,
    parentSessionId,
    harness: "claude",
    forkKey: threadId,
    parentConversationId: dm.id,
    openedAt,
  };
  const thread: ConversationDefinition = {
    id: threadId,
    kind: "thread",
    title: threadTitleFromBody(payload.body),
    visibility: dm.visibility,
    shareMode: dm.shareMode,
    authorityNodeId: dm.authorityNodeId,
    participantIds: [...dm.participantIds],
    parentConversationId: dm.id,
    createdAt: openedAt,
    metadata: { surface: "broker", [AGENT_THREAD_METADATA_KEY]: pin },
  };
  await deps.upsertConversation(thread);
  return { kind: "opened", thread, pin, payload: rewrite(payload, pin) };
}

/** Flight states that get a receipt in the parent DM, and the words for each. */
const RECEIPT_STATES: Partial<Record<FlightRecord["state"], string>> = {
  completed: "finished",
  failed: "failed",
  cancelled: "was cancelled",
  waiting: "is waiting on you",
};

const RECEIPT_SUMMARY_MAX = 200;

function oneLine(value: string | undefined): string | undefined {
  const line = value?.split(/\r?\n/u).map((part) => part.trim()).find(Boolean);
  if (!line) return undefined;
  return line.length <= RECEIPT_SUMMARY_MAX ? line : `${line.slice(0, RECEIPT_SUMMARY_MAX - 1).trimEnd()}…`;
}

/**
 * The quiet line a thread posts to its DM when its flight finishes, fails, is
 * cancelled, or starts waiting on the operator. It wakes no one: the DM shows
 * the receipt, and the work stays in the thread. One receipt per transition.
 */
export function agentThreadReceipt(input: {
  previous: FlightRecord | undefined;
  flight: FlightRecord;
  invocation: InvocationRequest | undefined;
  thread: ConversationDefinition | undefined;
  nodeId: string;
  now: number;
}): MessageRecord | null {
  const { previous, flight, thread } = input;
  const verb = RECEIPT_STATES[flight.state];
  if (!verb || previous?.state === flight.state) return null;
  const pin = thread?.kind === "thread" ? readAgentThreadPin(thread.metadata) : undefined;
  if (!thread || !pin || input.invocation?.conversationId !== thread.id) return null;
  const detail = oneLine(flight.state === "failed" ? flight.error ?? flight.summary : flight.summary ?? flight.output);
  return {
    id: `msg-agent-thread-${flight.id}-${flight.state}`,
    conversationId: pin.parentConversationId,
    actorId: pin.agentId,
    originNodeId: input.nodeId,
    class: "status",
    body: `Thread “${thread.title}” ${verb}${detail ? `: ${detail}` : "."}`,
    threadConversationId: thread.id,
    audience: { notify: [], delivery: "none" },
    visibility: "private",
    policy: "durable",
    createdAt: input.now,
    metadata: {
      [AGENT_THREAD_METADATA_KEY]: { threadId: thread.id, flightId: flight.id, state: flight.state },
    },
  };
}
