import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScoutMcpServer } from "../../cli/src/mcp/scout-mcp.ts";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test.ts";
import { buildMeshInvocationBundle, forwardMeshInvocation } from "./mesh-forwarding.js";
import type { RuntimeSnapshot } from "@openscout/protocol";

const broker = createBrokerDaemonTestHarness();
const savedBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
afterEach(() => {
  if (savedBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
  else process.env.OPENSCOUT_BROKER_URL = savedBrokerUrl;
});

test("MCP origin claims and trace context survive creation and HTTP mesh forwarding on isolated brokers", async () => {
  const source = await broker.startBroker();
  const destination = await broker.startBroker();
  process.env.OPENSCOUT_BROKER_URL = source.baseUrl;
  const agent = { id: "origin-test-worker", kind: "agent", definitionId: "origin-test-worker", displayName: "Origin test worker",
    agentClass: "general", capabilities: ["chat", "invoke"], wakePolicy: "manual", homeNodeId: source.nodeId,
    authorityNodeId: source.nodeId, advertiseScope: "local" };
  await broker.postJson(source.baseUrl, "/v1/agents", agent);
  const mailbox = await broker.postJson<{ sessionId: string }>(source.baseUrl, "/v1/external-sessions/attach", { ownerId: agent.id, nativeSessionId: "fixture-worker" });
  // A shared transport on the requester must not become the asking session.
  await broker.postJson(source.baseUrl, "/v1/endpoints", { id: "shared-transport", agentId: "operator", nodeId: source.nodeId,
    harness: "bridge", transport: "http", sessionId: "shared-mcp-transport", state: "idle", metadata: {} });
  let captured: Record<string, unknown> | undefined;
  const originalFetch = globalThis.fetch;
  async function ask(env: NodeJS.ProcessEnv, body: string, extra: Record<string, unknown> = {}) {
    const server = createScoutMcpServer({ env: { ...env, OPENSCOUT_BROKER_URL: source.baseUrl }, defaultCurrentDirectory: source.controlHome,
      // Production MCP never resolves to the unsigned operator; it names the session's agent.
      dependencies: { resolveSenderId: async () => "origin-test-caller", loadMeshOverview: async () => { throw new Error("not needed"); } } });
    const client = new Client({ name: "origin-test", version: "1" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== new URL(source.baseUrl).origin) throw new Error("Unexpected runtime in origin fixture");
      if (url.pathname === "/v1/deliver" && typeof init?.body === "string") captured = JSON.parse(init.body);
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const receipt = await client.callTool({ name: "ask", arguments: { targetSessionId: mailbox.sessionId, body, replyMode: "none", ...extra } });
      expect(receipt.isError).toBeFalsy();
      const data = receipt.structuredContent as { ok: boolean; ids: { invocationId: string } };
      expect(data.ok).toBe(true);
      const state = await broker.readSnapshot<RuntimeSnapshot>(source.baseUrl);
      return state.invocations[data.ids.invocationId]!;
    } finally {
      globalThis.fetch = originalFetch;
      await client.close();
      await server.close();
    }
  }
  const claimed = await ask({ CODEX_THREAD_ID: "origin-native-thread" }, "claimed caller", {
    requestId: "origin-http-trace-retry", traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
  });
  expect(captured).toBeDefined();
  const { traceparent: _correlation, ...command } = captured!;
  const acceptedSnapshot = await broker.readSnapshot<RuntimeSnapshot>(source.baseUrl);
  const originalFlight = Object.values(acceptedSnapshot.flights).find(flight => flight.invocationId === claimed.id)!;
  for (const header of [`00-${"c".repeat(32)}-${"d".repeat(16)}-01`, undefined, `00-${"e".repeat(32)}-${"f".repeat(16)}-01`]) {
    const response = await originalFetch(`${source.baseUrl}/v1/deliver`, {
      method: "POST", headers: { "content-type": "application/json", ...(header ? { traceparent: header } : {}) },
      body: JSON.stringify(command),
    });
    expect(response.status).toBe(202);
    const receipt = await response.json() as { flight?: { id: string; invocationId: string } };
    expect(receipt.flight?.invocationId).toBe(claimed.id);
    expect(receipt.flight?.id).toBe(originalFlight.id);
    const snapshot = await broker.readSnapshot<RuntimeSnapshot>(source.baseUrl);
    expect(snapshot.invocations[claimed.id]).toEqual(claimed);
  }
  expect(claimed.origin.source).toBe("claimed");
  expect(claimed.origin.sessionAddress).toMatch(/^sess\.[0-9a-f]{20}@/);
  expect(claimed.trace?.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(claimed.trace?.spanId).toMatch(/^[0-9a-f]{16}$/);
  await broker.postJson(source.baseUrl, "/v1/endpoints", { id: "observed-caller", agentId: "operator", nodeId: source.nodeId,
    harness: "codex", transport: "codex_app_server", sessionId: "origin-native-thread", state: "active",
    metadata: { nativeSessionId: "origin-native-thread" } });
  const parentState = await broker.waitFor(() => broker.readSnapshot<RuntimeSnapshot>(source.baseUrl),
    state => Object.values(state.flights).some(flight => flight.invocationId === claimed.id && flight.state === "waiting"));
  const parentFlight = Object.values(parentState.flights).find(flight => flight.invocationId === claimed.id)!;
  const runningParent = { ...parentFlight, state: "running", metadata: { ...parentFlight.metadata,
    sessionTrace: [{ sessionId: "origin-native-thread", endpointId: "observed-caller", startedAt: Date.now(), lastAcknowledgedAt: Date.now() }],
    dispatchAck: { sessionId: "origin-native-thread", endpointId: "observed-caller", acknowledgedAt: Date.now() } } };
  await broker.postJson(source.baseUrl, "/v1/flights", runningParent);
  const child = await ask({ CODEX_THREAD_ID: "origin-native-thread", TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01" }, "nested caller");
  expect(child.origin).toMatchObject({ source: "claimed", runningFlightId: parentFlight.id });
  expect(child.trace).toMatchObject({ traceId: claimed.trace!.traceId, parentSpanId: claimed.trace!.spanId });
  expect(child.metadata?.completionRelation).toBeUndefined();
  await broker.postJson(source.baseUrl, "/v1/flights", { ...runningParent, state: "completed", output: "Parent finished independently.", completedAt: Date.now() });
  const finished = await broker.readSnapshot<RuntimeSnapshot>(source.baseUrl);
  expect(finished.flights[parentFlight.id]?.state).toBe("completed");
  expect(Object.values(finished.flights).find(flight => flight.invocationId === child.id)?.completedAt).toBeUndefined();
  const claude = await ask({ CLAUDE_CODE_SESSION_ID: "origin-claude-session" }, "Claude caller");
  expect(claude.origin.source).toBe("claimed");
  expect(claude.origin.sessionAddress).toMatch(/^sess\.[0-9a-f]{20}@/);
  const unknown = await ask({ TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01" }, "unknown caller");
  expect(unknown.origin).toEqual({ source: "unknown" });
  expect(unknown.trace).toMatchObject({ traceId: "1".repeat(32), parentSpanId: "2".repeat(16) });
  const state = await broker.readSnapshot<RuntimeSnapshot>(source.baseUrl);
  const bundle = buildMeshInvocationBundle(state, state.nodes[source.nodeId]!, child);
  // The same ask is received by the node that owns this fixture's target.
  bundle.agents = bundle.agents.map(item => item.id === agent.id ? { ...item, homeNodeId: destination.nodeId, authorityNodeId: destination.nodeId } : item);
  expect(bundle.invocation.trace?.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(bundle.invocation.trace?.spanId).toMatch(/^[0-9a-f]{16}$/);
  expect(bundle.invocation.trace?.parentSpanId).toMatch(/^[0-9a-f]{16}$/);
  const forwarded = await forwardMeshInvocation(destination.baseUrl, bundle, {
    peerFetch: (base, path, init) => fetch(base + path, init),
  });
  expect(forwarded.ok).toBe(true);
  const received = await broker.readSnapshot<RuntimeSnapshot>(destination.baseUrl);
  expect(received.invocations[child.id]?.trace).toEqual(child.trace);
  expect(received.invocations[child.id]?.origin).toEqual(child.origin);
  const duplicate = await forwardMeshInvocation(destination.baseUrl, bundle, { peerFetch: (base, path, init) => fetch(base + path, init) });
  expect(duplicate.flight.id).toBe(forwarded.flight.id);
  expect((await broker.readSnapshot<RuntimeSnapshot>(destination.baseUrl)).invocations[child.id]?.trace).toEqual(child.trace);
}, 30_000);
