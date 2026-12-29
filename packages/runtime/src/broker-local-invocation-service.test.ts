import { budgetObservationsFromEndpoint } from "./budget-observations.js";
import { FailedRunError } from "./failed-run-error.js";
import { A2APeerError, type A2AHttpInvocationResult } from "./a2a-http-endpoint.js";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostLaunchAdmission, type HostPressure } from "./host-launch-admission.js";
import { BrokerA2AService } from "./broker-a2a-service.js";
import { BrokerDispatchRecoveryService, deferredDispatchCheckedAt } from "./broker-dispatch-recovery-service.js";
import { registerSecretValue } from "@openscout/agent-sessions/secret-redaction";
import { CodexAppServerControlError } from "@openscout/agent-sessions/local";

import {
  createScoutExecutionResolution,
  type ActorIdentity,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type WorkItemRecord,
} from "@openscout/protocol";

import { buildCodexEndpointSessionOptions } from "./local-agents.js";
import { createInMemoryControlRuntime } from "./broker.js";
import {
  BrokerLocalEndpointResolver,
  promoteLocalEndpointProviderSession,
} from "./broker-local-endpoint-resolver.js";
import { sessionObservationMetadata, type LocalEndpointSessionObservation } from "./session-observation.js";
import { applyInvocationStatusPatch } from "./broker-local-invocation-helpers.js";
import { BrokerLocalInvocationService } from "./broker-local-invocation-service.js";
import { BrokerInvocationResultDeliveryService, matchesPendingInvocationResultReply, invocationResultMessageId } from "./broker-invocation-result-delivery-service.js";
import { DispatchStalledError } from "./dispatch-stalled.js";
import { DeliveryBlockedError } from "./delivery-blocked.js";
import { RequesterWaitTimeoutError } from "./requester-timeout.js";

function testAgent(input: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "agent-1",
    kind: "agent",
    definitionId: "agent-1",
    displayName: "Agent One",
    handle: "agent-one",
    labels: ["agent"],
    metadata: {},
    selector: "@agent-one",
    defaultSelector: "@agent-one",
    agentClass: "general",
    capabilities: ["chat", "invoke", "deliver"],
    wakePolicy: "on_demand",
    homeNodeId: "node-1",
    authorityNodeId: "node-1",
    advertiseScope: "local",
    ...input,
  };
}

function testActor(input: Partial<ActorIdentity> = {}): ActorIdentity {
  return {
    id: "agent-1",
    kind: "agent",
    displayName: "Agent One",
    handle: "agent-one",
    metadata: {},
    ...input,
  };
}

function testEndpoint(input: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "endpoint-1",
    agentId: "agent-1",
    nodeId: "node-1",
    harness: "codex",
    transport: "pairing_bridge",
    state: "idle",
    sessionId: "session-1",
    metadata: { agentName: "agent-one" },
    ...input,
  };
}

function testInvocation(input: Partial<InvocationRequest> = {}): InvocationRequest {
  return {
    id: "invocation-1",
    requesterId: "operator",
    requesterNodeId: "node-1",
    targetAgentId: "agent-1",
    action: "consult",
    task: "hello",
    conversationId: "conversation-1",
    messageId: "message-1",
    ensureAwake: false,
    stream: false,
    createdAt: 1_000,
    metadata: {},
    ...input,
  };
}

function testFlight(input: Partial<FlightRecord> = {}): FlightRecord {
  return {
    id: "flight-1",
    invocationId: "invocation-1",
    requesterId: "operator",
    targetAgentId: "agent-1",
    state: "waking",
    startedAt: 1_000,
    metadata: {},
    ...input,
  };
}

function testConversation(input: Partial<ConversationDefinition> = {}): ConversationDefinition {
  return {
    id: "conversation-1",
    kind: "direct",
    title: "Agent One",
    visibility: "workspace",
    shareMode: "local",
    authorityNodeId: "node-1",
    participantIds: ["operator", "agent-1"],
    metadata: {},
    ...input,
  };
}

function testMessage(input: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: "message-1",
    conversationId: "conversation-1",
    actorId: "operator",
    originNodeId: "node-1",
    class: "agent",
    body: "hello",
    visibility: "workspace",
    policy: "durable",
    createdAt: 1_000,
    ...input,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) {
      return;
    }
    await tick();
  }
  throw new Error("condition was not met");
}

function createHarness(input: {
  launchAdmission?: HostLaunchAdmission;
  pendingTaskFollowups?: (invocationId: string) => Promise<MessageRecord[]>;
  failOnHistoryScan?: boolean;
  endpoint?: AgentEndpoint;
  resolveEndpoint?: (invocation: InvocationRequest) => Promise<AgentEndpoint | undefined>;
  readMessage?: (messageId: string) => Promise<MessageRecord | undefined>;
  afterPersistEndpoint?: (endpoint: AgentEndpoint) => Promise<void>;
  afterTransition?: (flight: FlightRecord) => Promise<void>;
  deliverInvocationResult?: (invocationId: string) => Promise<unknown>;
  resolveError?: Error;
  invokeResult?: { output: string; externalSessionId?: string; metadata?: Record<string, unknown> };
  invokeError?: Error;
  isLocalAgentEndpointAlive?: (endpoint: AgentEndpoint) => boolean;
  invokeEndpoint?: (
    endpoint: AgentEndpoint,
    invocation: InvocationRequest,
    hooks?: {
      onCodexSubmission?: (input: {
        threadId: string;
        method: "turn/start" | "turn/steer";
        turnId?: string;
      }) => Promise<void> | void;
      onSessionObserved?: (metadata: Record<string, unknown>) => Promise<void> | void;
      onProgress?: (summary: string) => Promise<void> | void;
      shouldContinue?: () => boolean;
      inPlaceCheckpoint?: () => unknown;
      saveInPlaceCheckpoint?: (checkpoint: never) => Promise<void> | void;
    },
  ) => Promise<{ output: string; externalSessionId?: string; metadata?: Record<string, unknown> }>;
  work?: WorkItemRecord;
  ensureResult?: { externalSessionId?: string | null; metadata?: Record<string, unknown> };
  ensureEndpoint?: (endpoint: AgentEndpoint) => Promise<{ externalSessionId?: string | null; metadata?: Record<string, unknown> }>;
  previousEndpoint?: AgentEndpoint;
  actor?: ActorIdentity;
  agent?: AgentDefinition;
  conversation?: ConversationDefinition;
  message?: MessageRecord;
  sandboxManager?: import("./sandbox/index.js").SandboxManager;
  hostWorkloadPolicy?: import("./sandbox/index.js").HostWorkloadPolicy;
  invokeSandboxedInvocation?: import("./broker-local-invocation-service.js").BrokerLocalInvocationServiceOptions["invokeSandboxedInvocation"];
  now?: number;
  refuseLaunch?: (invocation: InvocationRequest) => string | undefined;
} = {}) {
  const agents: Record<string, AgentDefinition> = {};
  const actors: Record<string, ActorIdentity> = {};
  const conversations: Record<string, ConversationDefinition> = {};
  const messages: Record<string, MessageRecord> = {};
  const flights: Record<string, FlightRecord> = {};
  const endpoints: Record<string, AgentEndpoint> = {};
  const persistedFlights: FlightRecord[] = [];
  const completionSnapshots: Array<{ flight: FlightRecord; endpoints: AgentEndpoint[] }> = [];
  const persistedEndpoints: AgentEndpoint[] = [];
  const endpointPersistence: Array<{
    state: AgentEndpoint["state"];
    recoverQueuedFlights: boolean;
    flightState: FlightRecord["state"] | undefined;
  }> = [];
  const postedMessages: MessageRecord[] = [];
  const statusMessages: Array<{ invocation: InvocationRequest; flight: { summary?: string; error?: string } }> = [];
  const warnings: string[] = [];
  const activeInvocationTasks = new Map<string, Promise<void>>();
  const endpoint = input.endpoint;
  if (input.agent !== null) {
    const agent = input.agent ?? testAgent();
    agents[agent.id] = agent;
    actors[agent.id] = testActor(agent);
  }
  if (input.actor) {
    actors[input.actor.id] = input.actor;
  }
  const conversation = input.conversation ?? testConversation();
  conversations[conversation.id] = conversation;
  if (input.message) {
    messages[input.message.id] = input.message;
  }
  if (endpoint) {
    endpoints[endpoint.id] = endpoint;
  }

  async function persistEndpoint(nextEndpoint: AgentEndpoint, recoverQueuedFlights: boolean) {
    persistedEndpoints.push(nextEndpoint);
    endpoints[nextEndpoint.id] = nextEndpoint;
    endpointPersistence.push({
      state: nextEndpoint.state,
      recoverQueuedFlights,
      flightState: Object.values(flights).find((flight) =>
        flight.invocationId === nextEndpoint.metadata?.lastInvocationId)?.state,
    });
    await input.afterPersistEndpoint?.(nextEndpoint);
  }

  const resultDeliveryService = new BrokerInvocationResultDeliveryService({
    flightForInvocation: (invocationId) => Object.values(flights).find((flight) => flight.invocationId === invocationId),
    async postMessage(message) {
      postedMessages.push(message);
    },
    async markDelivered(invocationId, expected) {
      const current = Object.values(flights).find((flight) => flight.invocationId === invocationId);
      if (!current || !matchesPendingInvocationResultReply(current, expected)) return false;
      flights[current.id] = { ...current, metadata: { ...current.metadata, resultReply: { ...expected, status: "delivered", deliveredAt: input.now ?? 10_000 } } };
      return true;
    },
  });
  const service = new BrokerLocalInvocationService({
    launchAdmission: input.launchAdmission,
    pendingTaskFollowups: input.pendingTaskFollowups,
    nodeId: "node-1",
    runtime: {
      actor: (actorId) => actors[actorId],
      agent: (agentId) => agents[agentId],
      conversation: (conversationId) => conversations[conversationId],
      message: (messageId) => messages[messageId],
      ...(input.readMessage ? { readMessage: input.readMessage } : {}),
      flightForInvocation: (invocationId) =>
        Object.values(flights).find((flight) => flight.invocationId === invocationId),
      snapshot: () => ({
        nodes: {},
        actors,
        agents,
        endpoints,
        conversations,
        bindings: {},
        messages: input.failOnHistoryScan ? new Proxy(messages, { ownKeys: () => { throw new Error("dispatch scanned history"); } }) : messages,
        readCursors: {},
        invocations: {},
        flights,
        collaborationRecords: input.work ? { [input.work.id]: input.work } : {},
      }),
    },
    endpointResolver: {
      activeLocalEndpointForAgent: () => input.previousEndpoint ?? endpoint,
      async resolveLocalEndpointForInvocation(invocation) {
        if (input.resolveError) {
          throw input.resolveError;
        }
        if (input.resolveEndpoint) {
          const resolved = await input.resolveEndpoint(invocation);
          if (resolved) endpoints[resolved.id] = resolved;
          return resolved;
        }
        return endpoint;
      },
      async prepareLocalEndpointForInvocation(nextEndpoint) {
        if (!endpoint || (!input.ensureEndpoint && !input.ensureResult)) {
          return nextEndpoint;
        }
        const sessionResult = input.ensureEndpoint
          ? await input.ensureEndpoint(nextEndpoint)
          : input.ensureResult ?? {};
        const preparedEndpoint = promoteLocalEndpointProviderSession(nextEndpoint, sessionResult);
        persistedEndpoints.push(preparedEndpoint);
        endpoints[preparedEndpoint.id] = preparedEndpoint;
        return preparedEndpoint;
      },
    },
    activeInvocationTasks,
    isLocalAgentEndpointAlive: input.isLocalAgentEndpointAlive ?? (() => false),
    // Mirrors the daemon's transitionInvocation: read the invocation's current
    // flight, apply the patch with the real merge helper, persist the result.
    async transitionInvocation(invocationId, patch) {
      const current = Object.values(flights).find((flight) => flight.invocationId === invocationId);
      if (!current) {
        throw new Error(`cannot transition invocation ${invocationId}: no flight recorded`);
      }
      const next = applyInvocationStatusPatch(current, patch);
      persistedFlights.push(next);
      flights[next.id] = next;
      if (next.state === "completed") {
        completionSnapshots.push(structuredClone({ flight: next, endpoints: Object.values(endpoints) }));
      }
      await input.afterTransition?.(next);
      return next;
    },
    persistEndpoint: (nextEndpoint) => persistEndpoint(nextEndpoint, true),
    async persistEndpointWithoutRecovery(nextEndpoint) {
      // Model a durable write that is not visible until its await completes.
      await Promise.resolve();
      await persistEndpoint(nextEndpoint, false);
    },
    async postInvocationStatusMessage(invocation, flight) {
      statusMessages.push({ invocation, flight });
    },
    deliverInvocationResult: input.deliverInvocationResult ?? ((invocationId) => resultDeliveryService.deliver(invocationId)),
    existingBrokerReplyForInvocation: () => null,
    completeInvocationForBrokerReply: async () => false,
    messageVisibilityForConversation: (conversationInput) => conversationInput?.visibility ?? "workspace",
    scoutbotReplyProvenanceMetadata: () => ({ provenance: "test" }),
    async invokePairingSessionEndpoint(nextEndpoint, nextInvocation) {
      if (input.invokeEndpoint) {
        return input.invokeEndpoint(nextEndpoint, nextInvocation);
      }
      if (input.invokeError) {
        throw input.invokeError;
      }
      return input.invokeResult ?? { output: "agent reply" };
    },
    async invokeLocalAgentEndpoint(nextEndpoint, nextInvocation, hooks) {
      if (input.invokeEndpoint) {
        return input.invokeEndpoint(nextEndpoint, nextInvocation, hooks);
      }
      if (input.invokeError) {
        throw input.invokeError;
      }
      return input.invokeResult ?? { output: "agent reply" };
    },
    async invokeA2AHttpEndpoint(nextEndpoint, nextInvocation) {
      if (input.invokeEndpoint) {
        return input.invokeEndpoint(nextEndpoint, nextInvocation) as Promise<A2AHttpInvocationResult>;
      }
      if (input.invokeError) {
        throw input.invokeError;
      }
      return input.invokeResult ?? { output: "agent reply" };
    },
    sandboxManager: input.sandboxManager,
    hostWorkloadPolicy: input.hostWorkloadPolicy,
    invokeSandboxedInvocation: input.invokeSandboxedInvocation,
    refuseLaunch: input.refuseLaunch,
    warn: (message) => warnings.push(message),
    now: () => input.now ?? 10_000,
  });

  return {
    activeInvocationTasks,
    completionSnapshots,
    endpointPersistence,
    persistedFlights,
    persistedEndpoints,
    postedMessages,
    service,
    statusMessages,
    warnings,
    resultDeliveryService,
    flightForInvocation: (invocationId: string) => Object.values(flights)
      .find((flight) => flight.invocationId === invocationId),
    // Dispatch persists the initial flight before launch; tests seed it the
    // same way so transitionInvocation has a current record to patch.
    seedFlight(flight: FlightRecord) {
      flights[flight.id] = flight;
    },
  };
}

describe("BrokerLocalInvocationService", () => {
  test("pressure parks durable work, accepts cancellation, and paces the remaining local launches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-launch-test-"));
    let time = 10_000;
    let level: HostPressure = "critical";
    let sleepers: Array<() => void> = [];
    const path = join(dir, "budget.sqlite");
    const options = { path, now: () => time, pressure: async () => level,
      sleep: (ms: number) => new Promise<void>(resolve => sleepers.push(() => { time += ms; resolve(); })),
    };
    const gate = new HostLaunchAdmission(options);
    const otherBroker = new HostLaunchAdmission(options);
    const started: Array<{ id: string; at: number }> = [];
    const endpoint = testEndpoint({ transport: "claude_stream_json", harness: "claude" });
    const harness = createHarness({ launchAdmission: gate, endpoint,
      resolveEndpoint: async request => ({ ...endpoint, id: "endpoint-" + request.id }),
      invokeEndpoint: async (_endpoint, request) => {
        started.push({ id: request.id, at: time });
        return { output: "done" };
      },
    });
    const requests = ["one", "cancel", "two"].map(id => testInvocation({ id }));
    const flights = () => Object.fromEntries(requests.map(({ id }) => [id, harness.flightForInvocation(id)!]));
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const a2a = new BrokerA2AService({
      nodeId: "node-1", brokerUrl: "http://localhost", knownInvocations: new Map(requests.map(r => [r.id, r])),
      runtime: { agent: id => runtime.agent(id), snapshot: () => ({ ...runtime.snapshot(), flights: flights() }) },
      activeInvocationTasks: { has: id => harness.service.hasExecutingInvocation(id) },
      acceptInvocation: async () => { throw new Error("unexpected accept"); },
      dispatchInvocation: async () => { throw new Error("unexpected dispatch"); },
      recordFlight: async flight => { harness.seedFlight(flight); },
      createId: () => "unused", loadRegisteredLocalAgentBindings: async () => [],
    });
    try {
      for (const request of requests) {
        harness.seedFlight(testFlight({ id: request.id, invocationId: request.id,
          metadata: { dispatchOutcome: { status: "not_submitted", checkedAt: time } } }));
      }
      harness.service.launch(requests[0]!); // A new request arrives beside a restart backlog.
      const stale = testFlight({ id: "old", invocationId: "past", metadata: {
        dispatchOutcome: { status: "not_submitted", checkedAt: time },
      } });
      const current = testFlight({ id: "finished", invocationId: "past", state: "completed" });
      const recovery = new BrokerDispatchRecoveryService({
        runtimeSnapshot: () => ({ flights: { ...flights(), old: stale, finished: current } }),
        dispatchJobs: () => [{ id: "old-job", invocationId: "past", flightId: "old", targetAgentId: "agent-1",
          state: "completed", attempts: 1, createdAt: 1, updatedAt: 1 }],
        invocationFor: id => requests.find(request => request.id === id) ?? testInvocation({ id }),
        currentFlightForInvocation: id => id === "past" ? current : harness.flightForInvocation(id),
        isInvocationActive: id => harness.service.hasActiveInvocation(id),
        settleSupersededFlight: async () => { stale.state = "cancelled"; return true; },
        requeueDispatchJob: async () => { throw new Error("requeued superseded work"); },
        runDispatchJob: async () => { throw new Error("launched superseded work"); },
        dispatchAcceptedInvocation: async request => { harness.service.launch(request); },
        now: () => time,
      });
      expect(await recovery.recoverQueuedFlights({ reason: "startup" })).toMatchObject({ settled: 1, failed: 0 });
      await waitFor(() => requests.every(({id}) => harness.flightForInvocation(id)?.state === "queued"));
      expect(started).toEqual([]);
      expect(harness.persistedEndpoints).toHaveLength(0);
      expect(deferredDispatchCheckedAt(harness.flightForInvocation("one"))).toBeGreaterThan(time);
      const reply = await a2a.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tasks/cancel", params: { id: "cancel" } }, "http://localhost");
      expect(reply.error).toBeUndefined();
      expect(harness.flightForInvocation("cancel")?.state).toBe("cancelled");
      level = "normal";
      for (let tickCount = 0; tickCount < 65 && started.length < 2; tickCount++) {
        await waitFor(() => sleepers.length > 0 || started.length === 2);
        const pending = sleepers; sleepers = [];
        pending.forEach(wake => wake());
        await tick();
      }
      await Promise.all(harness.activeInvocationTasks.values());
      expect(started.map(start => start.id)).toEqual(["one", "two"]);
      expect(started[0]!.at).toBeGreaterThanOrEqual(40_000);
      expect(started[1]!.at - started[0]!.at).toBeGreaterThanOrEqual(10_000);
      await expect(otherBroker.reserve()).rejects.toThrow("another local worker");
      expect(harness.persistedFlights.filter(f => f.state === "queued")).toHaveLength(3);
    } finally {
      gate.close(); otherBroker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("external placement refuses before endpoint resolution or execution", async () => {
    let resolutions = 0;
    const h = createHarness({ resolveEndpoint: async () => { resolutions++; return testEndpoint(); } });
    h.seedFlight(testFlight());
    await h.service.execute(testInvocation({ execution: { permissionProfile: "external_sandbox" } }));
    expect(resolutions).toBe(0);
    expect(h.persistedFlights.at(-1)).toMatchObject({ state: "failed", error: expect.stringContaining("external placement") });
  });

  test("sandbox requests refuse before endpoint resolution when no sandbox manager is configured", async () => {
    let resolutions = 0;
    let invocations = 0;
    const h = createHarness({
      resolveEndpoint: async () => { resolutions++; return testEndpoint(); },
      invokeEndpoint: async () => { invocations++; return { output: "should not run" }; },
    });
    h.seedFlight(testFlight());
    await h.service.execute(testInvocation({ execution: { sandbox: { profile: "linux-clean" } } }));
    expect(resolutions).toBe(0);
    expect(invocations).toBe(0);
    expect(h.persistedFlights.at(-1)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("no sandbox manager"),
    });
  });

  test("malformed agent sandbox policy and host-provider sandboxed placement fail closed before endpoint resolution", async () => {
    const { SandboxManager, HostSandboxProvider } = await import("./sandbox/index.js");
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [new HostSandboxProvider()],
      profiles: {
        "host-named": { provider: "host" },
      },
    });
    let resolutions = 0;

    // Malformed actor.metadata.sandbox (string instead of object) fails closed.
    const h1 = createHarness({
      actor: testActor({ metadata: { sandbox: "linux-clean" } }),
      sandboxManager: manager,
      resolveEndpoint: async () => { resolutions++; return testEndpoint(); },
    });
    h1.seedFlight(testFlight());
    await h1.service.execute(testInvocation());
    expect(resolutions).toBe(0);
    expect(h1.persistedFlights.at(-1)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("Malformed agent sandbox policy"),
    });

    // Codex CLI sandbox mode strings on actor.metadata.sandbox are not Scout SandboxRequest objects.
    for (const mode of ["read-only", "workspace-write", "danger-full-access"] as const) {
      let codexResolutions = 0;
      const hCodex = createHarness({
        actor: testActor({ metadata: { permissionProfile: "trusted_local", sandbox: mode } }),
        sandboxManager: manager,
        resolveEndpoint: async () => { codexResolutions++; return testEndpoint(); },
      });
      hCodex.seedFlight(testFlight());
      await hCodex.service.execute(testInvocation());
      expect(codexResolutions).toBe(1);
      expect(hCodex.persistedFlights.at(-1)?.state).toBe("completed");
    }

    // Named host profile cannot satisfy placement="sandboxed".
    const h2 = createHarness({
      sandboxManager: manager,
      resolveEndpoint: async () => { resolutions++; return testEndpoint(); },
    });
    h2.seedFlight(testFlight());
    await h2.service.execute(testInvocation({
      execution: { placement: "sandboxed", sandbox: { profile: "host-named" } },
    }));
    expect(resolutions).toBe(0);
    expect(h2.persistedFlights.at(-1)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("placement='sandboxed'"),
    });
  });

  test("sandbox request fails closed before endpoint resolution when engine is unavailable or requirement unmet", async () => {
    const { SandboxManager, OciSandboxProvider } = await import("./sandbox/index.js");
    const stoppedOci = new OciSandboxProvider({
      defaultContext: "orbstack",
      runCommand: async () => ({ stdout: "", stderr: "orbstack stopped", exitCode: 1 }),
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [stoppedOci],
      profiles: {
        "linux-clean": { provider: "oci", image: "ghcr.io/openscout/sandbox@sha256:abc", network: "none" },
      },
    });
    let resolutions = 0;
    const h = createHarness({
      resolveEndpoint: async () => { resolutions++; return testEndpoint(); },
      sandboxManager: manager,
    });
    h.seedFlight(testFlight());
    await h.service.execute(testInvocation({ execution: { sandbox: { profile: "linux-clean" } } }));
    expect(resolutions).toBe(0);
    expect(h.persistedFlights.at(-1)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("unavailable"),
    });
  });

  test("validated sandbox invocation executes via sandbox runner with placement=sandboxed and SandboxReceipt", async () => {
    const { SandboxManager, OciSandboxProvider } = await import("./sandbox/index.js");
    const readyOci = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async () => ({ stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 }),
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [readyOci],
      profiles: {
        "linux-clean": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "none",
          credentialMode: "sandbox_signin",
        },
      },
    });
    let resolutions = 0;
    let delivered = 0;
    const h = createHarness({
      resolveEndpoint: async () => { resolutions++; return testEndpoint(); },
      sandboxManager: manager,
      deliverInvocationResult: async () => { delivered += 1; },
      invokeSandboxedInvocation: async ({ decision }) => ({
        ok: true,
        output: "Verified inside sandbox",
        receipt: {
          leaseId: "sbx-test-1",
          provider: decision.provider.id,
          profile: decision.profile,
          declared: decision.capabilities,
          workspace: {
            mode: "copy_in",
            baseCommit: "aaa111",
            branch: "scout/agent-1-sbx-sbx-test-1",
            resultCommit: "bbb222",
          },
          outcome: "captured",
          exposures: [],
        },
      }),
    });
    h.seedFlight(testFlight());
    await h.service.execute(testInvocation({
      execution: {
        permissionProfile: "external_sandbox",
        sandbox: {
          profile: "linux-clean",
          require: { boundary: ["container"], network: "none", hostLoopbackReachable: false },
        },
      },
    }));
    expect(resolutions).toBe(0);
    expect(delivered).toBe(1);
    const running = h.persistedFlights.find((f) => f.state === "running");
    expect(running?.metadata).toMatchObject({
      dispatchAck: expect.objectContaining({
        strategy: "sandbox_lease",
        placement: "sandboxed",
        sandboxProfile: "linux-clean",
      }),
    });
    const completed = h.persistedFlights.at(-1);
    expect(completed).toMatchObject({
      state: "completed",
      output: "Verified inside sandbox",
      metadata: expect.objectContaining({
        sandboxReceipt: expect.objectContaining({
          leaseId: "sbx-test-1",
          outcome: "captured",
        }),
      }),
    });
  });

  test("late flight cancellation preserves cancelled state while durably linking a published sandbox receipt", async () => {
    const { SandboxManager, OciSandboxProvider } = await import("./sandbox/index.js");
    const readyOci = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async () => ({ stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 }),
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [readyOci],
      profiles: {
        "linux-clean": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "none",
          credentialMode: "sandbox_signin",
        },
      },
    });
    let delivered = 0;
    const h = createHarness({
      sandboxManager: manager,
      deliverInvocationResult: async () => { delivered += 1; },
      invokeSandboxedInvocation: async ({ decision }) => {
        // Simulate flight cancellation arriving after commit point and before teardown returns.
        h.seedFlight(testFlight({
          state: "cancelled",
          summary: "Cancelled by operator",
          completedAt: 12_345,
        }));
        return {
          ok: true,
          output: "Committed before cancel",
          receipt: {
            leaseId: "sbx-late-cancel",
            provider: decision.provider.id,
            profile: decision.profile,
            declared: decision.capabilities,
            workspace: {
              mode: "copy_in",
              baseCommit: "aaa111",
              branch: "scout/agent-1-sbx-sbx-late-cancel",
              resultCommit: "ccc333",
            },
            outcome: "captured",
            exposures: [],
          },
        };
      },
    });
    h.seedFlight(testFlight());
    await h.service.execute(testInvocation({
      execution: {
        sandbox: { profile: "linux-clean" },
      },
    }));
    expect(delivered).toBe(0);
    const finalFlight = h.persistedFlights.at(-1);
    expect(finalFlight).toMatchObject({
      state: "cancelled",
      metadata: expect.objectContaining({
        sandboxReceipt: expect.objectContaining({
          leaseId: "sbx-late-cancel",
          outcome: "captured",
          workspace: expect.objectContaining({
            branch: "scout/agent-1-sbx-sbx-late-cancel",
            resultCommit: "ccc333",
          }),
        }),
      }),
    });

    // Race case: cancellation wins AFTER currentFlightIsTerminal() check and INSIDE the
    // serialized completion write (shouldIgnoreFlightUpdate rejects completed over cancelled).
    const { shouldIgnoreFlightUpdate } = await import("./broker-flight-lifecycle-service.js");
    let raceDelivered = 0;
    let currentRaceFlight = testFlight({ id: "flight-race", invocationId: "inv-race", state: "queued" });
    const persistedRaceWrites: import("@openscout/protocol").FlightRecord[] = [];
    const raceService = new BrokerLocalInvocationService({
      nodeId: "node-1",
      runtime: {
        actor: () => testActor(),
        agent: () => testAgent(),
        conversation: () => undefined,
        message: () => undefined,
        flightForInvocation: () => currentRaceFlight,
        snapshot: () => ({
          nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {},
          bindings: {}, messages: {}, readCursors: {}, invocations: {},
          flights: { [currentRaceFlight.id]: currentRaceFlight }, collaborationRecords: {},
        }),
      },
      endpointResolver: {
        activeLocalEndpointForAgent: () => undefined,
        resolveLocalEndpointForInvocation: async () => undefined,
        prepareLocalEndpointForInvocation: async (ep) => ep,
      },
      activeInvocationTasks: new Map(),
      sandboxManager: manager,
      transitionInvocation: async (_invId, patch, eligible) => {
        // Simulate cancellation winning the durable write right when "completed" arrives!
        if (patch.state === "completed") {
          currentRaceFlight = {
            ...currentRaceFlight,
            state: "cancelled",
            summary: "Cancelled during write",
            completedAt: 99_999,
          };
        }
        if (eligible && !eligible()) {
          return currentRaceFlight;
        }
        const candidate: import("@openscout/protocol").FlightRecord = {
          ...currentRaceFlight,
          ...patch,
          metadata: patch.metadata ? { ...(currentRaceFlight.metadata ?? {}), ...patch.metadata } : currentRaceFlight.metadata,
        };
        if (!shouldIgnoreFlightUpdate(currentRaceFlight, candidate)) {
          currentRaceFlight = candidate;
          persistedRaceWrites.push(candidate);
        }
        return currentRaceFlight;
      },
      recordFlight: async () => {},
      recordEndpoint: async () => {},
      postInvocationStatusMessage: async () => {},
      deliverInvocationResult: async () => { raceDelivered += 1; },
      invokePairingSessionEndpoint: async () => ({}),
      invokeA2AHttpEndpoint: async () => ({ ok: true, status: 200 }),
      invokeLocalAgentEndpoint: async () => ({}),
      invokeSandboxedInvocation: async ({ decision }) => ({
        ok: true,
        output: "Committed before write race",
        receipt: {
          leaseId: "sbx-write-race",
          provider: decision.provider.id,
          profile: decision.profile,
          declared: decision.capabilities,
          workspace: {
            mode: "copy_in",
            baseCommit: "aaa111",
            branch: "scout/agent-1-sbx-sbx-write-race",
            resultCommit: "ddd444",
          },
          outcome: "captured",
          exposures: [],
        },
      }),
    });

    await raceService.execute(testInvocation({
      id: "inv-race",
      execution: { sandbox: { profile: "linux-clean" } },
    }));
    expect(raceDelivered).toBe(0);
    expect(persistedRaceWrites).toHaveLength(2);
    expect(persistedRaceWrites.at(-1)).toMatchObject({
      id: "flight-race",
      state: "cancelled",
      completedAt: 99_999,
      metadata: {
        sandboxReceipt: {
          leaseId: "sbx-write-race",
          outcome: "captured",
          workspace: { resultCommit: "ddd444" },
        },
      },
    });
    expect(currentRaceFlight.state).toBe("cancelled");
    expect(currentRaceFlight.metadata?.sandboxReceipt).toMatchObject({
      leaseId: "sbx-write-race",
      outcome: "captured",
      workspace: { resultCommit: "ddd444" },
    });
  });

  test("late sandbox result on superseded flight A attaches receipt to A without completing or delivering retry flight B", async () => {
    const { SandboxManager, OciSandboxProvider } = await import("./sandbox/index.js");
    const { shouldIgnoreFlightUpdate } = await import("./broker-flight-lifecycle-service.js");
    const readyOci = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      runCommand: async () => ({ stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 }),
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [readyOci],
      profiles: {
        "linux-clean": {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc",
          network: "none",
          credentialMode: "sandbox_signin",
        },
      },
    });

    const runSupersededCase = async (mode: "before_return" | "during_completion_write") => {
      const flightAId = `flight-A-${mode}`;
      const flightBId = `flight-B-${mode}`;
      const invId = `inv-${mode}`;
      const flights: Record<string, import("@openscout/protocol").FlightRecord> = {
        [flightAId]: testFlight({ id: flightAId, invocationId: invId, state: "queued" }),
      };
      let currentFlightId = flightAId;
      let delivered = 0;
      let statusMessages = 0;

      const supersedeWithB = () => {
        flights[flightAId] = {
          ...flights[flightAId]!,
          state: "cancelled",
          summary: "Flight A cancelled and superseded by retry",
          completedAt: 55_555,
        };
        flights[flightBId] = testFlight({
          id: flightBId,
          invocationId: invId,
          state: "running",
          summary: "Retry flight B active",
        });
        currentFlightId = flightBId;
      };

      const service = new BrokerLocalInvocationService({
        nodeId: "node-1",
        runtime: {
          actor: () => testActor(),
          agent: () => testAgent(),
          conversation: () => undefined,
          message: () => undefined,
          flightForInvocation: () => flights[currentFlightId],
          snapshot: () => ({
            nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {},
            bindings: {}, messages: {}, readCursors: {}, invocations: {},
            flights: { ...flights }, collaborationRecords: {},
          }),
        },
        endpointResolver: {
          activeLocalEndpointForAgent: () => undefined,
          resolveLocalEndpointForInvocation: async () => undefined,
          prepareLocalEndpointForInvocation: async (ep) => ep,
        },
        activeInvocationTasks: new Map(),
        sandboxManager: manager,
        attachSandboxReceiptToFlight: async (targetFlightId, receipt) => {
          const existing = flights[targetFlightId];
          if (!existing || existing.metadata?.sandboxReceipt !== undefined) return;
          flights[targetFlightId] = {
            ...existing,
            metadata: {
              ...(existing.metadata ?? {}),
              sandboxReceipt: receipt,
            },
          };
        },
        transitionInvocation: async (_invId, patch, eligible) => {
          if (mode === "during_completion_write" && patch.state === "completed") {
            supersedeWithB();
          }
          const current = flights[currentFlightId]!;
          if (eligible && !eligible()) {
            return current;
          }
          const candidate: import("@openscout/protocol").FlightRecord = {
            ...current,
            ...patch,
            metadata: patch.metadata ? { ...(current.metadata ?? {}), ...patch.metadata } : current.metadata,
          };
          if (!shouldIgnoreFlightUpdate(current, candidate)) {
            flights[current.id] = candidate;
          }
          return flights[currentFlightId]!;
        },
        persistEndpoint: async () => {},
        persistEndpointWithoutRecovery: async () => {},
        postInvocationStatusMessage: async () => { statusMessages += 1; },
        deliverInvocationResult: async () => { delivered += 1; },
        existingBrokerReplyForInvocation: async () => null,
        completeInvocationForBrokerReply: async () => false,
        messageVisibilityForConversation: () => "private",
        scoutbotReplyProvenanceMetadata: () => ({}),
        invokePairingSessionEndpoint: async () => ({}),
        invokeA2AHttpEndpoint: async () => ({ ok: true, status: 200 }),
        invokeLocalAgentEndpoint: async () => ({}),
        invokeSandboxedInvocation: async ({ decision }) => {
          if (mode === "before_return") {
            supersedeWithB();
          }
          return {
            ok: true,
            output: `Flight A output (${mode})`,
            receipt: {
              leaseId: `sbx-${mode}`,
              provider: decision.provider.id,
              profile: decision.profile,
              declared: decision.capabilities,
              workspace: {
                mode: "copy_in",
                baseCommit: "aaa111",
                branch: `scout/agent-1-sbx-${mode}`,
                resultCommit: `commit-${mode}`,
              },
              outcome: "captured",
              exposures: [],
            },
          };
        },
      });

      await service.execute(testInvocation({
        id: invId,
        execution: { sandbox: { profile: "linux-clean" } },
      }));

      expect(delivered).toBe(0);
      expect(statusMessages).toBe(0);
      expect(currentFlightId).toBe(flightBId);
      // Retry flight B must remain completely untouched.
      expect(flights[flightBId]).toMatchObject({
        id: flightBId,
        state: "running",
        summary: "Retry flight B active",
      });
      expect(flights[flightBId]?.output).toBeUndefined();
      expect(flights[flightBId]?.completedAt).toBeUndefined();
      expect(flights[flightBId]?.metadata?.sandboxReceipt).toBeUndefined();
      // Superseded flight A preserves cancelled state AND receives its published sandbox receipt.
      expect(flights[flightAId]).toMatchObject({
        id: flightAId,
        state: "cancelled",
        completedAt: 55_555,
        metadata: {
          sandboxReceipt: {
            leaseId: `sbx-${mode}`,
            outcome: "captured",
            workspace: { resultCommit: `commit-${mode}` },
          },
        },
      });
    };

    await runSupersededCase("before_return");
    await runSupersededCase("during_completion_write");
  });

  test("flags host_ambient workload runs by default and fails closed when requireApiCredentials is enabled", async () => {
    // Default policy (requireApiCredentials: false): systematic workload runs on host with explicit warning & metadata
    const warnHarness = createHarness({
      endpoint: testEndpoint(),
      hostWorkloadPolicy: { requireApiCredentials: false },
      now: 20_000,
    });
    warnHarness.seedFlight(testFlight({ id: "flt-wl-warn", invocationId: "inv-wl-warn" }));
    await warnHarness.service.execute(testInvocation({
      id: "inv-wl-warn",
      execution: { executionMode: "workload", workload: "hook:pr-review" },
      metadata: { source: "hook" },
    }));
    const warnFlight = warnHarness.flightForInvocation("inv-wl-warn");
    expect(warnFlight?.state).toBe("completed");
    expect(warnFlight?.metadata?.executionMode).toBe("workload");
    expect(warnFlight?.metadata?.workload).toBe("hook:pr-review");
    expect(typeof warnFlight?.metadata?.workloadCredentialWarning).toBe("string");
    expect(warnHarness.warnings.some((w) => w.includes("hook:pr-review"))).toBe(true);

    // Strict policy (requireApiCredentials: true): systematic workload on host fails closed before launching
    let invoked = false;
    const strictHarness = createHarness({
      endpoint: testEndpoint(),
      hostWorkloadPolicy: { requireApiCredentials: true },
      invokeEndpoint: async () => {
        invoked = true;
        return { output: "should not run" };
      },
      now: 21_000,
    });
    strictHarness.seedFlight(testFlight({ id: "flt-wl-strict", invocationId: "inv-wl-strict" }));
    await strictHarness.service.execute(testInvocation({
      id: "inv-wl-strict",
      metadata: { source: "external_issue" },
    }));
    expect(invoked).toBe(false);
    const strictFlight = strictHarness.flightForInvocation("inv-wl-strict");
    expect(strictFlight?.state).toBe("failed");
    expect(strictFlight?.error).toContain("workloads.requireApiCredentials");

    // Ad-hoc work (default executionMode='work') runs cleanly on host even under strict workload policy, with zero warnings
    const workHarness = createHarness({
      endpoint: testEndpoint(),
      hostWorkloadPolicy: { requireApiCredentials: true },
      now: 22_000,
    });
    workHarness.seedFlight(testFlight({ id: "flt-work-ok", invocationId: "inv-work-ok" }));
    await workHarness.service.execute(testInvocation({
      id: "inv-work-ok",
      metadata: { source: "scout-cli" },
    }));
    const workFlight = workHarness.flightForInvocation("inv-work-ok");
    expect(workFlight?.state).toBe("completed");
    expect(workFlight?.metadata?.executionMode).toBe("work");
    expect(workFlight?.metadata?.workloadCredentialWarning).toBeUndefined();
    expect(workHarness.warnings).toHaveLength(0);
  });

  test("queues when no runnable endpoint is available", async () => {
    const harness = createHarness({ endpoint: undefined, now: 11_000 });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());

    expect(harness.persistedFlights).toEqual([
      expect.objectContaining({
        id: "flight-1",
        state: "queued",
        summary: "Message stored for Agent One. Will deliver when online.",
        metadata: expect.objectContaining({
          dispatchOutcome: {
            status: "queued_until_online",
            reason: "no_runnable_endpoint",
            checkedAt: 11_000,
          },
        }),
      }),
    ]);
    expect(harness.persistedEndpoints).toEqual([]);
    expect(harness.postedMessages).toEqual([]);
    expect(harness.statusMessages).toEqual([]);
  });

  test("does not prepare a provider session when the target actor is missing", async () => {
    let prepared = false;
    const endpoint = testEndpoint({
      agentId: "missing-session-actor",
      transport: "codex_app_server",
      sessionId: "missing-session-actor",
      metadata: {
        sessionBacked: true,
        pendingExternalSession: true,
      },
    });
    const harness = createHarness({
      agent: null,
      endpoint,
      async ensureEndpoint() {
        prepared = true;
        return { externalSessionId: "provider-session-should-not-start" };
      },
    });

    harness.seedFlight(testFlight({ targetAgentId: "missing-session-actor" }));
    await harness.service.execute(testInvocation({ targetAgentId: "missing-session-actor" }));

    expect(prepared).toBe(false);
    expect(harness.persistedEndpoints).toEqual([]);
    expect(harness.persistedFlights.at(-1)?.state).toBe("queued");
  });

  test("reports the observed delivery rather than the dormant launch transport", async () => {
    const endpoint = testEndpoint({ harness: "claude", transport: "tmux" });
    const receipt = { surface: "gui", method: "scout-computer", ladderAttempted: ["gui"] };
    const harness = createHarness({
      endpoint,
      invokeResult: { output: "done", metadata: { lastInPlaceDelivery: { via: "scout-computer", ...receipt } } },
    });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());
    expect(harness.persistedFlights.at(-1)?.metadata?.dispatchAck).toMatchObject({ ...receipt, transport: "scout-computer" });
    expect(harness.postedMessages[0]?.metadata).toMatchObject({ ...receipt, responderTransport: "scout-computer" });
    expect(harness.persistedEndpoints.at(-1)?.transport).toBe("tmux");
  });

  test("runs a pairing endpoint to completion and posts a broker reply", async () => {
    const endpoint = testEndpoint({
      id: "endpoint-pairing",
      transport: "pairing_bridge",
      metadata: { agentName: "Agent One", startedAt: "1" },
    });
    const harness = createHarness({
      endpoint,
      previousEndpoint: endpoint,
      invokeResult: {
        output: "done",
        externalSessionId: "provider-session-2",
        metadata: { traceId: "trace-1" },
      },
      now: 20_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());

    expect(harness.persistedFlights.map((flight) => flight.state)).toEqual(["running", "completed"]);
    expect(harness.persistedFlights[0]?.metadata?.dispatchAck).toEqual(expect.objectContaining({
      endpointId: "endpoint-pairing",
      transport: "pairing_bridge",
      strategy: "attach",
    }));
    expect(harness.persistedFlights[1]).toEqual(expect.objectContaining({
      state: "completed",
      summary: "Agent One replied.",
      output: "done",
    }));
    expect(harness.persistedEndpoints).toHaveLength(3);
    expect(harness.persistedEndpoints[0]).toEqual(expect.objectContaining({
      id: "endpoint-pairing",
      state: "active",
    }));
    expect(harness.persistedEndpoints[1]).toEqual(expect.objectContaining({
      id: "endpoint-pairing",
      state: "active",
      metadata: expect.objectContaining({ externalSessionId: "provider-session-2" }),
    }));
    expect(harness.persistedEndpoints[2]).toEqual(expect.objectContaining({
      id: "endpoint-pairing",
      state: "idle",
      sessionId: "session-1",
      metadata: expect.objectContaining({
        traceId: "trace-1",
        externalSessionId: "provider-session-2",
        lastCompletedAt: 20_000,
      }),
    }));
    expect(harness.postedMessages).toHaveLength(1);
    expect(harness.postedMessages[0]).toEqual(expect.objectContaining({
      id: invocationResultMessageId("invocation-1"),
      actorId: "agent-1",
      body: "done",
      replyToMessageId: "message-1",
      audience: { notify: ["operator"] },
      metadata: expect.objectContaining({
        invocationId: "invocation-1",
        flightId: "flight-1",
        provenance: "test",
        responderTransport: "pairing_bridge",
      }),
    }));
  });

  for (const action of ["consult", "wake"] as const) {
    test(`persists provider metadata before the first completed ${action} snapshot`, async () => {
      const endpoint = testEndpoint({
        harness: "pi",
        transport: "pi_rpc",
        metadata: { pendingExternalSession: true },
      });
      const observedRuntime = { harness: "pi", model: "pi-observed-model", reasoningEffort: "high" };
      const harness = createHarness({
        endpoint,
        invokeResult: {
          output: "done",
          externalSessionId: "scout-adapter-session",
          metadata: {
            externalSessionId: "native-pi-session",
            observedRuntime,
            observedRuntimeAt: 19_500,
          },
        },
        now: 20_000,
      });

      harness.seedFlight(testFlight());
      await harness.service.execute(testInvocation({ action }));

      expect(harness.completionSnapshots).toHaveLength(1);
      const completedSnapshot = harness.completionSnapshots[0]!;
      expect(completedSnapshot.flight.output).toBe("done");
      expect(completedSnapshot.endpoints).toEqual([
        expect.objectContaining({
          id: endpoint.id,
          sessionId: endpoint.sessionId,
          state: "active",
          metadata: expect.objectContaining({
            externalSessionId: "native-pi-session",
            pendingExternalSession: false,
            observedRuntime,
            observedRuntimeAt: 19_500,
          }),
        }),
      ]);
      expect(harness.persistedEndpoints.at(-1)?.state).toBe("idle");
      expect(harness.endpointPersistence).toEqual([
        { state: "active", recoverQueuedFlights: true, flightState: "waking" },
        { state: "active", recoverQueuedFlights: false, flightState: "running" },
        { state: "idle", recoverQueuedFlights: true, flightState: "completed" },
      ]);
    });
  }

  test("promotes harness-observed runtime into the durable dispatch trace", async () => {
    const endpoint = testEndpoint({
      harness: "codex",
      transport: "codex_app_server",
    });
    const harness = createHarness({
      endpoint,
      invokeResult: {
        output: "done",
        metadata: {
          observedRuntime: {
            harness: "codex",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
          },
          observedRuntimeAt: 19_500,
        },
      },
      now: 20_000,
    });
    const executionResolution = createScoutExecutionResolution({
      requested: { harness: "codex", model: "5.6", reasoningEffort: "xhigh" },
      resolved: { harness: "codex", model: "gpt-5.6-sol", reasoningEffort: "xhigh" },
      source: { harness: "flag", model: "flag", reasoningEffort: "flag" },
      resolvedAt: 10_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation({ executionResolution }));

    const completed = harness.persistedFlights.at(-1);
    expect(completed?.metadata?.dispatchAck).toEqual(expect.objectContaining({
      executionResolution: expect.objectContaining({
        observedAt: 19_500,
        harness: expect.objectContaining({ observed: "codex", drift: "match" }),
        model: expect.objectContaining({ observed: "gpt-5.6-sol", drift: "match" }),
        reasoningEffort: expect.objectContaining({ observed: "high", drift: "mismatch" }),
      }),
    }));
  });

  test("the session's own model and effort reach the flight mid-turn and after a broker reply closed it", async () => {
    const endpoint = testEndpoint({
      harness: "claude",
      transport: "tmux",
      sessionId: "session-tmux-claude",
      metadata: { agentName: "agent-one", sessionBacked: true, pendingExternalSession: true },
    });
    const observation: LocalEndpointSessionObservation = {
      sessionId: "native-claude-session",
      runtime: { harness: "claude", model: "claude-opus-5-5", reasoningEffort: "high" },
      runtimeSource: "claude-statusline",
      evidence: { source: "claude-session-record" },
      observedAt: 19_000,
    };
    // The ask requested only the harness; model and effort come from the session.
    const executionResolution = createScoutExecutionResolution({
      requested: { harness: "claude" }, resolved: { harness: "claude" }, source: { harness: "flag" }, resolvedAt: 10_000,
    });
    const midTurnResolutions: unknown[] = [];
    let harness!: ReturnType<typeof createHarness>;
    harness = createHarness({
      endpoint,
      now: 20_000,
      async invokeEndpoint(nextEndpoint, _invocation, hooks) {
        await hooks?.onSessionObserved?.(sessionObservationMetadata(nextEndpoint, observation));
        midTurnResolutions.push((harness.flightForInvocation("invocation-1")?.metadata?.dispatchAck as any)?.executionResolution);
        // The worker answers with `reply`, which completes the flight before the turn returns.
        harness.seedFlight({ ...harness.flightForInvocation("invocation-1")!, state: "completed", completedAt: 19_500,
          metadata: { ...harness.flightForInvocation("invocation-1")!.metadata, completedByBrokerReply: true } });
        return { output: "", metadata: sessionObservationMetadata(nextEndpoint, observation) };
      },
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation({ executionResolution }));

    const sessionReport = {
      harness: expect.objectContaining({ requested: "claude", observed: "claude", drift: "match" }),
      model: { observed: "claude-opus-5-5", observedAt: 19_000, drift: "not_requested" },
      reasoningEffort: { observed: "high", observedAt: 19_000, drift: "not_requested" },
      sessionId: "native-claude-session",
    };
    expect(midTurnResolutions[0]).toEqual(expect.objectContaining(sessionReport));
    const flight = harness.flightForInvocation("invocation-1")!;
    expect(flight.state).toBe("completed");
    expect((flight.metadata?.dispatchAck as any)?.executionResolution).toEqual(expect.objectContaining(sessionReport));
    expect((flight.metadata?.sessionTrace as any[]).at(-1)?.executionResolution).toEqual(expect.objectContaining(sessionReport));
    // The session record carries the same observation.
    expect(harness.persistedEndpoints.at(-1)?.metadata?.observedRuntime)
      .toEqual({ harness: "claude", model: "claude-opus-5-5", reasoningEffort: "high" });
  });

  test("foreground Codex gets the task title before startup and releases its writer when idle", async () => {
    const work: WorkItemRecord = {
      id: "work-1", kind: "work_item", title: "Style the session viewer", state: "working",
      acceptanceState: "none", createdById: "operator", createdAt: 1, updatedAt: 1,
    };
    for (const [placement, workId, threadId, expectedName] of [
      ["foreground", work.id, undefined, work.title],
      ["foreground", undefined, undefined, "Review the viewer"],
      ["foreground", work.id, "existing", undefined],
      ["background", work.id, undefined, undefined],
      ["attached", work.id, undefined, undefined],
    ] as const) {
      const observed: Array<string | undefined> = [];
      const harness = createHarness({
        work,
        endpoint: testEndpoint({ transport: "codex_app_server", cwd: "/tmp/viewer",
          metadata: { placement, sessionBacked: true, pendingExternalSession: !threadId, threadId } }),
        async ensureEndpoint(endpoint) {
          const options = buildCodexEndpointSessionOptions(endpoint);
          observed.push(options.threadName);
          expect(options.idleParkMs).toBe(placement === "foreground" ? 1_000 : 0);
          return { externalSessionId: threadId ?? "new-thread" };
        },
        async invokeEndpoint(endpoint) {
          observed.push(buildCodexEndpointSessionOptions(endpoint).threadName);
          return { output: "done" };
        },
      });
      harness.seedFlight(testFlight());
      await harness.service.execute(testInvocation({ collaborationRecordId: workId, task: "## Review the viewer\nDetails" }));
      expect(observed).toEqual([expectedName, expectedName]);
    }
  });

  test("records which Codex app-server served an attached session in the dispatch trace", async () => {
    const endpoint = testEndpoint({
      harness: "codex",
      transport: "codex_app_server",
      metadata: { placement: "attached", codexConnection: "attach" },
    });
    const codexAppServer = {
      connection: "attached",
      socketPath: "/Users/op/.codex/app-server-control/app-server-control.sock",
      pid: null,
      userAgent: "Codex Desktop/0.147.0",
      appServerVersion: "0.147.0",
      codexHome: "/Users/op/.codex",
      platformOs: "macos",
      capabilityGaps: ["scout_mcp_injection", "launch_args", "process_env"],
      connectedAt: 19_000,
    };
    const harness = createHarness({
      endpoint,
      invokeResult: { output: "done", metadata: { codexAppServer } },
      now: 20_000,
    });
    const executionResolution = createScoutExecutionResolution({
      requested: { harness: "codex" },
      resolved: { harness: "codex" },
      source: { harness: "flag" },
      resolvedAt: 10_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation({ executionResolution }));

    expect(harness.persistedFlights[0]?.metadata?.dispatchAck).toEqual(expect.objectContaining({
      placement: "attached",
    }));
    expect(harness.persistedFlights.at(-1)?.metadata?.dispatchAck).toEqual(expect.objectContaining({
      placement: "attached",
      executionResolution: expect.objectContaining({ codexAppServer }),
    }));
  });

  test("keeps inline and none replies durable without enqueueing requester notifications", async () => {
    for (const replyMode of ["inline", "none"] as const) {
      const endpoint = testEndpoint();
      const harness = createHarness({
        endpoint,
        previousEndpoint: endpoint,
        invokeResult: { output: `${replyMode} reply` },
      });

      harness.seedFlight(testFlight());
      await harness.service.execute(testInvocation({ metadata: { replyMode } }));

      expect(harness.postedMessages).toHaveLength(1);
      expect(harness.postedMessages[0]?.body).toBe(`${replyMode} reply`);
      expect(harness.postedMessages[0]?.audience).toEqual({ delivery: "none" });
    }
  });

  test("enqueues requester notifications for explicit notify replies", async () => {
    const endpoint = testEndpoint();
    const harness = createHarness({ endpoint, previousEndpoint: endpoint });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation({ metadata: { replyMode: "notify" } }));

    expect(harness.postedMessages[0]?.audience).toEqual({ notify: ["operator"] });
  });

  test("runs a cardless session endpoint without an agent card", async () => {
    const sessionActor = testActor({
      id: "session-cardless-1",
      kind: "session",
      displayName: "openscout:session",
      handle: "session-cardless-1",
      metadata: { cardless: true },
    });
    const endpoint = testEndpoint({
      id: "endpoint-cardless",
      agentId: sessionActor.id,
      transport: "claude_stream_json",
      harness: "claude",
      sessionId: sessionActor.id,
      metadata: {
        cardless: true,
        sessionBacked: true,
        pendingExternalSession: true,
      },
    });
    const harness = createHarness({
      agent: null,
      actor: sessionActor,
      endpoint,
      invokeResult: {
        output: "session reply",
        externalSessionId: "provider-session-1",
        metadata: { usage: { input_tokens: 120, cache_read_input_tokens: 35, estimatedUsd: 0.01, apiKeySource: "none" } },
      },
      now: 25_000,
    });

    harness.seedFlight(testFlight({ targetAgentId: sessionActor.id }));
    await harness.service.execute(testInvocation({ targetAgentId: sessionActor.id, collaborationRecordId: "work-child" }));

    expect(harness.persistedFlights.map((flight) => flight.state)).toEqual(["running", "completed"]);
    expect(harness.persistedFlights[1]).toEqual(expect.objectContaining({
      state: "completed",
      summary: "openscout:session replied.",
      output: "session reply",
    }));
    expect(harness.persistedFlights[0]?.metadata?.dispatchAck).toEqual(expect.objectContaining({
      sessionId: sessionActor.id,
    }));
    expect(harness.persistedFlights[1]?.metadata?.dispatchAck).toEqual(expect.objectContaining({
      sessionId: "provider-session-1",
      refinesSessionId: sessionActor.id,
    }));
    expect(harness.persistedFlights[1]?.metadata?.sessionTrace).toEqual([
      expect.objectContaining({ sessionId: "provider-session-1", startedAt: 25_000 }),
    ]);
    expect(harness.persistedEndpoints.at(-1)).toEqual(expect.objectContaining({
      id: "endpoint-cardless",
      state: "idle",
      metadata: expect.objectContaining({
        externalSessionId: "provider-session-1",
        budgetContext: expect.objectContaining({
          sessionId: "provider-session-1", flightId: "flight-1", invocationId: "invocation-1", workId: "work-child",
        }),
        pendingExternalSession: false,
      }),
    }));
    expect(budgetObservationsFromEndpoint(harness.persistedEndpoints.at(-1)!).usage).toMatchObject([{
      sessionId: "provider-session-1", flightId: "flight-1", invocationId: "invocation-1", workId: "work-child",
      inputTokens: 155, billingMode: "subscription", billedUsd: 0, estimatedUsd: 0.01,
    }]);
    expect(harness.postedMessages).toHaveLength(1);
    expect(harness.postedMessages[0]).toEqual(expect.objectContaining({
      actorId: sessionActor.id,
      body: "session reply",
      metadata: expect.objectContaining({
        responderSessionId: sessionActor.id,
        responderAgentName: sessionActor.handle,
      }),
    }));
  });

  test("records a provider replacement on one endpoint as a second session span", async () => {
    const sessionActor = testActor({
      id: "session-cardless-replaced",
      kind: "session",
      displayName: "openscout:replaced-session",
      handle: "session-cardless-replaced",
      metadata: { cardless: true },
    });
    const endpoint = testEndpoint({
      id: "endpoint-cardless-replaced",
      agentId: sessionActor.id,
      transport: "tmux",
      harness: "claude",
      sessionId: sessionActor.id,
      metadata: {
        cardless: true,
        sessionBacked: true,
        pendingExternalSession: false,
        externalSessionId: "provider-session-a",
      },
    });
    const harness = createHarness({
      agent: null,
      actor: sessionActor,
      endpoint,
      invokeResult: {
        output: "replacement reply",
        externalSessionId: "provider-session-b",
      },
      now: 26_000,
    });

    harness.seedFlight(testFlight({ targetAgentId: sessionActor.id }));
    await harness.service.execute(testInvocation({ targetAgentId: sessionActor.id }));

    expect(harness.persistedFlights.at(-1)?.metadata?.dispatchAck).toEqual(expect.objectContaining({
      sessionId: "provider-session-b",
    }));
    expect(harness.persistedFlights.at(-1)?.metadata?.dispatchAck).not.toHaveProperty("refinesSessionId");
    expect(harness.persistedFlights.at(-1)?.metadata?.sessionTrace).toEqual([
      expect.objectContaining({
        sessionId: "provider-session-a",
        endedAt: 26_000,
      }),
      expect.objectContaining({
        sessionId: "provider-session-b",
        startedAt: 26_000,
      }),
    ]);
  });

  test("uses pointer-forward alias copy for cardless session dispatch acks", async () => {
    const sessionActor = testActor({
      id: "session-chopin-1",
      kind: "session",
      displayName: "Project Chopin",
      handle: "project-chopin",
      metadata: { cardless: true, handle: "project-chopin" },
    });
    const endpoint = testEndpoint({
      id: "endpoint-chopin",
      agentId: sessionActor.id,
      transport: "codex_app_server",
      harness: "codex",
      sessionId: sessionActor.id,
      projectRoot: "/Users/you/dev/scope",
      cwd: "/Users/you/dev/scope",
      metadata: {
        cardless: true,
        handle: "project-chopin",
        sessionBacked: true,
        pendingExternalSession: true,
      },
    });
    const harness = createHarness({
      agent: null,
      actor: sessionActor,
      endpoint,
      invokeResult: { output: "done" },
      now: 25_000,
    });

    harness.seedFlight(testFlight({ targetAgentId: sessionActor.id }));
    await harness.service.execute(testInvocation({ targetAgentId: sessionActor.id }));

    expect(harness.persistedFlights[0]?.summary).toBe(
      "alias project-chopin → session-chopin-1 (scope, codex) acknowledged via attach.",
    );
  });

  test("keeps a provider session provisional until a deferred cardless turn completes", async () => {
    const turnGate = deferred();
    const sessionActor = testActor({
      id: "session-spinoza-2",
      kind: "session",
      displayName: "Project Spinoza 2",
      handle: "project-spinoza-2",
      metadata: { cardless: true, handle: "project-spinoza-2" },
    });
    const endpoint = testEndpoint({
      id: "endpoint-spinoza-2",
      agentId: sessionActor.id,
      transport: "codex_app_server",
      harness: "codex",
      sessionId: sessionActor.id,
      projectRoot: "/Users/you/dev/openscout-derived-state-retention",
      cwd: "/Users/you/dev/openscout-derived-state-retention",
      metadata: {
        cardless: true,
        handle: "project-spinoza-2",
        sessionBacked: true,
        pendingExternalSession: true,
      },
    });
    let invokedEndpoint: AgentEndpoint | null = null;
    const harness = createHarness({
      agent: null,
      actor: sessionActor,
      endpoint,
      ensureResult: {
        externalSessionId: null,
      },
      async invokeEndpoint(nextEndpoint) {
        invokedEndpoint = nextEndpoint;
        await turnGate.promise;
        return {
          output: "investigation complete",
          externalSessionId: "019ff3f8-322d-7572-990f-447725ffd348",
        };
      },
      now: 30_000,
    });

    harness.seedFlight(testFlight({ targetAgentId: sessionActor.id }));
    const execution = harness.service.execute(testInvocation({ targetAgentId: sessionActor.id }));

    await waitFor(() => invokedEndpoint !== null);

    expect(harness.persistedEndpoints[0]).toEqual(expect.objectContaining({
      id: endpoint.id,
      state: "idle",
      // The Scout-owned id remains stable for routing.
      sessionId: sessionActor.id,
      metadata: expect.objectContaining({
        pendingExternalSession: true,
      }),
    }));
    expect(harness.persistedEndpoints[0]?.metadata?.externalSessionId).toBeUndefined();
    expect(harness.persistedEndpoints[0]?.metadata?.threadId).toBeUndefined();
    expect(invokedEndpoint).toEqual(expect.objectContaining({
      sessionId: sessionActor.id,
      metadata: expect.objectContaining({
        pendingExternalSession: true,
      }),
    }));
    expect(harness.persistedFlights).toHaveLength(1);
    expect(harness.persistedFlights[0]).toEqual(expect.objectContaining({
      state: "running",
      summary: "alias project-spinoza-2 → session-spinoza-2 (openscout-derived-state-retention, codex) acknowledged via attach.",
      metadata: expect.objectContaining({
        dispatchAck: expect.objectContaining({
          sessionId: sessionActor.id,
        }),
        sessionTrace: [expect.objectContaining({
          sessionId: sessionActor.id,
        })],
      }),
    }));

    turnGate.resolve();
    await execution;

    expect(harness.persistedFlights.at(-1)).toEqual(expect.objectContaining({
      state: "completed",
      output: "investigation complete",
      metadata: expect.objectContaining({
        dispatchAck: expect.objectContaining({
          sessionId: "019ff3f8-322d-7572-990f-447725ffd348",
          refinesSessionId: sessionActor.id,
        }),
      }),
    }));
    expect(harness.persistedEndpoints.at(-1)).toEqual(expect.objectContaining({
      id: endpoint.id,
      state: "idle",
      sessionId: sessionActor.id,
      metadata: expect.objectContaining({
        externalSessionId: "019ff3f8-322d-7572-990f-447725ffd348",
        threadId: "019ff3f8-322d-7572-990f-447725ffd348",
        pendingExternalSession: false,
      }),
    }));
  });

  test("promotes Codex thread identity onto the active endpoint as soon as turn/start is acknowledged", async () => {
    const turnGate = deferred<void>();
    const submittedGate = deferred<void>();
    const threadId = "019ff3f8-7777-7572-990f-447725ffd349";
    const sessionActor = testActor({
      id: "session-prokofiev",
      kind: "session",
      displayName: "example-app-prokofiev",
      handle: "project-prokofiev",
    });
    const endpoint = testEndpoint({
      id: "endpoint-session-prokofiev",
      agentId: sessionActor.id,
      transport: "codex_app_server",
      harness: "codex",
      sessionId: sessionActor.id,
      projectRoot: "/Users/you/dev/example-app",
      cwd: "/Users/you/dev/example-app",
      metadata: {
        cardless: true,
        placement: "background",
        handle: "project-prokofiev",
        sessionBacked: true,
        pendingExternalSession: true,
      },
    });
    let beforeTurnIdEndpoint: AgentEndpoint | undefined;
    const harness = createHarness({
      agent: null,
      actor: sessionActor,
      endpoint,
      ensureResult: { externalSessionId: null },
      async invokeEndpoint(_nextEndpoint, _invocation, hooks) {
        await hooks?.onCodexSubmission?.({ threadId, method: "turn/start" });
        beforeTurnIdEndpoint = harness.persistedEndpoints.at(-1);
        await hooks?.onCodexSubmission?.({ threadId, method: "turn/start", turnId: "turn-1" });
        submittedGate.resolve();
        await turnGate.promise;
        return { output: "first turn done", externalSessionId: threadId };
      },
      now: 40_000,
    });

    harness.seedFlight(testFlight({ targetAgentId: sessionActor.id }));
    const execution = harness.service.execute(testInvocation({ targetAgentId: sessionActor.id }));

    await submittedGate.promise;
    expect(beforeTurnIdEndpoint?.metadata?.externalSessionId).toBeUndefined();
    expect(harness.persistedEndpoints.at(-1)).toEqual(expect.objectContaining({
      id: endpoint.id,
      state: "active",
      sessionId: sessionActor.id,
      metadata: expect.objectContaining({
        externalSessionId: threadId,
        threadId,
        pendingExternalSession: false,
      }),
    }));

    turnGate.resolve();
    await execution;

    expect(harness.persistedFlights.at(-1)).toEqual(expect.objectContaining({
      state: "completed",
      metadata: expect.objectContaining({
        dispatchAck: expect.objectContaining({
          sessionId: threadId,
          refinesSessionId: sessionActor.id,
        }),
      }),
    }));
  });

  test("adds originating message attachments to local invocation context", async () => {
    let capturedInvocation: InvocationRequest | null = null;
    const endpoint = testEndpoint({
      id: "endpoint-tmux",
      transport: "tmux",
      harness: "claude",
    });
    const harness = createHarness({
      endpoint,
      message: testMessage({
        attachments: [
          {
            id: "att-1",
            mediaType: "image/png",
            fileName: "screenshot.png",
            url: "http://127.0.0.1:3200/api/blobs/blob-1",
          },
        ],
      }),
      async invokeEndpoint(_endpoint, invocation) {
        capturedInvocation = invocation;
        return { output: "" };
      },
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation({ action: "wake" }));

    expect(capturedInvocation?.context).toEqual({
      scoutMessageAttachments: [
        {
          id: "att-1",
          mediaType: "image/png",
          fileName: "screenshot.png",
          url: "http://127.0.0.1:3200/api/blobs/blob-1",
        },
      ],
    });
    expect(harness.persistedFlights.map((flight) => flight.state)).toEqual(["running", "completed"]);
  });

  test("keeps requester wait timeout flights running", async () => {
    const endpoint = testEndpoint({
      id: "endpoint-tmux",
      transport: "tmux",
    });
    const harness = createHarness({
      endpoint,
      invokeError: new RequesterWaitTimeoutError({ label: "agent", timeoutMs: 5_000 }),
      now: 30_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());

    expect(harness.persistedFlights.map((flight) => flight.state)).toEqual(["running", "running"]);
    expect(harness.persistedFlights[1]).toEqual(expect.objectContaining({
      state: "running",
      summary: "Agent One is still working.",
      error: undefined,
      completedAt: undefined,
      metadata: expect.objectContaining({
        requesterTimedOut: true,
        timeoutMs: 5_000,
        timeoutScope: "requester_wait",
      }),
    }));
    expect(harness.statusMessages).toEqual([]);
    expect(harness.warnings).toEqual([
      "[openscout-runtime] Agent One is still working; requester wait timed out after 5000ms.",
    ]);
  });

  test("keeps grok-acp requester wait timeouts running instead of failing", async () => {
    const endpoint = testEndpoint({
      id: "endpoint-grok-acp",
      transport: "grok_acp",
      harness: "grok-acp",
      metadata: { agentName: "Grok ACP" },
    });
    const harness = createHarness({
      endpoint,
      invokeError: new RequesterWaitTimeoutError({ label: "Grok ACP", timeoutMs: 100 }),
      now: 31_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation({ timeoutMs: 100 }));

    expect(harness.persistedFlights.map((flight) => flight.state)).toEqual(["running", "running"]);
    expect(harness.persistedFlights[1]).toEqual(expect.objectContaining({
      state: "running",
      summary: "Agent One is still working.",
      error: undefined,
      completedAt: undefined,
      metadata: expect.objectContaining({
        requesterTimedOut: true,
        timeoutMs: 100,
        timeoutScope: "requester_wait",
      }),
    }));
    expect(harness.statusMessages).toEqual([]);
  });

  test("dispatch verification stalls do not mark a live endpoint offline", async () => {
    const endpoint = testEndpoint({
      id: "endpoint-tmux",
      transport: "tmux",
      state: "working",
    });
    const harness = createHarness({
      endpoint,
      invokeError: new DispatchStalledError({
        sessionName: "session-live",
        paneTail: "❯ queued prompt remains visible",
        retries: 1,
      }),
      now: 32_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());

    expect(harness.persistedFlights.map(f => f.state)).toEqual(["running", "waiting"]);
    const pending = harness.persistedFlights.at(-1);
    expect(pending?.metadata?.dispatchOutcome).toEqual({
      status: "submission_unknown", method: "tmux", reason: "dispatch_stalled", checkedAt: 32_000,
    });
    expect(pending?.completedAt).toBeUndefined();
    expect(pending?.error).toBeUndefined();
    expect(pending?.metadata?.dispatchStalledPaneTail).toBeUndefined();
    expect(harness.endpointPersistence.at(-1)?.recoverQueuedFlights).toBe(false);
    expect(harness.persistedEndpoints.map(e => e.state)).toEqual(["active", "working"]);
    expect(harness.statusMessages).toEqual([]);
  });

  test("a logged-out harness fails the ask with the reason and keeps the endpoint routable", async () => {
    const harness = createHarness({
      endpoint: testEndpoint({ id: "endpoint-tmux", transport: "tmux", state: "idle" }),
      invokeError: new DeliveryBlockedError({
        stage: "harness_not_logged_in",
        summary: "Claude Code is not logged in.",
        message: "Claude Code in this terminal is not logged in.",
      }),
      now: 32_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());

    expect(harness.persistedFlights.at(-1)).toEqual(expect.objectContaining({
      state: "failed",
      summary: expect.stringContaining("Claude Code is not logged in."),
      metadata: expect.objectContaining({ failureStage: "harness_not_logged_in" }),
    }));
    expect(harness.persistedEndpoints.at(-1)).toEqual(expect.objectContaining({
      state: "idle",
      metadata: expect.objectContaining({ lastFailureStage: "harness_not_logged_in" }),
    }));
    expect(harness.statusMessages).toHaveLength(1);
  });

  for (const reason of ["Selected model is at capacity (serverOverloaded)", "Provider refused this turn's content"]) {
    for (const targetSessionId of ["endpoint-codex", "session-codex", "thread-codex"]) {
      test(`a live Codex turn failure stays routable for ${targetSessionId}: ${reason}`, async () => {
        const endpoint = testEndpoint({ id: "endpoint-codex", transport: "codex_app_server", sessionId: "session-codex",
          metadata: { threadId: "thread-codex", externalSessionId: "thread-codex" } });
        let submissions = 0;
        const harness = createHarness({ endpoint, isLocalAgentEndpointAlive: () => true,
          async resolveEndpoint() {
            const current = harness.persistedEndpoints.at(-1) ?? endpoint;
            // A failed endpoint would be refused by availability before submit.
            return current.state === "offline" ? undefined : current;
          },
          async invokeEndpoint() {
            if (++submissions === 1) throw new Error(reason);
            return { output: "Next turn delivered", externalSessionId: "thread-codex" };
          },
        });
        harness.seedFlight(testFlight());
        await harness.service.execute(testInvocation({ execution: { session: "existing", targetSessionId } }));
        expect(harness.persistedFlights.at(-1)).toMatchObject({ state: "failed", error: reason });
        expect(harness.persistedEndpoints.at(-1)).toMatchObject({ state: "idle", metadata: { lastError: reason } });
        harness.seedFlight(testFlight({ id: "flight-2", invocationId: "invocation-2" }));
        await harness.service.execute(testInvocation({ id: "invocation-2", execution: { session: "existing", targetSessionId } }));
        expect(submissions).toBe(2);
        expect(harness.flightForInvocation("invocation-2")).toMatchObject({ state: "completed", output: "Next turn delivered" });
      });
    }
  }

  const a2aEndpoint = () => testEndpoint({
    id: "endpoint-a2a",
    harness: "http",
    transport: "http",
    sessionId: undefined,
    address: "http://127.0.0.1:43191/rpc",
    metadata: { agentName: "agent-one", a2aExecutionUrl: "http://127.0.0.1:43191/rpc" },
  });

  test("an A2A peer that answers with an error keeps its endpoint routable", async () => {
    let submissions = 0;
    const harness = createHarness({
      endpoint: a2aEndpoint(),
      async invokeEndpoint() {
        if (++submissions === 1) throw new A2APeerError("src/nope.js is not a file in the project (-32603)", -32603);
        return { output: "Next turn delivered" };
      },
    });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());
    expect(harness.persistedFlights.at(-1)).toMatchObject({
      state: "failed",
      summary: "Agent One answered with an error.",
      error: "src/nope.js is not a file in the project (-32603)",
    });
    expect(harness.persistedEndpoints.at(-1)).toMatchObject({
      state: "idle",
      metadata: { lastError: "src/nope.js is not a file in the project (-32603)" },
    });
    harness.seedFlight(testFlight({ id: "flight-2", invocationId: "invocation-2" }));
    await harness.service.execute(testInvocation({ id: "invocation-2" }));
    expect(submissions).toBe(2);
    expect(harness.flightForInvocation("invocation-2")).toMatchObject({ state: "completed", output: "Next turn delivered" });
  });

  test("an A2A peer that cannot be reached takes its endpoint offline", async () => {
    const harness = createHarness({
      endpoint: a2aEndpoint(),
      invokeError: new Error("A2A endpoint http://127.0.0.1:43191/rpc could not be reached: Unable to connect"),
    });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());
    expect(harness.persistedFlights.at(-1)).toMatchObject({ state: "failed", summary: "Agent One failed to respond." });
    expect(harness.persistedEndpoints.at(-1)).toMatchObject({ state: "offline" });
  });

  test("a failed turn on a dead Codex process still takes its endpoint offline", async () => {
    const harness = createHarness({ endpoint: testEndpoint({ transport: "codex_app_server" }),
      isLocalAgentEndpointAlive: () => false, invokeError: new Error("app-server connection closed") });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());
    expect(harness.persistedEndpoints.at(-1)).toMatchObject({ state: "offline" });
  });

  test("a late transport error does not overwrite a broker-reply completion", async () => {
    // Reproduced by adversarial review on #296: broker reply completes the
    // invocation mid-invoke, then the transport errors. The failure path must
    // not overwrite the terminal completed record (which would strand a
    // `failed` state carrying the successful output).
    const harness = createHarness({
      endpoint: testEndpoint({ id: "endpoint-tmux", transport: "tmux" }),
      async invokeEndpoint() {
        harness.seedFlight(testFlight({
          state: "completed",
          summary: "Agent One replied.",
          output: "broker reply body",
          completedAt: 40_000,
          metadata: { completedByBrokerReply: true },
        }));
        throw new Error("transport exploded after reply");
      },
      now: 41_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());

    expect(harness.persistedFlights.map((flight) => flight.state)).toEqual(["running"]);
    expect(harness.statusMessages).toEqual([]);
    // Endpoint bookkeeping still records the transport failure.
    expect(harness.persistedEndpoints.at(-1)).toEqual(expect.objectContaining({
      state: "offline",
      metadata: expect.objectContaining({ lastError: "transport exploded after reply" }),
    }));
  });

  test("a late transport error does not overwrite a cancellation", async () => {
    const harness = createHarness({
      endpoint: testEndpoint({ id: "endpoint-tmux", transport: "tmux" }),
      async invokeEndpoint() {
        harness.seedFlight(testFlight({
          state: "cancelled",
          summary: "Cancelled by requester.",
          completedAt: 40_000,
          metadata: { a2aCancelledAt: 40_000 },
        }));
        throw new Error("transport exploded after cancel");
      },
      now: 41_000,
    });

    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());

    const terminalStates = harness.persistedFlights.map((flight) => flight.state);
    expect(terminalStates).not.toContain("failed");
    expect(harness.statusMessages).toEqual([]);
  });

  test("re-entering running clears a prior attempt's transient failure metadata", async () => {
    // Reproduced by adversarial review on #296: failure metadata written
    // before the running transition leaked into the eventual success record
    // through the key-wise metadata merge.
    const harness = createHarness({
      endpoint: testEndpoint(),
      async invokeEndpoint() {
        const running = harness.flightForInvocation("invocation-1");
        expect(running?.metadata?.dispatchOutcome).toBeUndefined();
        expect(running?.metadata?.heldThreadId).toBeUndefined();
        return { output: "second attempt reply" };
      },
      now: 50_000,
    });

    harness.seedFlight(testFlight({
      state: "queued",
      error: "dispatch stalled",
      completedAt: 45_000,
      metadata: {
        failureStage: "dispatch_stalled",
        dispatchOutcome: { status: "queued_until_online", reason: "thread_held_externally", checkedAt: 45_000 },
        heldThreadId: "old-held-thread",
        dispatchStalledSession: "scout-tmux-1",
        dispatchStalledRetries: 2,
        dispatchStalledPaneTail: "…",
        keepMe: "not-transient",
      },
    }));
    await harness.service.execute(testInvocation());

    const completed = harness.persistedFlights.at(-1);
    expect(completed).toEqual(expect.objectContaining({ state: "completed", output: "second attempt reply" }));
    expect(completed?.metadata?.failureStage).toBeUndefined();
    expect(completed?.metadata?.dispatchStalledSession).toBeUndefined();
    expect(completed?.metadata?.dispatchStalledRetries).toBeUndefined();
    expect(completed?.metadata?.dispatchStalledPaneTail).toBeUndefined();
    expect(completed?.metadata?.keepMe).toBe("not-transient");
    expect(completed?.metadata?.dispatchAck).toBeDefined();
  });

  test("launch deduplicates active invocation tasks", async () => {
    const endpoint = testEndpoint();
    const harness = createHarness({ endpoint });
    const invocation = testInvocation();
    const flight = testFlight();

    harness.seedFlight(flight);
    harness.service.launch(invocation);
    harness.service.launch(invocation);
    expect(harness.service.hasActiveInvocation(invocation.id)).toBe(true);
    expect(harness.activeInvocationTasks).toHaveLength(1);
    await harness.activeInvocationTasks.get(invocation.id);
    expect(harness.service.hasActiveInvocation(invocation.id)).toBe(false);
  });

  test("advertises queue support only for serial direct adapters on this authority", () => {
    const harness = createHarness();
    for (const transport of ["claude_stream_json", "pi_rpc", "grok_acp", "kimi_acp", "cursor_acp", "opencode_acp", "devin_acp"] as const) {
      expect(harness.service.supportsQueuedEndpoint(testEndpoint({ transport, state: "active" }))).toBe(true);
      expect(harness.service.supportsQueuedEndpoint(testEndpoint({ transport, nodeId: "remote" }))).toBe(false);
    }
    for (const transport of ["tmux", "ghostty", "pairing_bridge", "mcp_poll", "a2a_http", "claude_channel"] as const) {
      expect(harness.service.supportsQueuedEndpoint(testEndpoint({ transport }))).toBe(false);
    }
  });

  test("does not advertise Codex queue support for unresolved native turns", () => {
    const harness = createHarness();
    for (const sessionBacked of [false, true]) {
      expect(harness.service.supportsQueuedEndpoint(testEndpoint({
        transport: "codex_app_server",
        state: "active",
        metadata: { sessionBacked },
      }))).toBe(false);
    }
  });

  test("serializes different invocations for the same local route", async () => {
    const endpoint = testEndpoint();
    const firstGate = deferred();
    const started: string[] = [];
    const harness = createHarness({
      endpoint,
      async invokeEndpoint(_endpoint, nextInvocation) {
        started.push(nextInvocation.id);
        if (nextInvocation.id === "invocation-1") {
          await firstGate.promise;
        }
        return { output: `reply ${nextInvocation.id}` };
      },
    });

    const firstInvocation = testInvocation({ id: "invocation-1" });
    const secondInvocation = testInvocation({ id: "invocation-2" });
    harness.seedFlight(testFlight({ id: "flight-1", invocationId: firstInvocation.id }));
    harness.seedFlight(testFlight({ id: "flight-2", invocationId: secondInvocation.id }));
    harness.service.launch(firstInvocation);
    harness.service.launch(secondInvocation);

    await waitFor(() => started.length === 1);
    expect(started).toEqual(["invocation-1"]);

    firstGate.resolve();
    await harness.activeInvocationTasks.get(secondInvocation.id);

    expect(started).toEqual(["invocation-1", "invocation-2"]);
    expect(harness.persistedFlights.filter((flight) => flight.state === "running").map((flight) => flight.invocationId))
      .toEqual(["invocation-1", "invocation-2"]);
  });

  test("serializes aliases of one resolved endpoint before preparation", async () => {
    const gate = deferred();
    const prepared: string[] = [];
    const started: string[] = [];
    const endpoint = testEndpoint({ sessionId: "sess.canonical", metadata: { externalSessionId: "native-1" } });
    const harness = createHarness({
      endpoint,
      async ensureEndpoint(current) {
        prepared.push(String(current.metadata?.lastInvocationId ?? "first"));
        return {};
      },
      async invokeEndpoint(_endpoint, invocation) {
        started.push(invocation.id);
        if (invocation.id === "invocation-1") await gate.promise;
        return { output: invocation.id };
      },
    });
    harness.seedFlight(testFlight());
    harness.seedFlight(testFlight({ id: "flight-2", invocationId: "invocation-2" }));
    harness.service.launch(testInvocation({ execution: { targetSessionId: "sess.canonical" } }));
    harness.service.launch(testInvocation({ id: "invocation-2", execution: { harness: "codex", targetSessionId: "native-1" } }));
    await waitFor(() => started.length === 1);
    expect(prepared).toHaveLength(1);
    expect(started).toEqual(["invocation-1"]);
    gate.resolve();
    await harness.activeInvocationTasks.get("invocation-2");
    expect(started).toEqual(["invocation-1", "invocation-2"]);
    expect(prepared).toEqual(["first", "invocation-1"]);
  });

  test("runs intentionally isolated endpoints for one agent independently", async () => {
    const gate = deferred();
    const started: string[] = [];
    const harness = createHarness({
      async resolveEndpoint(invocation) {
        return testEndpoint({ id: `endpoint-${invocation.id}`, sessionId: `session-${invocation.id}` });
      },
      async invokeEndpoint(_endpoint, invocation) {
        started.push(invocation.id);
        await gate.promise;
        return { output: invocation.id };
      },
    });
    harness.seedFlight(testFlight());
    harness.seedFlight(testFlight({ id: "flight-2", invocationId: "invocation-2" }));
    harness.service.launch(testInvocation({ execution: { session: "new", harness: "codex" } }));
    harness.service.launch(testInvocation({ id: "invocation-2", execution: { session: "new", harness: "codex" } }));
    await waitFor(() => started.length === 2);
    expect(started).toEqual(["invocation-1", "invocation-2"]);
    gate.resolve();
    await Promise.all(harness.activeInvocationTasks.values());
  });

  test("cancellation while queued prevents preparation and external submission", async () => {
    const gate = deferred();
    const started: string[] = [];
    let preparations = 0;
    const harness = createHarness({
      endpoint: testEndpoint(),
      async ensureEndpoint() { preparations += 1; return {}; },
      async invokeEndpoint(_endpoint, invocation) {
        started.push(invocation.id);
        await gate.promise;
        return { output: invocation.id };
      },
    });
    harness.seedFlight(testFlight());
    harness.seedFlight(testFlight({ id: "flight-2", invocationId: "invocation-2" }));
    harness.service.launch(testInvocation());
    harness.service.launch(testInvocation({ id: "invocation-2" }));
    await waitFor(() => started.length === 1);
    harness.seedFlight(testFlight({ id: "flight-2", invocationId: "invocation-2", state: "cancelled" }));
    gate.resolve();
    await harness.activeInvocationTasks.get("invocation-2");
    expect(started).toEqual(["invocation-1"]);
    expect(preparations).toBe(1);
    expect(harness.flightForInvocation("invocation-2")?.state).toBe("cancelled");
    expect(harness.persistedFlights.filter((flight) => flight.invocationId === "invocation-2")).toEqual([]);
  });

  for (const phase of ["resolution", "preparation", "endpoint_write", "running_write", "attachment_read"] as const) {
    test(`cancellation during ${phase} prevents external submission`, async () => {
      const entered = deferred();
      const release = deferred();
      const endpoint = testEndpoint();
      let executorCalls = 0;
      async function pause(at: typeof phase) {
        if (at !== phase) return;
        entered.resolve();
        await release.promise;
      }
      const harness = createHarness({
        endpoint,
        async resolveEndpoint() { await pause("resolution"); return endpoint; },
        async ensureEndpoint() { await pause("preparation"); return {}; },
        async afterPersistEndpoint(current) { if (current.state === "active") await pause("endpoint_write"); },
        async afterTransition(current) { if (current.state === "running") await pause("running_write"); },
        async readMessage() { await pause("attachment_read"); return undefined; },
        async invokeEndpoint() { executorCalls += 1; return { output: "must not execute" }; },
      });
      harness.seedFlight(testFlight());
      const execution = harness.service.execute(testInvocation());
      await entered.promise;
      harness.seedFlight(testFlight({ state: "cancelled", summary: "Cancelled during preparation" }));
      release.resolve();
      await execution;
      expect(executorCalls).toBe(0);
      expect(harness.flightForInvocation("invocation-1")?.state).toBe("cancelled");
      expect(harness.postedMessages).toEqual([]);
      expect(harness.statusMessages).toEqual([]);
      expect(harness.persistedEndpoints.at(-1)?.state).not.toBe("active");
    });
  }

  for (const state of ["completed", "failed", "cancelled"] as const) {
    test(`does not resolve or submit an already ${state} invocation`, async () => {
      let resolutions = 0;
      const harness = createHarness({ async resolveEndpoint() { resolutions += 1; return testEndpoint(); } });
      harness.seedFlight(testFlight({ state }));
      await harness.service.execute(testInvocation());
      expect(resolutions).toBe(0);
      expect(harness.persistedFlights).toEqual([]);
      expect(harness.persistedEndpoints).toEqual([]);
    });
  }

  test("late wake completion preserves cancellation", async () => {
    const harness = createHarness({
      endpoint: testEndpoint(),
      async invokeEndpoint() {
        harness.seedFlight(testFlight({ state: "cancelled" }));
        return { output: "late receipt" };
      },
    });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation({ action: "wake" }));
    expect(harness.flightForInvocation("invocation-1")?.state).toBe("cancelled");
    expect(harness.persistedFlights.map((flight) => flight.state)).toEqual(["running"]);
    expect(harness.postedMessages).toEqual([]);
  });

  test("an unacknowledged Codex submission stays waiting without safe-retry evidence", async () => {
    const harness = createHarness({
      endpoint: testEndpoint(),
      invokeError: new CodexAppServerControlError({ method: "turn/start", timeoutMs: 30_000, submissionUnknown: true }),
    });
    harness.seedFlight(testFlight({ metadata: { dispatchOutcome: { status: "not_submitted", checkedAt: 1_000 } } }));
    await harness.service.execute(testInvocation());
    expect(harness.flightForInvocation("invocation-1")).toMatchObject({
      state: "waiting",
      metadata: { dispatchOutcome: { status: "submission_unknown", method: "turn/start" } },
    });
    expect(harness.postedMessages).toEqual([]);
    expect(harness.statusMessages).toEqual([]);
    expect(harness.persistedEndpoints.at(-1)?.state).toBe("active");
  });

  test("durable completion contains the reply intent before any delivery attempt", async () => {
    let executorCalls = 0;
    const harness = createHarness({
      endpoint: testEndpoint(),
      async invokeEndpoint() { executorCalls += 1; return { output: "saved result" }; },
      async deliverInvocationResult() {
        const current = harness.flightForInvocation("invocation-1")!;
        expect(current.state).toBe("completed");
        expect(current.metadata?.resultReply).toEqual(expect.objectContaining({
          version: 1, status: "pending", message: expect.objectContaining({ body: "saved result", createdAt: current.completedAt }),
        }));
        throw new Error("delivery crashed after result commit");
      },
    });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());
    expect(harness.flightForInvocation("invocation-1")?.state).toBe("completed");
    expect(harness.persistedEndpoints.at(-1)?.state).toBe("idle");
    expect(harness.postedMessages).toEqual([]);
    expect(await harness.resultDeliveryService.deliver("invocation-1")).toBe("delivered");
    await harness.service.execute(testInvocation());
    expect(executorCalls).toBe(1);
    expect(harness.postedMessages.map((message) => message.body)).toEqual(["saved result"]);
  });

  test("reply intent and terminal output share the same secret redaction", async () => {
    const secret = "fixture-local-result-intent-sensitive-value";
    registerSecretValue(secret, "local-result-intent-test");
    const harness = createHarness({ endpoint: testEndpoint(), invokeResult: { output: `answer ${secret}` } });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());
    const captured = harness.completionSnapshots[0]!.flight;
    expect(captured.output).toBe("answer [redacted]");
    expect(JSON.stringify(captured.metadata?.resultReply)).not.toContain(secret);
    expect(harness.postedMessages[0]?.body).toBe(captured.output);
  });

  test("a concurrent cancellation at completion prevents posting the proposed reply", async () => {
    const harness = createHarness({
      endpoint: testEndpoint(),
      async afterTransition(flight) {
        if (flight.state === "completed") harness.seedFlight(testFlight({ state: "cancelled" }));
      },
    });
    harness.seedFlight(testFlight());
    await harness.service.execute(testInvocation());
    expect(harness.flightForInvocation("invocation-1")?.state).toBe("cancelled");
    expect(harness.postedMessages).toEqual([]);
  });

  test("slow reply delivery does not hold the endpoint execution lane", async () => {
    const release = deferred();
    const started: string[] = [];
    const harness = createHarness({
      endpoint: testEndpoint(),
      async invokeEndpoint(_endpoint, invocation) { started.push(invocation.id); return { output: invocation.id }; },
      async deliverInvocationResult() { await release.promise; },
    });
    harness.seedFlight(testFlight());
    harness.seedFlight(testFlight({ id: "flight-2", invocationId: "invocation-2" }));
    harness.service.launch(testInvocation());
    harness.service.launch(testInvocation({ id: "invocation-2" }));
    await waitFor(() => started.length === 2);
    expect(started).toEqual(["invocation-1", "invocation-2"]);
    release.resolve();
    await Promise.all(harness.activeInvocationTasks.values());
  });
});

describe("tmux session observation across the invocation boundary", () => {
  test("a turn's harness evidence binds the endpoint so the follow-up continues the same session", async () => {
    // Producer: the tmux invoke path reports what the harness's own record
    // says about the pane, through the same metadata the resolver reads.
    const nativeId = "7b81300d-0a9c-4953-8d7f-9274b11ebdfb";
    const endpoint = testEndpoint({
      id: "endpoint-woolf-20-tmux",
      transport: "tmux",
      harness: "claude",
      state: "active",
      sessionId: "session-mtus22pe-emx8hl",
      cwd: "/Users/you/dev/openscout",
      projectRoot: "/Users/you/dev/openscout",
      metadata: {
        source: "scout-isolated-agent-session",
        sessionBacked: true,
        pendingExternalSession: true,
        pendingExternalSessionAt: 9_000,
        model: "claude-opus-5",
        alive: true,
      },
    });
    const observation: LocalEndpointSessionObservation = {
      sessionId: nativeId,
      runtime: { harness: "claude", model: "claude-opus-5", reasoningEffort: "high" },
      runtimeSource: "claude-statusline",
      evidence: { source: "claude-session-record", tmuxSession: "session-mtus22pe-emx8hl", pid: 17446 },
      observedAt: 12_000,
    };
    const harness = createHarness({
      endpoint,
      invokeResult: {
        output: "first reply",
        metadata: sessionObservationMetadata(endpoint, observation),
      },
    });
    harness.seedFlight(testFlight());

    await harness.service.execute(testInvocation());

    const bound = harness.persistedEndpoints.at(-1);
    expect(bound).toEqual(expect.objectContaining({
      id: endpoint.id,
      sessionId: "session-mtus22pe-emx8hl",
      metadata: expect.objectContaining({
        externalSessionId: nativeId,
        pendingExternalSession: false,
        observedSessionId: nativeId,
        observedRuntime: { harness: "claude", model: "claude-opus-5", reasoningEffort: "high" },
        observedRuntimeSource: "claude-statusline",
        observedSessionEvidence: expect.objectContaining({ source: "claude-session-record", pid: 17446 }),
      }),
    }));

    // Consumer: a follow-up naming either id resolves the same endpoint,
    // with current harness evidence and no caller adoption.
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    await runtime.upsertEndpoint(bound!);
    const resolver = new BrokerLocalEndpointResolver({
      nodeId: "node-1",
      runtime,
      isLocalAgentEndpointAlive: (candidate) => candidate.metadata?.alive === true,
      observeLocalEndpointSession: async () => observation,
      ensureLocalSessionEndpointOnline: async () => ({}),
      ensureLocalAgentBindingOnline: async () => null,
      createIsolatedAgentEndpoint: async () => null,
      upsertActor: async () => {},
      upsertAgent: async () => {},
      persistEndpoint: async () => {},
      now: () => 10_000_000,
    });
    for (const targetSessionId of [nativeId, "session-mtus22pe-emx8hl"]) {
      const resolved = await resolver.resolveLocalEndpointForInvocation(testInvocation({
        execution: { session: "existing", targetSessionId },
        ensureAwake: true,
      }));
      expect(resolved?.id).toBe(endpoint.id);
    }

    // An exact runtime is judged on the observed evidence, not the launch flags.
    await expect(resolver.resolveLocalEndpointForInvocation(testInvocation({
      execution: { session: "existing", targetSessionId: nativeId, harness: "claude", model: "claude-sonnet-5" },
      ensureAwake: true,
    }))).rejects.toThrow("session_runtime_mismatch");
    const exact = await resolver.resolveLocalEndpointForInvocation(testInvocation({
      execution: { session: "existing", targetSessionId: nativeId, harness: "claude", model: "claude-opus-5", reasoningEffort: "high" },
      ensureAwake: true,
    }));
    expect(exact?.id).toBe(endpoint.id);
  });

  test("a harness spawned mid-turn is bound before the turn ends and stays bound if the turn fails", async () => {
    const nativeId = "4b073f76-a315-4d55-8042-efa553901fc0";
    const endpoint = testEndpoint({
      id: "endpoint.session-muiialba-muzkmi.tmux",
      transport: "tmux",
      harness: "claude",
      state: "idle",
      sessionId: "session-muiialba-muzkmi",
      metadata: {
        source: "scout-cardless-session",
        sessionBacked: true,
        cardless: true,
        pendingExternalSession: true,
        pendingExternalSessionAt: 9_000,
      },
    });
    const observation: LocalEndpointSessionObservation = {
      sessionId: nativeId,
      runtime: { harness: "claude" },
      runtimeSource: "claude-session-record",
      evidence: { source: "claude-session-record", tmuxSession: "session-muiialba-muzkmi", pid: 91934 },
      observedAt: 12_000,
    };
    let boundMidTurn: AgentEndpoint | undefined;
    const harness = createHarness({
      endpoint,
      async invokeEndpoint(running, _invocation, hooks) {
        await hooks?.onSessionObserved?.(sessionObservationMetadata(running, observation));
        boundMidTurn = harness.persistedEndpoints.at(-1);
        // The turn never completes cleanly and its end-of-turn evidence is lost.
        throw new Error("tmux harness exited");
      },
    });
    harness.seedFlight(testFlight());

    await harness.service.execute(testInvocation());

    expect(boundMidTurn).toEqual(expect.objectContaining({
      state: "active",
      metadata: expect.objectContaining({
        externalSessionId: nativeId,
        pendingExternalSession: false,
        observedSessionId: nativeId,
        lastInvocationId: "invocation-1",
      }),
    }));
    expect(harness.persistedFlights.at(-1)?.state).toBe("failed");
    expect(harness.persistedEndpoints.at(-1)?.metadata).toEqual(expect.objectContaining({
      externalSessionId: nativeId,
      pendingExternalSession: false,
      observedSessionId: nativeId,
    }));
  });

  test("a transport that is holding an ask reports it on the task, and is told when the task was cancelled", async () => {
    const seen: Array<{ summary: string | undefined; go: boolean | undefined }> = [];
    const harness = createHarness({
      endpoint: testEndpoint({ transport: "tmux", harness: "claude" }),
      async invokeEndpoint(_endpoint, _invocation, hooks) {
        await hooks?.onProgress?.("Held until the turn ends.");
        seen.push({ summary: harness.flightForInvocation("invocation-1")?.summary, go: hooks?.shouldContinue?.() });

        harness.seedFlight(testFlight({ state: "cancelled", summary: "Cancelled by the sender" }));
        await hooks?.onProgress?.("Delivered. Waiting for its reply.");
        seen.push({ summary: harness.flightForInvocation("invocation-1")?.summary, go: hooks?.shouldContinue?.() });
        return { output: "" };
      },
    });
    harness.seedFlight(testFlight());

    await harness.service.execute(testInvocation());

    expect(seen).toEqual([
      { summary: "Held until the turn ends.", go: true },
      // Progress never reopens a cancelled task.
      { summary: "Cancelled by the sender", go: false },
    ]);
    expect(harness.flightForInvocation("invocation-1")?.state).toBe("cancelled");
    expect(harness.postedMessages).toEqual([]);
  });

  test("a delivery into an open session keeps its place on the flight, and reads back what an earlier runtime left", async () => {
    const held = { phase: "held", since: 1_000 };
    const typed = { phase: "typed", since: 1_000, at: 5_000, via: "tmux", location: "tmux work · %3", transcriptOffset: 4_096 };
    const seen: unknown[] = [];
    const harness = createHarness({
      endpoint: testEndpoint({ transport: "tmux", harness: "claude" }),
      async invokeEndpoint(_endpoint, _invocation, hooks) {
        const save = hooks?.saveInPlaceCheckpoint as (checkpoint: unknown) => Promise<void>;
        // Left by the runtime that ran this task before.
        seen.push(hooks?.inPlaceCheckpoint?.());
        await save(typed);
        seen.push(hooks?.inPlaceCheckpoint?.());
        seen.push(harness.flightForInvocation("invocation-1")?.state);
        await save(null);
        seen.push(hooks?.inPlaceCheckpoint?.());

        // A cancelled task keeps its record and is never reopened by a write.
        await save(held);
        harness.seedFlight(testFlight({ state: "cancelled", summary: "Cancelled by the sender", metadata: { inPlace: held } }));
        await save(typed);
        seen.push(hooks?.inPlaceCheckpoint?.());
        return { output: "" };
      },
    });
    harness.seedFlight(testFlight({ metadata: { inPlace: held } }));

    await harness.service.execute(testInvocation());

    expect(seen).toEqual([held, typed, "running", null, held]);
    expect(harness.flightForInvocation("invocation-1")?.state).toBe("cancelled");
  });
});


test("local dispatch reads queued follow-ups by task index without enumerating history", async () => {
  let observed: InvocationRequest | undefined;
  const ids: string[] = [];
  const followup = testMessage({ body: "Narrow scope", metadata: { taskFollowup: { invocationId: "invocation-1" } } });
  const h = createHarness({ endpoint: testEndpoint({ transport: "codex_app_server" }), failOnHistoryScan: true,
    pendingTaskFollowups: async id => { ids.push(id); return [followup]; },
    invokeEndpoint: async (_endpoint, invocation) => { observed = invocation; return { output: "done" }; },
  });
  const invocation = testInvocation();
  // Match the fixture's canonical task id, not an assumed one.
  followup.metadata = { taskFollowup: { invocationId: invocation.id } };
  h.seedFlight(testFlight());
  await h.service.execute(invocation);
  expect(ids).toEqual([invocation.id]);
  expect(observed?.task).toContain("Task follow-ups:\nNarrow scope");
});


describe("failure causes are recorded at the local invocation boundary", () => {
  test.each([
    ["harness_start", new FailedRunError("harness_start", "Composer never became ready")],
    ["endpoint_lost", new FailedRunError("endpoint_lost", "Session exited before reply")],
    ["disk_full", Object.assign(new Error("reply file write failed"), { code: "ENOSPC" })],
    ["harness_error", new Error("session/prompt failed (-32603)")],
    ["harness_error", new Error("Permission keys were not acknowledged")],
  ] as const)("execution failure %s is structured before flight promotion", async (cause, error) => {
    const h = createHarness({ endpoint: testEndpoint(), invokeError: error });
    h.seedFlight(testFlight()); await h.service.execute(testInvocation());
    expect(h.persistedFlights.at(-1)).toMatchObject({ state: "failed", metadata: { failureCause: cause } });
  });
  test.each([
    ["harness_start", new Error("session_identity_unobserved")],
    ["harness_start", Object.assign(new Error("cwd does not exist"), { code: "ENOENT" })],
    ["disk_full", Object.assign(new Error("no space"), { code: "ENOSPC" })],
  ] as const)("preparation failure %s is structured without classifying its prose", async (cause, error) => {
    const h = createHarness({ endpoint: testEndpoint(), resolveError: error });
    h.seedFlight(testFlight()); await h.service.execute(testInvocation());
    expect(h.persistedFlights.at(-1)).toMatchObject({ state: "failed", metadata: { failureCause: cause } });
  });
});

test("a refused launch fails its flight before any endpoint is resolved or started", async () => {
  let resolved = 0;
  let prepared = 0;
  const h = createHarness({
    endpoint: testEndpoint(),
    resolveEndpoint: async () => { resolved += 1; return testEndpoint(); },
    ensureEndpoint: async () => { prepared += 1; return {}; },
    refuseLaunch: () => "thread_archived: thread chn-1 is archived; send a new message in it to reopen it",
  });
  h.seedFlight(testFlight());
  await h.service.execute(testInvocation());
  expect(resolved).toBe(0);
  expect(prepared).toBe(0);
  expect(h.persistedFlights.at(-1)).toMatchObject({ state: "failed" });
  expect(h.persistedFlights.at(-1)?.error).toContain("thread_archived");
});
