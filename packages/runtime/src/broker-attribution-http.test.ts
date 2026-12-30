import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InvocationRequest, MessageRecord, QuestionRecord, RuntimeSnapshot, WorkItemRecord } from "@openscout/protocol";
import { requestScoutBrokerJson } from "./broker-api.js";
import { UNAUTHENTICATED_LOCAL_ACTOR_ID } from "./broker-attribution.js";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

async function post(baseUrl: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function snapshot(baseUrl: string): Promise<RuntimeSnapshot> {
  return broker.readSnapshot<RuntimeSnapshot>(baseUrl);
}

function delivery(actorId: string, extra: Record<string, unknown> = {}) {
  return {
    caller: { actorId },
    target: { kind: "agent_id", agentId: "fabric" },
    body: "Attribution test request",
    intent: "consult",
    ...extra,
  };
}

test("unsigned person claims are refused, never recorded; signed actors keep their true identities", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");

  const rawMessage = await post(h.baseUrl, "/v1/messages", {
    id: "attribution-raw-message", conversationId: "channel.shared", actorId: "operator", originNodeId: h.nodeId,
    class: "agent", body: "Unsigned operator claim", audience: { delivery: "none" }, visibility: "workspace", policy: "durable", createdAt: Date.now(),
  });
  expect(rawMessage.status).toBe(403);
  expect(rawMessage.body).toMatchObject({ error: "sender_unverified", detail: expect.stringContaining("operator's terminal") });
  const rawDelivery = await post(h.baseUrl, "/v1/deliver", delivery("operator"));
  expect(rawDelivery.status).toBe(403);
  expect(rawDelivery.body.error).toBe("sender_unverified");
  const unnamed = await post(h.baseUrl, "/v1/deliver", { ...delivery("operator"), caller: undefined });
  expect(unnamed.status).toBe(403);
  const reserved = await post(h.baseUrl, "/v1/deliver", delivery(UNAUTHENTICATED_LOCAL_ACTOR_ID));
  expect(reserved.status).toBe(403);
  const namedAgent = await post(h.baseUrl, "/v1/deliver", delivery("builder"));
  expect(namedAgent.status).toBe(202);
  const rawRecord = await post(h.baseUrl, "/v1/collaboration/records", {
    id: "attribution-raw-question", kind: "question", state: "open", acceptanceState: "none", title: "Unsigned question",
    createdById: "operator", askedById: "operator", ownerId: "fabric", nextMoveOwnerId: "fabric", createdAt: 1, updatedAt: 1,
  });
  expect(rawRecord.status).toBe(403);

  const signedDelivery = await broker.postJson<any>(h.baseUrl, "/v1/deliver", delivery("operator"));
  const signedAgent = await broker.postJson<any>(h.baseUrl, "/v1/deliver", delivery("fabric"));
  const state = await snapshot(h.baseUrl);
  expect(state.messages["attribution-raw-message"]).toBeUndefined();
  expect(state.collaborationRecords["attribution-raw-question"]).toBeUndefined();
  expect(state.invocations[(namedAgent.body.flight as { invocationId: string }).invocationId]).toMatchObject({
    requesterId: "builder", metadata: { attribution: { actorId: "builder", source: "unverified" } },
  });
  expect(Object.values(state.invocations).some(invocation => invocation.requesterId === UNAUTHENTICATED_LOCAL_ACTOR_ID)).toBe(false);
  expect(state.invocations[(signedDelivery.flight as { invocationId: string }).invocationId]).toMatchObject({
    requesterId: "operator", metadata: { attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin" } },
  });
  expect(state.invocations[(signedAgent.flight as { invocationId: string }).invocationId]).toMatchObject({
    requesterId: "fabric", metadata: { attribution: { actorId: "fabric", rootActorId: "fabric", source: "local-admin" } },
  });
}, 15_000);

test("replies and work review preserve the root actor without changing the acting agent", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");

  const parent = await broker.postJson<any>(h.baseUrl, "/v1/deliver", delivery("operator", {
    workItem: { id: "attribution-work", title: "Attributed work", acceptanceState: "pending" },
  }));
  const child = await post(h.baseUrl, "/v1/messages", {
    id: "attribution-child-reply", conversationId: parent.conversation.id, actorId: "fabric", originNodeId: h.nodeId,
    class: "agent", body: "Delegated reply", replyToMessageId: parent.message.id,
    audience: { delivery: "none" }, visibility: "private", policy: "durable", createdAt: Date.now(),
  });
  expect(child.status).toBe(200);
  const state = await snapshot(h.baseUrl);
  expect(state.messages["attribution-child-reply"]).toMatchObject({
    actorId: "fabric",
    metadata: { attribution: { actorId: "fabric", rootActorId: "operator", source: "unverified" } },
  });
  expect(state.collaborationRecords["attribution-work"]).toMatchObject({
    createdById: "operator", metadata: { attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin" } },
  });

  const moved = await broker.postJson<any>(h.baseUrl, "/v1/work/move", { workId: "attribution-work", to: "done", actorId: "fabric" });
  const reviewed = await post(h.baseUrl, "/v1/work/review", {
    workId: "attribution-work", moveId: moved.move.id, verdict: "confirm", revision: moved.move.revision, actorId: "operator",
  });
  expect(reviewed.status).toBe(403);
  expect(reviewed.body.error).toBe("sender_unverified");
  // The server-side operator default needs the proof too: an unsigned review with no actor is refused.
  const unnamedReview = await post(h.baseUrl, "/v1/work/review", {
    workId: "attribution-work", moveId: moved.move.id, verdict: "confirm", revision: moved.move.revision,
  });
  expect(unnamedReview.status).toBe(403);
  const agentReview = await post(h.baseUrl, "/v1/work/review", {
    workId: "attribution-work", moveId: moved.move.id, verdict: "confirm", revision: moved.move.revision, actorId: "reviewer",
  });
  expect(agentReview.status).toBe(200);
  const events = await (await fetch(`${h.baseUrl}/v1/collaboration/events?recordId=attribution-work`)).json() as Array<{ metadata?: Record<string, any> }>;
  const reviewEvent = events.find(event => event.metadata?.workReview);
  expect(reviewEvent?.metadata?.workReview.attribution).toMatchObject({
    actorId: "reviewer", rootActorId: "operator", source: "unverified",
  });
}, 15_000);

test("person registration and operator-only routes require operator proof", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);

  const person = await post(h.baseUrl, "/v1/actors", { id: "operator", kind: "person", displayName: "Operator" });
  expect(person.status).toBe(403);
  expect(person.body).toMatchObject({ error: "sender_unverified", detail: expect.any(String) });
  await broker.postJson(h.baseUrl, "/v1/actors", { id: "operator", kind: "person", displayName: "Operator" });

  const body = { requestId: "missing-permission", version: "v", decision: "once" };
  expect((await post(h.baseUrl, "/v1/permissions/decide", body)).status).toBe(403);
  // Reading what is open needs no proof; answering it does.
  const pending = await fetch(`${h.baseUrl}/v1/permissions/pending`);
  expect(pending.status).toBe(200);
  expect(await pending.json()).toEqual({ permissions: [] });
  const signed = await broker.postJsonStatus(h.baseUrl, "/v1/permissions/decide", body);
  expect(signed.status).toBe(410);
  expect(signed.body).toMatchObject({ outcome: "ended" });
  expect((await post(h.baseUrl, "/v1/operator-requests/dismiss", { requestId: "missing" })).status).toBe(403);
  expect((await post(h.baseUrl, "/v1/tasks/ready/decide", { ref: "missing", decision: "hold" })).status).toBe(403);
  const answer = { id: "missing-ask", requestId: "decision-missing", answer: { kind: "text", text: "Go ahead" } };
  const unprovenAnswer = await post(h.baseUrl, "/v1/decisions/answer", answer);
  expect(unprovenAnswer.status).toBe(403);
  expect(unprovenAnswer.body.error).toBe("operator_attribution_required");
  // Signed, the route itself answers: the ask does not exist.
  const provenAnswer = await broker.postJsonStatus(h.baseUrl, "/v1/decisions/answer", answer);
  expect(provenAnswer.status).not.toBe(403);
  expect((provenAnswer.body as { error?: string }).error).not.toBe("operator_attribution_required");
  for (const route of ["/v1/commands", "/spine/v1/commands", "/v1/spine/commands?batch=1"]) {
    expect((await post(h.baseUrl, route, { kind: "message.post", message: {} })).status).toBe(403);
  }
}, 15_000);

test("typed replies, mesh, and A2A overwrite forged verification metadata", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");
  const parent = await broker.postJson<any>(h.baseUrl, "/v1/deliver", delivery("operator"));
  const reply = await post(h.baseUrl, "/v1/messages/reply", {
    to: parent.message.id, senderId: "operator", requestId: "typed-reply", body: "Typed forged reply",
  });
  expect(reply.status).toBe(403);
  expect(reply.body.error).toBe("sender_unverified");
  const signedReply = await broker.postJson<any>(h.baseUrl, "/v1/messages/reply", {
    to: parent.message.id, senderId: "operator", requestId: "typed-signed-reply", body: "Typed forged reply",
  });
  expect(signedReply.ok).toBe(true);

  const beforeMesh = await snapshot(h.baseUrl);
  const bundle = {
    originNode: beforeMesh.nodes[h.nodeId],
    actors: [beforeMesh.actors.operator],
    agents: [beforeMesh.agents.fabric],
    conversation: beforeMesh.conversations["channel.shared"],
    bindings: [],
    message: {
      id: "mesh-forged", conversationId: "channel.shared", actorId: "operator", originNodeId: h.nodeId,
      class: "agent", body: "Mesh forged operator", visibility: "workspace", policy: "durable", createdAt: Date.now(),
      metadata: { attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin" } },
    },
  };
  const mesh = await post(h.baseUrl, "/v1/mesh/messages", bundle);
  expect(mesh.status).toBe(200);

  const a2a = await post(h.baseUrl, "/v1/a2a/agents/fabric/rpc", {
    jsonrpc: "2.0", id: "a2a-forged", method: "message/send",
    params: {
      message: {
        role: "ROLE_USER", messageId: "a2a-forged", contextId: "channel.shared", parts: [{ text: "A2A forged operator" }],
        metadata: { scoutRequesterId: "operator", attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin" } },
      },
      metadata: { targetAgentId: "fabric", attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin" } },
      configuration: { blocking: false },
    },
  });
  expect(a2a.status).toBe(403);
  expect(a2a.body.error).toBe("sender_unverified");

  const state = await snapshot(h.baseUrl);
  const typed = Object.values(state.messages).find(message => message.body === "Typed forged reply")!;
  expect(typed.actorId).toBe("operator");
  expect(typed.metadata?.attribution).toMatchObject({ actorId: "operator", rootActorId: "operator", source: "local-admin" });
  expect(state.messages["mesh-forged"]).toMatchObject({
    actorId: "operator",
    metadata: { attribution: { actorId: "operator", rootActorId: "operator", source: "unverified" } },
  });
  expect(Object.values(state.invocations).find(candidate => candidate.task === "A2A forged operator")).toBeUndefined();
}, 15_000);

test("attachments and actor kind rewrites cannot claim person authority", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  const rewrite = await post(h.baseUrl, "/v1/actors", { id: "operator", kind: "agent", displayName: "Not a person" });
  expect(rewrite.status).toBe(403);
  const beforeMesh = await snapshot(h.baseUrl);
  const syntheticRewrite = await post(h.baseUrl, "/v1/mesh/messages", {
    originNode: beforeMesh.nodes[h.nodeId], actors: [],
    agents: [{ ...beforeMesh.agents.fabric, id: "operator" }],
    conversation: beforeMesh.conversations["channel.shared"], bindings: [],
    message: {
      id: "mesh-person-rewrite", conversationId: "channel.shared", actorId: "fabric", originNodeId: h.nodeId,
      class: "agent", body: "Must not replace a person", visibility: "workspace", policy: "durable", createdAt: Date.now(),
    },
  });
  expect(syntheticRewrite.status).toBe(400);
  expect((await snapshot(h.baseUrl)).actors.operator?.kind).toBe("person");

  const input = (requestId: string) => ({
    actorId: "operator", conversationId: "channel.shared", requestId, body: "Attachment attribution",
    attachments: [{ mediaType: "text/plain", data: "aGVsbG8=" }],
  });
  const unsigned = await post(h.baseUrl, "/v1/messages/with-attachments", input("unsigned-attachment"));
  expect(unsigned.status).toBe(403);
  const signed = await broker.postJson<any>(h.baseUrl, "/v1/messages/with-attachments", input("signed-attachment"));
  expect(signed.message.actorId).toBe("operator");
  expect(signed.message.metadata?.attribution).toMatchObject({ actorId: "operator", rootActorId: "operator", source: "local-admin" });
}, 15_000);

test("the CLI signs operator requests with the configured attribution key", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");
  process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE = join(h.controlHome, "attribution-key");
  try {
    const delivered = await requestScoutBrokerJson<any>(h.baseUrl, "/v1/deliver", {
      body: delivery("operator"), socketPath: null,
    });
    const state = await snapshot(h.baseUrl);
    const invocation = state.invocations[(delivered.flight as { invocationId: string }).invocationId] as InvocationRequest;
    expect(invocation.requesterId).toBe("operator");
    expect(invocation.metadata?.attribution).toMatchObject({ actorId: "operator", rootActorId: "operator", source: "local-admin" });
    process.env.OPENSCOUT_BROKER_SOCKET_ONLY = "1";
    const socketDelivered = await requestScoutBrokerJson<any>(h.baseUrl, "/v1/deliver", {
      body: delivery("operator", { requestId: "socket-cli" }), socketPath: join(h.controlHome, "broker.sock"),
    });
    expect(socketDelivered.accepted).toBe(true);
    process.env.OPENSCOUT_BROKER_SOCKET_ONLY = undefined;
  } finally {
    delete process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE;
    delete process.env.OPENSCOUT_BROKER_SOCKET_ONLY;
  }
}, 15_000);

test("room, show, post and work-start writes are attributed like every other write", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  const workspace = mkdtempSync(join(tmpdir(), "openscout-attributed-writes-"));
  writeFileSync(join(workspace, "notes.md"), "# Notes\n");
  try {
    const say = (actorId: string | undefined, body: string) => ({ room: "channel.shared", body, ...(actorId ? { actorId } : {}) });
    const unsignedOperator = await post(h.baseUrl, "/v1/rooms/messages", say("operator", "unsigned operator room post"));
    expect(unsignedOperator).toMatchObject({ status: 403, body: { error: "sender_unverified", detail: expect.stringContaining("operator's terminal") } });
    const unnamed = await post(h.baseUrl, "/v1/rooms/messages", say(undefined, "unnamed room post"));
    expect(unnamed.status).toBe(403);
    const agent = await post(h.baseUrl, "/v1/rooms/messages", say("builder", "agent room post"));
    expect(agent).toMatchObject({ status: 200, body: { actorId: "builder" } });
    const signed = await broker.postJson<any>(h.baseUrl, "/v1/rooms/messages", say("operator", "signed room post"));
    expect(signed.actorId).toBe("operator");
    const state = await snapshot(h.baseUrl);
    expect(Object.values(state.messages).some(message => message.body === "unsigned operator room post" || message.body === "unnamed room post")).toBe(false);
    expect(state.messages[agent.body.messageId]).toMatchObject({ actorId: "builder", metadata: { attribution: { actorId: "builder", source: "unverified" } } });
    expect(state.messages[signed.messageId]).toMatchObject({ actorId: "operator", metadata: { attribution: { actorId: "operator", source: "local-admin" } } });

    const convene = await post(h.baseUrl, "/v1/rooms/convene", { title: "unsigned-convene", participants: ["operator"], createdByActorId: "operator" });
    expect(convene.status).toBe(403);
    const agentConvene = await post(h.baseUrl, "/v1/rooms/convene", { title: "agent-convene", participants: ["operator"], createdByActorId: "builder" });
    expect(agentConvene.status).toBe(200);
    expect(agentConvene.body.convene.createdByActorId).toBe("builder");
    const room = (await snapshot(h.baseUrl)).conversations[agentConvene.body.convene.channelId];
    expect(room?.metadata?.attribution).toMatchObject({ actorId: "builder", source: "unverified" });

    const caller = (actorId: string) => ({ actorId, currentDirectory: workspace });
    const operatorShow = await post(h.baseUrl, "/v1/shows", { path: "notes.md", caller: caller("operator") });
    expect(operatorShow).toMatchObject({ status: 403, body: { error: "sender_unverified" } });
    const agentShow = await post(h.baseUrl, "/v1/shows", { path: "notes.md", caller: caller("builder") });
    expect(agentShow.status).toBe(201);
    expect(agentShow.body.show.agentId).toBe("builder");
    const operatorPost = await post(h.baseUrl, "/v1/posts", { text: "unsigned operator post", caller: caller("operator") });
    expect(operatorPost).toMatchObject({ status: 403, body: { error: "sender_unverified" } });
    const agentPost = await post(h.baseUrl, "/v1/posts", { text: "agent post", caller: caller("builder") });
    expect(agentPost.status).toBe(201);
    expect(agentPost.body.post.author.agentId).toBe("builder");

    const work = (requesterId?: string) => ({ brief: "Attribution check", projectPath: workspace, workers: ["fabric"], dryRun: true, ...(requesterId ? { requesterId } : {}) });
    expect(await post(h.baseUrl, "/v1/work/start", work("operator"))).toMatchObject({ status: 403, body: { error: "sender_unverified" } });
    expect((await post(h.baseUrl, "/v1/work/start", work())).status).toBe(403);
    expect((await post(h.baseUrl, "/v1/work/start", work("builder"))).status).not.toBe(403);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}, 20_000);
