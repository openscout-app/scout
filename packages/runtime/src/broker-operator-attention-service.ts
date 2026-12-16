import {
  nativeActorName,
  type AgentNotificationView,
  type ConversationDefinition,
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
import type {
  MobilePushAlert,
  MobilePushBroadcastResult,
} from "./mobile-push.js";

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
  /**
   * The phone rings at once, even when the desktop is active: an escalation
   * signal held the call, or its risk is one the operator must not miss.
   */
  urgent?: boolean;
};

/** What attention knows about the operator at the desktop (see operator-desktop-presence). */
export type OperatorPresenceState = "active" | "away" | "unknown";

/** A permission request as it stands now, read again before its phone alert goes out. */
export type PermissionAttentionState = {
  /** False once the request is answered, denied, closed or withdrawn. */
  open: boolean;
  /** The operator saw it on the desktop (held it, or the desktop reported it shown). */
  seen?: boolean;
  /** When the request stops being answerable, if it has a known end. */
  expiresAt?: number;
};

/**
 * How long a routine permission request stays on an active desktop before the
 * phone is interrupted. Long enough to answer a card in front of you; short
 * next to an agent left blocked.
 */
export const DEFAULT_DESKTOP_FIRST_MS = 20_000;
const ALERTED_PERMISSIONS_MAX = 1024;

type DeferredPermissionAlert = {
  input: PermissionRequestInput;
  /** Requests with the same key ask for the same decision and escalate as one alert. */
  decisionKey: string;
  cancel: () => void;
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

export type BrokerOperatorAttentionServiceOptions = {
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
  /**
   * The operator at the desktop. When it reads `active`, a routine permission
   * request shows there first and the phone rings only if it is still open,
   * unseen and unexpired after `desktopFirstMs`. Absent, `away` or `unknown`
   * keeps the immediate phone alert.
   */
  operatorPresence?: () => OperatorPresenceState;
  /** The request's current state; required for the desktop-first hold. Undefined reads as unknown and still alerts. */
  permissionAttention?: (requestId: string) => PermissionAttentionState | undefined;
  /** False when the operator turned desktop banners off: the desktop is then no place to show a request first. */
  desktopBanners?: () => boolean;
  desktopFirstMs?: number;
  /** Runs `run` after `delayMs`; returns its cancel. Defaults to an unref'd timer. */
  schedule?: (run: () => void, delayMs: number) => () => void;
};

export class BrokerOperatorAttentionService {
  private loggedMissingOperatorApnsCredentials = false;
  /** Request ids whose phone alert went out or is going out: the same id never rings twice. */
  private readonly alertedPermissions = new Set<string>();
  /** Requests shown on the active desktop first, waiting to escalate to the phone. */
  private readonly deferredPermissions = new Map<string, DeferredPermissionAlert>();

  constructor(private readonly options: BrokerOperatorAttentionServiceOptions) {}

  queueDeliveryIssue(input: OperatorDeliveryIssueInput): void {
    void this.recordDeliveryIssue(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to notify operator about delivery issue: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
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

  /**
   * Rings the phone for a permission request, once per request id. A routine
   * request on an active desktop waits `desktopFirstMs` there first; it then
   * rings only if still open, unseen and unexpired. Urgent requests, an away
   * or unknown desktop, and a missing state reader keep the immediate alert.
   */
  queuePermissionRequest(input: PermissionRequestInput): void {
    const requestId = input.requestId;
    if (this.alertedPermissions.has(requestId) || this.deferredPermissions.has(requestId)) {
      this.logPermissionPush(requestId, "skipped: already alerted for this request");
      return;
    }
    const state = this.permissionState(requestId);
    if (state && !state.open) {
      this.logPermissionPush(requestId, "skipped: resolved before the alert");
      return;
    }
    const holdMs = this.desktopFirstHoldMs(input, state);
    if (holdMs <= 0) {
      this.dispatchPermissionAlert(input, []);
      return;
    }
    const schedule = this.options.schedule ?? defaultSchedule;
    this.deferredPermissions.set(requestId, {
      input,
      decisionKey: permissionDecisionKey(input),
      cancel: schedule(() => this.escalatePermissionRequest(requestId), holdMs),
    });
    this.logPermissionPush(requestId, `held on the active desktop for ${holdMs}ms`);
  }

  private desktopFirstHoldMs(input: PermissionRequestInput, state: PermissionAttentionState | undefined): number {
    if (isUrgentPermission(input)) return 0;
    const holdMs = this.options.desktopFirstMs ?? DEFAULT_DESKTOP_FIRST_MS;
    if (!(holdMs > 0) || !this.options.operatorPresence || !this.options.permissionAttention || !state) return 0;
    if (this.readSafely(() => this.options.operatorPresence?.(), "unknown") !== "active") return 0;
    if (!this.readSafely(() => this.options.desktopBanners?.() ?? true, true)) return 0;
    // Too close to its end for a second chance: the phone gets it now.
    if (state.expiresAt !== undefined && state.expiresAt - this.now() <= holdMs) return 0;
    return holdMs;
  }

  /**
   * The desktop had its chance. Every held request asking for the same
   * decision goes in one alert; each is checked again first, and one that
   * was answered, seen or expired meanwhile stays quiet.
   */
  private escalatePermissionRequest(requestId: string): void {
    const due = this.deferredPermissions.get(requestId);
    if (!due) return;
    const group = [...this.deferredPermissions.values()].filter((entry) => entry.decisionKey === due.decisionKey);
    const survivors: PermissionRequestInput[] = [];
    for (const entry of group) {
      entry.cancel();
      this.deferredPermissions.delete(entry.input.requestId);
      const quiet = this.escalationSuppressedBy(this.permissionState(entry.input.requestId));
      if (quiet) this.logPermissionPush(entry.input.requestId, `suppressed: ${quiet}`);
      else survivors.push(entry.input);
    }
    const [lead, ...rest] = survivors;
    if (!lead) return;
    this.dispatchPermissionAlert(lead, rest.map((entry) => entry.requestId));
  }

  private escalationSuppressedBy(state: PermissionAttentionState | undefined): string | null {
    if (!state) return null;
    if (!state.open) return "resolved before escalation";
    if (state.seen) return "seen on the desktop";
    if (state.expiresAt !== undefined && state.expiresAt <= this.now()) return "expired before escalation";
    return null;
  }

  private dispatchPermissionAlert(input: PermissionRequestInput, groupedRequestIds: string[]): void {
    const ids = [input.requestId, ...groupedRequestIds];
    for (const id of ids) this.rememberAlerted(id);
    void this.sendPermissionRequestAlert(input, groupedRequestIds).catch((error) => {
      // A failed send may be retried by a later notify for the same request.
      for (const id of ids) this.alertedPermissions.delete(id);
      this.logPermissionPush(input.requestId, `failed: ${error instanceof Error ? error.message : String(error)}`);
      this.options.warn?.(
        `[openscout-runtime] failed to notify operator about permission request: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private rememberAlerted(requestId: string): void {
    this.alertedPermissions.add(requestId);
    while (this.alertedPermissions.size > ALERTED_PERMISSIONS_MAX) {
      const oldest = this.alertedPermissions.values().next().value;
      if (oldest === undefined) break;
      this.alertedPermissions.delete(oldest);
    }
  }

  private permissionState(requestId: string): PermissionAttentionState | undefined {
    return this.readSafely(() => this.options.permissionAttention?.(requestId), undefined);
  }

  private readSafely<T>(read: () => T | undefined, fallback: T): T {
    try {
      return read() ?? fallback;
    } catch {
      return fallback;
    }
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
    void this.sendPermissionResolvedNotice(input).catch((error) => {
      this.options.warn?.(
        `[openscout-runtime] failed to send silent permission-resolved sync: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  async sendPermissionResolvedNotice(input: PermissionResolvedNoticeInput): Promise<void> {
    // A held alert for a settled request never rings; the silent sync still clears every phone.
    const deferred = this.deferredPermissions.get(input.requestId);
    if (deferred) {
      deferred.cancel();
      this.deferredPermissions.delete(input.requestId);
      this.logPermissionPush(input.requestId, "suppressed: resolved before escalation");
    }
    this.alertedPermissions.delete(input.requestId);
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

  async sendPermissionRequestAlert(input: PermissionRequestInput, groupedRequestIds: readonly string[] = []): Promise<void> {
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
        ...(groupedRequestIds.length ? { groupedRequestIds: [...groupedRequestIds] } : {}),
      },
      notification,
    });

    const grouped = groupedRequestIds.length ? ` (with ${groupedRequestIds.join(", ")})` : "";
    this.logPermissionPush(input.requestId, `${permissionPushOutcome(result)} in ${this.now() - startedAt}ms${grouped}`);
    this.warnForBroadcastResult(result);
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

    // The originating conversation already tells the operator the truth. The
    // system lane exists to draw operator attention to failures reported by
    // other actors; duplicating the operator's own failure there is noise.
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
      audience: {
        notify: [this.options.operatorActorId],
        reason: "mention",
      },
      visibility: this.options.messageVisibilityForConversation(conversation),
      policy: "durable",
      createdAt: this.now(),
      metadata: {
        source: "broker",
        operatorAttention: "delivery_issue",
        deliveryIssueKind: input.kind,
        requestId: input.requestId,
        requesterId: input.requesterId,
        requesterNodeId: input.requesterNodeId,
        targetLabel,
        itemId,
      },
    });

    const notification = {
      v: 1 as const,
      view: "text" as const,
      itemId,
      sender: {
        name: targetLabel,
        agentId: input.requesterId,
      },
      level: "active" as const,
      createdAt: this.now(),
      title: `Delivery issue · ${targetLabel}`,
      body: detail,
      route: {
        open: "inbox" as const,
        conversationId: conversation.id,
        messageId,
      },
    };
    const result = await this.options.broadcastApnsAlertToActiveMobileDevices({
      title: "Scout delivery needs attention",
      body: "Open Scout for details.",
      sound: "default",
      urgency: "interrupt",
      threadId: "scout.delivery",
      payload: {
        destination: "inbox",
        itemId,
        kind: "delivery_issue",
        messageId,
        conversationId: conversation.id,
        requestId: input.requestId,
        requesterId: input.requesterId,
        requesterNodeId: input.requesterNodeId,
        targetLabel,
        reason: input.kind,
      },
      notification,
    });

    this.warnForBroadcastResult(result);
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
      audience: {
        notify: [input.requesterId],
        reason: "mention",
      },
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
        `[openscout-runtime] failed to send operator delivery issue push to ${failure.deviceId} (${failure.tokenSuffix}): ${failure.reason ?? failure.status ?? "unknown"}`,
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

/** Urgent requests ring the phone at once: the caller said so, or the dialog itself reads high risk. */
export function isUrgentPermission(input: PermissionRequestInput): boolean {
  if (input.urgent) return true;
  const view = input.view;
  return Boolean(view && "risk" in view && view.risk === "high");
}

function defaultSchedule(run: () => void, delayMs: number): () => void {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/**
 * Two requests ask for the same decision when the same agent, in the same
 * session and project, shows the same dialog with the same choices. Anything
 * else stays a separate alert.
 */
export function permissionDecisionKey(input: PermissionRequestInput): string {
  return JSON.stringify([
    input.requesterNodeId,
    input.agentId,
    input.sessionId ?? null,
    input.projectRoot ?? null,
    input.view ?? null,
    input.view ? null : input.text,
    Boolean(input.canAlwaysAllow),
  ]);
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
