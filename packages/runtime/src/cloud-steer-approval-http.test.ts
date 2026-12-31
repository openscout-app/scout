import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlightRecord, InvocationRequest, RuntimeSnapshot } from "@openscout/protocol";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();
const SESSION = "sesn_external_123456";
const CLOUD = `managed-agents:${SESSION}`;
const CODE = "external_cloud_approval_required";
const home = mkdtempSync(join(tmpdir(), "scout-cloud-steer-"));
/** Prompts that reached the stand-in provider. */
const sent: string[] = [];
let provider: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  provider = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/events")) {
        const body = await request.json() as { events: Array<{ content?: Array<{ text: string }> }> };
        for (const event of body.events) for (const part of event.content ?? []) sent.push(part.text);
      }
      return Response.json({ data: [] });
    },
  });
});
afterAll(() => {
  provider.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function post(baseUrl: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 100; i += 1) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function startWithExternalSession() {
  sent.length = 0;
  const h = await broker.startBroker({ env: {
    HOME: home,
    ANTHROPIC_API_KEY: "test-key",
    ANTHROPIC_BASE_URL: provider.url.origin,
  } });
  await broker.seedBasicConversation(h);
  // As the runtime registers a cloud session it finds: an actor with no agent card, and its endpoint.
  await broker.postJson(h.baseUrl, "/v1/actors", { id: CLOUD, kind: "agent", displayName: "Cloud session", handle: CLOUD,
    labels: ["cloud"], metadata: { cardless: true, cloudProvider: "managed-agents", origin: "external" } });
  const endpoint = (id: string, agentId: string, sessionId: string) => broker.postJson(h.baseUrl, "/v1/endpoints", {
    id, agentId, nodeId: h.nodeId, harness: "managed-agents", transport: "managed_agents", state: "idle", sessionId,
    metadata: { cardless: agentId === CLOUD, cloud: true, cloudProvider: "managed-agents", origin: "external", externalSessionId: sessionId },
  });
  await endpoint("endpoint-cloud", CLOUD, SESSION);
  // Record and A2A requests name an agent card.
  await endpoint("endpoint-fabric", "fabric", "sesn_external_fabric");
  const settled = (task: string) => until(async () => {
    const snapshot = await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl);
    const invocation = Object.values(snapshot.invocations).find((item) => item.task.includes(task)) as InvocationRequest | undefined;
    const flight = Object.values(snapshot.flights).find((item) => item.invocationId === invocation?.id) as FlightRecord | undefined;
    return invocation && flight?.state === "failed" ? { invocation, flight } : undefined;
  }, `a refused flight for ${task}`);
  const invocation = (id: string, task: string, extra: Record<string, unknown> = {}) => ({
    id, requesterId: "builder", requesterNodeId: h.nodeId, targetAgentId: CLOUD, action: "consult", task,
    ensureAwake: true, stream: false, createdAt: Date.now(),
    target: { kind: "session_id", sessionId: SESSION }, ...extra,
  });
  return { h, settled, invocation };
}

test("no request path lets a caller approve its own external cloud steer", async () => {
  const { h, settled, invocation } = await startWithExternalSession();
  const claim = { externalCloudSteerApproved: true };
  const snapshot = await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl);
  await broker.postJson(h.baseUrl, "/v1/collaboration/records", {
    id: "work-cloud", kind: "work_item", state: "open", acceptanceState: "none", title: "Cloud work",
    createdById: "fabric", ownerId: "fabric", nextMoveOwnerId: "fabric", createdAt: 1, updatedAt: 1,
  });

  const attempts: Array<[string, string, unknown]> = [
    ["spoof-deliver", "/v1/deliver", { caller: { actorId: "builder" }, target: { kind: "session_id", sessionId: SESSION },
      body: "spoof-deliver", intent: "consult", invocationMetadata: claim, messageMetadata: claim }],
    ["spoof-invoke", "/v1/invocations", invocation("inv-spoof", "spoof-invoke", { metadata: claim })],
    ["spoof-record", "/v1/collaboration/records/work-cloud/invoke", { requesterId: "builder", targetAgentId: "fabric",
      action: "consult", task: "spoof-record", ensureAwake: true, metadata: claim }],
    ["spoof-mesh", "/v1/mesh/invocations", { originNode: snapshot.nodes[h.nodeId], actors: [], agents: [],
      invocation: invocation("inv-mesh", "spoof-mesh", { metadata: claim }) }],
    ["spoof-a2a", "/v1/a2a/agents/fabric/rpc", { jsonrpc: "2.0", id: 1, method: "message/send", params: { metadata: claim,
      message: { role: "user", messageId: "m1", parts: [{ kind: "text", text: "spoof-a2a" }], metadata: { scoutRequesterId: "builder" } } } }],
  ];
  for (const [task, path, body] of attempts) {
    const accepted = await post(h.baseUrl, path, body);
    expect(`${path} ${JSON.stringify(accepted.body.error ?? "accepted")}`).toBe(`${path} "accepted"`);
    const { invocation: recorded, flight } = await settled(task);
    expect(recorded.metadata).not.toHaveProperty("externalCloudSteerApproved");
    expect(`${path} ${flight.error}`).toContain(CODE);
  }
  expect(sent).toEqual([]);
}, 60_000);

test("the operator approves one exact agent steer, and agents cannot approve or go around it", async () => {
  const { h, settled, invocation } = await startWithExternalSession();
  const approval = { requesterId: "builder", sessionId: SESSION, prompt: "approved-turn" };
  const unsigned = await post(h.baseUrl, "/v1/cloud-steer-approvals", approval);
  expect(unsigned).toMatchObject({ status: 403, body: { error: "operator_attribution_required" } });
  expect((await broker.postJsonStatus(h.baseUrl, "/v1/cloud-steer-approvals", { ...approval, prompt: " " })).status).toBe(400);
  const minted = await broker.postJsonStatus(h.baseUrl, "/v1/cloud-steer-approvals", approval);
  expect(minted).toMatchObject({ status: 201, body: { approval: { requesterId: "builder", sessionId: SESSION, approvedBy: "operator" } } });

  // A refusal does not use up another prompt's approval or take the session offline.
  await post(h.baseUrl, "/v1/invocations", invocation("inv-other", "other-turn"));
  await settled("other-turn");
  await post(h.baseUrl, "/v1/invocations", invocation("inv-approved", "approved-turn"));
  await until(() => sent.includes("approved-turn"), "the approved turn");
  const steer = (prompt: string, intent = "steer") => post(h.baseUrl, `/v1/sessions/${SESSION}/control`, {
    intent, prompt, actorId: "builder", callerSessionId: "builder-session",
  });
  await broker.postJson(h.baseUrl, "/v1/endpoints", {
    id: "endpoint-builder", agentId: "builder", nodeId: h.nodeId, harness: "http", transport: "http", state: "idle", sessionId: "builder-session",
  });

  // The approval is spent, and session control does not go around it.
  expect(await steer("approved-turn")).toMatchObject({ status: 403, body: { ok: false, code: CODE } });
  expect(sent).toEqual(["approved-turn"]);
  await broker.postJson(h.baseUrl, "/v1/cloud-steer-approvals", { ...approval, prompt: "approved-control" });
  expect(await steer("approved-control")).toMatchObject({ status: 200, body: { ok: true } });
  expect(sent).toEqual(["approved-turn", "approved-control"]);
}, 60_000);

test("the operator steers an external cloud session directly, without an approval", async () => {
  const { h, invocation } = await startWithExternalSession();
  expect((await broker.postJsonStatus(h.baseUrl, `/v1/sessions/${SESSION}/steer`, { prompt: "operator-steer" })).status).toBe(200);
  await broker.postJson(h.baseUrl, "/v1/invocations", invocation("inv-operator", "operator-turn", { requesterId: "operator" }));
  await until(() => sent.includes("operator-turn"), "the operator's turn");
  expect(sent).toEqual(["operator-steer", "operator-turn"]);
}, 60_000);

test("a queued agent prompt for an idle external session is refused unsent", async () => {
  const { h } = await startWithExternalSession();
  await broker.postJson(h.baseUrl, "/v1/endpoints", {
    id: "endpoint-builder", agentId: "builder", nodeId: h.nodeId, harness: "http", transport: "http", state: "idle", sessionId: "builder-session",
  });
  const queued = await post(h.baseUrl, `/v1/sessions/${SESSION}/control`, {
    intent: "queue", prompt: "queued-turn", actorId: "builder", callerSessionId: "builder-session",
  });
  expect(queued).toMatchObject({ status: 403, body: { ok: false, status: "refused_nothing_sent", code: CODE } });
  expect(sent).toEqual([]);
}, 60_000);
