import { describe, expect, test } from "bun:test";

import {
  collapseAgentNotification,
  type ConversationDefinition,
  type ControlEvent,
  type MessageRecord,
} from "@openscout/protocol";

import {
  BrokerOperatorAttentionService,
  permissionPushOutcome,
  type OperatorDeliveryIssueInput,
} from "./broker-operator-attention-service.js";
import type {
  MobilePushAlert,
  MobilePushBroadcastResult,
} from "./mobile-push.js";

function testConversation(input: Partial<ConversationDefinition> = {}): ConversationDefinition {
  return {
    id: "channel.system",
    kind: "system",
    title: "System",
    visibility: "workspace",
    shareMode: "local",
    authorityNodeId: "node-1",
    participantIds: ["operator", "scout.system"],
    metadata: {},
    ...input,
  };
}

function broadcastResult(input: Partial<MobilePushBroadcastResult> = {}): MobilePushBroadcastResult {
  return {
    attemptedCount: 0,
    deliveredCount: 0,
    skippedCount: 0,
    failedCount: 0,
    configMissing: false,
    failures: [],
    ...input,
  };
}

function issue(input: Partial<OperatorDeliveryIssueInput> = {}): OperatorDeliveryIssueInput {
  return {
    kind: "rejected",
    requestId: "deliver-1",
    requesterId: "remote-agent",
    requesterNodeId: "remote-node",
    targetLabel: "@missing",
    detail: "Could not route @missing",
    ...input,
  };
}

function createHarness(input: {
  permissionAlertState?: (id: string) => import("./permission-alerts.js").PermissionAlertState;
  broadcastResult?: MobilePushBroadcastResult;
  conversation?: ConversationDefinition;
  originConversation?: ConversationDefinition;
  agentDisplayName?: (actorId: string) => string | undefined;
  agentRosterCode?: (actorId: string) => string | null | undefined;
  agentHarness?: (actorId: string) => string | null | undefined;
} = {}) {
  const ensuredActors: string[] = [];
  const conversationRequests: Array<{ requesterId: string; targetAgentId?: string; channel?: string }> = [];
  const messages: MessageRecord[] = [];
  const events: ControlEvent[] = [];
  const alerts: MobilePushAlert[] = [];
  const warnings: string[] = [];
  const service = new BrokerOperatorAttentionService({
    publishEphemeralEvent: event => events.push(event),
    ...(input.permissionAlertState ? { permissionAlertState: input.permissionAlertState } : {}),
    nodeId: "node-1",
    systemActorId: "scout.system",
    operatorActorId: "operator",
    createId: () => "msg-1",
    async ensureBrokerActorForDelivery(actorId) {
      ensuredActors.push(actorId);
    },
    async ensureBrokerDeliveryConversation(request) {
      conversationRequests.push(request);
      return input.conversation ?? testConversation();
    },
    conversationById: (conversationId) =>
      input.originConversation?.id === conversationId
        ? input.originConversation
        : undefined,
    messageVisibilityForConversation: (conversation) => conversation?.visibility ?? "workspace",
    async postConversationMessage(message) {
      messages.push(message);
      return { ok: true };
    },
    async broadcastApnsAlertToActiveMobileDevices(alert) {
      alerts.push(alert);
      return input.broadcastResult ?? broadcastResult();
    },
    ...(input.agentDisplayName ? { agentDisplayName: input.agentDisplayName } : {}),
    ...(input.agentRosterCode ? { agentRosterCode: input.agentRosterCode } : {}),
    ...(input.agentHarness ? { agentHarness: input.agentHarness } : {}),
    warn: (message) => warnings.push(message),
    now: () => 10_000,
  });

  return {
    events,
    alerts,
    conversationRequests,
    ensuredActors,
    messages,
    service,
    warnings,
  };
}

describe("BrokerOperatorAttentionService", () => {
  test("mesh signals invalidate the local Hub without posting trust details into conversations", () => {
    const { service, events, messages } = createHarness();
    service.notifyMeshEnrollment({ enrollmentId: "enr", state: "ready" });
    service.notifyMeshEnrollment({ enrollmentId: "enr", state: "resolved" });
    expect(events.map(event => event.payload)).toEqual([
      { signal: "mesh.enrollment.ready", requestId: "enr", at: 10_000 },
      { signal: "mesh.enrollment.resolved", requestId: "enr", at: 10_000 },
    ]);
    expect(messages).toEqual([]);
  });

  test("desktop review only defers its permission alert and leaves resolution sync intact", () => {
    const { service, alerts, warnings } = createHarness({ permissionAlertState: () => ({ version: "v" }) });
    const request = { requestId: "q1", agentId: "a", requesterNodeId: "n", text: "Open test fixture" };
    service.reportPermissionDesktop({ active: true });
    service.queuePermissionRequest(request);
    service.queuePermissionRequest(request);
    service.queuePermissionRequest({ ...request, requestId: "q2" });
    service.queuePermissionRequest({ ...request, requestId: "q3" });
    expect(alerts).toHaveLength(0);
    service.reportPermissionDesktop({ active: true, seen: { requestId: "q1", version: "v" } });
    service.queuePermissionResolvedNotice({ requestId: "q2" });
    service.reportPermissionDesktop({ active: false });
    expect(warnings.some(line => line.includes("q1: skipped: reviewed on desktop"))).toBe(true);
    expect(warnings.some(line => line.includes("q2: skipped: resolved"))).toBe(true);
    expect(warnings.join(" ")).not.toContain(request.text);
    expect(alerts.map(alert => [alert.payload?.kind, alert.payload?.requestId])).toEqual([
      ["permission_resolved", "q2"], ["permission_request", "q3"],
    ]);
  });

  test("failure reported as a result permits explicit requeue but a partial delivery never doubles up", async () => {
    const request = { requestId: "q1", agentId: "a", requesterNodeId: "n", text: "Open test fixture" };
    for (const deliveredCount of [0, 1]) {
      const { service, alerts } = createHarness({ broadcastResult: broadcastResult({
        attemptedCount: 2, deliveredCount,
        failures: [{ deviceId: "b", tokenSuffix: "x", status: 503, reason: "ServiceUnavailable" }],
      }) });
      service.queuePermissionRequest(request);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(alerts).toHaveLength(1);
      service.queuePermissionRequest(request);
      expect(alerts).toHaveLength(deliveredCount ? 1 : 2);
    }
  });

  test("records delivery diagnostics without an operator mention or push", async () => {
    const harness = createHarness();

    await harness.service.recordDeliveryIssue(issue());

    expect(harness.ensuredActors).toEqual(["operator"]);
    expect(harness.conversationRequests).toEqual([
      { requesterId: "scout.system", channel: "system" },
    ]);
    expect(harness.messages).toEqual([
      expect.objectContaining({
        id: "msg-1",
        conversationId: "channel.system",
        actorId: "scout.system",
        originNodeId: "node-1",
        class: "system",
        body: "Could not route @missing",
        visibility: "workspace",
        createdAt: 10_000,
        metadata: expect.objectContaining({
          source: "broker",
          deliveryIssueKind: "rejected",
          requestId: "deliver-1",
          requesterId: "remote-agent",
          requesterNodeId: "remote-node",
          targetLabel: "@missing",
          itemId: "delivery:deliver-1",
        }),
      }),
    ]);
    expect(harness.messages[0]?.audience).toBeUndefined();
    expect(harness.messages[0]?.metadata?.operatorAttention).toBeUndefined();
    expect(harness.alerts).toEqual([]);
  });

  test("a refused call is one durable line for the operator and a quiet push", async () => {
    const harness = createHarness();
    const text = "Worker was refused WebSearch (bun test). Scout's runtime could not be reached.";
    await harness.service.recordPermissionRefused({ text, agentId: "worker", sessionId: "headless-1", refusedBy: "scout", flightId: "flt-1" });
    expect(harness.messages).toEqual([
      expect.objectContaining({
        conversationId: "channel.system", class: "system", body: text, audience: { notify: ["operator"], reason: "mention" }, policy: "durable",
        metadata: expect.objectContaining({ operatorAttention: "permission_refused", agentId: "worker", sessionId: "headless-1", flightId: "flt-1" }),
      }),
    ]);
    expect(harness.alerts).toEqual([expect.objectContaining({ title: "Agent update", body: "Open Scout for details.", urgency: "silent", sound: null })]);
    // What was refused travels sealed, never in the alert text.
    expect(JSON.stringify({ ...harness.alerts[0], notification: undefined })).not.toContain("WebSearch");
  });

  test("a key on hold is one line in the system channel for the operator, with no push", async () => {
    const harness = createHarness();
    const text = "Peer has two keys; one works and is in use, the other (osc1:0000-0000) is on hold. Check it?";

    await harness.service.recordMeshKeyHeld({ text, nodeId: "node-2", heldKeyId: "0".repeat(64), inUseKeyId: "1".repeat(64) });

    expect(harness.messages).toEqual([
      expect.objectContaining({
        conversationId: "channel.system",
        actorId: "scout.system",
        class: "system",
        body: text,
        audience: { notify: ["operator"], reason: "mention" },
        policy: "durable",
        metadata: {
          source: "broker",
          operatorAttention: "mesh_key_held",
          nodeId: "node-2",
          heldKeyId: "0".repeat(64),
          inUseKeyId: "1".repeat(64),
          itemId: `mesh-key-held:${"0".repeat(64)}`,
        },
      }),
    ]);
    expect(harness.alerts).toEqual([]);
  });

  test("does not queue operator self-notifications", async () => {
    const harness = createHarness();

    harness.service.queueDeliveryIssue(issue({ requesterId: "operator" }));
    await Promise.resolve();

    expect(harness.messages).toEqual([]);
    expect(harness.alerts).toEqual([]);
    expect(harness.warnings).toEqual([]);
  });

  test("mirrors a delivery failure into its originating conversation", async () => {
    const originConversation = testConversation({
      id: "chat-origin",
      kind: "direct",
      visibility: "private",
      participantIds: ["operator", "scout.dispatcher"],
    });
    const harness = createHarness({ originConversation });

    await harness.service.recordDeliveryIssue(issue({
      originConversationId: originConversation.id,
      originMessageId: "msg-origin",
    }));

    expect(harness.messages[0]).toEqual(expect.objectContaining({
      conversationId: "chat-origin",
      class: "status",
      replyToMessageId: "msg-origin",
      visibility: "private",
      metadata: expect.objectContaining({
        routingState: "failed",
        deliveryIssueKind: "rejected",
      }),
    }));
    expect(harness.messages[0]?.audience?.notify).toEqual(["remote-agent"]);
    expect(harness.alerts).toEqual([]);
    expect(harness.messages[1]).toEqual(expect.objectContaining({
      conversationId: "channel.system",
      class: "system",
    }));
  });

  test("records an operator's own failure at the origin without a system-lane duplicate", async () => {
    const originConversation = testConversation({
      id: "chat-origin",
      kind: "direct",
      visibility: "private",
    });
    const harness = createHarness({ originConversation });

    await harness.service.recordDeliveryIssue(issue({
      requesterId: "operator",
      originConversationId: originConversation.id,
      originMessageId: "msg-origin",
    }));

    expect(harness.messages).toHaveLength(1);
    expect(harness.messages[0]?.audience).toBeUndefined();
    expect(harness.messages[0]).toEqual(expect.objectContaining({
      conversationId: "chat-origin",
      replyToMessageId: "msg-origin",
    }));
    expect(harness.alerts).toEqual([]);
  });

  test("blocking questions never put authored content in APNs", async () => {
    const harness = createHarness();
    await harness.service.sendOperatorSignalAlert({
      signal: { kind: "need", blocking: true, replyExpectation: "required", question: "Should I use /private/customer-data?" },
      messageId: "msg-need", conversationId: "dm", requesterId: "agent", requesterNodeId: "node",
    });
    expect(harness.alerts[0]?.urgency).toBe("interrupt");
    expect(harness.alerts[0]?.body).toContain("is asking a question");
    expect(JSON.stringify(harness.alerts)).not.toContain("customer-data");
  });

  test("carries what the agent said only as the notification, never in the alert text", async () => {
    const harness = createHarness();
    await harness.service.sendOperatorSignalAlert({
      signal: { kind: "need", blocking: true, replyExpectation: "required", question: "Should I use /private/customer-data?" },
      messageId: "msg-need", conversationId: "dm", requesterId: "agent", requesterNodeId: "node",
      body: "Should I use /private/customer-data?", requesterName: "cajun", projectRoot: "/Users/you/dev/fab", createdAt: 7,
    });
    const { notification, ...alert } = harness.alerts[0]!;
    expect(notification).toMatchObject({
      view: "ask", note: "Should I use /private/customer-data?", level: "time-sensitive",
      sender: { name: "cajun", agentId: "agent" }, project: "fab", itemId: "msg-need",
    });
    expect(JSON.stringify(alert)).not.toContain("customer-data");
  });

  test("a native question retains the harness and session without a registered agent", async () => {
    const harness = createHarness({});
    await harness.service.sendNativeQuestionAlert({
      itemId: "native-question-1", agentId: "native:antigravity:s1", requesterNodeId: "node-1",
      agentHarness: "antigravity", sessionId: "s1", view: { view: "turn.question.open", question: "Which folder?" },
    });
    expect(harness.alerts[0]).toMatchObject({
      payload: { kind: "native_question", sessionId: "s1" },
      notification: { sender: { harness: "antigravity" }, route: { open: "inbox", sessionId: "s1" } },
    });
  });

  test("a permission dialog pushes as an active permission request named for the agent, opened in the inbox", async () => {
    const harness = createHarness({
      agentDisplayName: (actorId) => actorId === "session-abc123" ? "web-schumann-15" : undefined,
    });
    await harness.service.sendPermissionRequestAlert({
      requestId: "permission-1",
      text: " Bash command\n   cat /private/customer-data.csv\n   Read the export\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel",
      agentId: "session-abc123",
      requesterNodeId: "node-1",
      projectRoot: "/work/openscout/web",
      conversationId: "dm",
      messageId: "msg-ask",
      sessionId: "session-abc123",
      flightId: "flt-1",
    });
    const { notification, ...alert } = harness.alerts[0]!;
    expect(notification).toMatchObject({
      view: "turn.approve.command",
      command: "cat /private/customer-data.csv",
      why: "Read the export",
      level: "active",
      sender: { name: "web-schumann-15", agentId: "session-abc123" },
      project: "web",
      route: { open: "inbox", requestId: "permission-1", conversationId: "dm", messageId: "msg-ask" },
    });
    expect(alert).toMatchObject({
      urgency: "interrupt",
      sound: "default",
      payload: { kind: "permission_request", itemId: "permission-1", requestId: "permission-1", conversationId: "dm", messageId: "msg-ask", flightId: "flt-1" },
    });
    expect(JSON.stringify(alert)).not.toContain("customer-data");
  });

  test("an operator signal without a given name uses the agent's display name, never its raw id", async () => {
    const harness = createHarness({ agentDisplayName: () => "pike" });
    await harness.service.sendOperatorSignalAlert({
      signal: { kind: "need", blocking: true, replyExpectation: "required", question: "Deploy?" },
      messageId: "msg-need", conversationId: "dm", requesterId: "session-abc", requesterNodeId: "node", body: "Deploy?",
    });
    expect(harness.alerts[0]?.notification?.sender).toEqual({ name: "pike", agentId: "session-abc" });
  });

  test("the lock screen names the agent by harness and roster number, and the project by its repository", async () => {
    const harness = createHarness({
      agentDisplayName: () => "session-mwfxl324-wqoium.feat-canvas.studio",
      agentRosterCode: () => "012",
      agentHarness: () => "codex",
    });
    await harness.service.sendOperatorSignalAlert({
      signal: { kind: "need", blocking: true, replyExpectation: "required", question: "Deploy?" },
      messageId: "msg-need", conversationId: "dm", requesterId: "session-mwfxl324-wqoium", requesterNodeId: "node", body: "Deploy?",
      projectRoot: "/nowhere/dev/webshop/.scout-worktrees/project-hawking-12",
    });
    const notification = harness.alerts[0]!.notification!;
    expect(notification.sender).toMatchObject({ code: "012", harness: "codex" });
    expect(collapseAgentNotification(notification)).toMatchObject({
      title: expect.stringMatching(/^Scout on .+/u),
      subtitle: "",
      body: "Codex 012 · webshop\nReply needed\nDeploy?",
    });
  });

  test("pushes a generic non-blocking alert for an agent-authored operator signal", async () => {
    const harness = createHarness();

    await harness.service.sendOperatorSignalAlert({
      signal: {
        kind: "consult",
        blocking: false,
        replyExpectation: "optional",
        defaultAction: "Keep the restrained HUD animation.",
      },
      messageId: "msg-consult",
      conversationId: "dm.agent.operator",
      requesterId: "agent-1",
      requesterNodeId: "node-1",
    });

    expect(harness.messages).toEqual([]);
    expect(harness.alerts).toEqual([{
      title: "An agent would value your input",
      body: "Open Scout for details.",
      sound: null,
      urgency: "silent",
      threadId: "scout.agent-signal",
      payload: {
        destination: "inbox",
        itemId: "msg-consult",
        kind: "operator_signal",
        signalKind: "consult",
        messageId: "msg-consult",
        conversationId: "dm.agent.operator",
        requesterId: "agent-1",
        requesterNodeId: "node-1",
      },
    }]);
  });

  test("warns once for missing credentials and reports rate limits and failures", async () => {
    const harness = createHarness({
      broadcastResult: broadcastResult({
        configMissing: true,
        rateLimited: true,
        retryAfterSeconds: 12,
        rateLimitWindow: "minute",
        failures: [{
          deviceId: "device-1",
          tokenSuffix: "abcd",
          status: 500,
          reason: null,
        }],
      }),
    });

    for (const messageId of ["msg-1", "msg-2"]) {
      await harness.service.sendOperatorSignalAlert({
        signal: { kind: "need", blocking: true, replyExpectation: "required", question: "Proceed?" },
        messageId, conversationId: "dm", requesterId: "agent", requesterNodeId: "node",
      });
    }

    expect(harness.warnings).toEqual([
      "[openscout-runtime] mobile push credentials are missing; operator attention was recorded without APNS.",
      "[openscout-runtime] push relay rate-limited (minute); retry in 12s.",
      "[openscout-runtime] failed to send operator push to device-1 (abcd): 500",
      "[openscout-runtime] push relay rate-limited (minute); retry in 12s.",
      "[openscout-runtime] failed to send operator push to device-1 (abcd): 500",
    ]);
  });
});

test("permission push carries the exact request only through the existing paired notification", async () => {
  const harness = createHarness();
  const prompt = "Accessing workspace: /private/project\nYes, I trust this folder";
  await harness.service.sendOperatorSignalAlert({ signal: { kind: "need", blocking: true, replyExpectation: "required", requestKind: "permission", question: prompt },
    messageId: "permission-1", conversationId: "chn-permission", requesterId: "agent", requesterNodeId: "node", body: prompt });
  const { notification, ...alert } = harness.alerts[0]!;
  expect(notification?.note).toBe(prompt); expect(alert.urgency).toBe("interrupt");
  expect(JSON.stringify(alert)).not.toContain("/private/project");
  expect(alert.payload).toMatchObject({ itemId: "permission-1", conversationId: "chn-permission" });
});

test("APNs enforces the durable FYI policy and interrupting override", async () => {
  const h = createHarness();
  const input = { signal: { kind: "notify" as const, blocking: false as const, replyExpectation: "none" as const,
    notificationPolicy: { requested: false, priority: "interrupting" as const } }, messageId: "msg-policy", conversationId: "dm", requesterId: "worker", requesterNodeId: "node-1" };
  await h.service.sendOperatorSignalAlert(input); expect(h.alerts).toHaveLength(0);
  await h.service.sendOperatorSignalAlert({ ...input, signal: { ...input.signal, notificationPolicy: { requested: true, priority: "interrupting" } } });
  expect(h.alerts).toHaveLength(1); expect(h.alerts[0]).toMatchObject({ urgency: "interrupt", sound: "default" });

});

describe("permission push trace", () => {
  test("each permission push leaves one line naming its request and outcome", async () => {
    const harness = createHarness({ broadcastResult: result({ attemptedCount: 1, failedCount: 1, failures: [{ deviceId: "phone", tokenSuffix: "relay", status: 429, reason: "TooManyProviderTokenUpdates" }] }) });
    await harness.service.sendPermissionRequestAlert({
      requestId: "permission-9", text: "Bash command\n  git push", agentId: "session-a", requesterNodeId: "node-1", projectRoot: "/work/app",
    });
    expect(harness.warnings.find((line) => line.includes("permission push permission-9"))).toMatch(/failed: TooManyProviderTokenUpdates in \d+ms$/);
  });

  test("a push outcome reads as delivered, skipped with its reason, or failed with Apple's reason", () => {
    expect(permissionPushOutcome(result({ attemptedCount: 1, deliveredCount: 1 }))).toBe("delivered to 1 of 1");
    expect(permissionPushOutcome(result({}))).toBe("skipped: no phone registered for pushes");
    expect(permissionPushOutcome(result({ configMissing: true }))).toBe("skipped: no push credentials");
    expect(permissionPushOutcome(result({ rateLimited: true, rateLimitWindow: "minute", retryAfterSeconds: 30 }))).toBe("failed: relay rate-limited (minute), retry in 30s");
    expect(permissionPushOutcome(result({ attemptedCount: 2, deliveredCount: 1, failures: [{ deviceId: "b", tokenSuffix: "x", status: 410, reason: "Unregistered" }] })))
      .toBe("delivered to 1 of 2, failed: Unregistered");
  });
  test("sendPermissionResolvedNotice sends a coalesced silent background push", async () => {
    const harness = createHarness();
    await harness.service.sendPermissionResolvedNotice({
      requestId: "permission-42",
      sessionId: "sess-1",
      projectRoot: "/work/app",
      via: "ios",
    });
    expect(harness.alerts).toHaveLength(1);
    expect(harness.alerts[0]).toMatchObject({
      urgency: "silent",
      delivery: "background",
      collapseId: "scout-perm-permission-42",
      sound: null,
      payload: {
        destination: "inbox",
        itemId: "permission-42",
        requestId: "permission-42",
        kind: "permission_resolved",
        sessionId: "sess-1",
      },
    });
  });
});

function result(partial: Partial<MobilePushBroadcastResult>): MobilePushBroadcastResult {
  return { attemptedCount: 0, deliveredCount: 0, skippedCount: 0, failedCount: 0, configMissing: false, failures: [], ...partial };
}
