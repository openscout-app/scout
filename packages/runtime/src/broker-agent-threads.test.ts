import { expect, test } from "bun:test";
import type { AgentEndpoint, ConversationDefinition, FlightRecord, InvocationRequest, ScoutDeliverRequest } from "@openscout/protocol";
import { agentParentSessionId, agentThreadForkEndpoints, agentThreadReceipt, commitAgentThread, planAgentThreadDelivery, threadTitleFromBody, type AgentThreadDeliveryDeps } from "./broker-agent-threads.js";

const PARENT = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";

function dm(metadata: Record<string, unknown> = {}): ConversationDefinition {
  return {
    id: "dm-coder", kind: "direct", title: "coder", visibility: "private", shareMode: "local",
    authorityNodeId: "node-1", participantIds: ["coder", "operator"], metadata,
  };
}

function claudeEndpoint(overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "endpoint.coder", agentId: "coder", nodeId: "node-1", harness: "claude", transport: "tmux",
    state: "idle", sessionId: "relay-coder", metadata: { nativeSessionId: PARENT }, ...overrides,
  } as AgentEndpoint;
}

function fixture(options: { dm?: ConversationDefinition | null; agentThreading?: "fork" | "off"; endpoints?: AgentEndpoint[]; agents?: string[] } = {}) {
  const conversations: Record<string, ConversationDefinition> = {};
  const direct = options.dm === null ? undefined : options.dm ?? dm();
  if (direct) conversations[direct.id] = direct;
  const seeds: Array<string | undefined> = [];
  const writes: string[] = [];
  let minted = 0;
  const deps: AgentThreadDeliveryDeps = {
    operatorActorId: "operator",
    mayOpenThreads: (requesterId) => requesterId === "operator" || requesterId === "slack-person",
    nodeId: "node-1",
    conversations: () => conversations,
    endpoints: () => Object.fromEntries((options.endpoints ?? [claudeEndpoint()]).map((e) => [e.id, e])),
    agent: (agentId) => (options.agents ?? ["coder"]).includes(agentId) ? { metadata: {} } : undefined,
    readAgentThreading: async () => options.agentThreading,
    findDirectConversation: () => Object.values(conversations).find((c) => c.kind === "direct"),
    ensureDirectConversation: async () => {
      writes.push("dm");
      const created = direct ?? dm();
      conversations[created.id] = created;
      return created;
    },
    upsertConversation: async (conversation) => { writes.push(conversation.id); conversations[conversation.id] = conversation; },
    mintConversationId: (seed) => { seeds.push(seed); minted += 1; return `chn-thread${minted}`; },
    now: () => 1_000,
  };
  return { deps, conversations, seeds, writes };
}

const message = (extra: Partial<ScoutDeliverRequest> = {}): ScoutDeliverRequest =>
  ({ body: "Rebase all the open PRs\nthen tell me", targetAgentId: "coder", intent: "consult", ...extra }) as ScoutDeliverRequest;

async function open(f: ReturnType<typeof fixture>, payload: ScoutDeliverRequest = message()) {
  const plan = await planAgentThreadDelivery(payload, "operator", f.deps);
  if (plan.kind !== "opening") throw new Error(`expected a thread, got ${plan.kind}`);
  return { plan, ...(await commitAgentThread(plan.pending, plan.payload, "operator", f.deps)) };
}

test("with threading off nothing changes and nothing is written", async () => {
  const f = fixture({ dm: null });
  expect(await planAgentThreadDelivery(message(), "operator", f.deps)).toEqual({ kind: "unchanged" });
  expect(f.writes).toEqual([]);
});

test("planning writes nothing; the commit opens the thread under the DM", async () => {
  const f = fixture({ agentThreading: "fork" });
  const plan = await planAgentThreadDelivery(message({ requestId: "req-1" }), "operator", f.deps);
  expect(plan.kind).toBe("opening");
  expect(f.writes).toEqual([]);
  if (plan.kind !== "opening") return;
  expect(plan.payload.target).toEqual({ kind: "session_id", sessionId: PARENT, harness: "claude", forkKey: "chn-thread1" });
  expect(plan.payload.targetAgentId).toBeUndefined();
  expect(plan.payload.channel).toBe("chn-thread1");
  expect(f.seeds).toEqual(["agent-thread:operator:req-1"]);

  const committed = await commitAgentThread(plan.pending, plan.payload, "operator", f.deps);
  expect(committed.thread).toMatchObject({
    id: "chn-thread1", kind: "thread", title: "Rebase all the open PRs", parentConversationId: "dm-coder",
    participantIds: ["coder", "operator"],
  });
  expect(committed.pin).toEqual({ agentId: "coder", parentSessionId: PARENT, harness: "claude", forkKey: "chn-thread1", parentConversationId: "dm-coder", openedAt: 1_000 });
  expect(committed.payload.invocationMetadata).toMatchObject({ agentThreadId: "chn-thread1", threadParentConversationId: "dm-coder" });
  expect(f.conversations["chn-thread1"]).toBe(committed.thread);

  // A retried commit keeps the thread it opened.
  const again = await commitAgentThread(plan.pending, plan.payload, "operator", f.deps);
  expect(again.thread).toBe(committed.thread);
});

test("with no DM yet, the agent's setting applies and the commit creates the DM", async () => {
  const f = fixture({ dm: null, agentThreading: "fork" });
  const { thread } = await open(f);
  expect(f.writes).toEqual(["dm", thread.id]);
  expect(thread.parentConversationId).toBe("dm-coder");
});

test("the DM's setting overrides the agent's", async () => {
  expect((await planAgentThreadDelivery(message(), "operator", fixture({ dm: dm({ threading: "off" }), agentThreading: "fork" }).deps)).kind).toBe("unchanged");
  expect((await planAgentThreadDelivery(message(), "operator", fixture({ dm: dm({ threading: "fork" }) }).deps)).kind).toBe("opening");
});

test("a message posted in the thread continues the same fork", async () => {
  const f = fixture({ agentThreading: "fork" });
  const opened = await open(f);
  const next = await planAgentThreadDelivery(message({ body: "also #42", channel: opened.thread.id }), "operator", f.deps);
  expect(next.kind).toBe("continued");
  if (next.kind !== "continued") return;
  expect(next.payload.target).toEqual(opened.payload.target);
  expect(next.payload.channel).toBe(opened.thread.id);
});

test("replies, explicit routing, unknown agents, other requesters and remote DMs are left alone", async () => {
  const f = fixture({ agentThreading: "fork" });
  for (const payload of [
    message({ replyToMessageId: "msg-1" }),
    message({ execution: { session: "existing" } } as Partial<ScoutDeliverRequest>),
    message({ execution: { harness: "codex" } } as Partial<ScoutDeliverRequest>),
    message({ invocationMetadata: { targetSessionId: "sess-1" } }),
    message({ targetSessionId: "sess-1" }),
    message({ target: { kind: "agent_label", label: "@coder" } } as Partial<ScoutDeliverRequest>),
    message({ targetAgentId: "ghost" }),
  ]) {
    expect((await planAgentThreadDelivery(payload, "operator", f.deps)).kind).toBe("unchanged");
  }
  expect((await planAgentThreadDelivery(message(), "other-agent", f.deps)).kind).toBe("unchanged");
  const remote = fixture({ dm: dm({ threading: "fork" }), agentThreading: "fork" });
  remote.conversations["dm-coder"] = { ...remote.conversations["dm-coder"]!, authorityNodeId: "node-2" };
  expect((await planAgentThreadDelivery(message(), "operator", remote.deps)).kind).toBe("unchanged");
  expect(f.writes).toEqual([]);
});

test("with no Claude session to fork the message goes to the agent and says why", async () => {
  const f = fixture({ agentThreading: "fork", endpoints: [claudeEndpoint({ harness: "codex" } as Partial<AgentEndpoint>)] });
  const plan = await planAgentThreadDelivery(message(), "operator", f.deps);
  expect(plan.kind).toBe("not_forked");
  if (plan.kind !== "not_forked") return;
  expect(plan.payload.targetAgentId).toBe("coder");
  expect(String(plan.payload.messageMetadata?.agentThreadSkipped)).toContain("no Claude session");
});

test("a send into the requester's DM opens a thread like a send with no channel", async () => {
  const f = fixture({ agentThreading: "fork" });
  const plan = await planAgentThreadDelivery(message({ channel: "dm-coder" }), "operator", f.deps);
  expect(plan.kind).toBe("opening");
  if (plan.kind === "opening") expect(plan.payload.channel).toBe("chn-thread1");
});

test("placement and other run-style execution fields still thread; a harness choice does not", async () => {
  const f = fixture({ agentThreading: "fork" });
  const background = message({ execution: { placement: "background", executionMode: "interactive" } } as Partial<ScoutDeliverRequest>);
  const opened = await planAgentThreadDelivery(background, "operator", f.deps);
  expect(opened.kind).toBe("opening");
  // The fork launches like its parent; the run-style fields are not sent on.
  if (opened.kind === "opening") expect(opened.payload.execution).toBeUndefined();
  const harness = message({ execution: { placement: "background", harness: "codex" } } as Partial<ScoutDeliverRequest>);
  expect((await planAgentThreadDelivery(harness, "operator", f.deps)).kind).toBe("unchanged");
});

test("authorized people open threads; agents do not; only participants continue one", async () => {
  const f = fixture({ agentThreading: "fork" });
  expect((await planAgentThreadDelivery(message(), "slack-person", f.deps)).kind).toBe("opening");
  expect((await planAgentThreadDelivery(message(), "some-agent", f.deps)).kind).toBe("unchanged");

  const opened = await open(f);
  const inThread = message({ body: "more", channel: opened.thread.id });
  expect((await planAgentThreadDelivery(inThread, "operator", f.deps)).kind).toBe("continued");
  expect((await planAgentThreadDelivery(inThread, "slack-person", f.deps)).kind).toBe("unchanged");
});

test("parent session skips offline, pending and conflicting endpoints", () => {
  expect(agentParentSessionId([
    claudeEndpoint({ id: "a", state: "offline", metadata: { nativeSessionId: "dead" } } as Partial<AgentEndpoint>),
    claudeEndpoint({ id: "b", metadata: { nativeSessionId: "pending", pendingExternalSession: true } }),
    claudeEndpoint({ id: "c", metadata: { nativeSessionId: "one", externalSessionId: "two" } }),
    claudeEndpoint({ id: "d", metadata: {} }),
    claudeEndpoint({ id: "e" }),
  ], "coder", "node-1")).toBe(PARENT);
});

test("parent session prefers the most recently active endpoint, then a stable order", () => {
  expect(agentParentSessionId([
    claudeEndpoint({ id: "b", metadata: { nativeSessionId: "older", lastActiveAt: 1 } }),
    claudeEndpoint({ id: "a", metadata: { nativeSessionId: "newer", lastActiveAt: 2 } }),
  ], "coder", "node-1")).toBe("newer");
  expect(agentParentSessionId([
    claudeEndpoint({ id: "b", metadata: { nativeSessionId: "second" } }),
    claudeEndpoint({ id: "a", metadata: { nativeSessionId: "first" } }),
  ], "coder", "node-1")).toBe("first");
});

test("thread titles use the first non-empty line, clipped", () => {
  expect(threadTitleFromBody("\n  hello there \nmore")).toBe("hello there");
  expect(threadTitleFromBody("x".repeat(200))).toHaveLength(80);
});

const pinnedThread: ConversationDefinition = {
  id: "chn-thread1", kind: "thread", title: "Rebase all the open PRs", visibility: "private", shareMode: "local",
  authorityNodeId: "node-1", participantIds: ["coder", "operator"], parentConversationId: "dm-coder",
  metadata: { agentThread: { agentId: "coder", parentSessionId: PARENT, harness: "claude", forkKey: "chn-thread1", parentConversationId: "dm-coder", openedAt: 1 } },
};
const flight = (state: FlightRecord["state"], extra: Partial<FlightRecord> = {}): FlightRecord =>
  ({ id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "coder", state, ...extra }) as FlightRecord;
const invocation = { id: "inv-1", conversationId: "chn-thread1" } as InvocationRequest;

test("a thread's finished flight posts one quiet receipt to the DM", () => {
  const receipt = agentThreadReceipt({
    previous: flight("running"), flight: flight("completed", { summary: "Rebased 4 PRs\nmore" }),
    invocation, thread: pinnedThread, nodeId: "node-1", now: 5,
  });
  expect(receipt).toMatchObject({
    conversationId: "dm-coder", actorId: "coder", threadConversationId: "chn-thread1",
    body: "Thread “Rebase all the open PRs” finished: Rebased 4 PRs",
    audience: { notify: [], delivery: "none" },
    metadata: { agentThread: { threadId: "chn-thread1", flightId: "flt-1", state: "completed" } },
  });
  expect(agentThreadReceipt({ previous: flight("completed"), flight: flight("completed"), invocation, thread: pinnedThread, nodeId: "node-1", now: 6 })).toBeNull();
});

test("receipts cover failures and waits, and skip running and non-thread flights", () => {
  const base = { invocation, thread: pinnedThread, nodeId: "node-1", now: 5 };
  expect(agentThreadReceipt({ ...base, previous: flight("running"), flight: flight("failed", { error: "conflict in a.ts" }) })?.body)
    .toBe("Thread “Rebase all the open PRs” failed: conflict in a.ts");
  const firstWait = agentThreadReceipt({ ...base, previous: flight("running"), flight: flight("waiting") });
  expect(firstWait?.body).toBe("Thread “Rebase all the open PRs” is waiting on you.");
  const secondWait = agentThreadReceipt({ ...base, now: 9, previous: flight("running"), flight: flight("waiting") });
  expect(secondWait?.id).not.toBe(firstWait?.id);
  expect(agentThreadReceipt({ ...base, previous: flight("waking"), flight: flight("running") })).toBeNull();
  expect(agentThreadReceipt({ ...base, previous: undefined, flight: flight("completed"), thread: { ...pinnedThread, metadata: {} } })).toBeNull();
  expect(agentThreadReceipt({ ...base, previous: undefined, flight: flight("completed"), invocation: { ...invocation, conversationId: "dm-coder" } })).toBeNull();
});

test("archiving stops only the thread's own live forks on this node", async () => {
  const f = fixture({ agentThreading: "fork" });
  const { thread } = await open(f);
  const fork = (id: string, overrides: Partial<AgentEndpoint> = {}) => claudeEndpoint({
    id, metadata: { forkKey: thread.id, forkedFromSessionId: PARENT, nativeSessionId: `fork-${id}` }, ...overrides,
  } as Partial<AgentEndpoint>);
  const endpoints = [
    fork("live"),
    fork("stopped", { state: "stopped" } as Partial<AgentEndpoint>),
    fork("remote", { nodeId: "node-2" } as Partial<AgentEndpoint>),
    claudeEndpoint({ id: "other", metadata: { forkKey: "chn-other", forkedFromSessionId: PARENT } }),
    claudeEndpoint({ id: "parent" }),
  ];
  expect(agentThreadForkEndpoints(endpoints, thread, "node-1").map((endpoint) => endpoint.id)).toEqual(["live"]);
});
