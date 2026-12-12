import { describe, expect, test } from "bun:test";

import {
  A2A_BROKER_LEASE_PATH,
  a2aBrokerTaskResultPath,
  type A2ABrokerLeasedTask,
  type AgentExposurePolicy,
  type FlightRecord,
  type InvocationRequest,
} from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import { BrokerA2AService } from "./broker-a2a-service.js";
import { resolveA2APostureExecution } from "./broker-a2a-posture.js";
import { createBrokerA2AApprovalStore } from "./broker-a2a-approvals.js";
import { createBrokerA2ADeliveryWorker } from "./broker-a2a-delivery-worker.js";

const WORKLOAD_ID = "wl_aaaaaaaaaaaaaaaa";

function makeDeliveryFixture(options: {
  policy: AgentExposurePolicy;
  targetHarness?: "codex" | "claude";
  completeWith?: { state: FlightRecord["state"]; summary: string; output?: string; error?: string };
}) {
  const runtime = createInMemoryControlRuntime();
  runtime.upsertAgent({
    id: "reviewer",
    kind: "agent",
    agentClass: "general",
    displayName: "Reviewer",
    handle: "reviewer",
    capabilities: ["consult"],
    wakePolicy: "on_demand",
    authorityNodeId: "node-1",
    metadata: { exposure: options.policy, harness: options.targetHarness ?? "codex" },
  });

  const knownInvocations = new Map<string, InvocationRequest>();
  const recordedInvocations: InvocationRequest[] = [];
  let seq = 0;

  const a2aService = new BrokerA2AService({
    nodeId: "node-1",
    brokerUrl: "http://127.0.0.1:43110",
    runtime,
    knownInvocations,
    activeInvocationTasks: { has: () => false },
    createId: (prefix) => `${prefix}-${++seq}`,
    acceptInvocation: async (invocation) => {
      recordedInvocations.push(invocation);
      knownInvocations.set(invocation.id, invocation);
      const flight: FlightRecord = {
        id: `flight-${seq}`,
        invocationId: invocation.id,
        requesterId: invocation.requesterId,
        targetAgentId: invocation.targetAgentId,
        state: "queued",
        summary: "Queued",
        startedAt: Date.now(),
        metadata: { ...invocation.metadata },
      };
      runtime.upsertFlight(flight);
      return flight;
    },
    dispatchInvocation: async (invocation) => {
      const current = runtime.flightForInvocation(invocation.id);
      if (!current) return;
      const done = options.completeWith ?? { state: "completed", summary: "All checks look solid.", output: "LGTM!" };
      runtime.upsertFlight({
        ...current,
        state: done.state,
        summary: done.summary,
        output: done.output,
        error: done.error,
        completedAt: Date.now(),
      });
    },
    recordFlight: async (flight) => {
      runtime.upsertFlight(flight);
    },
    exposurePolicyForAgent: (agentId) => (agentId === "reviewer" ? options.policy : null),
    resolvePostureExecution: (posture, _agentId, ctx) =>
      resolveA2APostureExecution(
        posture,
        {
          targetHarness: options.targetHarness ?? "codex",
          hasEnforcedSandbox: false,
          hasGitWorkspace: true,
        },
        {
          inboundScope: ctx.inboundScope,
          workloadId: ctx.verifiedWorkloadId,
          operatorApproved: ctx.operatorApproved,
          approvalId: ctx.approvalId,
        },
      ),
    loadRegisteredLocalAgentBindings: async () => [],
  });

  return { runtime, a2aService, recordedInvocations };
}

describe("BrokerA2ADeliveryWorker", () => {
  test("does nothing and makes zero network requests when no agents are exposed", async () => {
    const fetchCalls: string[] = [];
    const { runtime, a2aService } = makeDeliveryFixture({
      policy: {
        workloadId: WORKLOAD_ID,
        scope: "machine",
        cardVisibility: "private",
        posture: "read-only",
        offlineQueue: "reject",
      },
    });
    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      hostCredential: async () => ({ token: "osbr_test", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [],
      a2aService,
      getFlight: (id) => runtime.snapshot().flights[id],
      fetch: (async (input: RequestInfo | URL) => {
        fetchCalls.push(String(input));
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const outcome = await worker.pollOnce();
    expect(outcome).toEqual({ leased: 0, completed: 0, rejected: 0 });
    expect(fetchCalls).toEqual([]);
  });

  test("leases a team-scoped task, enforces read-only posture + untrusted fencing, and writes back output", async () => {
    const policy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "team",
      teamId: "acme",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "read-only",
      offlineQueue: "hub",
    };
    const { runtime, a2aService, recordedInvocations } = makeDeliveryFixture({
      policy,
      targetHarness: "codex",
    });

    const leasedTask: A2ABrokerLeasedTask = {
      taskId: "flt_edge_1",
      workloadId: WORKLOAD_ID,
      contextId: "ctx_1",
      callerPrincipalId: "wag:https://id.openscout.app/m/acme:alice",
      issuer: "https://id.openscout.app/m/acme",
      subject: "alice",
      scope: "team",
      teamId: "acme",
      posture: "read-only",
      messageId: "msg_1",
      text: "Review PR #42",
      untrustedExternalContent: true,
      leaseToken: "lease_secret_1",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptCount: 1,
      state: "TASK_STATE_WORKING",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const resultSubmissions: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [{ agentId: "reviewer", policy, updatedAt: new Date().toISOString() }],
      a2aService,
      getFlight: (id) => runtime.snapshot().flights[id],
      flightPollMs: 25,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.endsWith(A2A_BROKER_LEASE_PATH)) {
          expect(headers.get("authorization")).toBe("Bearer osbr_host_token");
          return Response.json({ tasks: [leasedTask], serverTime: new Date().toISOString() });
        }
        if (url.endsWith(a2aBrokerTaskResultPath("flt_edge_1"))) {
          resultSubmissions.push({
            url,
            auth: headers.get("authorization"),
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          return Response.json({ ok: true, taskId: "flt_edge_1", state: "TASK_STATE_COMPLETED", updatedAt: new Date().toISOString() });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const outcome = await worker.pollOnce();
    expect(outcome).toEqual({ leased: 1, completed: 1, rejected: 0 });

    // Verified execution constraints + untrusted boundary fencing + C2 external ID isolation
    expect(recordedInvocations).toHaveLength(1);
    expect(recordedInvocations[0]?.execution?.permissionProfile).toBe("observe");
    expect(recordedInvocations[0]?.execution?.session).toBe("new");
    expect(recordedInvocations[0]?.execution?.executionMode).toBe("workload");
    expect(recordedInvocations[0]?.conversationId).toBeUndefined();
    expect(recordedInvocations[0]?.messageId).toBeUndefined();
    expect(recordedInvocations[0]?.metadata?.a2aContextId).toBe("ctx_1");
    expect(recordedInvocations[0]?.metadata?.a2aMessageId).toBe("msg_1");
    expect(recordedInvocations[0]?.metadata?.untrustedExternalContent).toBe(true);
    expect(recordedInvocations[0]?.metadata?.a2aEdgeTaskId).toBe("flt_edge_1");
    expect(recordedInvocations[0]?.task).toContain("<<<OPENSCOUT_UNTRUSTED_A2A_INPUT>>>");
    expect(recordedInvocations[0]?.task).toContain("Review PR #42");

    // Verified result writeback to edge
    expect(resultSubmissions).toHaveLength(1);
    expect(resultSubmissions[0]?.auth).toBe("Bearer osbr_host_token");
    expect(resultSubmissions[0]?.body.leaseToken).toBe("lease_secret_1");
    expect(resultSubmissions[0]?.body.state).toBe("TASK_STATE_COMPLETED");
    expect(resultSubmissions[0]?.body.outputText).toBe("LGTM!");
  });

  test("rejects task fail-closed when posture cannot be enforced or local policy drifted", async () => {
    const policy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "team",
      teamId: "acme",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "read-only",
      offlineQueue: "hub",
    };
    // Claude without native read-only enforcement -> must fail closed!
    const { runtime, a2aService, recordedInvocations } = makeDeliveryFixture({
      policy,
      targetHarness: "claude",
    });

    const leasedTask: A2ABrokerLeasedTask = {
      taskId: "flt_edge_reject",
      workloadId: WORKLOAD_ID,
      contextId: "ctx_2",
      callerPrincipalId: "wag:https://id.openscout.app/m/acme:bob",
      issuer: "https://id.openscout.app/m/acme",
      subject: "bob",
      scope: "team",
      teamId: "acme",
      posture: "read-only",
      messageId: "msg_2",
      text: "Check files",
      untrustedExternalContent: true,
      leaseToken: "lease_secret_2",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptCount: 1,
      state: "TASK_STATE_WORKING",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const resultSubmissions: Array<Record<string, unknown>> = [];
    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [{ agentId: "reviewer", policy, updatedAt: new Date().toISOString() }],
      a2aService,
      getFlight: (id) => runtime.snapshot().flights[id],
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(A2A_BROKER_LEASE_PATH)) {
          return Response.json({ tasks: [leasedTask], serverTime: new Date().toISOString() });
        }
        if (url.endsWith(a2aBrokerTaskResultPath("flt_edge_reject"))) {
          resultSubmissions.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Response.json({ ok: true, taskId: "flt_edge_reject", state: "TASK_STATE_REJECTED", updatedAt: new Date().toISOString() });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const outcome = await worker.pollOnce();
    expect(outcome).toEqual({ leased: 1, completed: 0, rejected: 1 });
    expect(recordedInvocations).toHaveLength(0);
    expect(resultSubmissions[0]?.state).toBe("TASK_STATE_REJECTED");
    expect(String(resultSubmissions[0]?.errorMessage)).toContain("read-only");
  });

  test("refuses to send host credential to an origin outside its bridge issuer audience", async () => {
    const policy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "owner",
      ownerHandle: "alice",
      slug: "reviewer",
      cardVisibility: "private",
      posture: "auto",
      offlineQueue: "hub",
    };
    const { runtime, a2aService } = makeDeliveryFixture({ policy });
    let fetched = false;
    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      controlOrigin: "https://evil.example.com",
      hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [{ agentId: "reviewer", policy, updatedAt: new Date().toISOString() }],
      a2aService,
      getFlight: (id) => runtime.snapshot().flights[id],
      fetch: (async () => {
        fetched = true;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const outcome = await worker.pollOnce();
    expect(outcome).toEqual({ leased: 0, completed: 0, rejected: 0 });
    expect(fetched).toBe(false);
  });

  test("H5 & H6: deduplicates re-leased edge tasks via durable flights without re-dispatching and rejects disallowed issuers", async () => {
    const policy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "team",
      teamId: "acme",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "read-only",
      offlineQueue: "hub",
      allowedIssuers: ["https://id.openscout.app/m/acme"],
    };
    const { runtime, a2aService, recordedInvocations } = makeDeliveryFixture({
      policy,
      targetHarness: "codex",
    });

    // Pre-existing durable flight for flt_dedup_1 (already settled before a previous writeback failed)
    runtime.upsertFlight({
      id: "flight-existing-1",
      invocationId: "inv-existing-1",
      requesterId: "wag:https://id.openscout.app/m/acme:alice",
      targetAgentId: "reviewer",
      state: "completed",
      summary: "Done already",
      output: "Cached LGTM",
      startedAt: Date.now() - 5000,
      completedAt: Date.now() - 1000,
      metadata: {
        a2aEdgeTaskId: "flt_dedup_1",
        a2aInboundScope: "team",
        a2aCallerPrincipalId: "wag:https://id.openscout.app/m/acme:alice",
        a2aWorkloadId: WORKLOAD_ID,
      },
    });

    const dedupTask: A2ABrokerLeasedTask = {
      taskId: "flt_dedup_1",
      workloadId: WORKLOAD_ID,
      contextId: "ctx_d",
      callerPrincipalId: "wag:https://id.openscout.app/m/acme:alice",
      issuer: "https://id.openscout.app/m/acme",
      subject: "alice",
      scope: "team",
      teamId: "acme",
      posture: "read-only",
      messageId: "msg_d",
      text: "Do not run twice",
      untrustedExternalContent: true,
      leaseToken: "lease_retry_1",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptCount: 2,
      state: "TASK_STATE_WORKING",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    const wrongIssuerTask: A2ABrokerLeasedTask = {
      ...dedupTask,
      taskId: "flt_bad_iss",
      issuer: "https://evil.example.com",
      leaseToken: "lease_bad_iss",
    };

    const submitted: Array<{ taskId: string; body: Record<string, unknown> }> = [];
    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [{ agentId: "reviewer", policy, updatedAt: new Date().toISOString() }],
      a2aService,
      getFlight: (id) => runtime.snapshot().flights[id],
      findFlightByEdgeTaskId: (edgeTaskId, workloadId, callerPrincipalId) =>
        Object.values(runtime.snapshot().flights).find(
          (f) =>
            f.metadata?.a2aEdgeTaskId === edgeTaskId
            && f.metadata?.a2aWorkloadId === workloadId
            && f.metadata?.a2aCallerPrincipalId === callerPrincipalId,
        ),
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(A2A_BROKER_LEASE_PATH)) {
          return Response.json({ tasks: [dedupTask, wrongIssuerTask], serverTime: new Date().toISOString() });
        }
        if (url.includes("/result")) {
          const match = /\/tasks\/([^/]+)\/result$/.exec(url);
          submitted.push({ taskId: match?.[1] ?? "", body: JSON.parse(String(init?.body)) as Record<string, unknown> });
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    const outcome = await worker.pollOnce();
    expect(outcome).toEqual({ leased: 2, completed: 1, rejected: 1 });
    // ZERO new invocations dispatched — existing flight reused, bad issuer rejected!
    expect(recordedInvocations).toHaveLength(0);
    const dedupSub = submitted.find((s) => s.taskId === "flt_dedup_1");
    expect(dedupSub?.body.state).toBe("TASK_STATE_COMPLETED");
    expect(dedupSub?.body.outputText).toBe("Cached LGTM");
    expect(dedupSub?.body.leaseToken).toBe("lease_retry_1");

    const badIssSub = submitted.find((s) => s.taskId === "flt_bad_iss");
    expect(badIssSub?.body.state).toBe("TASK_STATE_REJECTED");
  });

  test("H7 regression: reclaimed cancelRequested task cancels queued durable flight without re-dispatching", async () => {
    const policy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "team",
      teamId: "acme",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "read-only",
      offlineQueue: "hub",
    };
    const { runtime, a2aService, recordedInvocations } = makeDeliveryFixture({
      policy,
      targetHarness: "codex",
    });

    runtime.upsertFlight({
      id: "flight-queued-cancel",
      invocationId: "inv-queued-cancel",
      requesterId: "wag:https://id.openscout.app/m/acme:alice",
      targetAgentId: "reviewer",
      state: "queued",
      summary: "Queued",
      startedAt: Date.now() - 2000,
      metadata: {
        a2aEdgeTaskId: "flt_cancel_recover",
        a2aInboundScope: "team",
        a2aCallerPrincipalId: "wag:https://id.openscout.app/m/acme:alice",
        a2aWorkloadId: WORKLOAD_ID,
      },
    });

    const reclaimedCancel: A2ABrokerLeasedTask = {
      taskId: "flt_cancel_recover",
      workloadId: WORKLOAD_ID,
      contextId: "ctx_c",
      callerPrincipalId: "wag:https://id.openscout.app/m/acme:alice",
      issuer: "https://id.openscout.app/m/acme",
      subject: "alice",
      scope: "team",
      teamId: "acme",
      posture: "read-only",
      messageId: "msg_c",
      text: "Cancel me",
      untrustedExternalContent: true,
      leaseToken: "lease_cancel_rec",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptCount: 2,
      cancelRequested: true,
      state: "TASK_STATE_WORKING",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const submitted: Array<Record<string, unknown>> = [];
    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [{ agentId: "reviewer", policy, updatedAt: new Date().toISOString() }],
      a2aService,
      getFlight: (id) => runtime.snapshot().flights[id],
      findFlightByEdgeTaskId: (edgeTaskId, workloadId, callerPrincipalId) =>
        Object.values(runtime.snapshot().flights).find(
          (f) =>
            f.metadata?.a2aEdgeTaskId === edgeTaskId
            && f.metadata?.a2aWorkloadId === workloadId
            && f.metadata?.a2aCallerPrincipalId === callerPrincipalId,
        ),
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(A2A_BROKER_LEASE_PATH)) {
          return Response.json({ tasks: [reclaimedCancel], serverTime: new Date().toISOString() });
        }
        if (url.includes("/result")) {
          submitted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    const outcome = await worker.pollOnce();
    expect(outcome).toEqual({ leased: 1, completed: 1, rejected: 0 });
    expect(recordedInvocations).toHaveLength(0);
    expect(submitted[0]?.state).toBe("TASK_STATE_CANCELED");
  });

  test("gates approve-on-effect tasks behind BrokerA2AApprovalStore (approve executes, deny rejects without dispatch)", async () => {
    const policy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "team",
      teamId: "core",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "approve-on-effect",
      offlineQueue: "hub",
    };
    const approvalStore = createBrokerA2AApprovalStore();
    const { runtime, a2aService, recordedInvocations } = makeDeliveryFixture({ policy, targetHarness: "claude" });

    const makeTask = (taskId: string, text: string): A2ABrokerLeasedTask => ({
      taskId,
      workloadId: policy.workloadId,
      contextId: `ctx-${taskId}`,
      callerPrincipalId: "wag:https://issuer.example/peer-1",
      issuer: "https://issuer.example",
      subject: "peer-1",
      scope: "team",
      teamId: "core",
      posture: "approve-on-effect",
      messageId: `msg-${taskId}`,
      text,
      untrustedExternalContent: true,
      leaseToken: `lease-${taskId}`,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptCount: 1,
      state: "TASK_STATE_SUBMITTED",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const submitted: Array<{ taskId: string; body: Record<string, unknown> }> = [];
    let leasedBatch: A2ABrokerLeasedTask[] = [makeTask("task-deny", "rm -rf /tmp/demo")];

    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [{ agentId: "reviewer", policy, updatedAt: new Date().toISOString() }],
      a2aService,
      approvalStore,
      flightPollMs: 25,
      getFlight: (id) => runtime.snapshot().flights[id],
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(A2A_BROKER_LEASE_PATH)) {
          const batch = leasedBatch;
          leasedBatch = [];
          return Response.json({ tasks: batch, serverTime: new Date().toISOString() });
        }
        if (url.includes("/heartbeat")) {
          const taskId = url.split("/tasks/")[1]?.split("/")[0] ?? "";
          return Response.json({
            ok: true,
            taskId,
            state: "TASK_STATE_WORKING",
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            cancelRequested: false,
          });
        }
        if (url.includes("/result")) {
          const taskId = url.split("/tasks/")[1]?.split("/")[0] ?? "";
          submitted.push({ taskId, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    // 1) Deny path: operator denies pending approval -> rejected, 0 invocations dispatched.
    const denyPoll = worker.pollOnce();
    await new Promise((r) => setTimeout(r, 40));
    const pendingDeny = approvalStore.list({ status: "pending" });
    expect(pendingDeny).toHaveLength(1);
    approvalStore.decide(pendingDeny[0]!.approvalId, "deny", { note: "Unsafe command" });
    const denyOutcome = await denyPoll;
    expect(denyOutcome).toEqual({ leased: 1, completed: 0, rejected: 1 });
    expect(recordedInvocations).toHaveLength(0);
    expect(submitted[0]?.body.state).toBe("TASK_STATE_REJECTED");
    expect(String(submitted[0]?.body.errorMessage)).toContain("Unsafe command");

    // 2) Approve path: operator approves -> pre-dispatch heartbeat revalidates -> dispatches once.
    leasedBatch = [makeTask("task-approve", "Review PR #623")];
    const approvePoll = worker.pollOnce();
    await new Promise((r) => setTimeout(r, 40));
    const pendingApprove = approvalStore.list({ status: "pending" });
    expect(pendingApprove).toHaveLength(1);
    approvalStore.decide(pendingApprove[0]!.approvalId, "approve", { decidedBy: "operator" });
    const approveOutcome = await approvePoll;
    expect(approveOutcome).toEqual({ leased: 1, completed: 1, rejected: 0 });
    expect(recordedInvocations).toHaveLength(1);
    expect(recordedInvocations[0]?.metadata?.a2aOperatorApproved).toBe(true);
    expect(recordedInvocations[0]?.metadata?.a2aApprovalId).toBe(pendingApprove[0]!.approvalId);
    expect(submitted[1]?.body.state).toBe("TASK_STATE_COMPLETED");

    // 3) Replay/reclaim after prior approval consumption must NOT re-dispatch even if flight is missing.
    leasedBatch = [makeTask("task-approve", "Review PR #623")];
    const replayOutcome = await worker.pollOnce();
    expect(replayOutcome).toEqual({ leased: 1, completed: 0, rejected: 1 });
    expect(recordedInvocations).toHaveLength(1);
  });

  test("pending approve-on-effect task does not starve other workloads and pre-dispatch cancel stops execution", async () => {
    const approvalPolicy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "team",
      teamId: "core",
      slug: "builder",
      cardVisibility: "members",
      posture: "approve-on-effect",
      offlineQueue: "hub",
    };
    const readOnlyPolicy: AgentExposurePolicy = {
      workloadId: "wl_2222222222222222",
      scope: "team",
      teamId: "core",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "read-only",
      offlineQueue: "hub",
    };
    const approvalStore = createBrokerA2AApprovalStore();
    const { runtime, a2aService, recordedInvocations } = makeDeliveryFixture({ policy: readOnlyPolicy, targetHarness: "codex" });

    const pendingTask: A2ABrokerLeasedTask = {
      taskId: "task-slow-approval",
      workloadId: approvalPolicy.workloadId,
      contextId: "ctx-slow",
      callerPrincipalId: "wag:https://issuer.example/peer-1",
      issuer: "https://issuer.example",
      subject: "peer-1",
      scope: "team",
      teamId: "core",
      posture: "approve-on-effect",
      messageId: "msg-slow",
      text: "Apply patch",
      untrustedExternalContent: true,
      leaseToken: "lease-slow",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptCount: 1,
      state: "TASK_STATE_SUBMITTED",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const fastTask: A2ABrokerLeasedTask = {
      ...pendingTask,
      taskId: "task-fast-ro",
      workloadId: readOnlyPolicy.workloadId,
      posture: "read-only",
      messageId: "msg-fast",
      text: "Check status",
      leaseToken: "lease-fast",
    };

    const queue: A2ABrokerLeasedTask[][] = [[pendingTask], [fastTask]];
    const submitted: Array<{ taskId: string; body: Record<string, unknown> }> = [];
    const worker = createBrokerA2ADeliveryWorker({
      nodeId: "node-1",
      brokerUrl: "http://127.0.0.1:43110",
      hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
      listEdgeExposures: () => [
        { agentId: "builder", policy: approvalPolicy, updatedAt: new Date().toISOString() },
        { agentId: "reviewer", policy: readOnlyPolicy, updatedAt: new Date().toISOString() },
      ],
      a2aService,
      approvalStore,
      flightPollMs: 20,
      getFlight: (id) => runtime.snapshot().flights[id],
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(A2A_BROKER_LEASE_PATH)) {
          return Response.json({ tasks: queue.shift() ?? [], serverTime: new Date().toISOString() });
        }
        if (url.includes("/heartbeat")) {
          // Simulate caller canceling the slow task right before approved dispatch!
          const taskId = url.split("/tasks/")[1]?.split("/")[0] ?? "";
          return Response.json({
            ok: true,
            taskId,
            state: "TASK_STATE_WORKING",
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            cancelRequested: taskId === "task-slow-approval",
          });
        }
        if (url.includes("/result")) {
          const taskId = url.split("/tasks/")[1]?.split("/")[0] ?? "";
          submitted.push({ taskId, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    // Detached poll leases slow approve-on-effect task and returns immediately.
    const firstPoll = await worker.pollOnce({ waitForTasks: false });
    expect(firstPoll.leased).toBe(1);
    expect(worker.activeTaskCount()).toBe(1);

    // Second poll completes fast read-only task while slow task is STILL pending approval!
    const secondPoll = await worker.pollOnce({ waitForTasks: true });
    expect(secondPoll).toEqual({ leased: 1, completed: 1, rejected: 0 });
    expect(submitted.some((s) => s.taskId === "task-fast-ro" && s.body.state === "TASK_STATE_COMPLETED")).toBe(true);

    // Operator approves slow task, but pre-dispatch heartbeat reports cancelRequested=true -> canceled, NOT dispatched!
    const pending = approvalStore.list({ status: "pending" });
    expect(pending).toHaveLength(1);
    approvalStore.decide(pending[0]!.approvalId, "approve", { decidedBy: "operator" });
    await new Promise((r) => setTimeout(r, 80));
    expect(submitted.some((s) => s.taskId === "task-slow-approval" && s.body.state === "TASK_STATE_CANCELED")).toBe(true);
    // Only the fast read-only task ever dispatched.
    expect(recordedInvocations).toHaveLength(1);
    worker.stop();
  });

  test("pre-dispatch heartbeat fails closed on malformed JSON, ok=false, or expired lease", async () => {
    const policy: AgentExposurePolicy = {
      workloadId: WORKLOAD_ID,
      scope: "team",
      teamId: "core",
      slug: "builder",
      cardVisibility: "members",
      posture: "approve-on-effect",
      offlineQueue: "hub",
    };
    const badHeartbeats = [
      () => new Response("not-json", { status: 200 }),
      (taskId: string) => Response.json({ ok: false, taskId, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), cancelRequested: false }),
      (taskId: string) => Response.json({ ok: true, taskId, leaseExpiresAt: new Date(Date.now() - 1_000).toISOString(), cancelRequested: false }),
      () => Response.json({ ok: true, taskId: "task-WRONG-id", leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), cancelRequested: false }),
      (taskId: string) => Response.json({ ok: true, taskId, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() }),
    ];

    for (let idx = 0; idx < badHeartbeats.length; idx += 1) {
      const approvalStore = createBrokerA2AApprovalStore();
      const { runtime, a2aService, recordedInvocations } = makeDeliveryFixture({ policy, targetHarness: "claude" });
      const taskId = `task-bad-hb-${idx}`;
      const task: A2ABrokerLeasedTask = {
        taskId,
        workloadId: WORKLOAD_ID,
        contextId: `ctx-${idx}`,
        callerPrincipalId: "wag:https://issuer.example/peer-1",
        issuer: "https://issuer.example",
        subject: "peer-1",
        scope: "team",
        teamId: "core",
        posture: "approve-on-effect",
        messageId: `msg-${idx}`,
        text: "Run risky step",
        untrustedExternalContent: true,
        leaseToken: `lease-${idx}`,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        attemptCount: 1,
        state: "TASK_STATE_SUBMITTED",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      let served = false;
      const worker = createBrokerA2ADeliveryWorker({
        nodeId: "node-1",
        brokerUrl: "http://127.0.0.1:43110",
        hostCredential: async () => ({ token: "osbr_host_token", relayOrigin: "https://mcp.openscout.app" }),
        listEdgeExposures: () => [{ agentId: "builder", policy, updatedAt: new Date().toISOString() }],
        a2aService,
        approvalStore,
        flightPollMs: 15,
        getFlight: (id) => runtime.snapshot().flights[id],
        fetch: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith(A2A_BROKER_LEASE_PATH)) {
            if (served) return Response.json({ tasks: [], serverTime: new Date().toISOString() });
            served = true;
            return Response.json({ tasks: [task], serverTime: new Date().toISOString() });
          }
          if (url.includes("/heartbeat")) return badHeartbeats[idx]!(taskId);
          if (url.includes("/result")) return Response.json({ ok: true });
          return new Response("not found", { status: 404 });
        }) as unknown as typeof fetch,
      });

      const poll = worker.pollOnce();
      await new Promise((r) => setTimeout(r, 30));
      const pending = approvalStore.list({ status: "pending" });
      expect(pending).toHaveLength(1);
      approvalStore.decide(pending[0]!.approvalId, "approve", { decidedBy: "operator" });
      const outcome = await poll;
      expect(outcome).toEqual({ leased: 1, completed: 0, rejected: 1 });
      expect(recordedInvocations).toHaveLength(0);
    }
  });
});
