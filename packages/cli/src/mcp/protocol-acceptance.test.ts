import { required } from "../lib/shared/errors.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_MCP_META_KEY,
  CHECKPOINT_REVIEW_SCHEMA,
  CHECKPOINT_SCHEMA,
  CHECKPOINT_SHOW_MEDIA_TYPE,
  SCOUT_TASKS_CAPABILITY,
  deriveCheckpointMissingFlags,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type ScoutCheckpoint,
} from "@openscout/protocol";
import {
  buildRuntimeCapabilityMatrixSnapshot,
  selectVerifiedMcpEventDescriptor,
} from "../../../runtime/src/capability-matrix.ts";
import { discoverConfiguredMcpServers } from "../../../runtime/src/mcp-discovery.ts";
import { BrokerA2AService } from "../../../runtime/src/broker-a2a-service.ts";
import { BrokerRequestReceipts } from "../../../runtime/src/broker-request-receipts.ts";
import { BrokerShowStore } from "../../../runtime/src/broker-show-store.ts";
import { handleShowRoute } from "../../../runtime/src/broker-shows-http.ts";
import { BrokerTaskService } from "../../../runtime/src/broker-tasks.ts";
import {
  HubRecipient,
  consumeHubMcpEvent,
  publishMcpEventToHub,
  type McpEventHubBinding,
  type McpEventHubSubscription,
} from "../../../runtime/src/hub/index.ts";
import { CoreHttpAdapter } from "../../../mesh-extension/src/core-http-mcp.ts";
import { validateRegistryServerDescriptor } from "../../../../scripts/check-mcp-install.ts";
import { resolveLocalMcpProfile } from "./local-tool-profile.ts";
import { createScoutMcpServer } from "./scout-mcp.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await required(cleanup.pop(), "cleanup")();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("cross-lane acceptance: Distribution, MCP Client, Events & Hub, strict A2A 1.0, Generative UI, and MCP Server waiting reply", async () => {
  const root = makeTempDir("scout-proto-acceptance-");

  // ── Lane 6: Distribution ──────────────────────────────────────────────
  const serverJson = JSON.parse(readFileSync(join(REPO_ROOT, "packages/cli/server.json"), "utf8"));
  const cliPkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages/cli/package.json"), "utf8"));
  const distCheck = validateRegistryServerDescriptor(serverJson, cliPkg, { defaultCurrentDirectory: REPO_ROOT });
  expect(distCheck.ok).toBe(true);
  expect(distCheck.remoteUrl).toBe("https://mcp.openscout.app");

  // ── Lane 2: MCP Client — discover an events-only stdio server (0 tools) ─
  const fixturePath = join(root, "events-only-mcp.mjs");
  writeFileSync(fixturePath, `
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-11-25",
            serverInfo: { name: "events-fixture", version: "1.0.0" },
            capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
          },
        }) + "\\n");
        return;
      }
      if (msg.method === "events/list") {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            events: [{ name: "ci.checkpoint.ready", description: "Checkpoint ready for review", delivery: ["poll"] }],
          },
        }) + "\\n");
        return;
      }
      if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "Method not found" },
        }) + "\\n");
      }
    });
  `);

  const discovered = await discoverConfiguredMcpServers({
    servers: [{
      id: "ci-events",
      command: process.execPath,
      args: [fixturePath],
    }],
  });
  expect(discovered.warnings).toEqual([]);
  const matrix = buildRuntimeCapabilityMatrixSnapshot({
    inputs: discovered.inputs,
  });
  const verifiedEvent = selectVerifiedMcpEventDescriptor(matrix, {
    serverId: "ci-events",
    eventName: "ci.checkpoint.ready",
  });
  expect(verifiedEvent).toMatchObject({
    serverId: "ci-events",
    eventName: "ci.checkpoint.ready",
    delivery: ["poll"],
    untrustedExternalContent: true,
  });

  // ── Lane 3: Events & Hub — publish, lose ack, retry with 1 effect ─────
  const credential = "oshp_" + "b".repeat(64);
  const subSecret = "oshr_" + "c".repeat(64);
  const subAccess = "osha_" + "c".repeat(64);
  const binding: McpEventHubBinding = {
    id: "ci.checkpoints",
    serverId: required(verifiedEvent, "verifiedEvent").serverId,
    eventName: required(verifiedEvent, "verifiedEvent").eventName,
    delivery: "poll",
    topic: "reviews",
  };
  const subscription: McpEventHubSubscription = {
    id: "sub-reviewer",
    topic: "reviews",
    bindingId: binding.id,
    eventName: binding.eventName,
    destination: "review:reviewer",
  };

  let ackLostOnce = true;
  let seq = 0;
  const firstAckAt = 1_700_000_001_000;
  const hubEvents = new Map<string, { id: string; body: string; created: number; ackedAt: number | null }>();
  const hubSend = async (url: string, init: RequestInit): Promise<Response> => {
    const path = url.split("/v1/hub/")[1];
    if (path === "events") {
      const key = new Headers(init.headers).get("idempotency-key") ?? "";
      const existing = hubEvents.get(key);
      if (existing) return Response.json({ id: existing.id }, { status: 200 });
      const created = ++seq;
      hubEvents.set(key, { id: `hev_${created}`, body: String(init.body), created, ackedAt: null });
      return Response.json({ id: `hev_${created}` }, { status: 202 });
    }
    if (path === "renew") {
      return Response.json({ access: subAccess, expires: Date.now() + 60_000 });
    }
    if (path === "pending") {
      const events = [...hubEvents.values()]
        .filter((e) => e.ackedAt === null)
        .map((e) => ({ id: e.id, source: binding.id, topic: "reviews", created: e.created, payload: JSON.parse(e.body) }));
      return Response.json({ events });
    }
    if (path === "ack") {
      const parsed = JSON.parse(String(init.body)) as { id: string };
      for (const e of hubEvents.values()) {
        if (e.id === parsed.id && e.ackedAt === null) e.ackedAt = firstAckAt;
      }
      if (ackLostOnce) {
        ackLostOnce = false;
        throw new Error("simulated lost ack response");
      }
      return Response.json({ acknowledged: firstAckAt });
    }
    return new Response(null, { status: 404 });
  };

  const published = await publishMcpEventToHub({
    credential,
    binding,
    source: required(verifiedEvent, "verifiedEvent"),
    event: { eventId: "evt-9001", name: "ci.checkpoint.ready" },
    authorize: () => "allow",
    send: hubSend,
  });
  expect(published.hubEventId).toBe("hev_1");

  const receipts = new BrokerRequestReceipts(join(root, "receipts.json"));
  const recipient = new HubRecipient(subSecret, hubSend);
  const deliveredEffects: Array<{ destination: string; reference: string }> = [];

  // First pull: effect runs once, ack network response is lost -> acknowledged: false.
  const firstBatch = (await recipient.pending()).events;
  expect(firstBatch).toHaveLength(1);
  const firstAttempt = await consumeHubMcpEvent({
    delivery: firstBatch[0],
    subscription,
    receipts,
    recipient,
    effect: async ({ destination, reference }) => {
      deliveredEffects.push({ destination, reference });
      return { ok: true };
    },
  });
  expect(firstAttempt.acknowledged).toBe(false);
  expect(deliveredEffects).toHaveLength(1);

  // Replay of the same delivery confirms the original acknowledgment without repeating the effect.
  const replayed = await consumeHubMcpEvent({
    delivery: firstBatch[0],
    subscription,
    receipts,
    recipient,
    effect: async ({ destination, reference }) => {
      deliveredEffects.push({ destination, reference });
      return { ok: true };
    },
  });
  expect(replayed.acknowledged).toBe(true);
  expect(deliveredEffects).toHaveLength(1);

  // ── Lanes 4 & 5: Strict A2A 1.0 + Live Show Store + Generative UI ────
  const flights = new Map<string, FlightRecord>();
  const invocations = new Map<string, InvocationRequest>();
  const reviewerAgent = {
    id: "reviewer",
    kind: "agent" as const,
    definitionId: "reviewer",
    displayName: "Reviewer",
    handle: "reviewer",
    labels: ["review"],
    metadata: {},
    agentClass: "general" as const,
    capabilities: ["chat" as const, "invoke" as const],
    wakePolicy: "on_demand" as const,
    homeNodeId: "node-accept",
    authorityNodeId: "node-accept",
    advertiseScope: "local" as const,
  };
  let a2aIdSeq = 0;
  const a2aService = new BrokerA2AService({
    nodeId: "node-accept",
    brokerUrl: "http://127.0.0.1:0",
    runtime: {
      snapshot: () => ({
        nodes: {},
        actors: {},
        agents: { reviewer: reviewerAgent },
        endpoints: {},
        conversations: {},
        messages: {},
        flights: Object.fromEntries(flights),
        invocations: Object.fromEntries(invocations),
        deliveries: {},
        bindings: {},
        readCursors: {},
        collaborationRecords: {},
      }),
      agent: (id) => (id === "reviewer" ? reviewerAgent : undefined),
    },
    activeInvocationTasks: { has: () => false },
    knownInvocations: invocations,
    createId: (prefix) => `${prefix}-${++a2aIdSeq}`,
    loadRegisteredLocalAgentBindings: async () => [{
      actor: { id: "reviewer", kind: "agent", displayName: "Reviewer", handle: "reviewer", labels: ["review"], metadata: {} },
      agent: reviewerAgent,
      endpoint: {
        id: "ep-reviewer",
        agentId: "reviewer",
        nodeId: "node-accept",
        harness: "codex",
        transport: "codex_app_server",
        state: "idle",
      },
    }],
    acceptInvocation: async (invocation) => {
      invocations.set(invocation.id, invocation);
      const flight: FlightRecord = {
        id: "flt-review-1",
        invocationId: invocation.id,
        requesterId: invocation.requesterId,
        targetAgentId: invocation.targetAgentId,
        state: "waiting",
        summary: "Waiting for operator checkpoint review.",
        startedAt: 1_700_000_002_000,
      };
      flights.set(flight.id, flight);
      return flight;
    },
    dispatchInvocation: async () => {},
    recordFlight: async (flight) => {
      flights.set(flight.id, flight);
    },
  });

  const showStore = new BrokerShowStore(join(root, "shows"), "node-accept");
  const headOid = "1234567890abcdef1234567890abcdef12345678";
  const subject: ScoutCheckpoint["subject"] = {
    vcs: "git",
    objectFormat: "sha1",
    head: headOid,
    base: "abcdef1234567890abcdef1234567890abcdef12",
    remotes: ["github.com/example/scout"],
    branch: "feat/mcp-live-wiring",
    dirty: false,
  };
  const checks: ScoutCheckpoint["checks"] = [{
    command: "bun test",
    cwd: "packages/cli",
    exitCode: 0,
    revision: headOid,
    evidence: "observed",
    durationMs: 210,
  }];
  const validCheckpoint: ScoutCheckpoint = {
    schema: CHECKPOINT_SCHEMA,
    createdAt: 1_700_000_002_500,
    subject,
    checks,
    assets: [],
    source: {
      kind: "session",
      harness: "codex",
      nativeSessionId: "ses-accept-1",
      model: "codex",
    },
    note: "Private note that must never leak to portable projections.",
    missing: deriveCheckpointMissingFlags(subject, checks),
  };

  // Real local node:http server serving strict A2A 1.0 + BrokerShowStore routes.
  const httpServer = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
    const url = new URL(req.url ?? "/", origin);
    Object.assign(req, { transportContext: { transport: "loopback", operator: true } });
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/v1/node") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "node-accept" }));
      return;
    }
    if (url.pathname === "/v1/a2a/agents/reviewer/agent-card.json") {
      const versionHeader = req.headers["a2a-version"];
      const version = (Array.isArray(versionHeader) ? versionHeader[0] : versionHeader)?.trim() || undefined;
      const card = await a2aService.agentCardForRequest(origin, "reviewer", version ? { kind: "local", protocolVersion: version } : undefined);
      res.writeHead(card ? 200 : 404, { "content-type": "application/json" });
      res.end(card ? JSON.stringify(card) : "");
      return;
    }
    if (url.pathname === "/v1/a2a/agents/reviewer/rpc" && req.method === "POST") {
      const versionHeader = req.headers["a2a-version"];
      const version = (Array.isArray(versionHeader) ? versionHeader[0] : versionHeader)?.trim() || undefined;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const rpcResult = await a2aService.handleJsonRpc(body, origin, "reviewer", version ? { kind: "local", protocolVersion: version } : undefined);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(rpcResult));
      return;
    }
    if (url.pathname.startsWith("/v1/shows")) {
      await handleShowRoute(req, res, url, {
        store: showStore,
        snapshot: () => ({ agents: { reviewer: reviewerAgent }, endpoints: {} }),
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen) => httpServer.listen(0, "127.0.0.1", resolveListen));
  cleanup.push(() => new Promise<void>((resolveClose) => httpServer.close(() => resolveClose())));
  const brokerBaseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;

  // Exercise strict A2A 1.0 card discovery + SendMessage + GetTask reconnect.
  const strictCardRes = await fetch(`${brokerBaseUrl}/v1/a2a/agents/reviewer/agent-card.json`, {
    headers: { "A2A-Version": "1.0" },
  });
  expect(strictCardRes.status).toBe(200);
  const strictCard = await strictCardRes.json() as Record<string, unknown>;
  expect("protocolVersion" in strictCard).toBe(false);
  expect("url" in strictCard).toBe(false);
  expect("metadata" in strictCard).toBe(false);
  const strictIface = (strictCard.supportedInterfaces as Array<{ url: string; protocolBinding: string; protocolVersion: string }>)[0];
  expect(strictIface.protocolVersion).toBe("1.0");

  const sendRes = await fetch(strictIface.url, {
    method: "POST",
    headers: { "content-type": "application/json", "A2A-Version": "1.0" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "a2a-1",
      method: "SendMessage",
      params: {
        message: {
          role: "ROLE_USER",
          messageId: "m-1",
          parts: [{ text: `Review checkpoint from ${published.hubEventId}` }],
        },
      },
    }),
  });
  const sendRpc = await sendRes.json() as { result: { task: Record<string, unknown> } };
  const taskId = sendRpc.result.task.id as string;
  expect(taskId).toBe("flt-review-1");
  expect(sendRpc.result.task.metadata).toEqual({ scoutInvocationId: expect.any(String) });

  // Reconnect using the exact same taskId.
  const getTaskRes = await fetch(strictIface.url, {
    method: "POST",
    headers: { "content-type": "application/json", "A2A-Version": "1.0" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "a2a-2",
      method: "GetTask",
      params: { id: taskId },
    }),
  });
  const getTaskRpc = await getTaskRes.json() as { result: Record<string, unknown> };
  expect(getTaskRpc.result.id).toBe(taskId);
  expect((getTaskRpc.result.status as { state: string }).state).toBe("TASK_STATE_INPUT_REQUIRED");
  expect(getTaskRpc.result.metadata).toEqual({ scoutInvocationId: expect.any(String) });

  // Publish real validated checkpoint to BrokerShowStore via POST /v1/shows.
  const showRes = await fetch(`${brokerBaseUrl}/v1/shows`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      checkpoint: validCheckpoint,
      title: "Protocol integration checkpoint",
      caption: "All checks green at HEAD.",
      caller: { actorId: "reviewer", currentDirectory: REPO_ROOT },
    }),
  });
  expect(showRes.status).toBe(201);
  const createdShow = await showRes.json() as { show: { id: string; kind: string; mediaType: string } };
  expect(createdShow.show.mediaType).toBe(CHECKPOINT_SHOW_MEDIA_TYPE);

  // Verify `lean` profile stays at 5 tools (does NOT expose checkpoint_review).
  const leanServer = createScoutMcpServer({
    defaultCurrentDirectory: REPO_ROOT,
    profile: resolveLocalMcpProfile("lean"),
    env: { OPENSCOUT_BROKER_URL: brokerBaseUrl },
    dependencies: { resolveBrokerUrl: () => brokerBaseUrl },
  });
  const [leanClientTx, leanServerTx] = InMemoryTransport.createLinkedPair();
  const leanClient = new Client({ name: "lean-check", version: "1.0.0" });
  await Promise.all([leanServer.connect(leanServerTx), leanClient.connect(leanClientTx)]);
  cleanup.push(async () => { await leanClient.close(); await leanServer.close(); });
  const leanTools = (await leanClient.listTools()).tools.map((t) => t.name);
  expect(leanTools).toHaveLength(6);
  expect(leanTools).not.toContain("checkpoint_review");

  // Verify `apps` profile exposes live-wired `checkpoint_review` backed by BrokerShowStore.
  const appsServer = createScoutMcpServer({
    defaultCurrentDirectory: REPO_ROOT,
    profile: resolveLocalMcpProfile("lean,apps"),
    env: { OPENSCOUT_BROKER_URL: brokerBaseUrl },
    dependencies: { resolveBrokerUrl: () => brokerBaseUrl },
  });
  const [appsClientTx, appsServerTx] = InMemoryTransport.createLinkedPair();
  const appsClient = new Client({ name: "review-client", version: "1.0.0" });
  await Promise.all([appsServer.connect(appsServerTx), appsClient.connect(appsClientTx)]);
  cleanup.push(async () => { await appsClient.close(); await appsServer.close(); });

  // Call WITH explicit A2UI 1.0 Basic Catalog offer -> gets text + structuredContent + A2UI messages.
  const withUi = await appsClient.request({
    method: "tools/call",
    params: {
      name: "checkpoint_review",
      arguments: { showId: createdShow.show.id },
      _meta: {
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: {
            "org.a2ui/ui": {
              rendererCapabilities: {
                "1.0": { supportedCatalogIds: [A2UI_BASIC_CATALOG_ID] },
              },
            },
          },
        },
      },
    },
  }, CallToolResultSchema);
  expect(withUi.isError).not.toBe(true);
  expect((withUi.structuredContent as { schema: string; revision: { head: string } }).schema).toBe(CHECKPOINT_REVIEW_SCHEMA);
  expect((withUi.structuredContent as { revision: { head: string } }).revision.head).toBe(headOid);
  expect(JSON.stringify(withUi)).not.toContain("Private note");
  const a2uiMeta = (withUi._meta as Record<string, { messages?: unknown[] }> | undefined)?.[A2UI_MCP_META_KEY];
  expect(Array.isArray(a2uiMeta?.messages) && a2uiMeta.messages.length > 0).toBe(true);

  // Call WITHOUT UI extension offer -> identical text + structuredContent, no A2UI metadata.
  const withoutUi = await appsClient.callTool({
    name: "checkpoint_review",
    arguments: { showId: createdShow.show.id },
  });
  expect(withoutUi.isError).not.toBe(true);
  expect(withoutUi.content).toEqual(withUi.content);
  expect(withoutUi.structuredContent).toEqual(withUi.structuredContent);
  expect((withoutUi._meta as Record<string, unknown> | undefined)?.[A2UI_MCP_META_KEY]).toBeUndefined();

  // ── Lane 1: MCP Server — portable HTTP reply with waitingOn -> resume -> close once ─
  const convId = "conv-accept-1";
  const askMsgId = "msg-ask-1";
  const taskInvId = "inv-accept-1";
  const taskFlightId = "flt-accept-1";
  const taskState = { value: "running" as FlightRecord["state"] };
  const taskInvocation: InvocationRequest = {
    id: taskInvId,
    requestId: "req-ask-1",
    requesterId: "originator",
    requesterNodeId: "node-accept",
    targetNodeId: "node-accept",
    targetAgentId: "reviewer",
    action: "consult",
    task: "Review checkpoint and request approval before closing.",
    conversationId: convId,
    messageId: askMsgId,
    ensureAwake: false,
    stream: false,
    createdAt: 1_700_000_003_000,
    origin: { source: "verified" },
    metadata: { completion: { mode: "explicit" } },
  };
  const currentTaskFlight = (): FlightRecord => ({
    id: taskFlightId,
    invocationId: taskInvId,
    requesterId: "originator",
    targetAgentId: "reviewer",
    state: taskState.value,
    startedAt: 1_700_000_003_001,
  });

  const postedReplies: Array<Record<string, unknown>> = [];
  const taskService = new BrokerTaskService({
    nodeId: "node-accept",
    operatorActorId: "operator",
    snapshot: () => ({
      nodes: {},
      actors: {},
      agents: { reviewer: reviewerAgent },
      endpoints: {},
      conversations: {
        [convId]: {
          id: convId,
          kind: "direct",
          title: "accept",
          visibility: "private",
          shareMode: "local",
          authorityMode: "local",
          participantIds: ["originator", "reviewer", "operator"],
          createdAt: 1_700_000_003_000,
        },
      },
      messages: {},
      bindings: {},
      flights: { [taskFlightId]: currentTaskFlight() },
      invocations: { [taskInvId]: taskInvocation },
      deliveries: {},
    }),
    invocation: (id: string) => (id === taskInvId ? taskInvocation : undefined),
    flight: (id: string) => (id === taskFlightId ? currentTaskFlight() : undefined),
    currentFlight: (id: string) => (id === taskInvId ? currentTaskFlight() : undefined),
    now: () => Date.now(),
    postMessage: async (message: MessageRecord) => {
      const completionReply = (message.metadata as { completionReply?: { kind?: string; waitingOn?: unknown } } | undefined)?.completionReply;
      if (taskState.value === "completed") {
        throw new Error("task_already_closed");
      }
      postedReplies.push({ body: message.body, completionReply });
      if (completionReply?.kind === "blocked") {
        taskState.value = "waiting";
      } else if (completionReply?.kind === "final") {
        taskState.value = "completed";
      }
      return { ok: true, id: message.id, state: taskState.value };
    },
    deliver: async () => ({ ok: true }),
    forward: async () => { throw new Error("unexpected forward"); },
    lookupDurableInvocation: async () => null,
    cancelPlaceholder: async () => {},
  } as unknown as ConstructorParameters<typeof BrokerTaskService>[0]);

  const capturedBodies: Array<Record<string, unknown>> = [];
  const portableAdapter = new CoreHttpAdapter({
    client: {
      origin: brokerBaseUrl,
      request: async (path: string, body?: unknown) => {
        if (path === "/v1/node") {
          return { id: "node-accept", capabilities: [SCOUT_TASKS_CAPABILITY] };
        }
        if (path === "/v1/messages/reply") {
          const payload = body as Record<string, unknown>;
          capturedBodies.push(payload);
          return await taskService.reply({
            requestId: String(payload.requestId),
            senderId: String(payload.senderId ?? "reviewer"),
            ref: String(payload.ref),
            body: String(payload.body),
            ...(payload.progress ? { progress: true } : {}),
            ...(payload.failed ? { failed: true } : {}),
            ...(payload.waitingOn ? { waitingOn: payload.waitingOn as Parameters<typeof taskService.reply>[0]["waitingOn"] } : {}),
          });
        }
        return {};
      },
    } as unknown as ConstructorParameters<typeof CoreHttpAdapter>[0]["client"],
    principal: {
      kind: "agent_token",
      id: "tok-accept",
      ownerKey: "owner-accept",
      node: "node-accept",
      agentId: "reviewer",
    },
  });

  // 1. Worker asks operator for review via portable HTTP MCP reply -> stays waiting (NOT completed).
  await portableAdapter.call("reply", {
    ref: taskInvId,
    body: `Please approve checkpoint ${createdShow.show.id}.`,
    waitingOn: { kind: "review", summary: "Approve checkpoint review before closing?" },
  });
  expect(capturedBodies[0]?.waitingOn).toEqual({
    kind: "review",
    summary: "Approve checkpoint review before closing?",
  });
  expect(postedReplies[0]?.completionReply).toMatchObject({
    kind: "blocked",
    waitingOn: { kind: "review", summary: "Approve checkpoint review before closing?" },
  });
  expect(taskState.value).toBe("waiting");

  // 2. Operator approves -> worker resumes and finishes once.
  taskState.value = "running";
  await portableAdapter.call("reply", {
    ref: taskInvId,
    body: "Checkpoint approved and closed.",
  });
  expect(postedReplies[1]?.completionReply).toMatchObject({ kind: "final" });
  expect<string>(taskState.value).toBe("completed");

  // 3. A second final reply cannot re-close an already completed task.
  await expect(portableAdapter.call("reply", {
    ref: taskInvId,
    body: "Duplicate final reply.",
  })).rejects.toThrow("task_already_closed");
  expect(postedReplies).toHaveLength(2);
});
