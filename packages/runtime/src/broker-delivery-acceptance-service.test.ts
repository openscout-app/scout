import { CHECKPOINT_SCHEMA } from "@openscout/protocol";
import { TestWriter } from "./test-helpers/spine-fixture.js";
import { BrokerWorkLifecycleService, WorkLifecycleRegistry } from "./broker-work-lifecycles.js";
import { contractedWork } from "./test-helpers/contracted-work.js";
import { BrokerWorkItemStore } from "./broker-work-item-store.js";
import { createInMemoryControlRuntime } from "./broker.js";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createThreadLocks } from "./broker-agent-threads.js";
import { BrokerRequestReceipts } from "./broker-request-receipts.js";
import { BrokerCommandAdmission } from "./broker-storage-pressure.js";
import { messageWithAcceptedFlight } from "./broker-delivery-receipt-recovery.js";

import {
  buildScoutReturnAddress,
  SCOUT_RUNTIME_CATALOG,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type ScoutDeliverRequest,
  type ScoutDispatchEnvelope,
  type ScoutDispatchRecord,
  type ScoutOwnedRuntimeCatalog,
} from "@openscout/protocol";

import { recoverSessionInputDelivery } from "./broker-session-input-delivery.js";
import type { SessionInputDeliveryOptions } from "./broker-session-input-delivery.js";
import { wakeLocalHarnessSession } from "./broker-session-wake.js";
import { brokerDeliverRequestSchema } from "./broker-command-boundary-schemas.js";
import { deliverScoutRequest, prepareScoutSessionReply } from "./delivery-client.js";
import { createHash } from "node:crypto";
import { canonicalRequest } from "./broker-request-receipts.js";
import { BrokerDeliveryAcceptanceService, defaultTaskWorkItemTitle, validateTaskDelivery, type BrokerDeliveryAcceptanceServiceOptions } from "./broker-delivery-acceptance-service.js";
import { workRetryFreshCardlessCompletion } from "./broker-work-retry.js";
import { BrokerDeliveryRouter, type InvocationResolution } from "./broker-delivery-routing.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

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

function testEndpoint(input: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "endpoint-1",
    agentId: "agent-1",
    nodeId: "node-1",
    harness: "codex",
    transport: "tmux",
    state: "idle",
    sessionId: "session-1",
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
    body: "please investigate",
    audience: { notify: ["agent-1"], reason: "direct_message" },
    visibility: "workspace",
    policy: "durable",
    createdAt: 20_000,
    metadata: {},
    ...input,
  };
}

function testSnapshot(input: {
  agents?: Record<string, AgentDefinition>;
  endpoints?: Record<string, AgentEndpoint>;
  conversations?: Record<string, ConversationDefinition>;
  messages?: Record<string, MessageRecord>;
} = {}): RuntimeSnapshot {
  return {
    nodes: {},
    actors: {},
    agents: input.agents ?? {},
    endpoints: input.endpoints ?? {},
    conversations: input.conversations ?? {},
    bindings: {},
    messages: input.messages ?? {},
    readCursors: {},
    invocations: {},
    flights: {},
    collaborationRecords: {},
  };
}

function createHarness(input: {
  resolution?: InvocationResolution;
  resolveTaskSkill?: BrokerDeliveryAcceptanceServiceOptions["resolveTaskSkill"];
  resolveDeliveryTarget?: BrokerDeliveryAcceptanceServiceOptions["resolveBrokerDeliveryTargetWithImplicitProjectAgent"];
  conversation?: ConversationDefinition;
  conversationForRequest?: (
    request: { requesterId: string; targetAgentId?: string; channel?: string },
  ) => ConversationDefinition;
  snapshot?: RuntimeSnapshot;
  isOperatorTarget?: (payload: ScoutDeliverRequest) => boolean;
  isScoutTarget?: (payload: ScoutDeliverRequest) => boolean;
  cardlessEndpointHarness?: AgentEndpoint["harness"];
  cardlessEndpointOverride?: Partial<AgentEndpoint>;
  runtimeCatalog?: ScoutOwnedRuntimeCatalog;
  now?: number;
  requestReceipts?: BrokerRequestReceipts;
  commandAdmission?: BrokerCommandAdmission;
  readAcceptedInvocation?: (id: string) => Promise<InvocationRequest | undefined>;
  prepareWork?: BrokerDeliveryAcceptanceServiceOptions["prepareDeliveryWorkItemIfNeeded"];
  duringCommit?: () => void;
  submitSessionInput?: SessionInputDeliveryOptions["submitSessionInput"];
  readAcceptedMessage?: (id: string) => Promise<MessageRecord | undefined>;
  onPostedMessage?: (message: MessageRecord) => Promise<void>;
  agentThreads?: BrokerDeliveryAcceptanceServiceOptions["agentThreads"];
} = {}) {
  const agent = testAgent();
  const endpoint = testEndpoint();
  const conversation = input.conversation ?? testConversation();
  const snapshot = input.snapshot ?? testSnapshot({
    agents: { [agent.id]: agent },
    endpoints: { [endpoint.id]: endpoint },
    conversations: { [conversation.id]: conversation },
  });
  const ensuredActors: string[] = [];
  const conversationsRequested: Array<{ requesterId: string; targetAgentId?: string; channel?: string }> = [];
  const postedMessages: MessageRecord[] = [];
  const acceptedInvocations: InvocationRequest[] = [];
  const dispatchedInvocations: InvocationRequest[] = [];
  const cardlessProjectSessionCalls: Array<{
    projectPath: string;
    host?: string;
    execution?: InvocationRequest["execution"];
    projectAgent?: ScoutDeliverRequest["projectAgent"];
    workspace?: "new_worktree";
    requesterId: string;
    createdAt: number;
  }> = [];
  const recordedDispatches: Array<{ envelope: ScoutDispatchEnvelope; requesterId?: string }> = [];
  const recordedWorkItemPayloads: ScoutDeliverRequest[] = [];
  const operatorIssues: Array<{
    kind: "unassigned_scout" | "rejected" | "unavailable";
    requestId: string;
    requesterId: string;
    requesterNodeId: string;
    targetLabel: string;
    detail: string;
  }> = [];
  const operatorSignals: Array<{
    signal: NonNullable<ScoutDeliverRequest["operatorSignal"]>;
    messageId: string;
    conversationId: string;
    requesterId: string;
    requesterNodeId: string;
  }> = [];
  const operatorNeeds: MessageRecord[] = [];
  const localAgentSyncReasons: string[] = [];
  let idCounter = 0;

  const service = new BrokerDeliveryAcceptanceService({
    agentThreads: input.agentThreads,
    resolveTaskSkill: input.resolveTaskSkill,
    requestReceipts: input.requestReceipts,
    submitSessionInput: input.submitSessionInput,
    upsertSessionInputActor: async actor => { snapshot.actors[actor.id] = actor; },
    readAcceptedMessage: input.readAcceptedMessage,
    commandAdmission: input.commandAdmission,
    readAcceptedInvocation: input.readAcceptedInvocation,
    nodeId: "node-1",
    operatorActorId: "operator",
    runtimeSnapshot: () => snapshot,
    ...(input.runtimeCatalog
      ? { readRuntimeCatalog: async () => ({ catalog: input.runtimeCatalog! }) }
      : {}),
    createId: (prefix) => `${prefix}-${++idCounter}`,
    syncRegisteredLocalAgentsIfChanged: async (reason) => {
      localAgentSyncReasons.push(reason);
    },
    metadataStringValue: (metadata, key) => {
      const value = metadata?.[key];
      return typeof value === "string" && value.trim() ? value.trim() : null;
    },
    messageRefCandidateForRouteTarget: () => null,
    resolveBrokerMessageRef: () => null,
    async ensureBrokerActorForDelivery(actorId) {
      ensuredActors.push(actorId);
    },
    async ensureBrokerDeliveryConversation(request) {
      conversationsRequested.push(request);
      return input.conversationForRequest?.(request) ?? conversation;
    },
    brokerRouteKind: (conversationInput) => conversationInput.kind === "direct" ? "dm" : "channel",
    messageVisibilityForConversation: (conversationInput) => conversationInput?.visibility ?? "workspace",
    brokerActorDisplayName: (_snapshot, actorId) => actorId === agent.id ? agent.displayName : actorId,
    brokerTargetLabel: (agentInput) => agentInput.selector ?? agentInput.handle ?? agentInput.id,
    homeEndpointForAgent: (snapshotInput, agentId) =>
      Object.values(snapshotInput.endpoints).find((candidate) => candidate.agentId === agentId) ?? null,
    titleCaseName: (value) => value.slice(0, 1).toUpperCase() + value.slice(1),
    buildBrokerReturnAddressForActor: (_snapshot, actorId, options) => buildScoutReturnAddress({
      actorId,
      handle: actorId,
      conversationId: options?.conversationId,
      replyToMessageId: options?.replyToMessageId,
      sessionId: options?.sessionId,
    }),
    isOperatorDeliveryTarget: input.isOperatorTarget ?? (() => false),
    isLocalScoutProductTarget: input.isScoutTarget ?? (() => false),
    onlineConversationNotifyTargets: () => ["agent-1"],
    resolveBrokerDeliveryTargetWithImplicitProjectAgent: input.resolveDeliveryTarget ?? (async () =>
      input.resolution ?? { kind: "resolved", agent }),
    async createCardlessProjectSession(request) {
      cardlessProjectSessionCalls.push(request);
      const cardlessEndpoint = testEndpoint({
        id: "endpoint-cardless",
        agentId: "cardless-agent",
        sessionId: "session-cardless",
        harness: input.cardlessEndpointHarness ?? "codex",
        metadata: { cardless: true },
        ...input.cardlessEndpointOverride,
      });
      return {
        kind: "resolved_session",
        session: {
          sessionId: "session-cardless",
          actorId: "cardless-agent",
          endpoint: cardlessEndpoint,
          label: "Cardless Session",
          nodeId: "node-1",
        },
      };
    },
    async recordScoutDispatch(envelope, options) {
      recordedDispatches.push({ envelope, requesterId: options?.requesterId });
      const record: ScoutDispatchRecord = {
        id: `dispatch-${recordedDispatches.length}`,
        requesterId: options?.requesterId,
        ...envelope,
      };
      return { record };
    },
    describeUnavailableDeliveryTarget: () => null,
    buildUnavailableDispatchEnvelope: () => {
      throw new Error("unexpected unavailable dispatch");
    },
    prepareDeliveryWorkItemIfNeeded: input.prepareWork,
    recordDeliveryWorkItemIfNeeded: async ({ payload }) => {
      recordedWorkItemPayloads.push(payload);
      return { record: null };
    },
    deliveryWorkItemResolutionForTell: () => ({ record: null }),
    async postConversationMessage(message) {
      postedMessages.push(message);
      await input.onPostedMessage?.(message);
      return { ok: true };
    },
    async acceptInvocation(invocation, message) {
      input.duringCommit?.();
      if (message) postedMessages.push(message);
      acceptedInvocations.push(invocation);
      const flight: FlightRecord = {
        id: "flight-1",
        invocationId: invocation.id,
        requesterId: invocation.requesterId,
        targetAgentId: invocation.targetAgentId,
        state: "waking",
        startedAt: input.now ?? 10_000,
      };
      return flight;
    },
    async dispatchAcceptedInvocation(invocation) {
      dispatchedInvocations.push(invocation);
    },
    queueOperatorDeliveryIssue: (issue) => operatorIssues.push(issue),
    recordOperatorNeed: async message => { operatorNeeds.push(message); },
    queueOperatorSignal: (signal) => operatorSignals.push(signal),
    now: () => input.now ?? 10_000,
  });

  return {
    acceptedInvocations,
    cardlessProjectSessionCalls,
    conversationsRequested,
    dispatchedInvocations,
    ensuredActors,
    localAgentSyncReasons,
    operatorIssues,
    operatorSignals,
    operatorNeeds,
    postedMessages,
    recordedDispatches,
    recordedWorkItemPayloads,
    service,
  };
}

test("a lost handoff route fails before any implicit resolution, actor creation or delivery", async () => {
  const snapshot = testSnapshot();
  let resolutions = 0;
  const h = createHarness({ snapshot, resolveDeliveryTarget: async () => {
    resolutions++;
    return { kind: "resolved", agent: testAgent() };
  } });
  await expect(h.service.accept({
    caller: { actorId: "lead", nodeId: "node-1" }, intent: "consult", body: "Offer",
    target: { kind: "session_id", sessionId: "sess.12345678901234567890", host: "node-1", harness: "codex" },
    ensureAwake: false,
  }, { handoffActorId: "session-gone" })).rejects.toThrow("handoff recipient");
  expect(resolutions).toBe(0);
  expect(h.localAgentSyncReasons).toEqual([]);
  expect(h.ensuredActors).toEqual([]);
  expect(h.cardlessProjectSessionCalls).toEqual([]);
  expect(h.acceptedInvocations).toEqual([]);
  expect(snapshot.agents).toEqual({});
  expect(snapshot.actors).toEqual({});
});

describe("broker session input receipts", () => {
  const payload: ScoutDeliverRequest = { requestId: "mobile-reply-1", requesterId: "operator", requesterNodeId: "node-1",
    intent: "consult", body: "continue with this", sessionDelivery: "in_place_or_resume",
    target: { kind: "session_id", sessionId: "native-1", harness: "claude" }, execution: { session: "existing" } };

  test("native Codex replies preserve the managed thread and its CLI permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-mode-"));
    try {
      for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
        const agent = testAgent({ metadata: { sandbox } });
        const endpoint = testEndpoint({ transport: "codex_app_server", metadata: { threadId: "native-1", externalSessionId: "native-1" } });
        const snapshot = testSnapshot({ agents: { [agent.id]: agent }, endpoints: { [endpoint.id]: endpoint } });
        const router = new BrokerDeliveryRouter({
          runtimeSnapshot: () => snapshot, nodeId: "node-1", isInactiveLocalAgent: () => false,
        });
        let probes = 0;
        const harness = createHarness({ snapshot, requestReceipts: new BrokerRequestReceipts(directory),
          resolveDeliveryTarget: (request, options) => router.resolveWithImplicitProjectAgent(request, options),
          submitSessionInput: async () => { probes++; return { ok: false, code: "not_live" }; } });
        const command: ScoutDeliverRequest = { ...payload, requestId: sandbox,
          target: { kind: "session_id", sessionId: "native-1", harness: "codex" } };
        const result = await harness.service.accept(command);
        expect(result).toMatchObject({ kind: "delivery", targetAgentId: agent.id, targetSessionId: "native-1" });
        expect(await harness.service.accept(command)).toEqual(result);
        expect(probes).toBe(1);
        expect(harness.acceptedInvocations).toHaveLength(1);
        expect(agent.metadata?.sandbox).toBe(sandbox);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  for (const flag of [true, false, undefined]) {
    test(`native Codex reply guards a concurrent writer and replays refusal (forkIfLive=${flag})`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "scout-native-writer-"));
      try {
        let writer = false, submits = 0, resolves = 0, registrations = 0;
        const ledger = new BrokerRequestReceipts(directory);
        const command: ScoutDeliverRequest = { ...payload, target: { kind: "session_id", sessionId: "native-1", harness: "codex",
          ...(flag === undefined ? {} : { forkIfLive: flag }) } };
        const original = structuredClone(command);
        Object.freeze(command.target);
        const harness = createHarness({ requestReceipts: ledger, submitSessionInput: async () => {
          submits++;
          if (submits === 1) writer = true; // Another writer appears after the initial live-input probe.
          return { ok: false, code: "not_live" };
        }, resolveDeliveryTarget: async request => {
          resolves++;
          const target = request.target;
          if (target?.kind !== "session_id") throw new Error("expected native target");
          const wake = await wakeLocalHarnessSession({
            nodeId: "node-1", snapshotEndpoints: () => ({}), harnessSupportsResume: () => true,
            locate: () => ({ ok: true, session: { harness: "codex", nativeSessionId: "native-1", cwd: "/work/project",
              path: "/fixtures/native-1.jsonl", lastActivityAt: 1, match: "session_meta id" } }),
            registry: { upsertActor: async () => { registrations++; }, upsertEndpoint: async () => { registrations++; } },
            isCodexThreadLive: async () => writer,
          }, { nativeSessionId: target.sessionId, harness: "codex", forkIfLive: target.forkIfLive });
          return wake.ok ? { kind: "resolved", agent: testAgent() }
            : { kind: "unknown", label: "native-1", detail: wake.detail, sessionWakeReason: wake.reason };
        } });
        const refusal = await harness.service.accept(command);
        expect(refusal).toMatchObject({ kind: "rejected", rejection: { sessionWakeReason: "session_live_fork_unsupported" } });
        expect(registrations).toBe(0);
        writer = false;
        expect(await harness.service.accept(command)).toEqual(refusal);
        expect(submits).toBe(1); expect(resolves).toBe(1);
        expect(harness.acceptedInvocations).toHaveLength(0);
        expect(command).toEqual(original);
        expect((await ledger.get("operator", command.requestId!, "deliver"))?.fingerprint)
          .toBe(createHash("sha256").update(canonicalRequest(original)).digest("hex"));
        // Once the writer leaves, sending again is a new instruction, not a retry.
        expect(await harness.service.accept({ ...command, requestId: "new-instruction" })).toMatchObject({ kind: "delivery" });
        expect(submits).toBe(2); expect(harness.acceptedInvocations).toHaveLength(1);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }

  test("post-upgrade native retry replays a stored receipt with forkIfLive absent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-native-upgrade-"));
    try {
      const old: ScoutDeliverRequest = { ...payload, target: { kind: "session_id", sessionId: "native-1", harness: "codex" } };
      const ledger = new BrokerRequestReceipts(directory);
      const original = { kind: "rejected", accepted: false, reason: "invalid_target", rejection: { id: "old-refusal" } };
      await ledger.run("operator", old.requestId!, "deliver", old, async () => original);
      const fingerprint = (await ledger.get("operator", old.requestId!, "deliver"))!.fingerprint;
      const upgraded = createHarness({ requestReceipts: new BrokerRequestReceipts(directory),
        submitSessionInput: async () => { throw new Error("replay must not submit input"); },
        resolveDeliveryTarget: async () => { throw new Error("replay must not re-resolve"); } });
      expect(await upgraded.service.accept(old)).toEqual(original);
      expect((await ledger.get("operator", old.requestId!, "deliver"))!.fingerprint).toBe(fingerprint);
      expect(old.target).not.toHaveProperty("forkIfLive");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("a non-web client loses its reply then replays broker acceptance after restart without another input", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-native-client-"));
    const fetch = globalThis.fetch;
    try {
      let submits = 0, lose = true;
      const first = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => {
        submits++; return { ok: true, via: "tmux", location: "%3" };
      } });
      let service = first.service;
      globalThis.fetch = (async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (new URL(request.url).pathname === "/v1/node") return Response.json({ id: "node-1", capabilities: ["session-input-receipts/1"] });
        const accepted = await service.accept(brokerDeliverRequestSchema.parse(await request.json()));
        if (lose) { lose = false; throw new Error("lost response after native submission"); }
        return Response.json(accepted);
      }) as typeof globalThis.fetch;
      const prepared = prepareScoutSessionReply({ clientMessageId: "retained-native", requesterId: "operator", requesterNodeId: "node-1",
        sessionId: "native-1", harness: "claude", body: "continue", source: "reference-client" });
      const broker = { baseUrl: "https://native-client.test", expectedNodeId: "node-1", socketPath: null };
      await expect(deliverScoutRequest(broker, prepared)).rejects.toThrow("lost response");
      service = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => {
        throw new Error("replay must not submit or resume");
      } }).service;
      const result = await deliverScoutRequest(broker, prepared);
      expect(result).toMatchObject({ kind: "delivery", receipt: { inputSubmitted: { state: "submitted", sessionId: "native-1" } } });
      expect(result).not.toHaveProperty("flight"); expect(submits).toBe(1);
      expect(first.acceptedInvocations).toHaveLength(0); expect(first.postedMessages).toHaveLength(1);
    } finally { globalThis.fetch = fetch; await rm(directory, { recursive: true, force: true }); }
  });

  test("reserves before input, coalesces concurrent retries and replays after restart without a flight", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-input-"));
    try {
      const ledger = new BrokerRequestReceipts(directory);
      let submits = 0;
      const harness = createHarness({ requestReceipts: ledger, submitSessionInput: async input => {
        submits++;
        expect((await ledger.get("operator", payload.requestId!, "deliver"))?.state).toBe("unknown");
        expect(input).toEqual({ sessionId: "native-1", harness: "claude", body: payload.body });
        return { ok: true, via: "tmux", location: "%3" };
      } });
      const responses = await Promise.all([harness.service.accept(payload), harness.service.accept(payload)]);
      expect(submits).toBe(1);
      expect(responses[0]).toEqual(responses[1]);
      expect(responses[0]).toMatchObject({ kind: "delivery", targetAgentId: "flat-claude-native-1", receipt: {
        inputSubmitted: { kind: "in_place", state: "submitted", sessionId: "native-1", harness: "claude", via: "tmux", location: "%3" },
      } });
      expect("flight" in responses[0]!).toBe(false);
      expect(harness.acceptedInvocations).toHaveLength(0);
      expect(harness.dispatchedInvocations).toHaveLength(0);
      expect(harness.postedMessages).toHaveLength(1);
      expect(harness.postedMessages[0]?.audience).toEqual({ delivery: "none" });
      const restarted = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), now: 99_000,
        submitSessionInput: async () => { throw new Error("must not resubmit"); } });
      expect(await restarted.service.accept(payload)).toEqual(responses[0]);
      for (const changed of [{ ...payload, body: "different" }, { ...payload, target: { kind: "session_id" as const, sessionId: "native-2", harness: "claude" as const } }]) {
        await expect(restarted.service.accept(changed)).rejects.toThrow("different content");
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("only explicit not_live continues normal exact-session acceptance within the same receipt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-resume-"));
    try {
      let submits = 0;
      const harness = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => {
        submits++; return { ok: false, code: "not_live" };
      } });
      const response = await harness.service.accept(payload);
      expect(response.kind).toBe("delivery");
      expect(harness.acceptedInvocations).toHaveLength(1);
      expect(await harness.service.accept(payload)).toEqual(response);
      expect(submits).toBe(1);
      expect(harness.acceptedInvocations).toHaveLength(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("a definite live refusal is replayable and never resumes or submits a second time", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-refusal-"));
    try {
      let submits = 0;
      const harness = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => {
        submits++; return { ok: false, code: "session_blocked", via: "herdr", location: "pane1" };
      } });
      const result = await harness.service.accept(payload);
      expect(result).toMatchObject({ kind: "rejected", rejection: { sessionWakeReason: "session_blocked" } });
      expect(await harness.service.accept(payload)).toEqual(result);
      expect(submits).toBe(1);
      expect(harness.acceptedInvocations).toHaveLength(0);
      expect(harness.postedMessages).toHaveLength(0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("ambiguous input, unexpected throws, and failure before canonical commit remain unknown across restart", async () => {
    for (const failure of ["uncertain", "throw", "commit"] as const) {
      const directory = await mkdtemp(join(tmpdir(), "scout-session-unknown-"));
      try {
        let submits = 0;
        const harness = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => {
          submits++;
          if (failure === "throw") throw new Error("socket closed after input");
          if (failure === "uncertain") return { ok: false, code: "in_place_failed", via: "scout-app", location: "Codex", detail: "confirmation timed out" };
          return { ok: true, via: "tmux", location: "%3" };
        }, onPostedMessage: async () => { throw new Error("commit interrupted"); } });
        await expect(harness.service.accept(payload)).rejects.toThrow();
        expect(harness.acceptedInvocations).toHaveLength(0);
        const restarted = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => {
          submits++; return { ok: false, code: "not_live" };
        } });
        await expect(restarted.service.accept(payload)).rejects.toThrow("request_outcome_unknown");
        expect(submits).toBe(1);
        expect(restarted.acceptedInvocations).toHaveLength(0);
        expect((await new BrokerRequestReceipts(directory).get("operator", payload.requestId!, "deliver"))?.state).toBe("unknown");
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
  });

  test("canonical submission witness recovers an unknown ledger and rejects mismatched provenance", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-witness-"));
    try {
      let committed: MessageRecord | undefined;
      const harness = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => ({ ok: true, via: "herdr", location: "pane1" }),
        onPostedMessage: async message => { committed = message; throw new Error("lost commit acknowledgement"); } });
      await expect(harness.service.accept(payload)).rejects.toThrow("lost commit acknowledgement");
      const restarted = createHarness({ requestReceipts: new BrokerRequestReceipts(directory), readAcceptedMessage: async () => committed,
        submitSessionInput: async () => { throw new Error("must not resubmit"); } });
      const response = await restarted.service.accept(payload);
      expect(response).toMatchObject({ receipt: { inputSubmitted: { state: "submitted" } } });
      expect("flight" in response).toBe(false);
      expect(recoverSessionInputDelivery(committed, "different-requester", payload.requestId!)).toBeNull();
      expect(recoverSessionInputDelivery(committed, "operator", "different-request")).toBeNull();
      expect(recoverSessionInputDelivery({ ...committed!, originNodeId: "wrong-node" }, "operator", payload.requestId!)).toBeNull();
      expect(recoverSessionInputDelivery({ ...committed!, conversationId: "wrong-conversation" }, "operator", payload.requestId!)).toBeNull();
      const wrongSession = structuredClone(committed!);
      (wrongSession.metadata!.scoutSessionInputAcceptance as any).response.receipt.inputSubmitted.sessionId = "wrong-session";
      expect(recoverSessionInputDelivery(wrongSession, "operator", payload.requestId!)).toBeNull();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("rejects missing keys and unsupported semantics before input or ledger reservation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-validation-"));
    try {
      let submits = 0;
      const ledger = new BrokerRequestReceipts(directory);
      const harness = createHarness({ requestReceipts: ledger, submitSessionInput: async () => { submits++; return { ok: false, code: "not_live" }; } });
      for (const change of [{ requestId: undefined }, { body: " " }, { intent: "tell" }, { attachments: [{ id: "a", mediaType: "text/plain", url: "file:///a" }] },
        { workItem: { title: "work" } }, { execution: { session: "fork" } }, { execution: { model: "x" } },
        { invocationMetadata: { source: "scout-web", askWorkspace: "new_worktree" } },
        { target: { kind: "session_id", sessionId: "native-1" } }, { target: { kind: "session_id", sessionId: "native-1", harness: "claude", host: "remote" } }]) {
        await expect(harness.service.accept({ ...payload, ...change } as ScoutDeliverRequest)).rejects.toThrow();
      }
      expect(submits).toBe(0);
      expect(await ledger.get("operator", payload.requestId!, "deliver")).toBeNull();
      await expect(createHarness({ submitSessionInput: async () => ({ ok: false, code: "not_live" }) }).service.accept(payload)).rejects.toThrow("session_input_unsupported");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("submits an exact Antigravity reply once and replays the receipt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-antigravity-"));
    try {
      const submitted: string[] = [];
      const harness = createHarness({ requestReceipts: new BrokerRequestReceipts(directory),
        submitSessionInput: async input => { submitted.push(input.harness); return { ok: true, via: "herdr", location: "pane1" }; } });
      const request: ScoutDeliverRequest = { ...payload, target: { kind: "session_id", sessionId: "native-1", harness: "antigravity" } };
      for (let i = 0; i < 2; i++) {
        expect(await harness.service.accept(request)).toMatchObject({ receipt: { inputSubmitted: { harness: "antigravity", sessionId: "native-1" } } });
      }
      expect(submitted).toEqual(["antigravity"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("blocks Antigravity replies when waiting, oversized-written, or unreadable, and allows expired markers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-antigravity-guard-"));
    const recordsDir = await mkdtemp(join(tmpdir(), "scout-agy-guard-records-"));
    const previousDir = process.env.OPENSCOUT_ANTIGRAVITY_SESSIONS_DIR;
    process.env.OPENSCOUT_ANTIGRAVITY_SESSIONS_DIR = recordsDir;
    const sessionId = "5c314a48-8459-68e6-ca42-837436a0aecc";
    try {
      const { ANTIGRAVITY_WAITING_TTL_MS, writeAntigravitySessionRecord } = await import("./antigravity-session-records.js");
      let submits = 0;
      const makeHarness = () => createHarness({
        requestReceipts: new BrokerRequestReceipts(directory),
        submitSessionInput: async () => { submits += 1; return { ok: true, via: "herdr", location: "pane1" }; },
      });

      // 1. Oversized ask_question written via production writer stays bounded and blocks input.
      await writeAntigravitySessionRecord({
        sessionId,
        cwd: "/tmp/project",
        transcriptPath: null,
        status: "waiting",
        waitingFor: "Waiting on ask_question",
        statusUpdatedAt: Date.now(),
        toolCall: { id: "toolu_big", name: "ask_question", args: { prompt: "x".repeat(70_000) } },
      }, { directory: recordsDir });
      const blockedBig = await makeHarness().service.accept({
        ...payload,
        requestId: "agy-guard-big",
        target: { kind: "session_id", sessionId, harness: "antigravity" },
      });
      expect(blockedBig).toMatchObject({ kind: "rejected", rejection: { sessionWakeReason: "session_blocked" } });
      expect(submits).toBe(0);

      // 2. Corrupted/unreadable record fails closed as session_blocked.
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(recordsDir, `${sessionId}.json`), "{corrupt");
      const blockedCorrupt = await makeHarness().service.accept({
        ...payload,
        requestId: "agy-guard-corrupt",
        target: { kind: "session_id", sessionId, harness: "antigravity" },
      });
      expect(blockedCorrupt).toMatchObject({ kind: "rejected", rejection: { sessionWakeReason: "session_blocked" } });
      expect(submits).toBe(0);

      // 3. Expired waiting marker permits submission.
      await writeAntigravitySessionRecord({
        sessionId,
        cwd: "/tmp/project",
        transcriptPath: null,
        status: "waiting",
        waitingFor: "Old question",
        statusUpdatedAt: Date.now() - ANTIGRAVITY_WAITING_TTL_MS - 10_000,
        toolCall: null,
      }, { directory: recordsDir });
      const allowed = await makeHarness().service.accept({
        ...payload,
        requestId: "agy-guard-expired",
        target: { kind: "session_id", sessionId, harness: "antigravity" },
      });
      expect(allowed).toMatchObject({ kind: "delivery", accepted: true });
      expect(submits).toBe(1);
    } finally {
      if (previousDir === undefined) delete process.env.OPENSCOUT_ANTIGRAVITY_SESSIONS_DIR;
      else process.env.OPENSCOUT_ANTIGRAVITY_SESSIONS_DIR = previousDir;
      await rm(directory, { recursive: true, force: true });
      await rm(recordsDir, { recursive: true, force: true });
    }
  });

  test("accepts the attribution and request id the broker router stamps on a reply", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-session-attribution-"));
    try {
      const submitted: string[] = [];
      const harness = createHarness({ requestReceipts: new BrokerRequestReceipts(directory),
        submitSessionInput: async input => { submitted.push(input.body); return { ok: true, via: "tmux", location: "pane1" }; } });
      const stamped = { ...payload, invocationMetadata: { source: "scout-web", requestId: payload.requestId, attribution: { actorId: "operator" } } } as ScoutDeliverRequest;
      const response = await harness.service.accept(stamped);
      expect(response).toMatchObject({ receipt: { inputSubmitted: { state: "submitted", via: "tmux" } } });
      expect(submitted).toEqual([payload.body]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("reuses the unique local native session actor and refuses ambiguous identities before input", async () => {
    for (const ambiguous of [false, true]) {
      const directory = await mkdtemp(join(tmpdir(), "scout-session-actor-"));
      try {
        let submits = 0;
        const snapshot = testSnapshot({ endpoints: {
          one: testEndpoint({ sessionId: "broker-session", metadata: { nativeSessionId: "native-1" }, harness: "claude" }),
          remote: testEndpoint({ agentId: "remote", nodeId: "node-2", sessionId: "native-1", harness: "claude" }),
          ...(ambiguous ? { two: testEndpoint({ agentId: "other", sessionId: "native-1", harness: "claude" }) } : {}),
        } });
        const harness = createHarness({ snapshot, requestReceipts: new BrokerRequestReceipts(directory), submitSessionInput: async () => { submits++; return { ok: true, via: "tmux", location: "%3" }; } });
        const response = await harness.service.accept(payload);
        expect(submits).toBe(ambiguous ? 0 : 1);
        expect(response).toMatchObject(ambiguous ? { kind: "rejected", rejection: { sessionWakeReason: "session_ambiguous" } } : { targetAgentId: "agent-1" });
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
  });
});

describe("BrokerDeliveryAcceptanceService", () => {
  test("contracted task validates before reservation, persists on the work item and conflicts on changed retries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-contract-"));
    try {
      const ledger = new BrokerRequestReceipts(directory);
      const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
      const durableStore = new TestWriter({ journal: { appendEntries: async entries => entries } });
      let seq = 0;
      const createId = (prefix: string) => prefix + "-" + (++seq);
      const store = new BrokerWorkItemStore({ runtime, durableStore, createId });
      const h = createHarness({ requestReceipts: ledger, prepareWork: store.prepareDeliveryWorkItemIfNeeded });
      const runContract = contractedWork().runContract;
      runContract.writer.ownerId = "cardless-agent";
      runContract.doneWhen = [{ kind: "check", command: "bun test" }];
      const ask: ScoutDeliverRequest = { intent: "consult", task: { version: 1 }, target: { kind: "project_path", projectPath: "/project" },
        requestId: "contract", caller: { actorId: "operator", nodeId: "node-1" }, body: "Check this",
        runContract: { ...runContract, acceptance: undefined, writer: { branch: "topic", worktree: "topic" } } };
      await expect(h.service.accept({ ...ask, runContract })).rejects.toThrow("writer.ownerId");
      await expect(h.service.accept({ ...ask, runContract: { ...ask.runContract!, budgets: { maxTurns: 1, deadlineAt: 1 } } })).rejects.toThrow("deadlineAt");
      await expect(h.service.accept({ ...ask, execution: { executionMode: "workload", workload: "job" } })).rejects.toThrow("mode");
      await expect(h.service.accept({ ...ask, runContract, caller: { actorId: "reviewer", nodeId: "node-1" } })).rejects.toThrow("acceptance.by");
      await expect(h.service.accept({ ...ask, workItem: { title: "Forged", metadata: { runState: {} } } })).rejects.toThrow("runState");
      await expect(h.service.accept({ ...ask, runContract: { ...runContract, doneWhen: [] } })).rejects.toThrow("doneWhen");
      expect(await ledger.get("operator", "contract", "deliver")).toBeNull();
      expect(h.localAgentSyncReasons).toEqual([]);
      expect(h.recordedDispatches).toEqual([]);
      expect(h.postedMessages).toEqual([]);
      expect(h.cardlessProjectSessionCalls).toHaveLength(0);
      const result = await h.service.accept(ask);
      expect(h.acceptedInvocations[0]?.task).toContain("bun test");
      expect(h.acceptedInvocations[0]?.task).toContain("task_checkpoint");
      expect(result).toMatchObject({ accepted: true, workItem: { runContract, requestedById: "operator", acceptanceState: "pending" } });
      expect(await h.service.accept(ask)).toMatchObject({ workItem: { runContract } });
      await expect(h.service.accept({ ...ask, runContract: undefined })).rejects.toThrow("different content");
      expect(h.acceptedInvocations).toHaveLength(1);

      // Use the actual task-owned record, not a separately seeded standalone card.
      if (result.kind !== "delivery" || !result.workItem) throw new Error("missing work item");
      await runtime.upsertCollaboration(result.workItem);
      const work = new BrokerWorkLifecycleService({
        registry: new WorkLifecycleRegistry(), runtime, durableStore, createId, operatorActorId: "operator",
        listEvents: () => [], listWorkItems: () => [], childrenOf: () => [], now: () => 12_000,
      });
      const workId = result.workItem.id;
      const actorId = "cardless-agent";
      await expect(work.claim({ workId, actorId: "reviewer" })).rejects.toThrow("contracted writer");
      const { claim } = await work.claim({ workId, actorId });
      const head = "a".repeat(40);
      await work.checkpoint({ workId, actorId, leaseGeneration: claim!.leaseGeneration, status: "review",
        summary: "Checked", headCommit: head, verification: {
          schema: CHECKPOINT_SCHEMA, createdAt: 11_000, assets: [], source: null, note: null, missing: ["base_unknown"],
          subject: { vcs: "git", objectFormat: "sha1", head, base: null, remotes: [], branch: "topic", dirty: false },
          checks: [{ command: "bun test", cwd: ".", exitCode: 0, revision: head, evidence: "observed", durationMs: 10 }],
        } });
      await expect(work.move({ workId, actorId, to: "done" })).rejects.toThrow("run_done_refused");
      await work.update({ workId, actorId: "operator", acceptanceState: "accepted" });
      await work.move({ workId, actorId: "operator", to: "done" });
      expect(runtime.collaborationRecord(workId)).toMatchObject({ state: "done", acceptanceState: "accepted" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("unknown sidecar recovers a reused message through historical invocation after restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-reused-receipt-recovery-"));
    try {
      const oldMessage = testMessage({ id: "old-message", metadata: { clientMessageId: "stable-client" } });
      const snapshot = testSnapshot({ messages: { [oldMessage.id]: oldMessage }, conversations: { "conversation-1": testConversation() } });
      const initial = createHarness({ snapshot });
      const payload: ScoutDeliverRequest = { requestId: "request-after-legacy-message", body: oldMessage.body,
        intent: "consult", targetAgentId: "agent-1", caller: { actorId: "operator", nodeId: "node-1" },
        messageMetadata: { clientMessageId: "stable-client" } };
      const accepted = await initial.service.accept(payload);
      if (accepted.kind !== "delivery" || !accepted.flight) throw new Error("expected accepted flight");
      const canonicalInvocation = { ...initial.acceptedInvocations[0]!, metadata: {
        acceptedDeliveryReceipt: messageWithAcceptedFlight(initial.postedMessages[0]!, accepted.flight),
      } };
      const ledger = new BrokerRequestReceipts(directory);
      await expect(ledger.run("operator", payload.requestId!, "deliver", payload, async () => {
        throw new Error("crash after canonical commit before receipt save");
      })).rejects.toThrow("crash after canonical commit");
      const readIds: string[] = [];
      const restarted = createHarness({ requestReceipts: new BrokerRequestReceipts(directory),
        readAcceptedInvocation: async id => { readIds.push(id); return id === canonicalInvocation.id ? canonicalInvocation : undefined; } });
      const recovered = await restarted.service.accept(payload);
      expect(recovered).toEqual(accepted);
      expect(readIds).toEqual([canonicalInvocation.id]);
      expect(restarted.acceptedInvocations).toEqual([]);
      expect(restarted.dispatchedInvocations).toEqual([]);
      expect((await ledger.get("operator", payload.requestId!, "deliver"))?.state).toBe("done");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("outer alias receipt admission rejects before reservation and releases exactly once", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-outer-command-receipts-"));
    try {
      const ledger = new BrokerRequestReceipts(directory);
      const admission = new BrokerCommandAdmission({ maxCommands: 1 });
      const harness = createHarness({ requestReceipts: ledger, commandAdmission: admission });
      const payload: ScoutDeliverRequest = { requestId: "outer-alias-request", body: "work", intent: "consult",
        targetAgentId: "agent-1", caller: { actorId: "operator", nodeId: "node-1" } };
      const run = () => ledger.run("operator", payload.requestId!, "deliver", payload,
        () => harness.service.accept(payload, { receiptReserved: true, admissionReserved: true }),
        () => harness.service.recoverReceipt("operator", payload.requestId!), () => harness.service.reserveCommand(payload));
      const hold = admission.reserve({ existing: "command" });
      await expect(run()).rejects.toThrow("admission paused");
      expect(await ledger.get("operator", payload.requestId!, "deliver")).toBeNull();
      hold();
      expect((await run()).accepted).toBe(true);
      expect(harness.acceptedInvocations).toHaveLength(1);
      expect(admission.status().pendingCommands).toBe(0);
      expect((await run()).accepted).toBe(true);
      expect(harness.acceptedInvocations).toHaveLength(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("caller abort after the atomic commit starts cannot strand an accepted ask", async () => {
    const abort = new AbortController();
    const harness = createHarness({ duringCommit: () => abort.abort() });
    const result = await harness.service.accept({
      body: "keep the accepted work", intent: "consult", targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
    }, { signal: abort.signal });
    expect(result.accepted).toBe(true);
    expect(harness.postedMessages).toHaveLength(1);
    expect(harness.acceptedInvocations).toHaveLength(1);
    expect(harness.dispatchedInvocations).toHaveLength(1);
  });

  test("direct command retries share one durable receipt across service restarts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-command-receipts-"));
    try {
      const request: ScoutDeliverRequest = {
        requestId: "stable-command", body: "preserve my context", intent: "consult", targetAgentId: "agent-1",
        caller: { actorId: "operator", nodeId: "node-1" },
      };
      const first = createHarness({ requestReceipts: new BrokerRequestReceipts(directory) });
      const [accepted, concurrent] = await Promise.all([first.service.accept(request), first.service.accept({ ...request })]);
      expect(concurrent).toEqual(accepted);
      expect(first.acceptedInvocations).toHaveLength(1);
      const reopened = createHarness({ requestReceipts: new BrokerRequestReceipts(directory) });
      expect(await reopened.service.accept(request)).toEqual(accepted);
      expect(reopened.acceptedInvocations).toHaveLength(0);
      await expect(reopened.service.accept({ ...request, body: "different work" })).rejects.toThrow("different content");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("pre-attribution requester-only receipts keep empty metadata and replay the execution copy", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scout-legacy-attribution-receipt-"));
    try {
      const request: ScoutDeliverRequest = {
        requestId: "legacy-requester-only", requesterId: "operator", targetAgentId: "agent-1",
        body: "same work", intent: "tell", messageMetadata: {}, invocationMetadata: {},
      };
      const original = { kind: "delivery", deliveryId: "legacy-delivery" } as const;
      // The pre-V1 fingerprint removed only top-level trace correlation.
      const fingerprint = createHash("sha256").update(canonicalRequest(request)).digest("hex");
      const path = createHash("sha256").update(canonicalRequest(["operator", request.requestId, "deliver"])).digest("hex");
      await writeFile(join(directory, `${path}.json`), JSON.stringify({
        requesterId: "operator", requestId: request.requestId, operation: "deliver", fingerprint, state: "done", result: original,
      }));
      const execution: ScoutDeliverRequest = { ...request, caller: { actorId: "operator" },
        messageMetadata: { attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin" } } };
      const harness = createHarness({ requestReceipts: new BrokerRequestReceipts(directory) });
      expect(await harness.service.accept(request, { executionPayload: execution })).toEqual(original);
      expect(harness.acceptedInvocations).toHaveLength(0);
      expect(request.caller).toBeUndefined();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("marks an unassigned product-Scout request as reply-required and origin-correlated", async () => {
    const harness = createHarness({
      isScoutTarget: () => true,
    });

    const result = await harness.service.accept({
      id: "deliver-scout",
      body: "Create the work item",
      intent: "consult",
      targetAgentId: "scout.dispatcher",
      caller: {
        actorId: "remote-agent",
        nodeId: "remote-node",
      },
    });

    expect(result).toEqual(expect.objectContaining({
      kind: "rejected",
      accepted: false,
      reason: "unknown_target",
    }));
    expect(harness.postedMessages[0]).toEqual(expect.objectContaining({
      metadata: expect.objectContaining({
        requestId: "deliver-scout",
        replyExpectation: "required",
        routingState: "failed",
      }),
    }));
    expect(harness.operatorIssues).toEqual([
      expect.objectContaining({
        kind: "unassigned_scout",
        originConversationId: harness.postedMessages[0]!.conversationId,
        originMessageId: harness.postedMessages[0]!.id,
      }),
    ]);
    expect(harness.acceptedInvocations).toEqual([]);
    expect(harness.recordedDispatches).toEqual([
      expect.objectContaining({
        envelope: expect.objectContaining({
          kind: "unknown",
          askedLabel: "scout.dispatcher",
        }),
      }),
    ]);
  });

  test("accepts an unassigned product-Scout tell without marking it failed", async () => {
    const harness = createHarness({
      isScoutTarget: () => true,
    });

    const result = await harness.service.accept({
      id: "deliver-scout-tell",
      body: "local broker status",
      intent: "tell",
      targetAgentId: "scout.dispatcher",
      caller: {
        actorId: "remote-agent",
        nodeId: "remote-node",
      },
    });

    // Fire-and-forget: nobody is blocked on a reply, so the message is simply
    // durable in the Scout thread until an operator session reads it.
    expect(result).toEqual(expect.objectContaining({
      kind: "delivery",
      accepted: true,
    }));
    expect(harness.postedMessages).toHaveLength(1);
    expect(harness.postedMessages[0]!.metadata).toEqual(expect.objectContaining({
      requestId: "deliver-scout-tell",
    }));
    expect(harness.postedMessages[0]!.metadata).not.toHaveProperty("replyExpectation");
    expect(harness.postedMessages[0]!.metadata).not.toHaveProperty("routingState");
    expect(harness.postedMessages[0]!.metadata).not.toHaveProperty("dispatchId");
    // No dispatch record and no in-thread failure mirror for an accepted send.
    expect(harness.recordedDispatches).toEqual([]);
    expect(harness.operatorIssues).toEqual([
      expect.objectContaining({ kind: "unassigned_scout" }),
    ]);
    expect(harness.operatorIssues[0]).not.toHaveProperty("originConversationId");
    expect(harness.acceptedInvocations).toEqual([]);
    expect(harness.localAgentSyncReasons).toEqual([]);
  });

  test("records an operator signal without creating an invocation", async () => {
    const conversation = testConversation({
      id: "dm.agent.operator",
      participantIds: ["agent-1", "operator"],
    });
    const harness = createHarness({
      conversation,
      isOperatorTarget: () => true,
      now: 11_000,
    });

    const result = await harness.service.accept({
      id: "deliver-signal",
      body: "I found the root cause and am continuing with the fix.",
      intent: "tell",
      targetLabel: "@operator",
      caller: { actorId: "agent-1", nodeId: "node-1" },
      operatorSignal: {
        kind: "notify",
        blocking: false,
        replyExpectation: "none",
      },
    });

    expect(result.kind).toBe("delivery");
    expect(result.accepted).toBe(true);
    expect(harness.acceptedInvocations).toEqual([]);
    expect(harness.dispatchedInvocations).toEqual([]);
    expect(harness.postedMessages[0]).toEqual(expect.objectContaining({
      id: "msg-1",
      conversationId: "dm.agent.operator",
      actorId: "agent-1",
      body: "I found the root cause and am continuing with the fix.",
      metadata: expect.objectContaining({
        operatorSignal: {
          kind: "notify",
          blocking: false,
          replyExpectation: "none",
        },
        operatorSignalId: "msg-1",
      }),
    }));
    expect(harness.operatorSignals).toEqual([{
      signal: {
        kind: "notify",
        blocking: false,
        replyExpectation: "none",
      },
      messageId: "msg-1",
      conversationId: "dm.agent.operator",
      requesterId: "agent-1",
      requesterNodeId: "node-1",
      body: "I found the root cause and am continuing with the fix.",
      requesterName: "Agent One",
      createdAt: 11000,
    }]);
  });

  test("rejects malformed or lifecycle-bearing operator signals before writing", async () => {
    const harness = createHarness({ isOperatorTarget: () => true });
    const base = {
      body: "Optional input requested.",
      intent: "tell" as const,
      targetLabel: "@operator",
      caller: { actorId: "agent-1", nodeId: "node-1" },
    };

    await expect(harness.service.accept({
      ...base,
      operatorSignal: {
        kind: "consult",
        blocking: false,
        replyExpectation: "optional",
        defaultAction: " ",
      },
    })).rejects.toThrow();

    await expect(harness.service.accept({
      ...base,
      ensureAwake: false,
      operatorSignal: {
        kind: "notify",
        blocking: false,
        replyExpectation: "none",
      },
    })).rejects.toThrow("cannot carry work or invocation lifecycle fields");

    expect(harness.postedMessages).toEqual([]);
    expect(harness.operatorSignals).toEqual([]);
  });

  test("routes channel tells without creating an invocation", async () => {
    const conversation = testConversation({
      id: "channel.shared",
      kind: "channel",
      title: "Shared",
      participantIds: ["operator", "agent-1"],
    });
    const harness = createHarness({ conversation, now: 12_000 });

    const result = await harness.service.accept({
      id: "deliver-1",
      body: "hello channel",
      intent: "tell",
      target: { kind: "channel", channel: "shared" },
      caller: { actorId: "operator", nodeId: "node-1" },
    });

    expect(result.kind).toBe("delivery");
    expect(result.accepted).toBe(true);
    expect(result.routeKind).toBe("channel");
    expect(harness.acceptedInvocations).toEqual([]);
    expect(harness.dispatchedInvocations).toEqual([]);
    expect(harness.postedMessages).toHaveLength(1);
    expect(harness.postedMessages[0]).toEqual(expect.objectContaining({
      id: "msg-1",
      conversationId: "channel.shared",
      body: "hello channel",
      audience: expect.objectContaining({
        notify: ["agent-1"],
        reason: "conversation_visibility",
      }),
      metadata: expect.objectContaining({
        relayChannel: "shared",
        relayMessageId: "msg-1",
      }),
    }));
  });

  test("resolved consult posts a message and dispatches an invocation", async () => {
    const harness = createHarness({ now: 20_000 });

    const result = await harness.service.accept({
      id: "deliver-2",
      body: "please investigate",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      messageMetadata: { source: "test" },
      labels: ["urgent", "urgent"],
    });

    expect(result.kind).toBe("delivery");
    expect(result.accepted).toBe(true);
    expect(result.receipt).toEqual(expect.objectContaining({
      requestId: "deliver-2",
      targetAgentId: "agent-1",
      targetLabel: "@agent-one",
      conversationId: "conversation-1",
      messageId: "msg-1",
      flightId: "flight-1",
    }));
    expect(harness.postedMessages[0]).toEqual(expect.objectContaining({
      id: "msg-1",
      actorId: "operator",
      body: "please investigate",
      mentions: [{ actorId: "agent-1", label: "@agent-one" }],
      metadata: expect.objectContaining({
        labels: ["urgent"],
        relayTarget: "agent-1",
        relayMessageId: "msg-1",
      }),
    }));
    expect(harness.acceptedInvocations).toHaveLength(1);
    expect(harness.acceptedInvocations[0]).toEqual(expect.objectContaining({
      id: "inv-2",
      action: "consult",
      targetAgentId: "agent-1",
      task: "please investigate",
      conversationId: "conversation-1",
      messageId: "msg-1",
      metadata: expect.objectContaining({
        source: "test",
        labels: ["urgent"],
        relayTarget: "agent-1",
      }),
    }));
    expect(harness.dispatchedInvocations).toEqual(harness.acceptedInvocations);
  });

  test("replays a committed delivery by stable client and request ids without a second write", async () => {
    const message = testMessage({
      metadata: {
        clientMessageId: "ios-stable-1",
        deliveryRequestId: "deliver-client-stable-1",
        relayTarget: "agent-1",
      },
    });
    const harness = createHarness({
      snapshot: testSnapshot({
        agents: { "agent-1": testAgent() },
        endpoints: { "endpoint-1": testEndpoint() },
        conversations: { "conversation-1": testConversation() },
        messages: { [message.id]: message },
      }),
    });

    const result = await harness.service.accept({
      id: "deliver-client-stable-1",
      body: "please investigate",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      messageMetadata: { clientMessageId: "ios-stable-1" },
    });

    expect(result).toEqual(expect.objectContaining({
      kind: "delivery",
      accepted: true,
      message: expect.objectContaining({ id: message.id }),
      receipt: expect.objectContaining({
        requestId: "deliver-client-stable-1",
        messageId: message.id,
      }),
    }));
    expect(harness.postedMessages).toEqual([]);
    expect(harness.acceptedInvocations).toEqual([]);
    expect(harness.dispatchedInvocations).toEqual([]);
  });

  test("promotes a recoverable durable message instead of creating a duplicate bubble", async () => {
    const message = testMessage({
      id: "message-recoverable",
      metadata: { clientMessageId: "ios-recoverable-1" },
    });
    const harness = createHarness({
      snapshot: testSnapshot({
        agents: { "agent-1": testAgent() },
        endpoints: { "endpoint-1": testEndpoint() },
        conversations: { "conversation-1": testConversation() },
        messages: { [message.id]: message },
      }),
    });

    const result = await harness.service.accept({
      id: "deliver-client-recoverable-1",
      body: "please investigate",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      messageMetadata: { clientMessageId: "ios-recoverable-1" },
    });

    expect(result).toEqual(expect.objectContaining({
      kind: "delivery",
      accepted: true,
      message: expect.objectContaining({ id: message.id }),
    }));
    expect(harness.postedMessages).toHaveLength(1);
    expect(harness.postedMessages[0]).toEqual(expect.objectContaining({
      id: message.id,
      metadata: expect.objectContaining({
        clientMessageId: "ios-recoverable-1",
        deliveryRequestId: "deliver-client-recoverable-1",
      }),
    }));
    expect(harness.acceptedInvocations).toHaveLength(1);
    expect(harness.acceptedInvocations[0]?.messageId).toBe(message.id);
  });

  test("resolved target handles continue the resolved session", async () => {
    const sessionEndpoint = testEndpoint({
      id: "endpoint-session",
      agentId: "session-agent",
      sessionId: "session-mw-talkie",
    });
    const harness = createHarness({
      now: 20_250,
      resolution: {
        kind: "resolved_session",
        session: {
          sessionId: "session-mw-talkie",
          actorId: "session-agent",
          endpoint: sessionEndpoint,
          label: "target:mw-talkie",
          nodeId: "node-1",
        },
      },
    });

    const result = await harness.service.accept({
      id: "deliver-target-handle",
      body: "continue the editorial pass",
      intent: "consult",
      target: { kind: "target_handle", handle: "mw-talkie", value: "target:mw-talkie" },
      caller: { actorId: "operator", nodeId: "node-1" },
    });

    expect(result.kind).toBe("delivery");
    expect(result).toEqual(expect.objectContaining({
      targetAgentId: "session-agent",
      targetSessionId: "session-mw-talkie",
    }));
    expect(harness.postedMessages[0]?.metadata).toEqual(expect.objectContaining({
      targetSessionId: "session-mw-talkie",
    }));
    expect(harness.acceptedInvocations[0]).toEqual(expect.objectContaining({
      targetAgentId: "session-agent",
      execution: expect.objectContaining({
        session: "existing",
        targetSessionId: "session-mw-talkie",
      }),
      metadata: expect.objectContaining({
        targetSessionId: "session-mw-talkie",
      }),
    }));
  });

  test("a live exact session continued as a fork targets the fork everywhere downstream", async () => {
    const forkEndpoint = testEndpoint({
      id: "endpoint-fork",
      agentId: "flat-claude-fork-id",
      sessionId: "flat-claude-fork-id",
    });
    const harness = createHarness({
      now: 20_300,
      resolution: {
        kind: "resolved_session",
        session: {
          sessionId: "flat-claude-fork-id",
          actorId: "flat-claude-fork-id",
          endpoint: forkEndpoint,
          label: "session:claude:fork-id",
          nodeId: "node-1",
        },
        sessionFork: { sourceSessionId: "source-id", sessionId: "fork-id" },
      },
    });

    const result = await harness.service.accept({
      id: "deliver-fork",
      body: "reply from the phone",
      intent: "consult",
      target: { kind: "session_id", sessionId: "source-id", harness: "claude", forkIfLive: true },
      caller: { actorId: "operator", nodeId: "node-1" },
    });

    expect(result).toEqual(expect.objectContaining({ kind: "delivery", targetSessionId: "fork-id" }));
    expect(harness.acceptedInvocations[0]?.execution).toEqual(expect.objectContaining({
      session: "existing",
      targetSessionId: "fork-id",
    }));
  });

  test("accepts and queues delivery to an offline session endpoint instead of refusing", async () => {
    // SCO-098: a resolved session whose endpoint is offline (non-terminal) is
    // the store-and-forward case — record the message and dispatch so the
    // invocation path wakes the session or parks the flight, instead of
    // returning "nothing was sent."
    const sessionEndpoint = testEndpoint({
      id: "endpoint-session-offline",
      agentId: "session-agent",
      sessionId: "session-mw-offline",
      transport: "codex_app_server",
      state: "offline",
      metadata: { sessionBacked: true },
    });
    const harness = createHarness({
      now: 20_260,
      resolution: {
        kind: "resolved_session",
        session: {
          sessionId: "session-mw-offline",
          actorId: "session-agent",
          endpoint: sessionEndpoint,
          label: "target:mw-offline",
          nodeId: "node-1",
        },
      },
    });

    const result = await harness.service.accept({
      id: "deliver-offline-session",
      body: "check in when you can",
      intent: "consult",
      target: { kind: "target_handle", handle: "mw-offline", value: "target:mw-offline" },
      caller: { actorId: "operator", nodeId: "node-1" },
    });

    expect(result.kind).toBe("delivery");
    expect(harness.postedMessages).toHaveLength(1);
    expect(harness.acceptedInvocations[0]).toEqual(expect.objectContaining({
      targetAgentId: "session-agent",
      execution: expect.objectContaining({
        session: "existing",
        targetSessionId: "session-mw-offline",
      }),
    }));
  });

  test("project-path consult with an explicit agent target does not synthesize a cardless session", async () => {
    const harness = createHarness({ now: 20_500 });

    const result = await harness.service.accept({
      id: "deliver-project-agent",
      body: "start from this project context",
      intent: "consult",
      target: { kind: "project_path", projectPath: "/tmp/openscout" },
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: { session: "new", harness: "codex" },
    });

    expect(result.kind).toBe("delivery");
    expect(harness.cardlessProjectSessionCalls).toEqual([]);
    expect(harness.acceptedInvocations).toHaveLength(1);
    expect(harness.acceptedInvocations[0]).toEqual(expect.objectContaining({
      targetAgentId: "agent-1",
      execution: { session: "new", harness: "codex" },
      task: "start from this project context",
    }));
  });

  test("project-path consult asking for new_worktree passes the workspace to session creation", async () => {
    const harness = createHarness({ now: 20_700, cardlessEndpointHarness: "grok" });

    const result = await harness.service.accept({
      id: "deliver-grok-worktree",
      body: "fix the bug",
      intent: "consult",
      target: { kind: "project_path", projectPath: "/tmp/openscout" },
      execution: { harness: "grok", session: "new" },
      caller: { actorId: "operator", nodeId: "node-1" },
      messageMetadata: { askWorkspace: "new_worktree" },
      invocationMetadata: { askWorkspace: "new_worktree" },
    });

    expect(result.kind).toBe("delivery");
    expect(harness.cardlessProjectSessionCalls).toHaveLength(1);
    expect(harness.cardlessProjectSessionCalls[0]?.workspace).toBe("new_worktree");
  });

  test("project-path consult without a workspace choice leaves the session in the project root", async () => {
    const harness = createHarness({ now: 20_710 });

    await harness.service.accept({
      id: "deliver-same-workspace",
      body: "fix the bug",
      intent: "consult",
      target: { kind: "project_path", projectPath: "/tmp/openscout" },
      execution: { harness: "codex", session: "new" },
      caller: { actorId: "operator", nodeId: "node-1" },
      invocationMetadata: { askWorkspace: "same" },
    });

    expect(harness.cardlessProjectSessionCalls).toHaveLength(1);
    expect(harness.cardlessProjectSessionCalls[0]).not.toHaveProperty("workspace");
  });

  test("runtime-profile consult starts a cardless current-project session with broker-owned execution", async () => {
    const harness = createHarness({
      now: 20_750,
      cardlessEndpointHarness: "claude",
    });

    const result = await harness.service.accept({
      id: "deliver-profile-opus",
      body: "review the parser",
      intent: "consult",
      target: {
        kind: "runtime_profile",
        profile: "opus",
        projectPath: "/tmp/openscout",
        reasoningEffort: "high",
      },
      caller: { actorId: "operator", nodeId: "node-1" },
    });

    expect(result.kind).toBe("delivery");
    expect(harness.cardlessProjectSessionCalls).toEqual([{
      projectPath: "/tmp/openscout",
      profile: "opus",
      execution: {
        harness: "claude",
        model: "claude-opus-5-6",
        reasoningEffort: "high",
        session: "new",
      },
      projectAgent: undefined,
      requesterId: "operator",
      createdAt: 20_750,
    }]);
    expect(harness.acceptedInvocations[0]?.execution).toEqual({
      harness: "claude",
      model: "claude-opus-5-6",
      reasoningEffort: "high",
      session: "existing",
      targetSessionId: "session-cardless",
    });
    expect(harness.acceptedInvocations[0]?.executionResolution).toEqual(expect.objectContaining({
      schemaVersion: "openscout.execution-resolution.v1",
      // A profile chose these values; the ask requested none, so there is no drift to compute.
      harness: expect.objectContaining({ resolved: "claude", source: "profile", drift: "not_requested" }),
      model: expect.objectContaining({ resolved: "claude-opus-5-6", source: "profile", drift: "not_requested" }),
      reasoningEffort: expect.objectContaining({ resolved: "high", source: "profile", drift: "not_requested" }),
    }));
  });

  test("normalizes exact models, preserves literal provenance, and rejects unsupported dimensions", async () => {
    const harness = createHarness({ now: 20_800 });
    const result = await harness.service.accept({
      id: "deliver-exact-runtime",
      body: "review",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: { harness: "codex", model: "5.6", reasoningEffort: "xhigh" },
      executionSource: { harness: "literal", model: "literal", reasoningEffort: "literal" },
    });
    expect(harness.acceptedInvocations[0]?.execution).toEqual(expect.objectContaining({
      harness: "codex",
      model: "gpt-5.6-sol",
      reasoningEffort: "xhigh",
    }));
    expect(harness.acceptedInvocations[0]?.executionResolution?.model).toEqual(expect.objectContaining({
      requested: "5.6",
      resolved: "gpt-5.6-sol",
      source: "literal",
    }));
    expect(result.kind === "delivery" ? result.receipt.executionResolution?.model : undefined)
      .toEqual(expect.objectContaining({
        requested: "5.6",
        resolved: "gpt-5.6-sol",
        source: "literal",
      }));

    await expect(harness.service.accept({
      id: "deliver-unsupported-model",
      body: "review",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: { harness: "kimi", model: "some-model" },
    })).rejects.toThrow("unsupported_model_dimension");
  });

  test("invalid runtime profiles fail closed before cardless session creation", async () => {
    const harness = createHarness({
      now: 20_875,
      resolution: {
        kind: "unknown",
        label: "profile:composer-review",
        detail: 'unknown runtime profile "composer-review"',
      },
    });

    const result = await harness.service.accept({
      id: "deliver-profile-unknown",
      body: "review the parser",
      intent: "consult",
      target: {
        kind: "runtime_profile",
        profile: "composer-review",
        projectPath: "/tmp/openscout",
      },
      caller: { actorId: "operator", nodeId: "node-1" },
    });

    expect(result.kind).toBe("rejected");
    expect(harness.cardlessProjectSessionCalls).toEqual([]);
    expect(harness.acceptedInvocations).toEqual([]);
  });

  test("runtime profiles with unsupported effort fail closed before cardless session creation", async () => {
    for (const profile of ["kimi", "grok"]) {
      const harness = createHarness({
        now: 20_900,
        resolution: {
          kind: "unparseable",
          label: `profile:${profile}`,
        },
      });

      const result = await harness.service.accept({
        id: `deliver-profile-${profile}-effort`,
        body: "review the parser",
        intent: "consult",
        target: {
          kind: "runtime_profile",
          profile,
          projectPath: "/tmp/openscout",
          reasoningEffort: "high",
        },
        caller: { actorId: "operator", nodeId: "node-1" },
      });

      expect(result.kind).toBe("rejected");
      expect(harness.cardlessProjectSessionCalls).toEqual([]);
      expect(harness.acceptedInvocations).toEqual([]);
    }
  });

  test("preserves requested fork execution when accepting a consult", async () => {
    const harness = createHarness({ now: 21_000 });

    const result = await harness.service.accept({
      id: "deliver-fork",
      body: "continue from the prior run",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: {
        harness: "codex",
        model: "gpt-5.5",
        reasoningEffort: "high",
        session: "fork",
        forkFromSessionId: "session-source-1",
      },
    });

    expect(result.kind).toBe("delivery");
    expect(harness.acceptedInvocations).toHaveLength(1);
    expect(harness.acceptedInvocations[0]?.execution).toEqual({
      harness: "codex",
      model: "gpt-5.5",
      reasoningEffort: "high",
      session: "fork",
      forkFromSessionId: "session-source-1",
    });
  });

  test("channel consult posts a canonical channel message and broker pointer DM", async () => {
    const channelConversation = testConversation({
      id: "channel.xterm-super-component",
      kind: "channel",
      title: "xterm-super-component",
      visibility: "workspace",
      participantIds: ["operator", "agent-1"],
    });
    const directConversation = testConversation({
      id: "dm.operator.agent-1",
      kind: "direct",
      title: "Agent One",
      visibility: "private",
      participantIds: ["operator", "agent-1"],
    });
    const harness = createHarness({
      conversation: channelConversation,
      conversationForRequest: (request) => request.channel ? channelConversation : directConversation,
      now: 40_000,
    });

    const result = await harness.service.accept({
      id: "deliver-channel-1",
      body: "@agent-one please take pass 2",
      intent: "consult",
      targetAgentId: "agent-1",
      channel: "xterm-super-component",
      caller: { actorId: "operator", nodeId: "node-1" },
      messageMetadata: { source: "test" },
      invocationMetadata: { source: "test" },
    });

    expect(result.kind).toBe("delivery");
    expect(result.accepted).toBe(true);
    expect(result.conversation.id).toBe("channel.xterm-super-component");
    expect(harness.conversationsRequested).toEqual([
      { requesterId: "operator", targetAgentId: "agent-1", channel: "xterm-super-component" },
      { requesterId: "operator", targetAgentId: "agent-1" },
    ]);
    expect(harness.postedMessages).toHaveLength(2);

    const [canonical, pointer] = harness.postedMessages;
    expect(canonical).toEqual(expect.objectContaining({
      id: "msg-1",
      conversationId: "channel.xterm-super-component",
      body: "@agent-one please take pass 2",
      audience: expect.objectContaining({
        notify: ["agent-1"],
        reason: "mention",
      }),
      metadata: expect.objectContaining({
        relayChannel: "xterm-super-component",
        relayTarget: "agent-1",
        relayMessageId: "msg-1",
        returnAddress: expect.objectContaining({
          conversationId: "channel.xterm-super-component",
          replyToMessageId: "msg-1",
        }),
      }),
    }));

    expect(pointer).toEqual(expect.objectContaining({
      id: expect.stringMatching(/^msg-/),
      conversationId: "dm.operator.agent-1",
      actorId: "operator",
      class: "status",
      mentions: [{ actorId: "agent-1", label: "@agent-one" }],
      audience: {
        notify: ["agent-1"],
        reason: "direct_message",
      },
      metadata: expect.objectContaining({
        source: "broker-channel-attention",
        brokerGenerated: true,
        attentionKind: "channel_pointer",
        relayChannel: "dm",
        relayTarget: "agent-1",
        relayTargetIds: ["agent-1"],
        relayMessageId: pointer!.id,
        channelPointer: expect.objectContaining({
          channel: "xterm-super-component",
          conversationId: "channel.xterm-super-component",
          messageId: "msg-1",
          intent: "consult",
          targetAgentId: "agent-1",
        }),
        returnAddress: expect.objectContaining({
          conversationId: "channel.xterm-super-component",
          replyToMessageId: "msg-1",
        }),
      }),
    }));
    expect(pointer!.body).toContain("Reply in #xterm-super-component.");
    expect(pointer!.body).not.toContain("please take pass 2");

    expect(harness.acceptedInvocations).toHaveLength(1);
    expect(harness.acceptedInvocations[0]).toEqual(expect.objectContaining({
      conversationId: "channel.xterm-super-component",
      messageId: "msg-1",
      task: "@agent-one please take pass 2",
      metadata: expect.objectContaining({
        relayChannel: "xterm-super-component",
        relayTarget: "agent-1",
        returnAddress: expect.objectContaining({
          conversationId: "channel.xterm-super-component",
          replyToMessageId: "msg-1",
        }),
      }),
    }));
  });

  test("unresolved targets record a dispatch and operator issue", async () => {
    const harness = createHarness({
      resolution: { kind: "unknown", label: "@missing" },
      now: 30_000,
    });

    const result = await harness.service.accept({
      id: "deliver-3",
      body: "hello?",
      intent: "consult",
      targetLabel: "@missing",
      caller: { actorId: "remote-agent", nodeId: "node-remote" },
    });

    expect(result).toEqual(expect.objectContaining({
      kind: "rejected",
      accepted: false,
      reason: "unknown_target",
      rejection: expect.objectContaining({
        id: "dispatch-1",
        kind: "unknown",
        askedLabel: "@missing",
        requesterId: "remote-agent",
      }),
    }));
    expect(harness.recordedDispatches).toEqual([
      expect.objectContaining({
        envelope: expect.objectContaining({
          kind: "unknown",
          askedLabel: "@missing",
        }),
        requesterId: "remote-agent",
      }),
    ]);
    expect(harness.operatorIssues).toEqual([
      expect.objectContaining({
        kind: "rejected",
        requestId: "deliver-3",
        requesterId: "remote-agent",
        requesterNodeId: "node-remote",
        targetLabel: "@missing",
      }),
    ]);
    expect(harness.postedMessages).toEqual([]);
    expect(harness.acceptedInvocations).toEqual([]);
  });

  test("pins alias proof and exact-session semantics across receipt, message, and invocation", async () => {
    const agent = testAgent();
    const endpoint = testEndpoint();
    const aliasResolution = {
      bindingId: "alias-1",
      revision: 4,
      requestedAlias: "patch",
      scope: { projectKey: "project:alpha", projectRoot: "/work/alpha", nodeId: "node-1" },
      target: {
        kind: "session" as const,
        sessionId: "session-1",
        agentId: agent.id,
        endpointId: endpoint.id,
        nodeId: endpoint.nodeId,
        harness: endpoint.harness,
      },
      resolvedAt: 40_000,
    };
    const harness = createHarness({
      resolution: { kind: "resolved", agent, aliasResolution },
      now: 40_000,
    });

    const result = await harness.service.accept({
      id: "deliver-alias",
      body: "continue exactly here",
      intent: "consult",
      target: { kind: "route_alias", alias: "patch" },
      caller: { actorId: "operator", nodeId: "node-1", currentDirectory: "/work/alpha" },
      workItem: { title: "Continue patch" },
    });

    expect(result).toEqual(expect.objectContaining({
      kind: "delivery",
      accepted: true,
      targetAgentId: agent.id,
      targetSessionId: "session-1",
      aliasResolution,
      receipt: expect.objectContaining({
        targetAgentId: agent.id,
        targetSessionId: "session-1",
        aliasResolution,
      }),
    }));
    expect(harness.postedMessages[0]?.metadata).toEqual(expect.objectContaining({ aliasResolution }));
    expect(harness.acceptedInvocations[0]).toEqual(expect.objectContaining({
      targetAgentId: agent.id,
      execution: expect.objectContaining({ session: "existing", targetSessionId: "session-1" }),
      metadata: expect.objectContaining({ aliasResolution }),
    }));
    expect(harness.recordedWorkItemPayloads[0]?.workItem?.metadata).toEqual(
      expect.objectContaining({ aliasResolution }),
    );
  });

  test("model selectability follows the live runtime catalog, not the bundled default", async () => {
    // Two catalogs that disagree with the bundled data: one grants kimi a
    // model, the other strips every model from claude. Which one the service
    // reads decides the verdict — no harness name is special-cased in code.
    const base = {
      schemaVersion: "openscout.runtime-catalog.v1" as const,
      revision: "2026-09-20.9",
    };
    const kimiWithModel: ScoutOwnedRuntimeCatalog = {
      ...base,
      harnesses: [
        { id: "claude", label: "Claude", enabled: true, default: true, reasoningEfforts: null, models: [] },
        { id: "kimi", label: "Kimi", enabled: true, reasoningEfforts: null, models: [
          { id: "kimi-live-1", label: "Kimi Live", enabled: true },
        ] },
      ],
    };

    const permissive = createHarness({ runtimeCatalog: kimiWithModel });
    const accepted = await permissive.service.accept({
      id: "deliver-live-kimi",
      body: "review",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: { harness: "kimi", model: "kimi-live-1" },
    });
    expect(accepted.kind).toBe("delivery");

    await expect(permissive.service.accept({
      id: "deliver-live-claude",
      body: "review",
      intent: "consult",
      targetAgentId: "agent-1",
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: { harness: "claude", model: "claude-opus-5" },
    })).rejects.toThrow("unsupported_model_dimension");
  });
});


test("delivery accepts remote-only models and effort metadata and rejects a disabled fresh choice", async () => {
  const catalog = structuredClone(SCOUT_RUNTIME_CATALOG);
  const codex = catalog.harnesses.find((harness) => harness.id === "codex")!;
  codex.models = codex.models.map((model) => ({ ...model, enabled: false, default: false }));
  codex.models.push({ id: "gpt-published-next", label: "Published Next", enabled: true, default: true, reasoningEfforts: ["max", "ultra"] });
  const harness = createHarness({ runtimeCatalog: catalog });
  const base = { body: "review", intent: "consult" as const, targetAgentId: "agent-1", caller: { actorId: "operator", nodeId: "node-1" } };
  const accepted = await harness.service.accept({ ...base, id: "future-model", execution: { harness: "codex", model: "gpt-published-next", reasoningEffort: "ultra", session: "new" } });
  expect(accepted.kind).toBe("delivery");
  expect(harness.acceptedInvocations[0]?.execution).toMatchObject({ model: "gpt-published-next", reasoningEffort: "ultra" });
  await expect(harness.service.accept({ ...base, id: "disabled-model", execution: { harness: "codex", model: "gpt-6-astra", session: "new" } })).rejects.toThrow("disabled_model");
  expect(harness.acceptedInvocations).toHaveLength(1);
});

test("delivery resolves family aliases using live catalog data", async () => {
  const catalog = structuredClone(SCOUT_RUNTIME_CATALOG);
  const claude = catalog.harnesses.find((harness) => harness.id === "claude")!;
  claude.models = [{ id: "claude-opus-future", label: "Future Opus", family: "Opus", enabled: true, default: true }];
  const harness = createHarness({ runtimeCatalog: catalog });
  await harness.service.accept({ id: "live-opus", body: "review", intent: "consult", targetAgentId: "agent-1",
    caller: { actorId: "operator", nodeId: "node-1" }, execution: { harness: "claude", model: "opus" } });
  expect(harness.acceptedInvocations[0]?.execution?.model).toBe("claude-opus-future");
});

test("exact-session delivery retains its disabled published runtime as continuation context", async () => {
  const catalog = structuredClone(SCOUT_RUNTIME_CATALOG);
  const codex = catalog.harnesses.find((entry) => entry.id === "codex")!;
  codex.models = codex.models.map((entry) => ({ ...entry, enabled: entry.id !== "gpt-6-astra", default: false }));
  const endpoint = testEndpoint({ id: "retained-endpoint", agentId: "retained-agent", sessionId: "retained-session" });
  const harness = createHarness({ runtimeCatalog: catalog, resolution: { kind: "resolved_session", session: {
    sessionId: "retained-session", actorId: "retained-agent", endpoint, label: "Retained task", nodeId: "node-1",
  } } });
  const result = await harness.service.accept({ id: "retained-model", body: "continue", intent: "consult",
    target: { kind: "session_id", sessionId: "retained-session" },
    caller: { actorId: "operator", nodeId: "node-1" }, execution: { harness: "codex", model: "gpt-6-astra", reasoningEffort: "high" } });
  expect(result.kind).toBe("delivery");
  expect(harness.acceptedInvocations[0]?.execution).toMatchObject({ model: "gpt-6-astra", reasoningEffort: "high", session: "existing", targetSessionId: "retained-session" });
});

test("operator permission is durably recorded before its push is queued", async () => {
  const harness = createHarness({ isOperatorTarget: () => true });
  await harness.service.accept({ id: "deliver-permission", body: "May I run the deploy?", intent: "tell", targetLabel: "@operator",
    caller: { actorId: "agent-1", nodeId: "node-1" }, operatorSignal: { kind: "need", blocking: true, replyExpectation: "required", question: "May I run the deploy?", requestKind: "permission" } });
  expect(harness.operatorNeeds).toHaveLength(1);
  expect(harness.operatorNeeds[0]?.metadata?.operatorSignal).toMatchObject({ requestKind: "permission" });
  expect(harness.operatorSignals).toHaveLength(1);
});

describe("explicit completion local rollout", () => {
  const payload: ScoutDeliverRequest = { requestId: "explicit-1", requesterId: "operator", requesterNodeId: "node-1", intent: "consult", body: "inspect",
    target: { kind: "agent_id", agentId: "agent-1" }, completion: { mode: "explicit" } };
  test("passes typed local ask and accepted flight identity to execution", async () => {
    const h = createHarness(); await h.service.accept(payload);
    expect(h.acceptedInvocations[0]).toMatchObject({ targetNodeId: "node-1", metadata: { completion: { mode: "explicit" }, completionLocalNodeId: "node-1", completionEndpointId: "endpoint-1" } });
    expect(h.dispatchedInvocations[0]?.metadata?.completionFlightId).toBe("flight-1");
  });
  test.each([
    { target: { kind: "project_path", projectPath: "/tmp/project" } },
    { target: { kind: "route_alias", alias: "other", scope: { nodeId: "remote" } } },
    { target: { kind: "session_id", sessionId: "session-1", host: "remote" } },
    { requestId: undefined }, { requesterNodeId: "remote" }, { execution: { session: "fork" } },
    { execution: { harness: "codex" } }, { execution: { model: "model" } }, { execution: { reasoningEffort: "high" } },
    { execution: { placement: "foreground" } }, { projectAgent: { persistence: "one_time" } },
  ])("unsupported route rejects before launching or accepting: %j", async override => {
    const h = createHarness(); await expect(h.service.accept({ ...payload, ...override } as ScoutDeliverRequest)).rejects.toThrow("completion_route_unsupported");
    expect(h.cardlessProjectSessionCalls).toEqual([]); expect(h.acceptedInvocations).toEqual([]); expect(h.dispatchedInvocations).toEqual([]);
  });
  test("remote or external endpoint fails before command acceptance", async () => {
    for (const endpoint of [testEndpoint({ nodeId: "remote" }), testEndpoint({ transport: "http", metadata: { externalSession: true } })]) {
      const h = createHarness({ snapshot: testSnapshot({ endpoints: { [endpoint.id]: endpoint } }) });
      await expect(h.service.accept(payload)).rejects.toThrow("completion_route_unsupported"); expect(h.acceptedInvocations).toEqual([]);
    }
  });
  test("internal cardless retry provisions and pins a fresh local endpoint while public callers stay rejected", async () => {
    const retryPayload: ScoutDeliverRequest = {
      requestId: "retry-explicit-1", requesterId: "operator", requesterNodeId: "node-1", intent: "consult", body: "inspect",
      target: { kind: "project_path", projectPath: "/tmp/project" }, completion: { mode: "explicit" },
      execution: { harness: "claude", session: "new" },
    };
    const publicHarness = createHarness({ cardlessEndpointHarness: "claude" });
    await expect(publicHarness.service.accept(retryPayload)).rejects.toThrow("completion_route_unsupported");
    expect(publicHarness.cardlessProjectSessionCalls).toEqual([]);

    const retryHarness = createHarness({ cardlessEndpointHarness: "claude" });
    const marked = Object.defineProperty({ ...retryPayload }, workRetryFreshCardlessCompletion, { value: true });
    await retryHarness.service.accept(marked);
    expect(retryHarness.cardlessProjectSessionCalls[0]).toMatchObject({ projectPath: "/tmp/project", host: "node-1", execution: { harness: "claude", session: "new" } });
    expect(retryHarness.acceptedInvocations[0]).toMatchObject({
      targetNodeId: "node-1",
      metadata: { completion: { mode: "explicit" }, completionLocalNodeId: "node-1", completionEndpointId: "endpoint-cardless" },
    });
    expect(retryHarness.dispatchedInvocations[0]?.metadata?.completionFlightId).toBe("flight-1");

    for (const override of [{ nodeId: "remote" }, { transport: "http" as const }, { metadata: { cardless: true, externalSession: true } }]) {
      const badEndpointHarness = createHarness({ cardlessEndpointHarness: "claude", cardlessEndpointOverride: override });
      const markedRetry = Object.defineProperty({ ...retryPayload }, workRetryFreshCardlessCompletion, { value: true });
      await expect(badEndpointHarness.service.accept(markedRetry)).rejects.toThrow("completion_route_unsupported");
      expect(badEndpointHarness.acceptedInvocations).toEqual([]);
      expect(badEndpointHarness.dispatchedInvocations).toEqual([]);
    }
  });
});

test("pure operator-signal rejection releases its receipt before any delivery effect", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scout-pre-effect-delivery-"));
  try {
    const ledger = new BrokerRequestReceipts(directory);
    const harness = createHarness({ requestReceipts: ledger });
    const payload: ScoutDeliverRequest = { requestId: "pure-validation", body: "notice", intent: "consult",
      targetLabel: "@operator", caller: { actorId: "agent-1", nodeId: "node-1" },
      operatorSignal: { kind: "notify", blocking: false, replyExpectation: "none" } };
    for (let i = 0; i < 2; i++) await expect(harness.service.accept(payload)).rejects.toThrow("operator signals must target the operator directly");
    expect((await ledger.get("agent-1", "pure-validation", "deliver"))?.state).toBe("retryable");
    expect(harness.localAgentSyncReasons).toEqual([]);
    expect(harness.postedMessages).toEqual([]);
    expect(harness.acceptedInvocations).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

describe("two-verb acceptance", () => {
  test("FYI creates no invocation, flight or work", async () => {
    const h = createHarness();
    const result = await h.service.accept({ requestId: "fyi", intent: "consult", body: "Heads up", task: { version: 1, fyi: true },
      target: { kind: "agent_id", agentId: "agent-1" }, requesterId: "operator" });
    expect(result).toMatchObject({ accepted: true });
    expect("flight" in result).toBe(false);
    expect(h.acceptedInvocations).toHaveLength(0); expect(h.recordedWorkItemPayloads).toHaveLength(0);
    expect(h.postedMessages).toHaveLength(1);
  });
  test("operator asks have a durable human-owned task, default deadline and stored push policy", async () => {
    const h = createHarness({ isOperatorTarget: () => true, now: 100 });
    const result = await h.service.accept({ requestId: "operator-ask", intent: "consult", body: "Which deployment?",
      requesterId: "agent-1", target: { kind: "agent_label", label: "operator" }, task: { version: 1, operator: true, defaultAction: "staging", options: ["staging", "prod"] } });
    expect(result).toMatchObject({ accepted: true, flight: { targetAgentId: "operator" } });
    expect(h.acceptedInvocations[0]).toMatchObject({ metadata: { humanOwned: true, operatorAnswerDeadline: 1800100, defaultAction: "staging",
      notificationPolicy: { requested: true, priority: "normal" } } });
    expect(h.dispatchedInvocations).toHaveLength(0);
    expect(h.operatorSignals[0]).toMatchObject({ signal: { notificationPolicy: { requested: true, priority: "normal" } } });
  });
  test("an operator ask's subject is kept on its task and its message", async () => {
    const h = createHarness({ isOperatorTarget: () => true, now: 100 });
    const subject = { kind: "show" as const, itemId: "c".repeat(64), showId: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" };
    await h.service.accept({ requestId: "operator-subject", intent: "consult", body: "Ship this, or cut section 4?",
      requesterId: "agent-1", target: { kind: "agent_label", label: "operator" }, task: { version: 1, operator: true, options: ["ship", "cut"], subject } });
    expect(h.acceptedInvocations[0]?.metadata?.subject).toEqual(subject);
    expect(h.postedMessages[0]?.metadata?.subject).toEqual(subject);
    expect(h.operatorSignals[0]).toBeDefined();
    await expect(h.service.accept({ requestId: "agent-subject", intent: "consult", body: "Review it", requesterId: "agent-1",
      target: { kind: "agent_id", agentId: "agent-2" }, task: { version: 1, subject } })).rejects.toThrow("--subject requires --operator");
  });
  test.each([false, true])("operator FYI notify=%s stores policy and never creates work", async notify => {
    const h = createHarness({ isOperatorTarget: () => true });
    await h.service.accept({ requestId: "operator-fyi", intent: "consult", body: "Deploy finished", requesterId: "agent-1",
      target: { kind: "agent_label", label: "operator" }, task: { version: 1, operator: true, fyi: true, notify } });
    expect(h.acceptedInvocations).toHaveLength(0); expect(h.recordedWorkItemPayloads).toHaveLength(0);
    expect(h.postedMessages[0]?.metadata?.notificationPolicy).toEqual({ requested: notify, priority: "interrupting" });
  });
  test("ask with a skill reads the destination catalog, keeps the human brief and sends the reference to the worker", async () => {
    const peer = testEndpoint({ nodeId: "worker-host", harness: "claude" });
    const calls: unknown[] = [];
    const h = createHarness({
      resolution: { kind: "resolved", agent: testAgent({ authorityNodeId: peer.nodeId }) },
      snapshot: { ...testSnapshot({ endpoints: { [peer.id]: peer } }), nodes: {
        [peer.nodeId]: { id: peer.nodeId, capabilities: ["ask-reply/1"] } as never,
      } },
      resolveTaskSkill: async (selector, host) => {
        calls.push([selector, host]);
        if (selector !== "review") throw new Error("No skill named " + selector);
        return { name: selector, description: "Review a file.", path: "/worker/review/SKILL.md", directory: "/worker/review", source: "linked" };
      },
    });
    const body = "Check the README.", target = { kind: "agent_id" as const, agentId: "agent-1" };
    const payload: ScoutDeliverRequest = { intent: "consult", requesterId: "operator", requestId: "named", task: { version: 1, skill: "review" }, target, body };
    expect(await h.service.accept(payload)).toMatchObject({ accepted: true });
    expect(calls).toEqual([["review", "worker-host"]]);
    expect(h.postedMessages[0]).toMatchObject({ body, metadata: { skill: "review", skillPath: "/worker/review/SKILL.md" } });
    expect(h.acceptedInvocations[0]?.targetNodeId).toBe("worker-host");
    expect(h.acceptedInvocations[0]?.task).toContain('"/worker/review/SKILL.md"');
    expect(h.acceptedInvocations[0]?.task).toEndWith(body);
    await expect(h.service.accept({ ...payload, requestId: "missing", target: { kind: "project_path", projectPath: "/worker", host: "far" },
      execution: { harness: "codex" }, task: { version: 1, skill: "absent" } })).rejects.toThrow("No skill named absent");
    expect(calls[1]).toEqual(["absent", "far"]);
    expect(h.cardlessProjectSessionCalls).toHaveLength(0);
    expect(h.acceptedInvocations).toHaveLength(1);
  });
  test("an agent task carries the asker's reason to the worker without --operator", async () => {
    const h = createHarness();
    const result = await h.service.accept({ requestId: "because", intent: "consult", body: "Rerun the release checks", requesterId: "operator",
      task: { version: 1, because: "the release branch went red after the merge" }, target: { kind: "agent_id", agentId: "agent-1" } });
    expect(result).toMatchObject({ accepted: true });
    // Invocation context is rendered into the worker's prompt by every harness adapter.
    expect(h.acceptedInvocations[0]).toMatchObject({
      context: { because: "the release branch went red after the merge" },
      metadata: { taskVersion: 1, because: "the release branch went red after the merge" },
    });
    expect(h.acceptedInvocations[0]?.metadata).not.toHaveProperty("humanOwned");
    expect(h.operatorSignals).toHaveLength(0);
    const plain = createHarness();
    await plain.service.accept({ requestId: "plain", intent: "consult", body: "Rerun the release checks", requesterId: "operator",
      task: { version: 1 }, target: { kind: "agent_id", agentId: "agent-1" } });
    expect(plain.acceptedInvocations[0]).not.toHaveProperty("context");
  });
  test("an agent ask with --notify is accepted and returns on acceptance", async () => {
    const h = createHarness();
    const result = await h.service.accept({ requestId: "notify", intent: "consult", body: "Review the diff", requesterId: "operator",
      task: { version: 1, notify: true }, target: { kind: "agent_id", agentId: "agent-1" } });
    expect(result).toMatchObject({ accepted: true });
    expect(h.acceptedInvocations).toHaveLength(1);
    expect(h.operatorSignals).toHaveLength(0);
  });
  test("an agent task stores its closing step on the invocation", async () => {
    const h = createHarness();
    await h.service.accept({ requestId: "callback", intent: "consult", body: "Write the study", requesterId: "operator",
      task: { version: 1, callback: { code: "() => {}" } }, target: { kind: "agent_id", agentId: "agent-1" } });
    expect(h.acceptedInvocations[0]).toMatchObject({ metadata: { taskVersion: 1, callback: { code: "() => {}" } } });
    const plain = createHarness();
    await plain.service.accept({ requestId: "plain", intent: "consult", body: "Write the study", requesterId: "operator",
      task: { version: 1 }, target: { kind: "agent_id", agentId: "agent-1" } });
    expect(plain.acceptedInvocations[0]?.metadata).not.toHaveProperty("callback");
  });
  test("validation precedes receipt reservation and every routing effect", async () => {
    const h = createHarness();
    await expect(h.service.accept({ requestId: "bad", intent: "consult", body: "Please review",
      task: { version: 1, permission: true }, target: { kind: "agent_id", agentId: "agent-1" } })).rejects.toThrow("--permission requires --operator");
    expect(h.ensuredActors).toHaveLength(0); expect(h.localAgentSyncReasons).toHaveLength(0);
    expect(h.acceptedInvocations).toHaveLength(0); expect(h.postedMessages).toHaveLength(0);
  });
});

test.each([
  { target: { kind: "agent_id" as const, agentId: "agent-1" }, task: { version: 1 as const, fyi: true } },
  { target: { kind: "agent_label" as const, label: "operator" }, task: { version: 1 as const, fyi: true, operator: true } },
  { target: { kind: "channel" as const, channel: "shared" }, task: { version: 1 as const, fyi: true } },
])("FYI durable message recovers acceptance without a task or receipt sidecar %#", async route => {
  let committed: MessageRecord | undefined;
  const h = createHarness({ isOperatorTarget: () => Boolean(route.task.operator),
    onPostedMessage: async message => { committed = message; }, readAcceptedMessage: async () => committed });
  await h.service.accept({ ...route, requestId: "fyi-recovery", requesterId: "agent-1", intent: "consult", body: "news" });
  expect(committed!.metadata?.taskFyiReceipt).not.toHaveProperty("conversation");
  expect(committed!.metadata?.taskFyiReceipt).toHaveProperty("conversationId");
  const recovered = await h.service.recoverReceipt("agent-1", "fyi-recovery");
  expect(recovered).toMatchObject({ accepted: true, message: { id: committed!.id } });
  expect(recovered && "flight" in recovered).toBe(false);
  expect(h.acceptedInvocations).toHaveLength(0);
});

test("malformed task evidence and conflicting wire routes fail before reservation", async () => {
  const h = createHarness();
  const input: ScoutDeliverRequest = { requestId: "invalid", intent: "consult", body: "news", requesterId: "agent-1",
    target: { kind: "agent_id", agentId: "agent-1" }, task: { version: 1, fyi: true },
    image: { data: "aGVsbG8=", mediaType: "image/png" } };
  await expect(h.service.accept(input)).rejects.toThrow("attachment_mime_mismatch");
  await expect(h.service.accept({ ...input, image: undefined, task: { version: 1, operator: true } })).rejects.toThrow("another recipient");
  await expect(h.service.accept({ ...input, image: undefined, task: { version: 1, ref: "parent" } })).rejects.toThrow("another recipient");
  expect(h.localAgentSyncReasons).toHaveLength(0);
  expect(h.ensuredActors).toHaveLength(0);
});


test.each([
  { target: { kind: "agent_id" as const, agentId: "agent-1" } },
  { target: { kind: "agent_label" as const, label: "worker" } },
  { targetAgentId: "agent-1" },
  { target: { kind: "agent_label" as const, label: "operator" }, targetAgentId: "agent-1" },
  {},
])("operator task requires an operator route before effects %#", async route => {
  const h = createHarness();
  await expect(h.service.accept({ ...route, requestId: "wrong-operator", requesterId: "agent-1", body: "Choose", intent: "consult",
    task: { version: 1, operator: true } })).rejects.toThrow("must target the operator");
  expect(h.localAgentSyncReasons).toHaveLength(0); expect(h.ensuredActors).toHaveLength(0);
  expect(h.acceptedInvocations).toHaveLength(0); expect(h.postedMessages).toHaveLength(0);
});

test("blocking operator questions have no deadline", async () => {
  const h = createHarness({ isOperatorTarget: () => true, now: 100 });
  await h.service.accept({ requestId: "blocking", requesterId: "agent-1", body: "Ship?", intent: "consult",
    target: { kind: "agent_label", label: "operator" }, task: { version: 1, operator: true } });
  expect(h.acceptedInvocations[0]?.metadata?.humanOwned).toBe(true);
  expect(h.acceptedInvocations[0]?.metadata?.operatorAnswerDeadline).toBeUndefined();
});


test.each([{ targetAgentId: "worker" }, { targetLabel: "worker" }, { targetSessionId: "session" }])("task refs refuse legacy recipient fields before effects %#", async legacy => {
  const h = createHarness();
  await expect(h.service.accept({ ...legacy, requestId: "conflict", intent: "consult", body: "context",
    task: { version: 1, ref: "parent" } })).rejects.toThrow("another recipient route");
  expect(h.localAgentSyncReasons).toHaveLength(0); expect(h.ensuredActors).toHaveLength(0);
});

test("a task ref may repeat itself as the rendered ref label", () => {
  const followup = {
    requestId: "followup-1",
    intent: "consult" as const,
    body: "more context",
    target: { kind: "binding_ref" as const, ref: "abcd1234" },
    task: { version: 1 as const, ref: "abcd1234" },
  };
  expect(() => validateTaskDelivery({ ...followup, targetLabel: "ref:abcd1234" })).not.toThrow();
  expect(() => validateTaskDelivery({ ...followup, requestId: "followup-2", targetLabel: "REF:Abcd1234" })).not.toThrow();
  expect(() => validateTaskDelivery({ ...followup, requestId: "followup-3", targetLabel: "worker" })).toThrow("another recipient route");
  expect(() => validateTaskDelivery({
    ...followup,
    requestId: "followup-4",
    target: { kind: "binding_ref", ref: "other-ref" },
    targetLabel: "ref:abcd1234",
  })).toThrow("another recipient route");
});

test("titles a task's default work item by its first line, and a continued task by its successor", () => {
  expect(defaultTaskWorkItemTitle("## Fix the room title\n\nSteps follow.")).toBe("Fix the room title");
  expect(defaultTaskWorkItemTitle("Previous task inv-1 (completed):\nShipped.\n\nSuccessor task:\nLand the follow-up"))
    .toBe("Land the follow-up");
  expect(defaultTaskWorkItemTitle("```\n```")).toBe("```\n```");
});

test("a legacy project ask to managed tmux Claude requires a task reply, not its first turn's output", async () => {
  const h = createHarness({ cardlessEndpointHarness: "claude" });
  await h.service.accept({
    requestId: "legacy-project-ask", body: "Build the deck", intent: "consult",
    target: { kind: "project_path", projectPath: "/tmp/board" },
    caller: { actorId: "operator", nodeId: "node-1" }, task: { version: 1 },
    execution: { harness: "claude", session: "new" },
  });
  expect(h.acceptedInvocations[0]?.metadata).toMatchObject({
    completion: { mode: "explicit" }, completionLocalNodeId: "node-1",
    completionEndpointId: "endpoint-cardless",
  });
  expect(h.dispatchedInvocations[0]?.metadata?.completionFlightId).toBe("flight-1");
});

test("fresh sandbox project ask persists a durable sandbox-only actor and dispatches on an empty project roster", async () => {
  const { mkdtempSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { BrokerInvocationDispatchService } = await import("./broker-invocation-dispatch-service.js");

  const projectDir = mkdtempSync(join(tmpdir(), "scout-sbx-unregistered-proj-"));
  try {
    const canonicalProject = realpathSync(projectDir);
    const snapshot = testSnapshot({ agents: {}, endpoints: {} });
    let cardlessCalls = 0;
    const h = createHarness({
      snapshot,
      createCardlessProjectSession: async () => {
        cardlessCalls += 1;
        throw new Error("should not allocate a host cardless session for a sandbox project ask");
      },
    });

    const delivered = await h.service.accept({
      requestId: "sandbox-fresh-proj-1",
      body: "Audit tests",
      intent: "consult",
      target: { kind: "project_path", projectPath: projectDir },
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: { harness: "codex", sandbox: { profile: "linux-clean" } },
    });

    expect(cardlessCalls).toBe(0);
    expect(delivered).toMatchObject({ kind: "delivery", accepted: true });
    expect(h.acceptedInvocations).toHaveLength(1);
    const inv = h.acceptedInvocations[0]!;
    expect(inv.targetAgentId).toStartWith("sbx.project.");
    expect(inv.metadata?.brokerAuthorizedProjectRoot).toBe(canonicalProject);
    expect(snapshot.actors[inv.targetAgentId]).toMatchObject({
      id: inv.targetAgentId,
      kind: "agent",
      metadata: expect.objectContaining({
        sandboxTarget: true,
        projectRoot: canonicalProject,
      }),
    });

    // Simulate dispatch after acceptance (even after restart where only durable actors remain):
    let launchedLocal: import("@openscout/protocol").InvocationRequest | undefined;
    let failedDetail: string | undefined;
    const flight: import("@openscout/protocol").FlightRecord = {
      id: "flt-sbx-1",
      invocationId: inv.id,
      requesterId: inv.requesterId,
      targetAgentId: inv.targetAgentId,
      state: "queued",
      summary: "queued",
      startedAt: Date.now(),
    };
    const dispatcher = new BrokerInvocationDispatchService({
      nodeId: "node-1",
      runtime: {
        actor: (id) => snapshot.actors[id],
        agent: () => undefined,
        node: () => undefined,
        flightForInvocation: (id) => (id === inv.id ? flight : undefined),
        snapshot: () => testSnapshot({ actors: snapshot.actors, agents: {}, endpoints: {} }),
      },
      launchLocalInvocation: (req) => { launchedLocal = req; },
      enqueuePeerInvocation: async () => {},
      describeRemoteAuthorityIssue: () => null,
      recordFlight: async (next) => {
        if (next.state === "failed") failedDetail = next.error;
      },
      postInvocationStatusMessage: async () => {},
      deliverInvocationResult: async () => {},
    } as never);

    await dispatcher.dispatchAcceptedInvocation(inv);
    expect(failedDetail).toBeUndefined();
    expect(launchedLocal?.id).toBe(inv.id);

    // Second queued ask for the SAME project with a DIFFERENT profile must not overwrite
    // the shared actor's policy or break the first ask's validation.
    const delivered2 = await h.service.accept({
      requestId: "sandbox-fresh-proj-2",
      body: "Run alternate profile",
      intent: "consult",
      target: { kind: "project_path", projectPath: projectDir },
      caller: { actorId: "operator", nodeId: "node-1" },
      execution: { harness: "codex", sandbox: { profile: "linux-alt" } },
    });
    expect(delivered2).toMatchObject({ kind: "delivery", accepted: true });
    expect(h.acceptedInvocations).toHaveLength(2);
    const inv2 = h.acceptedInvocations[1]!;
    expect(inv2.targetAgentId).toBe(inv.targetAgentId);
    expect(snapshot.actors[inv.targetAgentId]?.metadata?.sandbox).toEqual({
      require: { boundary: ["container", "vm", "remote_vm"] },
    });

    const { SandboxManager, OciSandboxProvider } = await import("./sandbox/index.js");
    const readyOci = new OciSandboxProvider({
      runCommand: async () => ({ stdout: "27.4.0|orbstack\n", stderr: "", exitCode: 0 }),
    });
    const manager = new SandboxManager({
      ownerNodeId: "node-1",
      providers: [readyOci],
      profiles: {
        "linux-clean": { provider: "oci", image: "ghcr.io/openscout/a:1", network: "none" },
        "linux-alt": { provider: "oci", image: "ghcr.io/openscout/b:1", network: "none" },
      },
    });
    const actorPolicy = snapshot.actors[inv.targetAgentId]?.metadata?.sandbox as import("@openscout/protocol").SandboxRequest;
    const dec1 = await manager.resolveAndValidate({ agentSandbox: actorPolicy, askSandbox: inv.execution?.sandbox });
    const dec2 = await manager.resolveAndValidate({ agentSandbox: actorPolicy, askSandbox: inv2.execution?.sandbox });
    expect(dec1).toMatchObject({ mode: "sandboxed", profile: "linux-clean" });
    expect(dec2).toMatchObject({ mode: "sandboxed", profile: "linux-alt" });
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

describe("agent threads", () => {
  test("a thread whose fork cannot be routed is never written", async () => {
    const dm = testConversation({ metadata: { threading: "fork" } });
    const conversations: Record<string, ConversationDefinition> = { [dm.id]: dm };
    const harness = createHarness({
      resolveDeliveryTarget: async () => ({ kind: "unknown", label: "parent", detail: "fork unavailable", sessionWakeReason: "session_fork_unavailable" }),
      agentThreads: {
        operatorActorId: "operator",
        mayOpenThreads: (requesterId: string) => requesterId === "operator",
        nodeId: "node-1",
        conversations: () => conversations,
        endpoints: () => ({ e: testEndpoint({ id: "e", harness: "claude", metadata: { nativeSessionId: "parent-native" } }) }),
        agent: () => ({ metadata: {} }),
        readAgentThreading: async () => undefined,
        findDirectConversation: () => dm,
        ensureDirectConversation: async () => { throw new Error("no DM write expected"); },
        upsertConversation: async () => { throw new Error("no thread write expected"); },
        mintConversationId: () => "chn-thread1",
        now: () => 10_000,
      },
    });
    const result = await harness.service.accept({
      id: "deliver-thread", requesterId: "operator", targetAgentId: "agent-1", intent: "consult", body: "Rebase the open PRs",
    } as ScoutDeliverRequest);
    expect(result).toMatchObject({ kind: "rejected" });
    expect(conversations["chn-thread1"]).toBeUndefined();
  });

  test("a top-level DM message under fork lands in a new thread and routes to a keyed fork", async () => {
    const dm = testConversation({ metadata: { threading: "fork" } });
    const conversations: Record<string, ConversationDefinition> = { [dm.id]: dm };
    const resolved: ScoutDeliverRequest[] = [];
    const harness = createHarness({
      conversationForRequest: (request) => conversations[request.channel ?? ""] ?? dm,
      resolveDeliveryTarget: async (request) => {
        resolved.push(request as ScoutDeliverRequest);
        return { kind: "resolved", agent: testAgent() };
      },
      agentThreads: {
        operatorActorId: "operator",
        mayOpenThreads: (requesterId: string) => requesterId === "operator",
        nodeId: "node-1",
        conversations: () => conversations,
        endpoints: () => ({ e: testEndpoint({ id: "e", harness: "claude", metadata: { nativeSessionId: "parent-native" } }) }),
        agent: () => ({ metadata: {} }),
        readAgentThreading: async () => undefined,
        findDirectConversation: () => dm,
        ensureDirectConversation: async () => dm,
        upsertConversation: async (conversation) => { conversations[conversation.id] = conversation; },
        mintConversationId: () => "chn-thread1",
        now: () => 10_000,
      },
    });
    const result = await harness.service.accept({
      id: "deliver-thread", requesterId: "operator", targetAgentId: "agent-1", intent: "consult", body: "Rebase the open PRs",
    } as ScoutDeliverRequest);
    expect(result).toMatchObject({ kind: "delivery" });
    expect(resolved[0]?.target).toEqual({ kind: "session_id", sessionId: "parent-native", harness: "claude", forkKey: "chn-thread1" });
    expect(harness.conversationsRequested).toContainEqual({ requesterId: "operator", targetAgentId: "agent-1", channel: "chn-thread1" });
    expect(harness.postedMessages.map((message) => message.conversationId)).toEqual(["chn-thread1"]);
    expect(conversations["chn-thread1"]).toMatchObject({ kind: "thread", parentConversationId: dm.id });
    expect(harness.acceptedInvocations[0]).toMatchObject({ conversationId: "chn-thread1", metadata: { agentThreadId: "chn-thread1" } });
    // The receipt says where the message landed: the thread, under the DM.
    expect(result).toMatchObject({ receipt: { conversationId: "chn-thread1", parentConversationId: dm.id } });
  });

  test("a message in an archived thread reopens it", async () => {
    const dm = testConversation({ metadata: { threading: "fork" } });
    const thread: ConversationDefinition = {
      ...dm,
      id: "chn-thread1",
      kind: "thread",
      parentConversationId: dm.id,
      metadata: {
        archivedAt: 5_000,
        agentThread: { agentId: "agent-1", parentSessionId: "parent-native", harness: "claude", forkKey: "chn-thread1", parentConversationId: dm.id, openedAt: 1_000 },
      },
    };
    const conversations: Record<string, ConversationDefinition> = { [dm.id]: dm, [thread.id]: thread };
    const harness = createHarness({
      conversationForRequest: (request) => conversations[request.channel ?? ""] ?? dm,
      resolveDeliveryTarget: async () => ({ kind: "resolved", agent: testAgent() }),
      agentThreads: {
        operatorActorId: "operator",
        mayOpenThreads: (requesterId: string) => requesterId === "operator",
        nodeId: "node-1",
        conversations: () => conversations,
        endpoints: () => ({}),
        agent: () => ({ metadata: {} }),
        readAgentThreading: async () => undefined,
        findDirectConversation: () => dm,
        ensureDirectConversation: async () => dm,
        upsertConversation: async (conversation) => { conversations[conversation.id] = conversation; },
        mintConversationId: () => "chn-unused",
        now: () => 10_000,
      },
    });
    const result = await harness.service.accept({
      id: "deliver-reopen", requesterId: "operator", targetAgentId: "agent-1", intent: "consult", body: "One more thing", channel: thread.id,
    } as ScoutDeliverRequest);
    expect(result).toMatchObject({ kind: "delivery" });
    expect(conversations[thread.id]?.metadata?.archivedAt).toBeUndefined();
    expect(conversations[thread.id]?.metadata?.agentThread).toMatchObject({ forkKey: "chn-thread1" });
  });

  test("a new thread whose fork fails goes to the main session and says so in the DM", async () => {
    const dm = testConversation({ metadata: { threading: "fork" } });
    const conversations: Record<string, ConversationDefinition> = { [dm.id]: dm };
    const resolved: ScoutDeliverRequest[] = [];
    const harness = createHarness({
      conversationForRequest: (request) => conversations[request.channel ?? ""] ?? dm,
      resolveDeliveryTarget: async (request) => {
        resolved.push(request as ScoutDeliverRequest);
        return request.target?.kind === "session_id"
          ? { kind: "unknown", label: "parent-native", detail: "fork failed", sessionWakeReason: "session_fork_unavailable" }
          : { kind: "resolved", agent: testAgent() };
      },
      agentThreads: {
        operatorActorId: "operator",
        mayOpenThreads: (requesterId: string) => requesterId === "operator",
        nodeId: "node-1",
        conversations: () => conversations,
        endpoints: () => ({ e: testEndpoint({ id: "e", harness: "claude", metadata: { nativeSessionId: "parent-native" } }) }),
        agent: () => ({ metadata: {} }),
        readAgentThreading: async () => undefined,
        findDirectConversation: () => dm,
        ensureDirectConversation: async () => dm,
        upsertConversation: async (conversation) => { conversations[conversation.id] = conversation; },
        mintConversationId: () => "chn-thread1",
        now: () => 10_000,
      },
    });
    const result = await harness.service.accept({
      id: "deliver-fallback", requesterId: "operator", targetAgentId: "agent-1", intent: "consult", body: "Rebase the open PRs",
    } as ScoutDeliverRequest);
    expect(result).toMatchObject({ kind: "delivery", conversation: { id: dm.id } });
    expect(resolved.map((request) => request.target?.kind ?? "agent")).toEqual(["session_id", "agent"]);
    expect(conversations["chn-thread1"]).toBeUndefined();
    const note = harness.postedMessages.find((message) => message.id.startsWith("msg-agent-thread-skipped-"));
    expect(note).toMatchObject({ conversationId: dm.id, class: "status", audience: { delivery: "none" } });
    expect(note?.body).toContain("sent to its main session");
  });

  function threadFixture(options: { archivedAt?: number } = {}) {
    const dm = testConversation({ metadata: { threading: "fork" } });
    const thread: ConversationDefinition = {
      ...dm,
      id: "chn-thread1",
      kind: "thread",
      parentConversationId: dm.id,
      metadata: {
        ...(options.archivedAt ? { archivedAt: options.archivedAt } : {}),
        agentThread: { agentId: "agent-1", parentSessionId: "parent-native", harness: "claude", forkKey: "chn-thread1", parentConversationId: dm.id, openedAt: 1_000 },
      },
    };
    const conversations: Record<string, ConversationDefinition> = { [dm.id]: dm, [thread.id]: thread };
    const resolved: ScoutDeliverRequest[] = [];
    const reopened: string[] = [];
    const lock = createThreadLocks();
    const harness = createHarness({
      conversationForRequest: (request) => conversations[request.channel ?? ""] ?? dm,
      resolveDeliveryTarget: async (request) => {
        resolved.push(request as ScoutDeliverRequest);
        return { kind: "resolved", agent: testAgent() };
      },
      agentThreads: {
        operatorActorId: "operator",
        mayOpenThreads: (requesterId: string) => requesterId === "operator",
        nodeId: "node-1",
        conversations: () => conversations,
        endpoints: () => ({ e: testEndpoint({ id: "e", harness: "claude", metadata: { nativeSessionId: "parent-native" } }) }),
        agent: () => ({ metadata: {} }),
        readAgentThreading: async () => undefined,
        findDirectConversation: () => dm,
        ensureDirectConversation: async () => dm,
        upsertConversation: async (conversation) => { conversations[conversation.id] = conversation; },
        mintConversationId: () => "chn-thread2",
        now: () => 10_000,
        withThreadLock: lock,
        reopenThread: async (threadId) => {
          reopened.push(threadId);
          const latest = conversations[threadId]!;
          const metadata = { ...latest.metadata };
          delete metadata.archivedAt;
          conversations[threadId] = { ...latest, metadata };
        },
      },
    });
    return { dm, thread, conversations, resolved, reopened, lock, harness };
  }

  test("a tell opens or continues a thread and wakes its fork, unless asked not to", async () => {
    const f = threadFixture();
    await f.harness.service.accept({
      id: "tell-open", requesterId: "operator", targetAgentId: "agent-1", intent: "tell", body: "Note the flaky test",
    } as ScoutDeliverRequest);
    await f.harness.service.accept({
      id: "tell-continue", requesterId: "operator", targetAgentId: "agent-1", intent: "tell", body: "And the other one", channel: f.thread.id,
    } as ScoutDeliverRequest);
    await f.harness.service.accept({
      id: "tell-quiet", requesterId: "operator", targetAgentId: "agent-1", intent: "tell", body: "Just so you know", channel: f.thread.id, ensureAwake: false,
    } as ScoutDeliverRequest);
    expect(f.harness.acceptedInvocations.map((invocation) => invocation.conversationId)).toEqual(["chn-thread2", f.thread.id]);
    expect(f.harness.postedMessages.filter((message) => message.class !== "status").map((message) => message.conversationId))
      .toEqual(["chn-thread2", f.thread.id, f.thread.id]);
  });

  test("a reply waits for an archive of its thread, then reopens it from the latest record", async () => {
    const f = threadFixture();
    let releaseArchive!: () => void;
    const archiveHeld = new Promise<void>((resolve) => { releaseArchive = resolve; });
    // An archive in progress: the mark is written, the fork not yet stopped.
    const archive = f.lock(f.thread.id, async () => {
      f.conversations[f.thread.id] = { ...f.thread, metadata: { ...f.thread.metadata, archivedAt: 5_000, note: "written during archive" } };
      await archiveHeld;
    });
    const reply = f.harness.service.accept({
      id: "reply-during-archive", requesterId: "operator", targetAgentId: "agent-1", intent: "consult", body: "Still there?", channel: f.thread.id,
    } as ScoutDeliverRequest);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.resolved).toHaveLength(0);
    releaseArchive();
    await archive;
    expect(await reply).toMatchObject({ kind: "delivery" });
    expect(f.reopened).toEqual([f.thread.id]);
    expect(f.conversations[f.thread.id]?.metadata?.archivedAt).toBeUndefined();
    expect(f.conversations[f.thread.id]?.metadata?.note).toBe("written during archive");
  });
});
