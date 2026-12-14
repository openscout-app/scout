import { BrokerAssistantClaims, protectAssistantService } from "./broker-assistant-claims.js";
import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ControlCommand,
  InvocationRequest,
  MessageRecord,
  ScoutDeliverRequest,
  ScoutDeliverResponse,
  ScoutCapabilityMatrixSnapshot,
} from "@openscout/protocol";

import {
  formatScoutBrokerUnreachableMessage,
  isBrokerConnectionRefusedError,
  maybePostJsonToActiveScoutBrokerService,
  maybeReadJsonFromActiveScoutBrokerService,
  registerActiveScoutBrokerService,
  requestScoutBrokerJson,
  requestScoutBrokerJsonWithTrace,
  type ActiveScoutBrokerService,
} from "./broker-api.js";
import type { InvocationLifecycleSummary } from "./invocation-lifecycle-read-model.js";
import { createRuntimeRegistrySnapshot } from "./registry.js";

afterEach(() => {
  registerActiveScoutBrokerService(null);
});

describe("active broker service helpers", () => {
  test("routes matching read requests to the active broker service", async () => {
    const snapshot = createRuntimeRegistrySnapshot({
      messages: {
        "msg-1": {
          id: "msg-1",
          conversationId: "conv-1",
          actorId: "actor-1",
          originNodeId: "node-1",
          class: "agent",
          body: "hello",
          visibility: "workspace",
          policy: "durable",
          createdAt: 100,
        },
      },
    });
    let feedQuery:
      | { agentId: string; limit?: number; since?: number | null; includeAcknowledged?: boolean }
      | undefined;
    let lifecycleQuery: { invocationId: string } | undefined;
    let capabilitiesQuery: { force?: boolean } | undefined;
    let conversationProjectionQuery: { limit?: number } | undefined;
    let snapshotQuery: unknown;
    let availabilityQuery:
      | { capabilityId: string; methodName?: string; requireReady?: boolean; force?: boolean }
      | undefined;

    const service: ActiveScoutBrokerService = {
      baseUrl: "http://broker.test",
      readHealth: async () => ({
        ok: true,
        nodeId: "node-1",
        meshId: "mesh-1",
        counts: {
          nodes: 1,
          actors: 0,
          agents: 0,
          conversations: 0,
          messages: 1,
          flights: 0,
          collaborationRecords: 0,
        },
      }),
      readNode: async () => ({
        id: "node-1",
        meshId: "mesh-1",
        name: "node-1",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      }),
      readSnapshot: async (query) => {
        snapshotQuery = query;
        return snapshot;
      },
      readConversationProjection: async (query) => {
        conversationProjectionQuery = query;
        return {
          projectionId: "projection-1",
          projectionVersion: 1,
          sequence: 4,
          generatedAt: 100,
          sourceFreshAt: null,
          items: [],
          total: 0,
          hasMore: false,
          engagedFeedId: null,
          identityRedirects: [],
        };
      },
      readMessages: async () => Object.values(snapshot.messages),
      readAgentBrokerFeed: async (query) => {
        feedQuery = query;
        return {
          agentId: query.agentId,
          generatedAt: 200,
          since: query.since ?? null,
          limit: query.limit ?? 100,
          cursor: null,
          status: {
            agentId: query.agentId,
            found: true,
            endpoints: [],
            activeFlightIds: [],
            pendingDeliveryIds: [],
            errorCount: 0,
            warningCount: 0,
          },
          counts: {
            items: 0,
            messages: 0,
            statuses: 0,
            invocations: 0,
            flights: 0,
            deliveries: 0,
            deliveryAttempts: 0,
            dispatches: 0,
            errors: 0,
            warnings: 0,
          },
          items: [],
        };
      },
      readInvocationLifecycle: async (query) => {
        lifecycleQuery = query;
        return {
          invocationId: query.invocationId,
          state: "completed",
        } satisfies InvocationLifecycleSummary;
      },
      executeCommand: async () => ({ ok: true }),
    };

    registerActiveScoutBrokerService(service);

    const health = await maybeReadJsonFromActiveScoutBrokerService<{
      ok: boolean;
      nodeId: string | null;
    }>("http://broker.test", "/health");
    const node = await maybeReadJsonFromActiveScoutBrokerService<{
      id: string;
    }>("http://broker.test", "/v1/node");
    const messages = await maybeReadJsonFromActiveScoutBrokerService<
      MessageRecord[]
    >("http://broker.test", "/v1/messages?limit=20");
    const agentsSnapshot = await maybeReadJsonFromActiveScoutBrokerService(
      "http://broker.test",
      "/v1/snapshot?scope=agents",
    );
    const conversationProjection = await maybeReadJsonFromActiveScoutBrokerService<{
      projectionId: string;
      sequence: number;
    }>("http://broker.test", "/v1/conversation-projection?limit=160");
    const capabilitiesSnapshot: ScoutCapabilityMatrixSnapshot = {
      generatedAt: 123,
      sources: [],
      capabilities: [],
      warnings: [],
    };
    service.readCapabilities = async (query) => {
      capabilitiesQuery = query;
      return capabilitiesSnapshot;
    };
    service.readCapabilityAvailability = async (query) => {
      availabilityQuery = query;
      return {
        decision: "deny",
        capabilityId: query.capabilityId,
        methodName: query.methodName,
        reason: "capability_missing",
        detail: "No capability matched.",
      };
    };
    const capabilities = await maybeReadJsonFromActiveScoutBrokerService<ScoutCapabilityMatrixSnapshot>(
      "http://broker.test",
      "/v1/capabilities?force=1",
    );
    const availability = await maybeReadJsonFromActiveScoutBrokerService(
      "http://broker.test",
      "/v1/capabilities/availability?capabilityId=cap%3Amissing&methodName=call&requireReady=true&force=1",
    );
    const feed = await maybeReadJsonFromActiveScoutBrokerService<{
      agentId: string;
    }>("http://broker.test", "/v1/broker/messages?agentId=agent-1&limit=5&since=50&includeAcknowledged=1");
    const lifecycle = await maybeReadJsonFromActiveScoutBrokerService<InvocationLifecycleSummary>(
      "http://broker.test",
      "/v1/invocations/inv-1/lifecycle",
    );
    const miss = await maybeReadJsonFromActiveScoutBrokerService(
      "http://elsewhere.test",
      "/health",
    );

    expect(health.handled).toBe(true);
    expect(health.handled && health.value.ok).toBe(true);
    expect(node).toEqual({
      handled: true,
      value: {
        id: "node-1",
        meshId: "mesh-1",
        name: "node-1",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      },
    });
    expect(messages.handled).toBe(true);
    expect(messages.handled && messages.value[0]?.id).toBe("msg-1");
    expect(agentsSnapshot.handled).toBe(true);
    expect(snapshotQuery).toEqual({ since: null, scope: "agents" });
    expect(conversationProjection).toEqual({
      handled: true,
      value: expect.objectContaining({ projectionId: "projection-1", sequence: 4 }),
    });
    expect(conversationProjectionQuery).toEqual({ limit: 160 });
    expect(capabilities).toEqual({
      handled: true,
      value: capabilitiesSnapshot,
    });
    expect(capabilitiesQuery).toEqual({ force: true });
    expect(availability).toEqual({
      handled: true,
      value: {
        decision: "deny",
        capabilityId: "cap:missing",
        methodName: "call",
        reason: "capability_missing",
        detail: "No capability matched.",
      },
    });
    expect(availabilityQuery).toEqual({
      capabilityId: "cap:missing",
      methodName: "call",
      requireReady: true,
      force: true,
    });
    expect(feed).toEqual({
      handled: true,
      value: expect.objectContaining({ agentId: "agent-1" }),
    });
    expect(feedQuery).toEqual({
      agentId: "agent-1",
      since: 50,
      limit: 5,
      includeAcknowledged: true,
    });
    expect(lifecycle).toEqual({
      handled: true,
      value: {
        invocationId: "inv-1",
        state: "completed",
      },
    });
    expect(lifecycleQuery).toEqual({ invocationId: "inv-1" });
    expect(miss).toEqual({ handled: false });
  });

  test("keeps multiple active broker services addressable by base URL", async () => {
    const primary: ActiveScoutBrokerService = {
      baseUrl: "http://broker-a.test",
      readHealth: async () => ({
        ok: true,
        nodeId: "node-a",
        meshId: "mesh-1",
        counts: {
          nodes: 1,
          actors: 0,
          agents: 0,
          conversations: 0,
          messages: 0,
          flights: 0,
          collaborationRecords: 0,
        },
      }),
      readNode: async () => ({
        id: "node-a",
        meshId: "mesh-1",
        name: "node-a",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      }),
      readSnapshot: async () => createRuntimeRegistrySnapshot(),
      executeCommand: async () => ({ ok: true }),
    };
    const secondary: ActiveScoutBrokerService = {
      baseUrl: "http://broker-b.test",
      readHealth: async () => ({
        ok: true,
        nodeId: "node-b",
        meshId: "mesh-1",
        counts: {
          nodes: 1,
          actors: 0,
          agents: 0,
          conversations: 0,
          messages: 0,
          flights: 0,
          collaborationRecords: 0,
        },
      }),
      readNode: async () => ({
        id: "node-b",
        meshId: "mesh-1",
        name: "node-b",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      }),
      readSnapshot: async () => createRuntimeRegistrySnapshot(),
      executeCommand: async () => ({ ok: true }),
    };

    registerActiveScoutBrokerService(primary);
    registerActiveScoutBrokerService(secondary);

    const primaryNode = await maybeReadJsonFromActiveScoutBrokerService<{
      id: string;
    }>("http://broker-a.test", "/v1/node");
    const secondaryNode = await maybeReadJsonFromActiveScoutBrokerService<{
      id: string;
    }>("http://broker-b.test", "/v1/node");

    expect(primaryNode).toEqual({
      handled: true,
      value: expect.objectContaining({ id: "node-a" }),
    });
    expect(secondaryNode).toEqual({
      handled: true,
      value: expect.objectContaining({ id: "node-b" }),
    });
  });

  test("maps write endpoints onto service commands and direct handlers", async () => {
    const commands: ControlCommand[] = [];
    const postedMessages: MessageRecord[] = [];
    const deliveredRequests: ScoutDeliverRequest[] = [];
    const invokedRequests: Array<InvocationRequest & { targetLabel?: string }> =
      [];

    const service: ActiveScoutBrokerService = {
      baseUrl: "http://broker.test",
      readHealth: async () => ({
        ok: true,
        nodeId: "node-1",
        meshId: "mesh-1",
        counts: {
          nodes: 1,
          actors: 0,
          agents: 0,
          conversations: 0,
          messages: 0,
          flights: 0,
          collaborationRecords: 0,
        },
      }),
      readNode: async () => ({
        id: "node-1",
        meshId: "mesh-1",
        name: "node-1",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      }),
      readSnapshot: async () => createRuntimeRegistrySnapshot(),
      executeCommand: async (command) => {
        commands.push(command);
        return { ok: true, kind: command.kind };
      },
      postConversationMessage: async (message) => {
        postedMessages.push(message);
        return { ok: true, messageId: message.id };
      },
      deliver: async (request) => {
        deliveredRequests.push(request);
        return {
          kind: "delivery",
          accepted: true,
          routeKind: "dm",
          conversation: {
            id: "dm.actor-1.agent-1",
            kind: "direct",
            title: "Actor One <> Agent One",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node-1",
            participantIds: ["actor-1", "agent-1"],
          },
          message: {
            id: "msg-deliver-1",
            conversationId: "dm.actor-1.agent-1",
            actorId: request.requesterId,
            originNodeId: request.requesterNodeId,
            class: "agent",
            body: request.body,
            visibility: "private",
            policy: "durable",
            createdAt: request.createdAt,
          },
          targetAgentId: request.targetAgentId,
        } satisfies ScoutDeliverResponse;
      },
      invokeAgent: async (request) => {
        invokedRequests.push(request);
        return {
          accepted: true,
          invocationId: request.id,
        };
      },
    };

    registerActiveScoutBrokerService(service);

    const actorResult = await maybePostJsonToActiveScoutBrokerService<{
      ok: boolean;
      actorId: string;
    }>("http://broker.test", "/v1/actors", {
      id: "actor-1",
      kind: "person",
      displayName: "Actor One",
    });
    const messageResult = await maybePostJsonToActiveScoutBrokerService<{
      ok: boolean;
      messageId: string;
    }>("http://broker.test", "/v1/messages", {
      id: "msg-1",
      conversationId: "conv-1",
      actorId: "actor-1",
      originNodeId: "node-1",
      class: "agent",
      body: "hello",
      visibility: "workspace",
      policy: "durable",
      createdAt: 100,
    } satisfies MessageRecord);
    const deliveryResult = await maybePostJsonToActiveScoutBrokerService<
      ScoutDeliverResponse
    >("http://broker.test", "/v1/deliver", {
      id: "deliver-1",
      requesterId: "actor-1",
      requesterNodeId: "node-1",
      body: "hello agent",
      intent: "consult",
      targetAgentId: "agent-1",
      createdAt: 101,
    } satisfies ScoutDeliverRequest);
    const invocationResult = await maybePostJsonToActiveScoutBrokerService<{
      accepted: boolean;
      invocationId: string;
    }>("http://broker.test", "/v1/invocations", {
      id: "inv-1",
      requesterId: "actor-1",
      requesterNodeId: "node-1",
      targetAgentId: "agent-1",
      action: "consult",
      task: "help",
      ensureAwake: true,
      stream: false,
      createdAt: 100,
    } satisfies InvocationRequest);
    const commandResult = await maybePostJsonToActiveScoutBrokerService<{
      ok: boolean;
      kind: string;
    }>("http://broker.test", "/v1/commands", {
      kind: "actor.upsert",
      actor: {
        id: "actor-2",
        kind: "person",
        displayName: "Actor Two",
      },
    } satisfies ControlCommand);

    expect(actorResult).toEqual({
      handled: true,
      value: { ok: true, actorId: "actor-1" },
    });
    expect(messageResult).toEqual({
      handled: true,
      value: { ok: true, messageId: "msg-1" },
    });
    expect(deliveryResult).toEqual({
      handled: true,
      value: expect.objectContaining({
        kind: "delivery",
        targetAgentId: "agent-1",
      }),
    });
    expect(invocationResult).toEqual({
      handled: true,
      value: { accepted: true, invocationId: "inv-1" },
    });
    expect(commandResult).toEqual({
      handled: true,
      value: { ok: true, kind: "actor.upsert" },
    });
    expect(commands).toEqual([
      {
        kind: "actor.upsert",
        actor: {
          id: "actor-1",
          kind: "person",
          displayName: "Actor One",
        },
      },
      {
        kind: "actor.upsert",
        actor: {
          id: "actor-2",
          kind: "person",
          displayName: "Actor Two",
        },
      },
    ]);
    expect(postedMessages.map((message) => message.id)).toEqual(["msg-1"]);
    expect(deliveredRequests.map((request) => request.id)).toEqual([
      "deliver-1",
    ]);
    expect(invokedRequests.map((request) => request.id)).toEqual(["inv-1"]);
  });
});

describe("broker JSON transport", () => {
  test("can request JSON over a Unix domain socket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openscout-broker-api-"));
    const socketPath = join(dir, "broker.sock");
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ok: true,
        path: request.url,
        via: "unix",
      }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });

    try {
      const result = await requestScoutBrokerJson<{
        ok: boolean;
        path: string;
        via: string;
      }>("http://127.0.0.1:1", "/health?probe=1", { socketPath });
      const traced = await requestScoutBrokerJsonWithTrace<{
        ok: boolean;
        path: string;
        via: string;
      }>("http://127.0.0.1:1", "/health?probe=1", { socketPath });

      expect(result).toEqual({
        ok: true,
        path: "/health?probe=1",
        via: "unix",
      });
      expect(traced.value).toEqual(result);
      expect(traced.trace).toEqual({
        transport: "unix_socket",
        socketPath,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(socketPath).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects when a Unix socket response is aborted before the JSON body completes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openscout-broker-api-"));
    const socketPath = join(dir, "broker.sock");
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"ok":');
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });

    try {
      await expect(requestScoutBrokerJson<{ ok: boolean }>(
        "http://127.0.0.1:1",
        "/health",
        {
          socketPath,
          signal: AbortSignal.timeout(25),
        },
      )).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(socketPath).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("falls back to HTTP when the configured Unix socket is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openscout-broker-api-"));
    const socketPath = join(dir, "missing.sock");
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ok: true,
        path: request.url,
        via: "http",
      }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("HTTP test server did not bind to a TCP port");
      }
      const result = await requestScoutBrokerJson<{
        ok: boolean;
        path: string;
        via: string;
      }>(`http://127.0.0.1:${address.port}`, "/health?probe=1", {
        socketPath,
      });
      const traced = await requestScoutBrokerJsonWithTrace<{
        ok: boolean;
        path: string;
        via: string;
      }>(`http://127.0.0.1:${address.port}`, "/health?probe=1", {
        socketPath,
      });

      expect(result).toEqual({
        ok: true,
        path: "/health?probe=1",
        via: "http",
      });
      expect(traced.value).toEqual(result);
      expect(traced.trace.transport).toBe("http");
      expect(traced.trace.socketPath).toBe(socketPath);
      expect(traced.trace.socketFallbackError).toContain("missing.sock");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("collaboration history query forwards scope and a stable creation cursor", async () => {
  let observed: unknown;
  registerActiveScoutBrokerService({ baseUrl: "http://history.test", readCollaborationRecords: async (query: unknown) => { observed = query; return []; } } as unknown as ActiveScoutBrokerService);
  const result = await maybeReadJsonFromActiveScoutBrokerService("http://history.test", "/v1/collaboration/records?kind=question&state=closed&conversationId=room&includeThreads=true&orderByCreatedAt=true&afterCreatedAt=123&afterId=question-2&limit=51");
  expect(result).toMatchObject({ handled: true });
  expect(observed).toMatchObject({ kind: "question", state: "closed", conversationId: "room", includeThreads: true, orderByCreatedAt: true, afterCreatedAt: 123, afterId: "question-2", limit: 51 });
});

test("collaboration history query forwards update-order cursor and updatedAfter/updatedSince filters", async () => {
  let observed: unknown;
  registerActiveScoutBrokerService({ baseUrl: "http://history-updated.test", readCollaborationRecords: async (query: unknown) => { observed = query; return []; } } as unknown as ActiveScoutBrokerService);

  const keyset = await maybeReadJsonFromActiveScoutBrokerService(
    "http://history-updated.test",
    "/v1/collaboration/records?orderByUpdatedAt=true&afterUpdatedAt=456&afterId=work-2&limit=250",
  );
  expect(keyset).toMatchObject({ handled: true });
  expect(observed).toMatchObject({
    orderByCreatedAt: false,
    orderByUpdatedAt: true,
    afterUpdatedAt: 456,
    afterId: "work-2",
    limit: 250,
  });

  const afterRes = await maybeReadJsonFromActiveScoutBrokerService(
    "http://history-updated.test",
    "/v1/collaboration/records?updatedAfter=789&orderByUpdatedAt=1",
  );
  expect(afterRes).toMatchObject({ handled: true });
  expect(observed).toMatchObject({ orderByUpdatedAt: true, updatedAfter: 789 });

  const sinceRes = await maybeReadJsonFromActiveScoutBrokerService(
    "http://history-updated.test",
    "/v1/collaboration/records?updatedSince=900",
  );
  expect(sinceRes).toMatchObject({ handled: true });
  expect(observed).toMatchObject({ orderByUpdatedAt: false, updatedAfter: 900 });

  for (const badPath of [
    "/v1/collaboration/records?orderByCreatedAt=true&orderByUpdatedAt=true",
    "/v1/collaboration/records?orderByUpdatedAt=true&afterUpdatedAt=12.5&afterId=work-2",
    "/v1/collaboration/records?updatedAfter=abc",
    "/v1/collaboration/records?updatedAfter=100&updatedSince=100",
  ]) {
    await expect(maybeReadJsonFromActiveScoutBrokerService("http://history-updated.test", badPath)).rejects.toThrow();
  }
});


test("active-service shortcuts cannot bypass assistant registration or answer fencing", async () => {
  const claims = new BrokerAssistantClaims(["scoutbot"]); let writes = 0;
  const service = protectAssistantService({ baseUrl: "http://claims.test", executeCommand: async () => ++writes,
    postConversationMessage: async () => ++writes,
  } as unknown as ActiveScoutBrokerService, claims);
  registerActiveScoutBrokerService(service);
  const message = { actorId: "scoutbot", metadata: { assistantClaim: "forged" } };
  for (const [path, body] of [["/v1/messages", message], ["/v1/agents", { id: "scoutbot" }], ["/v1/commands", { kind: "conversation.post", message }]] as const) {
    await expect(maybePostJsonToActiveScoutBrokerService(service.baseUrl, path, body)).rejects.toThrow("assistant_claim_required");
  }
  expect(writes).toBe(0);
  const lease = claims.acquire("scoutbot", "answerer");
  await claims.withToken(lease.token, () => maybePostJsonToActiveScoutBrokerService(service.baseUrl, "/v1/messages", message));
  expect(writes).toBe(1);
});

test("formatScoutBrokerUnreachableMessage names active instance and sibling instances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scout-broker-hint-"));
  try {
    const claimsDir = join(dir, ".claims");
    await mkdir(claimsDir, { recursive: true });
    await writeFile(join(claimsDir, "dev.json"), JSON.stringify({ portBase: 24400, claimedAt: Date.now() }));
    const msg = formatScoutBrokerUnreachableMessage("http://127.0.0.1:43110", {
      OPENSCOUT_INSTANCE_REGISTRY: dir,
    });
    expect(msg).toContain("http://127.0.0.1:43110");
    expect(msg).toContain("instance: prod");
    expect(msg).toContain("dev (port 24400)");
    expect(msg).toContain("--instance dev");

    // Non-loopback URLs must strip credentials/query and omit local instance details.
    const remoteMsg = formatScoutBrokerUnreachableMessage("https://user:secret@remote.example/v1?token=abc", {
      OPENSCOUT_INSTANCE: "dev",
      OPENSCOUT_INSTANCE_REGISTRY: dir,
    });
    expect(remoteMsg).toBe("Broker is not reachable at https://remote.example.");
    expect(remoteMsg).not.toContain("secret");
    expect(remoteMsg).not.toContain("token=abc");
    expect(remoteMsg).not.toContain("instance:");

    // Explicit non-ECONNREFUSED codes take precedence over message text; nested cause ECONNREFUSED is detected.
    const timedOut = Object.assign(new Error("Unable to connect"), { code: "ETIMEDOUT" });
    expect(isBrokerConnectionRefusedError(timedOut)).toBe(false);
    const nestedRefused = new Error("fetch failed", { cause: Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }) });
    expect(isBrokerConnectionRefusedError(nestedRefused)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
