import {
  nativeActorName,
  type AgentNotificationView,
  type ConversationDefinition,
  type ControlEvent,
  type MessageRecord,
  type ScoutOperatorSignal,
} from "@openscout/protocol";

import {
  agentNotificationForNativeQuestion,
  agentNotificationForOperatorSignal,
  agentNotificationForPermissionRequest,
  agentNotificationForReadyTask,
  notificationProjectName,
  pushDeliveryForLevel,
} from "./agent-notification-builders.js";
import { PermissionAlerts, type PermissionAlertState, type PermissionDesktopReport } from "./permission-alerts.js";
import type {
  MobilePushAlert,
  MobilePushBroadcastResult,
} from "./mobile-push.js";
import type { EnrollmentAttentionChange, EnrollmentSessionSummary } from "./mesh-trust-enrollment.js";

// Local Hub only. Trust enrollment has no access-network ID or requester-selected tier.
// Keep SAS words on the dedicated verification surface, never in a notification.
export function meshEnrollmentAttention(meshId: string, sessions: EnrollmentSessionSummary[]) {
  return sessions.filter(session => session.state === "ready").map(session => ({
    kind: "mesh.enrollment",
    meshId,
    enrollmentId: session.id,
    remoteCard: session.remoteCard,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    tierChoices: ["observe", "control"],
    action: {
      kind: "verify-sas",
      sessionsPath: "/v1/trust/enroll/sessions",
      label: "Compare all six SAS words on both hosts before choosing a trust tier.",
    },
  }));
}

export type OperatorDeliveryIssueKind = "unassigned_scout" | "rejected" | "unavailable";

export type OperatorDeliveryIssueInput = {
  kind: OperatorDeliveryIssueKind;
  requestId: string;
  requesterId: string;
  requesterNodeId: string;
  targetLabel: string;
  detail: string;
  originConversationId?: string;
  originMessageId?: string;
};

export type OperatorSignalInput = {
  signal: ScoutOperatorSignal;
  messageId: string;
  conversationId: string;
  requesterId: string;
  requesterNodeId: string;
  /** What the agent said. Only ever travels sealed to paired phones. */
  body?: string;
  requesterName?: string;
  projectRoot?: string;
  createdAt?: number;
};

/** A native harness session paused on an interactive question for the operator (not a permission request). */
export type NativeQuestionInput = {
  agentHarness?: string;
  /** Stable notification item id (e.g. keyed by session + tool call id). */
  itemId: string;
  view: AgentNotificationView;
  agentId: string;
  requesterNodeId: string;
  projectRoot?: string;
  sessionId?: string;
  createdAt?: number;
};

/** A harness permission dialog the operator must answer before a flight goes on. */
export type PermissionRequestInput = {
  /** The live adapter knows its harness even when the roster endpoint is stale. */
  agentHarness?: string;
  /** The open question record that holds the request. */
  requestId: string;
  /** The dialog as the harness shows it. Only ever travels sealed. */
  text: string;
  /** What the dialog asks, when it is known as data (a native hook); `text` is not parsed then. */
  view?: AgentNotificationView;
  /** True when the live prompt supports project-scoped "Always allow". */
  canAlwaysAllow?: boolean;
  /** The agent whose session shows the dialog. */
  agentId: string;
  requesterNodeId: string;
  projectRoot?: string;
  conversationId?: string;
  /** The message that started the flight. */
  messageId?: string;
  sessionId?: string;
  flightId?: string;
  invocationId?: string;
  createdAt?: number;
};

/** Operator-requested work that entered Ready: finished, waiting on Continue or Hold. */
/** A task entered Ready (see broker-task-ready). */
export type ReadyTaskInput = {
  flightId: string;
  invocationId: string;
  workId?: string;
  /** The agent's one-line summary. Only ever travels sealed. */
  summary: string;
  /** The agent that finished it. */
  agentId: string;
  conversationId?: string;
  projectRoot?: string;
  createdAt?: number;
};

export type AutoAllowedNoticeInput = {
  agentId?: string;
  projectRoot?: string;
  label: string;
  rule: string;
  sessionId?: string;
  createdAt?: number;
};

export type PermissionResolvedNoticeInput = {
  requestId: string;
  sessionId?: string;
  projectRoot?: string;
  via?: string;
};

/** A trusted mesh key went on hold: its machine now proves another trusted key. */
export type MeshKeyHeldInput = {
  /** One line for the operator (`meshKeyHeldNotice`). */
  text: string;
  nodeId?: string;
  heldKeyId: string;
  inUseKeyId: string;
};

export type BrokerOperatorAttentionServiceOptions = {
  publishEphemeralEvent?: (event: ControlEvent) => void;
  permissionAlertState?: (id: string) => PermissionAlertState;
  nodeId: string;
  systemActorId: string;
  operatorActorId: string;
  createId: (prefix: string) => string;
  ensureBrokerActorForDelivery: (actorId: string) => Promise<void>;
  ensureBrokerDeliveryConversation: (input: {
    requesterId: string;
    targetAgentId?: string;
    channel?: string;
  }) => Promise<ConversationDefinition>;
  conversationById?: (conversationId: string) => ConversationDefinition | undefined;
  messageVisibilityForConversation: (conversation?: ConversationDefinition) => MessageRecord["visibility"];
  postConversationMessage: (message: MessageRecord) => Promise<unknown>;
  broadcastApnsAlertToActiveMobileDevices: (
    alert: MobilePushAlert,
  ) => Promise<MobilePushBroadcastResult>;
  /** The name the operator knows an agent by. A push never names an agent by its raw id. */
  agentDisplayName?: (actorId: string) => string | undefined;
  /** The agent's roster number text ("012"), when it holds one. */
  agentRosterCode?: (actorId: string) => string | null | undefined;
  /** The agent's harness ("codex"), so a generated handle reads as it. */
  agentHarness?: (actorId: string) => string | null | undefined;
  warn?: (message: string) => void;
  /** Ordinary trace lines, such as the outcome of each permission push. */
  log?: (message: string) => void;
  now?: () => number;
};

export class BrokerOperatorAttentionService {
  private loggedMissingOperatorApnsCredentials = false;

  private readonly permissionAlerts: PermissionAlerts;

  constructor(private readonly options: BrokerOperatorAttentionServiceOptions) {
    this.permissionAlerts = new PermissionAlerts(
      options.permissionAlertState ?? (() => "urgent"),
      () => this.now(),
      undefined,
      (id, reason) => this.logPermissionPush(id, `skipped: ${reason}`),
    );
  }

  reportPermissionDesktop(report: PermissionDesktopReport): void {
    this.permissionAlerts.report(report);
  }

  // Live invalidation only: subscribers reconcile against the local Hub on reconnect.
  notifyMeshEnrollment(change: EnrollmentAttentionChange): void {
    const at = this.options.now?.() ?? Date.now();
    try {
      this.options.publishEphemeralEvent?.({
        id: this.options.createId("msig"),
        kind: "mobile.signal",
        ts: at,
        actorId: this.options.operatorActorId,
        nodeId: this.options.nodeId,
        payload: { signal: `mesh.enrollment.${change.state}`, requestId: change.enrollmentId, at },
      });
    } catch (error) {
      this.options.warn?.(`[openscout-runtime] enrollment notification failed: ${error}`);
    }
  }

  queueDeliveryIssue(input: OperatorDeliveryIssueInput): void {
    void this.recordDeliveryIssue(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to record delivery issue: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  /** Tell the operator once, quietly: one line in the system channel, no push. */
  queueMeshKeyHeld(input: MeshKeyHeldInput): void {
    void this.recordMeshKeyHeld(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to tell the operator about a held mesh key: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  async recordMeshKeyHeld(input: MeshKeyHeldInput): Promise<void> {
    await this.options.ensureBrokerActorForDelivery(this.options.operatorActorId);
    const conversation = await this.options.ensureBrokerDeliveryConversation({
      requesterId: this.options.systemActorId,
      channel: "system",
    });
    await this.options.postConversationMessage({
      id: this.options.createId("msg"),
      conversationId: conversation.id,
      actorId: this.options.systemActorId,
      originNodeId: this.options.nodeId,
      class: "system",
      body: input.text,
      audience: {
        notify: [this.options.operatorActorId],
        reason: "mention",
      },
      visibility: this.options.messageVisibilityForConversation(conversation),
      policy: "durable",
      createdAt: this.now(),
      metadata: {
        source: "broker",
        operatorAttention: "mesh_key_held",
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        heldKeyId: input.heldKeyId,
        inUseKeyId: input.inUseKeyId,
        itemId: `mesh-key-held:${input.heldKeyId}`,
      },
    });
  }

  queueOperatorSignal(input: OperatorSignalInput): void {
    if (input.requesterId === this.options.operatorActorId) {
      return;
    }

    void this.sendOperatorSignalAlert(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to notify operator about agent signal: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  queuePermissionRequest(input: PermissionRequestInput): void {
    this.permissionAlerts.queue(input.requestId, async () => {
      try {
        return await this.sendPermissionRequestAlert(input);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.logPermissionPush(input.requestId, `failed: ${detail}`);
        this.options.warn?.(`[openscout-runtime] failed to notify operator about permission request: ${detail}`);
        throw error;
      }
    });
  }

  queueNativeQuestion(input: NativeQuestionInput): void {
    void this.sendNativeQuestionAlert(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to notify operator about native question: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  queueAutoAllowedNotice(input: AutoAllowedNoticeInput): void {
    void this.sendAutoAllowedNotice(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to send first-seen auto-allow notice: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  queuePermissionResolvedNotice(input: PermissionResolvedNoticeInput): void {
    this.permissionAlerts.finish(input.requestId, "resolved");
    void this.sendPermissionResolvedNotice(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to send silent permission-resolved sync: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  async sendPermissionResolvedNotice(input: PermissionResolvedNoticeInput): Promise<void> {
    const result = await this.options.broadcastApnsAlertToActiveMobileDevices({
      title: "",
      body: "",
      sound: null,
      urgency: "silent",
      delivery: "background",
      collapseId: `scout-perm-${input.requestId}`.slice(0, 64),
      payload: {
        destination: "inbox",
        itemId: input.requestId,
        requestId: input.requestId,
        kind: "permission_resolved",
        requesterNodeId: this.options.nodeId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
    });
    this.warnForBroadcastResult(result);
  }

  async sendAutoAllowedNotice(input: AutoAllowedNoticeInput): Promise<void> {
    const project = notificationProjectName(input.projectRoot);
    const itemId = this.options.createId("auto");
    const who = input.agentId ? this.agentName(input.agentId) : "Permission watcher";
    const where = project ? ` in ${project}` : "";
    const ruleNote = input.rule ? ` (${input.rule})` : "";
    const notification = {
      v: 1 as const,
      view: "text" as const,
      itemId,
      sender: {
        name: who,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.agentId ? this.agentShorthand(input.agentId) : {}),
      },
      ...(project ? { project } : {}),
      level: "passive" as const,
      createdAt: input.createdAt ?? this.now(),
      title: `Auto-allowed · ${input.label}`,
      body: `First time allowed by policy${where}${ruleNote}. Future repeats go quietly to your ledger.`,
      route: {
        open: "inbox" as const,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
    };
    const result = await this.options.broadcastApnsAlertToActiveMobileDevices({
      title: "Auto-allowed by policy",
      body: "Open Scout for details.",
      ...pushDeliveryForLevel("passive"),
      threadId: "scout.permission-watcher",
      payload: {
        destination: "inbox",
        itemId,
        kind: "permission_auto_allowed",
        ...(input.agentId ? { requesterId: input.agentId } : {}),
        requesterNodeId: this.options.nodeId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
      notification,
    });
    this.warnForBroadcastResult(result);
  }

  queueReadyTask(input: ReadyTaskInput): void {
    if (input.agentId === this.options.operatorActorId) return;
    void this.sendReadyTaskAlert(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to notify operator about a ready task: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  async sendReadyTaskAlert(input: ReadyTaskInput): Promise<void> {
    const notification = agentNotificationForReadyTask({
      flightId: input.flightId,
      invocationId: input.invocationId,
      workId: input.workId,
      summary: input.summary,
      conversationId: input.conversationId,
      agentName: this.agentName(input.agentId),
      agentId: input.agentId,
      ...this.agentShorthand(input.agentId),
      project: notificationProjectName(input.projectRoot),
      createdAt: input.createdAt ?? this.now(),
    });
    const result = await this.options.broadcastApnsAlertToActiveMobileDevices({
      // Generic on purpose: the summary rides sealed to each paired phone.
      title: "An agent is ready",
      body: "Open Scout for details.",
      ...pushDeliveryForLevel(notification.level),
      threadId: "scout.agent-signal",
      payload: {
        destination: "inbox",
        itemId: input.flightId,
        kind: "task_ready",
        flightId: input.flightId,
        invocationId: input.invocationId,
        ...(input.workId ? { workId: input.workId } : {}),
        requesterId: input.agentId,
        requesterNodeId: this.options.nodeId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      },
      notification,
    });

    this.warnForBroadcastResult(result);
  }

  async sendPermissionRequestAlert(input: PermissionRequestInput): Promise<boolean> {
    const startedAt = this.now();
    const notification = agentNotificationForPermissionRequest({
      requestId: input.requestId,
      text: input.text,
      ...(input.view ? { view: input.view } : {}),
      ...(input.canAlwaysAllow ? { canAlwaysAllow: true } : {}),
      agentName: this.agentName(input.agentId),
      agentId: input.agentId,
      ...this.agentShorthand(input.agentId),
      ...(input.agentHarness ? { agentHarness: input.agentHarness } : {}),
      project: notificationProjectName(input.projectRoot),
      createdAt: input.createdAt ?? this.now(),
      conversationId: input.conversationId,
      messageId: input.messageId,
      sessionId: input.sessionId,
    });
    const result = await this.options.broadcastApnsAlertToActiveMobileDevices({
      // Generic on purpose: the dialog rides sealed to each paired phone.
      title: "An agent needs your permission",
      body: "Open Scout for details.",
      ...pushDeliveryForLevel(notification.level),
      threadId: "scout.agent-signal",
      payload: {
        destination: "inbox",
        itemId: input.requestId,
        kind: "permission_request",
        requestId: input.requestId,
        requesterId: input.agentId,
        requesterNodeId: input.requesterNodeId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.flightId ? { flightId: input.flightId } : {}),
        ...(input.invocationId ? { invocationId: input.invocationId } : {}),
      },
      notification,
    });

    this.logPermissionPush(input.requestId, `${permissionPushOutcome(result)} in ${this.now() - startedAt}ms`);
    this.warnForBroadcastResult(result);
    // A partial success must not alert the same phone again. An intentional
    // skip (no devices or a preference) is final too.
    return result.deliveredCount > 0 || (!result.rateLimited && result.failures.length === 0);
  }

  async sendNativeQuestionAlert(input: NativeQuestionInput): Promise<void> {
    const notification = agentNotificationForNativeQuestion({
      itemId: input.itemId,
      view: input.view,
      agentName: this.agentName(input.agentId),
      agentId: input.agentId,
      ...this.agentShorthand(input.agentId),
      ...(input.agentHarness ? { agentHarness: input.agentHarness } : {}),
      project: notificationProjectName(input.projectRoot),
      createdAt: input.createdAt ?? this.now(),
      sessionId: input.sessionId,
    });
    const result = await this.options.broadcastApnsAlertToActiveMobileDevices({
      // Generic on purpose: the question rides sealed to each paired phone.
      title: "An agent asked you a question",
      body: "Open Scout for details.",
      ...pushDeliveryForLevel(notification.level),
      threadId: "scout.agent-signal",
      collapseId: `scout-question-${input.itemId}`.slice(0, 64),
      payload: {
        destination: "inbox",
        itemId: input.itemId,
        kind: "native_question",
        requesterId: input.agentId,
        requesterNodeId: input.requesterNodeId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
      notification,
    });
    this.warnForBroadcastResult(result);
  }

  /** One line per permission push, so a missing push can be traced to its request. */
  private logPermissionPush(requestId: string, outcome: string): void {
    (this.options.log ?? this.options.warn)?.(`[openscout-runtime] permission push ${requestId}: ${outcome}`);
  }

  async sendOperatorSignalAlert(input: OperatorSignalInput): Promise<void> {
    const signal = input.signal;
    if (signal.notificationPolicy?.requested === false) return;
    const interrupting = signal.notificationPolicy ? signal.notificationPolicy.priority === "interrupting" : signal.kind === "need";
    // The alert text stays generic; what the agent said rides sealed to each
    // paired phone, which is the only place it can be read.
    const isNeed = signal.kind === "need";
    const notification = input.body !== undefined
      ? agentNotificationForOperatorSignal({
        messageId: input.messageId,
        conversationId: input.conversationId,
        signal,
        agentName: input.requesterName?.trim() || this.agentName(input.requesterId),
        agentId: input.requesterId,
        ...this.agentShorthand(input.requesterId),
        body: input.body,
        project: notificationProjectName(input.projectRoot),
        createdAt: input.createdAt ?? this.options.now?.() ?? Date.now(),
      })
      : undefined;
    const result = await this.options.broadcastApnsAlertToActiveMobileDevices({
      title: isNeed
        ? "An agent is asking"
        : signal.kind === "consult"
          ? "An agent would value your input"
          : "Agent update",
      body: isNeed ? "An agent is asking a question. Open Scout for details." : "Open Scout for details.",
      sound: interrupting ? "default" : null,
      urgency: interrupting ? "interrupt" : "silent",
      threadId: "scout.agent-signal",
      payload: {
        destination: "inbox",
        itemId: input.messageId,
        kind: "operator_signal",
        signalKind: input.signal.kind,
        messageId: input.messageId,
        conversationId: input.conversationId,
        requesterId: input.requesterId,
        requesterNodeId: input.requesterNodeId,
      },
      ...(notification ? { notification } : {}),
    });

    this.warnForBroadcastResult(result);
  }

  async recordDeliveryIssue(input: OperatorDeliveryIssueInput): Promise<void> {
    await this.recordOriginDeliveryIssue(input);

    if (input.requesterId === this.options.operatorActorId) {
      return;
    }

    await this.options.ensureBrokerActorForDelivery(this.options.operatorActorId);
    const conversation = await this.options.ensureBrokerDeliveryConversation({
      requesterId: this.options.systemActorId,
      channel: "system",
    });
    const itemId = `delivery:${input.requestId}`;
    const messageId = this.options.createId("msg");
    const targetLabel = input.targetLabel.trim() || "Scout";
    const detail = input.detail.trim();

    await this.options.postConversationMessage({
      id: messageId,
      conversationId: conversation.id,
      actorId: this.options.systemActorId,
      originNodeId: this.options.nodeId,
      class: "system",
      body: detail,
      visibility: this.options.messageVisibilityForConversation(conversation),
      policy: "durable",
      createdAt: this.now(),
      metadata: {
        source: "broker",
        deliveryIssueKind: input.kind,
        requestId: input.requestId,
        requesterId: input.requesterId,
        requesterNodeId: input.requesterNodeId,
        targetLabel,
        itemId,
      },
    });
  }

  private async recordOriginDeliveryIssue(input: OperatorDeliveryIssueInput): Promise<void> {
    const conversationId = input.originConversationId?.trim();
    const replyToMessageId = input.originMessageId?.trim();
    if (!conversationId || !replyToMessageId) return;

    const conversation = this.options.conversationById?.(conversationId);
    if (!conversation) return;

    await this.options.postConversationMessage({
      id: this.options.createId("msg"),
      conversationId,
      actorId: this.options.systemActorId,
      originNodeId: this.options.nodeId,
      class: "status",
      body: input.detail.trim(),
      replyToMessageId,
      ...(input.requesterId === this.options.operatorActorId ? {} : {
        audience: { notify: [input.requesterId], reason: "mention" as const },
      }),
      visibility: this.options.messageVisibilityForConversation(conversation),
      policy: "durable",
      createdAt: this.now(),
      metadata: {
        source: "broker",
        routingState: "failed",
        deliveryIssueKind: input.kind,
        requestId: input.requestId,
        requesterId: input.requesterId,
        requesterNodeId: input.requesterNodeId,
        targetLabel: input.targetLabel.trim() || "Scout",
      },
    });
  }

  private warnForBroadcastResult(result: MobilePushBroadcastResult): void {
    if (result.configMissing && !this.loggedMissingOperatorApnsCredentials) {
      this.loggedMissingOperatorApnsCredentials = true;
      this.options.warn?.("[openscout-runtime] mobile push credentials are missing; operator attention was recorded without APNS.");
    }
    if (result.rateLimited) {
      this.options.warn?.(
        `[openscout-runtime] push relay rate-limited (${result.rateLimitWindow ?? "unknown"}); retry in ${result.retryAfterSeconds ?? "?"}s.`,
      );
    }
    for (const failure of result.failures) {
      this.options.warn?.(
        `[openscout-runtime] failed to send operator push to ${failure.deviceId} (${failure.tokenSuffix}): ${failure.reason ?? failure.status ?? "unknown"}`,
      );
    }
  }

  /** The roster number and harness that make the lock-screen name short. */
  private agentShorthand(actorId: string): { agentCode?: string; agentHarness?: string } {
    const code = this.options.agentRosterCode?.(actorId)?.trim();
    const harness = this.options.agentHarness?.(actorId)?.trim();
    return { ...(code ? { agentCode: code } : {}), ...(harness ? { agentHarness: harness } : {}) };
  }

  private agentName(actorId: string): string {
    // Never a raw id on the lock screen: a native session reads as its harness.
    return this.options.agentDisplayName?.(actorId)?.trim() || nativeActorName(actorId) || actorId;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** What happened to one push, in words: delivered, skipped with its reason, or failed with Apple's reason. */
export function permissionPushOutcome(result: MobilePushBroadcastResult): string {
  const reasons = [...new Set(result.failures.map((failure) => failure.reason ?? (failure.status ? `HTTP ${failure.status}` : "unknown")))];
  if (result.rateLimited) return `failed: relay rate-limited (${result.rateLimitWindow ?? "unknown"}), retry in ${result.retryAfterSeconds ?? "?"}s`;
  if (result.attemptedCount === 0 && result.failures.length === 0) {
    return result.configMissing ? "skipped: no push credentials" : "skipped: no phone registered for pushes";
  }
  if (result.deliveredCount > 0 && result.failures.length === 0) return `delivered to ${result.deliveredCount} of ${result.attemptedCount}`;
  if (result.deliveredCount > 0) return `delivered to ${result.deliveredCount} of ${result.attemptedCount}, failed: ${reasons.join(", ")}`;
  if (result.failures.length === 0) return result.configMissing ? "skipped: no push credentials" : `skipped on ${result.skippedCount} of ${result.attemptedCount}`;
  return `failed: ${reasons.join(", ")}`;
}
