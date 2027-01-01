import { expect, test } from "bun:test";

import type {
  AgentDefinition,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
  WorkHandoffConflict,
  WorkHandoffResponse,
  WorkHandoffView,
  WorkItemRecord,
} from "@openscout/protocol";

import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import { createBrokerDaemonTestHarness, type BrokerHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

/** An unsigned loopback caller, which is what an agent's MCP server is. */
async function post<T>(h: BrokerHarness, path: string, body: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(`${h.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}

const handoff = <T = WorkHandoffResponse>(h: BrokerHarness, body: Record<string, unknown>) =>
  post<T>(h, "/v1/work/handoff", { workId: "handoff-work", ...body });

async function start() {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  const base = (await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl)).agents.fabric as AgentDefinition;
  for (const id of ["harper", "quill"]) {
    await broker.postJson(h.baseUrl, "/v1/agents", { ...base, id, definitionId: id, displayName: id[0]!.toUpperCase() + id.slice(1), handle: id });
  }
  for (const id of ["fabric", "harper", "quill"]) await broker.seedHangingReceiver(h, id);
  return h;
}

const invocations = async (h: BrokerHarness) =>
  Object.values((await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl)).invocations ?? {}) as InvocationRequest[];
const work = async (h: BrokerHarness) =>
  (await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl)).collaborationRecords["handoff-work"] as WorkItemRecord;
const view = (h: BrokerHarness, actorId: string) =>
  broker.getJson<WorkHandoffView>(h.baseUrl, `/v1/work/handoff?workId=handoff-work&actorId=${actorId}`);

test("work identifies one live local session, or the thread's own active lease, without guessing", async () => {
  const h = await start();
  const lookup = (sessionId: string, extra = "") =>
    broker.getJson(h.baseUrl, "/v1/work/session-actor?harness=codex&sessionId=" + sessionId + extra);
  const endpoint = (id: string, state = "active") => broker.postJson(h.baseUrl, "/v1/endpoints", {
    id: "endpoint-" + id, agentId: id, sessionId: id, nodeId: h.nodeId, harness: "codex", state, transport: "codex_app_server",
    metadata: { cardless: true, threadId: "native", tmuxSession: "pane" },
  });
  for (const id of ["one", "two"]) {
    await broker.postJson(h.baseUrl, "/v1/actors", { id, kind: "session", displayName: id, handle: id });
    await endpoint(id);
  }
  const ambiguous = await fetch(h.baseUrl + "/v1/work/session-actor?harness=codex&sessionId=native");
  expect(ambiguous.status).toBe(409);
  await ambiguous.body?.cancel();
  await endpoint("two", "offline");
  expect(await lookup("native")).toEqual({ actorId: "one" });
  expect(await lookup("one")).toEqual({ actorId: null });
  expect(await lookup("pane")).toEqual({ actorId: null });
  expect(await broker.getJson(h.baseUrl, "/v1/work/session-actor?harness=claude&sessionId=native")).toEqual({ actorId: null });

  await broker.postJson(h.baseUrl, "/v1/external-sessions/attach", { ownerId: "author", nativeSessionId: "author-thread" });
  expect(await lookup("author-thread")).toEqual({ actorId: null });
  await broker.postJson(h.baseUrl, "/v1/collaboration/records", {
    id: "proof", kind: "work_item", title: "Check the parser", createdById: "author", ownerId: "author", nextMoveOwnerId: "author",
    state: "open", acceptanceState: "none", createdAt: 1, updatedAt: 1,
  });
  await broker.postJson(h.baseUrl, "/v1/work/claim", { workId: "proof", actorId: "author", sessionAddress: "author-thread" });
  const lease = "&workId=proof&leaseGeneration=1";
  expect(await lookup("author-thread", lease)).toEqual({ actorId: "author" });
  expect(await lookup("other-thread", lease)).toEqual({ actorId: null });
  expect(await lookup("author-thread", "&workId=proof&leaseGeneration=2")).toEqual({ actorId: null });
  await broker.postJson(h.baseUrl, "/v1/work/claim", { workId: "proof", action: "release", actorId: "author", leaseGeneration: 1 });
  expect(await lookup("author-thread", lease)).toEqual({ actorId: null });
});

test("work asked of one agent is offered, reaches the other, and changes lead only when that agent accepts", async () => {
  const h = await start();
  // Real work: an ask that Fabric is working on.
  const asked = await broker.postJson<{ flight: FlightRecord }>(h.baseUrl, "/v1/deliver", {
    caller: { actorId: "operator" }, target: { kind: "agent_id", agentId: "fabric" }, body: "Ship the parser", intent: "consult",
    workItem: { id: "handoff-work", title: "Ship the parser", summary: "Make it stream" },
  });
  const claimed = await post<{ claim: { leaseGeneration: number } }>(h, "/v1/work/claim", { workId: "handoff-work", actorId: "fabric" });
  expect((await post(h, "/v1/work/checkpoint", {
    workId: "handoff-work", actorId: "fabric", leaseGeneration: claimed.body.claim.leaseGeneration, summary: "Lexer done", contextPaths: ["src/lexer.ts"],
  })).status).toBe(200);

  const asksBefore = (await invocations(h)).length;
  const seen = await view(h, "fabric");
  expect(seen).toMatchObject({ lead: { id: "fabric" }, offer: null, viewer: { role: "lead", may: ["offer"] } });
  expect(seen.candidates.map((candidate) => candidate.id).sort()).toEqual(["harper", "quill"]);
  await view(h, "harper");
  expect(await invocations(h)).toHaveLength(asksBefore);

  // A forwarded request must not acquire local privileges at the loopback boundary.
  for (const [method, path] of [["GET", "handoff"], ["POST", "handoff"], ["GET", "checkpoint"], ["GET", "session-actor"]] as const) {
    const response = await fetch(`${h.baseUrl}/v1/work/${path}?workId=handoff-work`, {
      method, headers: { "x-forwarded-for": "192.0.2.1" },
    });
    expect(response.status).toBe(403);
    await response.body?.cancel();
  }

  // An unsigned caller cannot speak for the operator.
  expect((await handoff(h, { action: "offer", actorId: "operator", to: "harper" })).status).toBe(403);
  expect((await handoff<WorkHandoffConflict>(h, { action: "offer", actorId: "quill", to: "harper" })).body.code).toBe("handoff_not_lead");

  const files = seen.context.find((item) => item.kind === "files")!;
  const request = { action: "offer", actorId: "fabric", to: "harper", contextHash: seen.contextHash, leaveOut: [files.id], note: "Mind the lexer", requestId: "offer-1" };
  const offered = await handoff(h, request);
  expect(offered.status).toBe(200);
  const { handoffId } = offered.body;
  expect(offered.body.view.offer).toMatchObject({ status: "pending", to: { id: "harper" }, delivery: { state: "sent" } });

  // What reached Harper is the frozen offer, in one ordinary ask that is not tied to the work.
  expect((await handoff(h, request)).body).toMatchObject({ handoffId, replayed: true });
  const asks = (await invocations(h)).filter((invocation) => invocation.targetAgentId === "harper");
  expect(asks).toHaveLength(1);
  expect(asks[0]).toMatchObject({ requesterId: "fabric" });
  expect(asks[0]!.collaborationRecordId).toBeUndefined();
  const { messageId, flightId } = offered.body.view.offer!.delivery;
  const message = (await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl)).messages[messageId!] as MessageRecord;
  expect(message.body).toContain("- Where it stands: Lexer done");
  expect(message.body).toContain("- Note: Mind the lexer");
  expect(message.body).toContain("Not included: files to read.");
  expect(message.body).not.toContain("src/lexer.ts");
  expect(await work(h)).toMatchObject({ ownerId: "fabric", state: "working" });

  // Fabric's own turn ends while the offer is open. The work is not finished.
  await broker.postJson(h.baseUrl, "/v1/flights", { ...asked.flight, state: "completed", output: "Offered it to Harper", completedAt: Date.now() });
  expect(await work(h)).toMatchObject({ ownerId: "fabric", state: "working" });

  for (const actorId of ["fabric", "quill"]) {
    expect((await handoff<WorkHandoffConflict>(h, { action: "accept", actorId, handoffId })).body.code).toBe("handoff_not_recipient");
  }
  // A dry run of the call the message names says it may, and changes nothing.
  const accept = { op: "handoff.accept", args: { workId: "handoff-work", handoffId }, requesterId: "harper" };
  expect(message.body).toContain(JSON.stringify({ op: accept.op, args: accept.args }));
  expect((await post(h, "/v1/execute", { ...accept, dryRun: true })).body).toMatchObject({ dryRun: true, preview: { allowed: true, lead: { id: "fabric" } } });
  expect(await work(h)).toMatchObject({ ownerId: "fabric" });
  const accepted = await handoff(h, { action: "accept", actorId: "harper", sessionAddress: "sess.harper", handoffId });
  expect(accepted.body).toMatchObject({ claim: { claimantId: "harper", leaseGeneration: claimed.body.claim.leaseGeneration + 1 },
    view: { lead: { id: "harper" }, passes: 1, offer: { status: "accepted" } } });
  expect((await post(h, "/v1/execute", accept)).body).toMatchObject({ result: { status: "accepted", replayed: true, lead: { id: "harper" } } });
  expect(await work(h)).toMatchObject({ ownerId: "harper", nextMoveOwnerId: "harper", state: "working" });

  // Fabric is fenced out, and Harper's answer to the ask does not finish the work either.
  expect((await post(h, "/v1/work/checkpoint", {
    workId: "handoff-work", actorId: "fabric", leaseGeneration: claimed.body.claim.leaseGeneration, summary: "Late",
  })).status).toBe(409);
  const ask = (await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl)).flights[flightId!] as FlightRecord;
  await broker.postJson(h.baseUrl, "/v1/flights", { ...ask, state: "completed", output: "Accepted", completedAt: Date.now() });
  expect(await work(h)).toMatchObject({ ownerId: "harper", state: "working" });
  expect((await view(h, "harper")).offer?.flightState).toBe("completed");
}, 30_000);

test("a declined or withdrawn offer leaves the lead, and refuses a late accept", async () => {
  const h = await start();
  await broker.postJson(h.baseUrl, "/v1/collaboration/records", {
    id: "handoff-work", kind: "work_item", title: "Ship the parser", createdById: "fabric", ownerId: "fabric", nextMoveOwnerId: "fabric",
    state: "open", acceptanceState: "none", createdAt: 1, updatedAt: 1,
  } satisfies WorkItemRecord);
  const first = (await handoff(h, { action: "offer", actorId: "fabric", to: "Harper" })).body.handoffId;
  expect((await handoff(h, { action: "decline", actorId: "harper", handoffId: first, reason: "On the release" })).body.view.offer)
    .toMatchObject({ status: "declined", reason: "On the release" });
  const second = (await handoff(h, { action: "offer", actorId: "fabric", to: "quill" })).body.handoffId;
  expect((await handoff(h, { action: "withdraw", actorId: "fabric", handoffId: second })).body.view.offer?.status).toBe("withdrawn");
  expect((await handoff<WorkHandoffConflict>(h, { action: "accept", actorId: "quill", handoffId: second })))
    .toMatchObject({ status: 409, body: { code: "handoff_settled", ownerId: "fabric", offerStatus: "withdrawn" } });
  expect((await handoff<WorkHandoffConflict>(h, { action: "accept", actorId: "harper", handoffId: first })).body.code).toBe("handoff_not_found");
  expect(await work(h)).toMatchObject({ ownerId: "fabric" });
  expect((await view(h, "fabric")).viewer.may).toEqual(["offer"]);
}, 30_000);
