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
  /**
   * Whether this requester may open agent threads: the operator and the
   * people they authorize. Agents never open threads.
   */
  mayOpenThreads: (requesterId: string) => boolean;
  nodeId: string;
  conversations: () => Record<string, ConversationDefinition>;
  endpoints: () => Record<string, AgentEndpoint>;
  /** The agent's record, or undefined when this runtime does not know it. */
  agent: (agentId: string) => { metadata?: Record<string, unknown> } | undefined;
  readAgentThreading: (agentId: string) => Promise<AgentThreading | undefined>;
  /** The operator's DM with the agent if it exists. Never writes. */
  findDirectConversation: (requesterId: string, agentId: string) => ConversationDefinition | undefined;
  /** Create or return the DM; called only once routing has succeeded. */
  ensureDirectConversation: (requesterId: string, agentId: string) => Promise<ConversationDefinition>;
  upsertConversation: (conversation: ConversationDefinition) => Promise<void>;
  /** Same seed, same id: a retried request reopens the same thread. */
  mintConversationId: (seed?: string) => string;
  now: () => number;
  /**
   * Run `work` alone for this thread: archiving a thread and accepting a
   * message in it share this lock, so neither sees the other half done.
   */
  withThreadLock?: <T>(threadId: string, work: () => Promise<T>) => Promise<T>;
  /** Clear the thread's archive mark on its latest stored record. */
  reopenThread?: (threadId: string) => Promise<void>;
};

/** One queue per thread id; work for different threads runs in parallel. */
export function createThreadLocks(): <T>(threadId: string, work: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return async <T>(threadId: string, work: () => Promise<T>): Promise<T> => {
    const previous = tails.get(threadId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    const tail = run.catch(() => undefined);
    tails.set(threadId, tail);
    try {
      return await run;
    } finally {
      if (tails.get(threadId) === tail) tails.delete(threadId);
    }
  };
}

/** A thread to open once routing succeeds; nothing is written until `commitAgentThread`. */
export type PendingAgentThread = {
  threadId: string;
  agentId: string;
  parentSessionId: string;
  title: string;
};

export type AgentThreadDeliveryPlan =
  | { kind: "unchanged" }
  /** `fork` applies but no thread could open; the delivery goes to the agent as before. */
  | { kind: "not_forked"; reason: string; payload: ScoutDeliverRequest }
  | { kind: "opening"; pending: PendingAgentThread; payload: ScoutDeliverRequest }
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

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Execution fields that say how to run work, not where: a fork honors them,
 * so they leave the message plain. The Slack bridge sends placement on every
 * message, for example.
 */
const RUN_STYLE_EXECUTION_KEYS = new Set(["placement", "executionMode", "workload", "turnBudgetMs"]);

/**
 * Anything that already says which session, harness, execution or lifecycle
 * to use is left alone; agent threads apply only to a plain message.
 */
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
    || metadataString(payload.invocationMetadata, "targetSessionId")
    || metadataString(payload.messageMetadata, "targetSessionId")
    || (execution && Object.entries(execution).some(([key, value]) =>
      !RUN_STYLE_EXECUTION_KEYS.has(key) && value !== undefined && value !== null && value !== "")),
  );
}

const PROVIDER_ALIAS_KEYS = ["nativeSessionId", "externalSessionId", "threadId"] as const;

/**
 * The native Claude session id of the agent's current session on this node.
 * Harness-verified tmux evidence wins; otherwise one consistent provider
 * alias. Pending or adopted bindings, and endpoints whose aliases disagree,
 * are not trusted. Ties break on recency, then endpoint id.
 */
export function agentParentSessionId(endpoints: Iterable<AgentEndpoint>, agentId: string, nodeId: string): string | undefined {
  const candidates: Array<{ sessionId: string; verified: boolean; at: number; endpointId: string }> = [];
  for (const endpoint of endpoints) {
    if (endpoint.agentId !== agentId || endpoint.nodeId !== nodeId || endpoint.harness !== "claude") continue;
    if (endpoint.state === "offline" || endpoint.state === "failed") continue;
    const metadata = endpoint.metadata ?? {};
    if (metadata.pendingExternalSession === true || typeof metadata.externalSessionAdoptedAt === "number") continue;
    const observed = verifiedTmuxSessionObservation(endpoint);
    const aliases = new Set(PROVIDER_ALIAS_KEYS.map((key) => metadataString(metadata, key)).filter((value): value is string => Boolean(value)));
    if (aliases.size > 1) continue;
    const alias = [...aliases][0];
    if (observed && alias && alias !== observed.sessionId) continue;
    const sessionId = observed?.sessionId ?? alias;
    if (!sessionId) continue;
    const lastActiveAt = typeof metadata.lastActiveAt === "number" ? metadata.lastActiveAt : 0;
    candidates.push({ sessionId, verified: Boolean(observed), at: Math.max(observed?.observedAt ?? 0, lastActiveAt), endpointId: endpoint.id });
  }
  candidates.sort((left, right) =>
    Number(right.verified) - Number(left.verified)
    || right.at - left.at
    || left.endpointId.localeCompare(right.endpointId));
  return candidates[0]?.sessionId;
}

export function threadTitleFromBody(body: string): string {
  const line = body.split(/\r?\n/u).map((part) => part.trim()).find(Boolean) ?? "Thread";
  return line.length <= THREAD_TITLE_MAX ? line : `${line.slice(0, THREAD_TITLE_MAX - 1).trimEnd()}…`;
}

function rewrite(
  payload: ScoutDeliverRequest,
  thread: { threadId: string; agentId: string; parentSessionId: string; parentConversationId?: string },
): ScoutDeliverRequest {
  const metadata = {
    agentThreadId: thread.threadId,
    agentThreadAgentId: thread.agentId,
    ...(thread.parentConversationId ? { threadParentConversationId: thread.parentConversationId } : {}),
  };
  // A fork launches like its parent, so run-style execution fields (the only
  // ones a threaded message can carry) have nothing left to choose; kept,
  // they would ask an exact session to prove a runtime it has not reported.
  const { execution: _runStyle, ...rest } = payload;
  return {
    ...rest,
    target: { kind: "session_id", sessionId: thread.parentSessionId, harness: "claude", forkKey: thread.threadId },
    targetAgentId: undefined,
    channel: thread.threadId,
    messageMetadata: { ...payload.messageMetadata, ...metadata },
    invocationMetadata: { ...payload.invocationMetadata, ...metadata },
  };
}

/**
 * Decide whether this delivery opens or continues an agent thread, and
 * rewrite it if so. Reads only: a new thread is written by
 * `commitAgentThread` after routing has accepted the fork.
 */
export async function planAgentThreadDelivery(
  payload: ScoutDeliverRequest,
  requesterId: string,
  deps: AgentThreadDeliveryDeps,
): Promise<AgentThreadDeliveryPlan> {
  const agentId = addressedAgentId(payload);
  if (!agentId || hasExplicitRouting(payload)) return { kind: "unchanged" };
  const agent = deps.agent(agentId);
  if (!agent) return { kind: "unchanged" };

  const dm = deps.findDirectConversation(requesterId, agentId);
  const channel = payload.channel?.trim();
  // A channel that names the requester's DM with the agent is a top-level DM
  // message, as if no channel were given: clients that send into the DM they
  // show may open threads too.
  if (channel && channel !== dm?.id) {
    // A message in an existing thread continues that thread's fork, for the
    // people in that thread.
    const thread = deps.conversations()[channel];
    const pin = thread?.kind === "thread" ? readAgentThreadPin(thread.metadata) : undefined;
    if (!thread || !pin || pin.agentId !== agentId) return { kind: "unchanged" };
    if (thread.authorityNodeId !== deps.nodeId) return { kind: "unchanged" };
    if (!thread.participantIds.includes(requesterId)) return { kind: "unchanged" };
    return {
      kind: "continued",
      thread,
      pin,
      payload: rewrite(payload, { threadId: thread.id, agentId, parentSessionId: pin.parentSessionId, parentConversationId: pin.parentConversationId }),
    };
  }
  if (!deps.mayOpenThreads(requesterId)) return { kind: "unchanged" };
  // A reply to a message stays where that message is.
  if (payload.replyToMessageId?.trim()) return { kind: "unchanged" };

  // A DM another node owns is threaded by that node, not here.
  if (dm && dm.authorityNodeId !== deps.nodeId) return { kind: "unchanged" };
  const agentThreading = await deps.readAgentThreading(agentId);
  const threading = resolveAgentThreading({
    conversation: dm ?? { metadata: {} },
    agent: { metadata: { ...agent.metadata, ...(agentThreading ? { threading: agentThreading } : {}) } },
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

  const threadId = deps.mintConversationId(payload.requestId?.trim() ? `agent-thread:${requesterId}:${payload.requestId.trim()}` : undefined);
  const pending: PendingAgentThread = { threadId, agentId, parentSessionId, title: threadTitleFromBody(payload.body) };
  return { kind: "opening", pending, payload: rewrite(payload, pending) };
}

/**
 * Write the DM (if new) and the thread conversation for a planned thread,
 * after routing has accepted its fork. Returns the payload with the parent
 * conversation filled in. A retried request finds its thread and keeps it.
 */
export async function commitAgentThread(
  pending: PendingAgentThread,
  payload: ScoutDeliverRequest,
  requesterId: string,
  deps: AgentThreadDeliveryDeps,
): Promise<{ thread: ConversationDefinition; pin: AgentThreadPin; payload: ScoutDeliverRequest }> {
  const existing = deps.conversations()[pending.threadId];
  const existingPin = existing?.kind === "thread" ? readAgentThreadPin(existing.metadata) : undefined;
  if (existing && existingPin) {
    return { thread: existing, pin: existingPin, payload: rewrite(payload, { ...pending, parentConversationId: existingPin.parentConversationId }) };
  }
  const dm = await deps.ensureDirectConversation(requesterId, pending.agentId);
  const openedAt = deps.now();
  const pin: AgentThreadPin = {
    agentId: pending.agentId,
    parentSessionId: pending.parentSessionId,
    harness: "claude",
    forkKey: pending.threadId,
    parentConversationId: dm.id,
    openedAt,
  };
  const thread: ConversationDefinition = {
    id: pending.threadId,
    kind: "thread",
    title: pending.title,
    visibility: dm.visibility,
    shareMode: dm.shareMode,
    authorityNodeId: dm.authorityNodeId,
    participantIds: [...dm.participantIds],
    parentConversationId: dm.id,
    createdAt: openedAt,
    metadata: { surface: "broker", [AGENT_THREAD_METADATA_KEY]: pin },
  };
  await deps.upsertConversation(thread);
  return { thread, pin, payload: rewrite(payload, { ...pending, parentConversationId: dm.id }) };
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
 * the receipt, and the work stays in the thread. One receipt per transition;
 * a receipt lost to a crash between the transition and the post is not
 * replayed.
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
    // A flight ends once, so a terminal receipt's id is fixed and a replay
    // posts nothing new. A flight may wait on the operator more than once;
    // each wait gets its own receipt.
    id: flight.state === "waiting"
      ? `msg-agent-thread-${flight.id}-waiting-${input.now}`
      : `msg-agent-thread-${flight.id}-${flight.state}`,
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
      [AGENT_THREAD_METADATA_KEY]: { threadId: thread.id, title: thread.title, flightId: flight.id, state: flight.state },
    },
  };
}

/**
 * The live fork sessions of an agent thread on this node: what archiving the
 * thread stops. A later message in the thread resumes the same fork.
 */
export function agentThreadForkEndpoints(
  endpoints: Iterable<AgentEndpoint>,
  thread: ConversationDefinition,
  nodeId: string,
): AgentEndpoint[] {
  const pin = thread.kind === "thread" ? readAgentThreadPin(thread.metadata) : undefined;
  if (!pin) return [];
  return [...endpoints].filter((endpoint) =>
    endpoint.nodeId === nodeId
    && endpoint.metadata?.forkKey === pin.forkKey
    && endpoint.metadata?.forkedFromSessionId === pin.parentSessionId
    && endpoint.state !== "offline" && endpoint.state !== "failed" && endpoint.state !== "stopped");
}
