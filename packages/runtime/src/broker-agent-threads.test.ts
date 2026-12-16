import { expect, test } from "bun:test";
import type { AgentEndpoint, ConversationDefinition, FlightRecord, InvocationRequest, ScoutDeliverRequest } from "@openscout/protocol";
import { agentParentSessionId, agentThreadReceipt, planAgentThreadDelivery, threadTitleFromBody, type AgentThreadDeliveryDeps } from "./broker-agent-threads.js";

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

function fixture(options: { dm?: ConversationDefinition; agentThreading?: "fork" | "off"; endpoints?: AgentEndpoint[] } = {}) {
  const conversations: Record<string, ConversationDefinition> = {};
  const direct = options.dm ?? dm();
  const seeds: Array<string | undefined> = [];
  let minted = 0;
  const deps: AgentThreadDeliveryDeps = {
    operatorActorId: "operator",
    nodeId: "node-1",
    conversations: () => conversations,
    endpoints: () => Object.fromEntries((options.endpoints ?? [claudeEndpoint()]).map((e) => [e.id, e])),
    agentMetadata: () => undefined,
    readAgentThreading: async () => options.agentThreading,
    ensureDirectConversation: async () => { conversations[direct.id] = direct; return direct; },
    upsertConversation: async (conversation) => { conversations[conversation.id] = conversation; },
    mintConversationId: (seed) => { seeds.push(seed); minted += 1; return `chn-thread${minted}`; },
    now: () => 1_000,
  };
  return { deps, conversations, seeds };
}

const message = (extra: Partial<ScoutDeliverRequest> = {}): ScoutDeliverRequest =>
  ({ body: "Rebase all the open PRs\nthen tell me", targetAgentId: "coder", intent: "consult", ...extra }) as ScoutDeliverRequest;

test("with threading off nothing changes", async () => {
  const f = fixture();
  expect(await planAgentThreadDelivery(message(), "operator", f.deps)).toEqual({ kind: "unchanged" });
  expect(Object.values(f.conversations).filter((c) => c.kind === "thread")).toHaveLength(0);
});

test("a top-level message opens a thread and routes to a keyed fork of the parent session", async () => {
  const f = fixture({ agentThreading: "fork" });
  const plan = await planAgentThreadDelivery(message({ requestId: "req-1" }), "operator", f.deps);
  expect(plan.kind).toBe("opened");
  if (plan.kind !== "opened") return;
  expect(plan.thread).toMatchObject({
    id: "chn-thread1", kind: "thread", title: "Rebase all the open PRs", parentConversationId: "dm-coder",
    participantIds: ["coder", "operator"],
  });
  expect(plan.pin).toEqual({ agentId: "coder", parentSessionId: PARENT, harness: "claude", forkKey: "chn-thread1", parentConversationId: "dm-coder", openedAt: 1_000 });
  expect(plan.payload.target).toEqual({ kind: "session_id", sessionId: PARENT, harness: "claude", forkKey: "chn-thread1" });
  expect(plan.payload.targetAgentId).toBeUndefined();
  expect(plan.payload.channel).toBe("chn-thread1");
  expect(plan.payload.invocationMetadata).toMatchObject({ agentThreadId: "chn-thread1", threadParentConversationId: "dm-coder" });
  expect(f.conversations["chn-thread1"]).toBe(plan.thread);
  expect(f.seeds).toEqual(["agent-thread:operator:req-1"]);
});

test("the DM's setting overrides the agent's", async () => {
  expect((await planAgentThreadDelivery(message(), "operator", fixture({ dm: dm({ threading: "off" }), agentThreading: "fork" }).deps)).kind).toBe("unchanged");
  expect((await planAgentThreadDelivery(message(), "operator", fixture({ dm: dm({ threading: "fork" }) }).deps)).kind).toBe("opened");
});

test("a message posted in the thread continues the same fork", async () => {
  const f = fixture({ agentThreading: "fork" });
  const opened = await planAgentThreadDelivery(message(), "operator", f.deps);
  if (opened.kind !== "opened") throw new Error("expected a thread");
  const next = await planAgentThreadDelivery(message({ body: "also #42", channel: opened.thread.id }), "operator", f.deps);
  expect(next.kind).toBe("continued");
  if (next.kind !== "continued") return;
  expect(next.payload.target).toEqual(opened.payload.target);
  expect(next.payload.channel).toBe(opened.thread.id);
});

test("replies, explicit routing, other requesters and other agents are left alone", async () => {
  const f = fixture({ agentThreading: "fork" });
  for (const payload of [
    message({ replyToMessageId: "msg-1" }),
    message({ execution: { session: "existing" } } as Partial<ScoutDeliverRequest>),
    message({ targetSessionId: "sess-1" }),
    message({ target: { kind: "agent_label", label: "@coder" } } as Partial<ScoutDeliverRequest>),
    message({ channel: "dm-coder" }),
  ]) {
    expect((await planAgentThreadDelivery(payload, "operator", f.deps)).kind).toBe("unchanged");
  }
  expect((await planAgentThreadDelivery(message(), "other-agent", f.deps)).kind).toBe("unchanged");
});

test("with no Claude session to fork the message goes to the agent and says why", async () => {
  const f = fixture({ agentThreading: "fork", endpoints: [claudeEndpoint({ harness: "codex" } as Partial<AgentEndpoint>)] });
  const plan = await planAgentThreadDelivery(message(), "operator", f.deps);
  expect(plan.kind).toBe("not_forked");
  if (plan.kind !== "not_forked") return;
  expect(plan.payload.targetAgentId).toBe("coder");
  expect(String(plan.payload.messageMetadata?.agentThreadSkipped)).toContain("no Claude session");
});

test("parent session prefers live endpoints with a native id", () => {
  expect(agentParentSessionId([
    claudeEndpoint({ id: "a", state: "offline", metadata: { nativeSessionId: "dead" } } as Partial<AgentEndpoint>),
    claudeEndpoint({ id: "b", metadata: {} }),
    claudeEndpoint({ id: "c" }),
  ], "coder", "node-1")).toBe(PARENT);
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
  expect(agentThreadReceipt({ ...base, previous: flight("running"), flight: flight("waiting") })?.body)
    .toBe("Thread “Rebase all the open PRs” is waiting on you.");
  expect(agentThreadReceipt({ ...base, previous: flight("waking"), flight: flight("running") })).toBeNull();
  expect(agentThreadReceipt({ ...base, previous: undefined, flight: flight("completed"), thread: { ...pinnedThread, metadata: {} } })).toBeNull();
  expect(agentThreadReceipt({ ...base, previous: undefined, flight: flight("completed"), invocation: { ...invocation, conversationId: "dm-coder" } })).toBeNull();
});
