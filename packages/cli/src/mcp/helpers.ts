import {
  DEFAULT_ASK_ACK_TIMEOUT_SECONDS,
  type ScoutMcpReplyMode,
  type ScoutFollowPreferredView,
  type ScoutFollowIds,
  type ScoutFollowLinks,
  type ScoutReplyNotificationParams,
  type ScoutMcpDependencies,
  tailEventsResultSchema,
  sendRoutingAdviceSchema,
  type ScoutMcpSessionScope,
} from "./schemas.ts";
import { type ScoutMcpStartSuggestion, renderUnroutedTargetSummary, metadataStringValue } from "./target-text.ts";
import { claimedSessionHarness, claimedSessionId, directoryAgentSenderId, isOperatorSenderId } from "../lib/core/broker/sender.js";
import { classifyAskReceiptErrorOrigin, formatTargetHarnessError } from "../lib/core/broker/broker-capability.ts";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { flightSettlesAsk, supersedingFlightId, type ScoutReplyContext } from "@openscout/protocol";
import { resolveHost, resolveWebPort } from "@openscout/runtime/config";
import * as z from "zod/v4";
import type { ScoutAgentBrokerFeed, ScoutFlightRecord } from "../lib/core/broker/transport.ts";
import type { ScoutInvocationLifecycleRecord } from "../lib/core/broker/flights.ts";
import type { ScoutLabelBrief, ScoutLabelFeed } from "../lib/core/broker/labels.ts";
import type { ScoutTrackedWorkItem } from "../lib/core/broker/board.ts";
import type { ScoutAskReceipt } from "../lib/core/broker/ask-types.ts";

export function defaultMcpSenderId(env: NodeJS.ProcessEnv): string | undefined {
  const replyContext = parseScoutReplyContextFromEnv(env);
  const activeAgentId = replyContext?.toAgentId?.trim();
  if (activeAgentId) {
    return activeAgentId;
  }

  // Defer to the shared sender resolver so MCP clients resolve to their
  // explicit OPENSCOUT_AGENT, nearest project agent, or non-person agent
  // identity rather than claiming "operator" without an operator key.
  return undefined;
}

export const isMcpOperatorSender = isOperatorSenderId;
export const mcpSessionAgentId = directoryAgentSenderId;

export async function resolveMcpSenderId(
  deps: Pick<ScoutMcpDependencies, "resolveSenderId">,
  senderId: string | null | undefined,
  currentDirectory: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return deps.resolveSenderId(
    senderId ?? defaultMcpSenderId(env),
    currentDirectory,
    env,
  );
}

export function parseScoutReplyContextFromEnv(env: NodeJS.ProcessEnv): ScoutReplyContext | null {
  const contextFile = env.OPENSCOUT_REPLY_CONTEXT_FILE?.trim();
  if (contextFile) {
    try {
      const rawFileJson = readFileSync(contextFile, "utf8").trim();
      if (rawFileJson) {
        const parsed = JSON.parse(rawFileJson) as Partial<ScoutReplyContext>;
        if (isScoutReplyContext(parsed)) {
          return parsed;
        }
      }
    } catch {
      // A missing or partially-written reply context file just means there is no
      // active broker reply turn for this long-lived MCP server right now.
    }
  }

  const rawJson = env.OPENSCOUT_REPLY_CONTEXT?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Partial<ScoutReplyContext>;
      if (isScoutReplyContext(parsed)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }

  const mode = env.OPENSCOUT_REPLY_MODE?.trim();
  const fromAgentId = env.OPENSCOUT_REPLY_FROM_AGENT_ID?.trim();
  const toAgentId = env.OPENSCOUT_REPLY_TO_AGENT_ID?.trim();
  const conversationId = env.OPENSCOUT_REPLY_CONVERSATION_ID?.trim();
  const messageId = env.OPENSCOUT_REPLY_MESSAGE_ID?.trim();
  const replyToMessageId = env.OPENSCOUT_REPLY_TO_MESSAGE_ID?.trim() || messageId;
  const replyPath = env.OPENSCOUT_REPLY_PATH?.trim() || "mcp_reply";
  if (mode === "broker_reply" && fromAgentId && toAgentId && conversationId && messageId && replyToMessageId && (replyPath === "final_response" || replyPath === "mcp_reply")) {
    return {
      mode: "broker_reply",
      fromAgentId,
      toAgentId,
      conversationId,
      messageId,
      replyToMessageId,
      replyPath,
      ...(env.OPENSCOUT_REPLY_ACTION?.trim() ? { action: env.OPENSCOUT_REPLY_ACTION.trim() as ScoutReplyContext["action"] } : {}),
    };
  }

  return null;
}

export function isScoutReplyContext(value: Partial<ScoutReplyContext>): value is ScoutReplyContext {
  return value.mode === "broker_reply"
    && typeof value.fromAgentId === "string"
    && value.fromAgentId.length > 0
    && typeof value.toAgentId === "string"
    && value.toAgentId.length > 0
    && typeof value.conversationId === "string"
    && value.conversationId.length > 0
    && typeof value.messageId === "string"
    && value.messageId.length > 0
    && typeof value.replyToMessageId === "string"
    && value.replyToMessageId.length > 0
    && (value.replyPath === "final_response" || value.replyPath === "mcp_reply");
}

export function createTextContent(value: unknown): [{ type: "text"; text: string }] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

export function createPlainTextContent(
  text: string,
): [{ type: "text"; text: string }] {
  return [{ type: "text", text }];
}

export type SendRoutingAdvice = z.infer<typeof sendRoutingAdviceSchema>;

export function buildSendRoutingAdvice(
  routingError: string | null | undefined,
): SendRoutingAdvice | null {
  if (routingError === "missing_destination") {
    return {
      code: "missing_destination",
      summary: "no destination",
      nextAction:
        "Pass one targetAgentId or targetLabel for a DM, or pass channel for a group update.",
    };
  }
  if (routingError === "multi_target_requires_explicit_channel") {
    return {
      code: "multi_target_requires_explicit_channel",
      summary: "multiple targets need an explicit channel",
      nextAction:
        "Pass channel for group coordination, or send separate one-target DMs.",
    };
  }
  return null;
}

export function isSessionObserveUrl(url: string | null | undefined): boolean {
  if (!url) {
    return false;
  }
  try {
    const pathname = new URL(url).pathname;
    return pathname.startsWith("/sessions/")
      || /\/agents\/[^/]+\/sessions\//.test(pathname);
  } catch {
    return url.startsWith("/sessions/")
      || /\/agents\/[^/]+\/sessions\//.test(url);
  }
}

export function renderSwarmLinkText(links: ScoutFollowLinks | undefined): string {
  return links?.swarm ? ` Follow the swarm: ${links.swarm}` : "";
}

export function renderFollowLinkText(result: {
  followUrl?: string | null;
  links?: ScoutFollowLinks;
}): string {
  return renderPrimaryFollowLinkText(result) + renderSwarmLinkText(result.links);
}

export function renderPrimaryFollowLinkText(result: {
  followUrl?: string | null;
  links?: ScoutFollowLinks;
}): string {
  const workUrl = result.links?.work;
  if (workUrl) {
    return ` Follow the task: ${workUrl}`;
  }
  const observeUrl = result.links?.observe ?? result.followUrl ?? null;
  const tailUrl = result.links?.tail ?? null;
  const observeLabel = isSessionObserveUrl(observeUrl)
    ? "Observe session"
    : "Observe agent";
  if (observeUrl && tailUrl && tailUrl !== observeUrl) {
    return ` ${observeLabel}: ${observeUrl} Scout tail: ${tailUrl}`;
  }
  if (observeUrl) {
    return ` ${observeLabel}: ${observeUrl}`;
  }
  if (tailUrl) {
    return ` Scout tail: ${tailUrl}`;
  }
  return "";
}

export function renderMcpSendSummary(result: {
  senderId?: string;
  interaction?: "work" | "message";
  usedBroker: boolean;
  conversationId: string | null;
  messageId: string | null;
  invokedTargetIds: string[];
  unresolvedTargetIds: string[];
  routingError: string | null;
  targetDiagnostic?: Record<string, unknown> | null;
  startSuggestion?: ScoutMcpStartSuggestion | null;
  routingAdvice?: SendRoutingAdvice | null;
  flightId?: string | null;
  invocationId?: string | null;
  replyMode?: "notify" | "none" | null;
  notification?: { status: string } | null;
  wake?: boolean;
  followUrl?: string | null;
}): string {
  if (!result.usedBroker) {
    return result.interaction === "work"
      ? "Scout broker is not reachable; tracked send was not created."
      : "Scout broker is not reachable; message was not sent.";
  }
  if (result.routingError) {
    const advice = result.routingAdvice ?? buildSendRoutingAdvice(result.routingError);
    if (advice) {
      return `Message was not sent: ${advice.summary}. ${advice.nextAction}`;
    }
    return `Message was not sent: ${result.routingError}.`;
  }
  if (result.unresolvedTargetIds.length > 0) {
    return renderUnroutedTargetSummary({
      kind: "Message",
      target: result.unresolvedTargetIds.join(", "),
      targetDiagnostic: result.targetDiagnostic,
      startSuggestion: result.startSuggestion,
    });
  }
  if (result.interaction === "work") {
    const target = result.invokedTargetIds[0] ?? "target";
    const details = [
      result.invocationId ? `invocation ${result.invocationId}` : null,
      result.flightId ? `flight ${result.flightId}` : null,
    ].filter(Boolean).join(", ");
    const detailText = details ? `; ${details}` : "";
    const route = result.conversationId ? ` in ${result.conversationId}` : "";
    const followText = renderFollowLinkText(result);
    const followHint = result.flightId
      ? ` Follow with wait flightId=${result.flightId}.`
      : "";
    if (result.replyMode === "none") {
      return `Tracked send to ${target}${detailText}${route}. Completion notifications suppressed; the result stays tracked.${followHint}${followText}`;
    }
    const notificationText = result.notification?.status === "scheduled"
      ? " An MCP reply notification is scheduled."
      : "";
    const requester = result.senderId ?? "the requester";
    return `Tracked send to ${target}${detailText}${route}. Completion will be reported back to ${requester}; a requested callback is not proof of receipt.${notificationText}${followHint}${followText}`;
  }
  const destination = result.invokedTargetIds.length > 0
    ? ` to ${result.invokedTargetIds.join(", ")}`
    : "";
  const route = result.conversationId ? ` in ${result.conversationId}` : "";
  const message = result.messageId ? ` (${result.messageId})` : "";
  const followText = renderFollowLinkText(result);
  const wakeText = result.wake && result.flightId
    ? ` Wake queued as ${result.flightId}.${followText}`
    : result.flightId
    ? ` Dispatch queued as ${result.flightId}.${followText}`
    : "";
  return `Message sent${destination}${route}${message}.${wakeText}`;
}

export function renderMcpAskSummary(result: {
  usedBroker: boolean;
  targetAgentId: string | null;
  targetLabel: string | null;
  flightId: string | null;
  workId: string | null;
  unresolvedTargetId: string | null;
  unresolvedTargetLabel: string | null;
  output: string | null;
  delivery?: string;
  notification?: { status: string } | null;
  waitStatus?: string;
  flight?: ScoutFlightRecord | null;
  followUrl?: string | null;
  links?: ScoutFollowLinks;
  targetDiagnostic?: Record<string, unknown> | null;
  startSuggestion?: ScoutMcpStartSuggestion | null;
}): string {
  if (!result.usedBroker) {
    return "Scout broker is not reachable; ask was not sent.";
  }
  const unresolved = result.unresolvedTargetId ?? result.unresolvedTargetLabel;
  if (unresolved) {
    return renderUnroutedTargetSummary({
      kind: "Ask",
      target: unresolved,
      targetDiagnostic: result.targetDiagnostic,
      startSuggestion: result.startSuggestion,
    });
  }
  const target = result.targetAgentId ?? result.targetLabel ?? "target";
  const details = [
    result.flightId ? `flight ${result.flightId}` : null,
    result.workId ? `work ${result.workId}` : null,
  ].filter(Boolean);
  const detailText = details.length > 0 ? `; ${details.join(", ")}` : "";
  const followText = renderFollowLinkText(result);
  if (result.waitStatus === "pending" && result.flightId) {
    const state = result.flight?.state ? ` ${result.flight.state}` : "";
    return `Ask dispatch is still${state}; use wait with flightId=${result.flightId}.${followText}`;
  }
  if (result.waitStatus === "acknowledged" && result.flightId) {
    const state = result.flight?.state ? ` ${result.flight.state}` : "";
    return `Ask acknowledged${state}; use wait with flightId=${result.flightId}.${followText}`;
  }
  if (result.output) {
    return result.output;
  }
  if (result.notification?.status === "not_scheduled" && result.flightId) {
    return `Ask sent to ${target}${detailText}; MCP notification was not scheduled. Use wait with flightId=${result.flightId}.${followText}`;
  }
  if (result.delivery === "mcp_notification") {
    return `Ask sent to ${target}; reply will be delivered by MCP notification${detailText}.${followText}`;
  }
  return `Ask sent to ${target}${detailText}.${followText}`;
}

export const DEFAULT_REACTIVE_WAIT_TIMEOUT_SECONDS = 1800;

export function buildReactiveWaitGuidance(flightId: string): {
  waitCommand: string;
  waitHint: string;
} {
  const waitCommand = `scout wait ${flightId} --timeout ${DEFAULT_REACTIVE_WAIT_TIMEOUT_SECONDS}`;
  return {
    waitCommand,
    waitHint: `For waits >90s without polling loops, run \`${waitCommand}\` in the background (run_command / bash background) so your harness wakes you reactively on completion, or call wait again.`,
  };
}

export function renderMcpAskPrimitiveSummary(receipt: ScoutAskReceipt): string {
  if (receipt.mode === "direct_fallback") {
    if (receipt.reply?.trim()) {
      return receipt.reply.trim();
    }
    if (receipt.stderr?.trim()) {
      return receipt.stderr.trim();
    }
    return `Direct local ${receipt.harness ?? "harness"} fallback ${receipt.ok ? "completed" : `exited with code ${receipt.exitCode ?? 1}`}.`;
  }
  const target = receipt.ids.targetAgentId
    ? ` to ${receipt.ids.targetAgentId}`
    : "";
  const flight = receipt.ids.flightId ? `; flight ${receipt.ids.flightId}` : "";
  const handoff = receipt.wait?.handedOffFromFlightId
    ? ` (handed off from ${receipt.wait.handedOffFromFlightId})`
    : "";
  const work = receipt.ids.workId ? `; work ${receipt.ids.workId}` : "";
  const workPage = receipt.workPageUnavailable ? " Work was recorded, but its page is unavailable on this broker." : "";
  const followHint = receipt.ids.flightId
    ? ` use wait with flightId=${receipt.ids.flightId}.`
    : "";

  if (receipt.wait) {
    const stateDetail = receipt.wait.flightState ? ` (${receipt.wait.flightState})` : "";
    switch (receipt.wait.status) {
      case "completed": {
        const header = `Ask completed${target}${flight}${handoff}${work}.${workPage}`;
        return receipt.reply?.trim() ? `${receipt.reply.trim()}\n\n${header}` : header;
      }
      case "acknowledged":
        return `Ask acknowledged${stateDetail}${target}${flight}${handoff}${work}.${workPage} Task remains open;${followHint || " follow by task handle."}`;
      case "timed_out":
        return `Ask accepted; inline wait timed out after ${receipt.wait.timeoutSeconds}s${stateDetail}${target}${flight}${handoff}${work}.${workPage} Task remains open;${followHint || " follow by task handle."}`;
      case "terminal_failure":
        return `Ask failed after acceptance${stateDetail}${target}${flight}${handoff}${work}: ${formatTargetHarnessError(receipt.wait.error ?? receipt.error?.message ?? "flight failed")}.${workPage}`;
      case "transport_error":
        return `Ask accepted, but inline wait failed due to transport error${stateDetail}${target}${flight}${handoff}${work}: ${receipt.wait.error ?? receipt.error?.message ?? "wait failed"} [origin=scout_transport; retryable=true].${workPage} Task may still be open;${followHint || " inspect before retrying."}`;
    }
  }

  if (receipt.ok) {
    let delivery = "";
    if (receipt.notification?.status === "not_scheduled") {
      delivery = receipt.ids.flightId
        ? ` MCP notification was not scheduled; use wait with flightId=${receipt.ids.flightId}.`
        : " MCP notification was not scheduled.";
    } else if (receipt.delivery === "mcp_notification") {
      delivery = receipt.notification?.status === "scheduled"
        ? " Reply will be delivered by MCP notification."
        : receipt.ids.flightId
          ? ` MCP notification was not scheduled; use wait with flightId=${receipt.ids.flightId}.`
          : " MCP notification was not scheduled.";
    }
    return `Ask ${receipt.state}${target}${flight}${work}.${workPage}${delivery}`;
  }
  if (receipt.state === "ambiguous" && receipt.candidates && receipt.candidates.length > 0) {
    const selectors = receipt.candidates.slice(0, 3).map((candidate) => candidate.selector);
    return `Ask was not sent: target is ambiguous. Retry with one of: ${selectors.join(", ")}.`;
  }
  if (receipt.next) {
    return `Ask was not sent: ${receipt.next.reason}`;
  }
  if (receipt.error) {
    const origin = receipt.errorOrigin ?? receipt.error.errorOrigin ?? classifyAskReceiptErrorOrigin(receipt.error.code).errorOrigin;
    const suffix = origin === "caller_input"
      ? " [origin=caller_input; Scout broker is healthy]"
      : origin === "scout_transport"
        ? " [origin=scout_transport; retryable=true]"
        : origin === "target_harness"
          ? " [origin=target_harness; Scout routing succeeded]"
          : "";
    const msg = receipt.error.message.includes("[origin=")
      ? receipt.error.message
      : `${receipt.error.message}${suffix}`;
    return `Ask was not sent: ${msg}`;
  }
  return "Ask was not sent.";
}

export function resolveAskReplyMode(input: {
  awaitReply?: boolean;
  replyMode?: ScoutMcpReplyMode;
}): ScoutMcpReplyMode {
  if (input.replyMode) {
    return input.replyMode;
  }
  // Default to notify so an ask that omits replyMode still pushes its reply
  // back to the caller; "none" silently dropped replies. Callers opt out by
  // passing replyMode "none" (ids only) or "inline" explicitly.
  return input.awaitReply ? "inline" : "notify";
}

export function areMcpReplyNotificationsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS?.trim() === "1";
}

const ANTIGRAVITY_CONVERSATION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validAntigravityConversationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return ANTIGRAVITY_CONVERSATION_UUID_RE.test(trimmed) ? trimmed : undefined;
}

export function extractAntigravityConversationIdFromMeta(
  meta?: Record<string, unknown>,
): string | undefined {
  if (!meta) return undefined;
  return (
    validAntigravityConversationId(meta["antigravity.google/conversation_id"])
    || validAntigravityConversationId(meta["antigravity.google/root_conversation_id"])
  );
}

export function extractAntigravityRootConversationIdFromMeta(
  meta?: Record<string, unknown>,
): string | undefined {
  if (!meta) return undefined;
  return validAntigravityConversationId(meta["antigravity.google/root_conversation_id"]);
}

export function resolveMcpReplyToSessionId(
  explicitSessionId: string | undefined,
  env: NodeJS.ProcessEnv,
  meta?: Record<string, unknown>,
  options?: { allowMeta?: boolean },
): string | undefined {
  const allowMeta = options?.allowMeta ?? true;
  return (
    explicitSessionId?.trim()
    || claimedSessionId(env)
    || (allowMeta ? extractAntigravityConversationIdFromMeta(meta) : undefined)
  );
}

export function resolveMcpReplyToSessionHarness(
  sessionId: string | undefined,
  env: NodeJS.ProcessEnv,
  meta?: Record<string, unknown>,
  options?: { allowMeta?: boolean },
): "codex" | "claude" | "antigravity" | undefined {
  const fromEnv = claimedSessionHarness(sessionId, env);
  if (fromEnv) return fromEnv;
  if (!sessionId || options?.allowMeta === false) return undefined;
  const agyConversationId = extractAntigravityConversationIdFromMeta(meta);
  if (agyConversationId && agyConversationId === sessionId) {
    return "antigravity";
  }
  return undefined;
}

export function resolveMcpReplyToRootSessionId(
  sessionId: string | undefined,
  harness: "codex" | "claude" | "antigravity" | undefined,
  env: NodeJS.ProcessEnv,
  meta?: Record<string, unknown>,
  options?: { allowMeta?: boolean },
): string | undefined {
  if (!sessionId || harness !== "antigravity") return undefined;
  let root: string | undefined;
  if (env.ANTIGRAVITY_CONVERSATION_ID?.trim() === sessionId) {
    root = validAntigravityConversationId(env.ANTIGRAVITY_ROOT_CONVERSATION_ID);
  } else if (options?.allowMeta !== false && extractAntigravityConversationIdFromMeta(meta) === sessionId) {
    root = extractAntigravityRootConversationIdFromMeta(meta);
  }
  if (!root || root === sessionId) return undefined;
  return root;
}

export function workUrlFor(
  workItem: ScoutTrackedWorkItem | null | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  return workItem
    ? buildScoutPath(resolveScoutWebOrigin(env), `/work/${encodeURIComponent(workItem.id)}`)
    : null;
}

export function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/g, "");
}

export function resolveScoutWebOrigin(env: NodeJS.ProcessEnv): string {
  const publicOrigin = env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim();
  if (publicOrigin) {
    return trimTrailingSlash(publicOrigin);
  }

  const configuredPort = Number.parseInt(
    env.OPENSCOUT_WEB_PORT?.trim() || env.SCOUT_WEB_PORT?.trim() || "",
    10,
  );
  const port = Number.isFinite(configuredPort)
    ? configuredPort
    : resolveWebPort();
  const rawHost =
    env.OPENSCOUT_WEB_HOST?.trim() ||
    env.SCOUT_WEB_HOST?.trim() ||
    resolveHost();
  const host = rawHost === "0.0.0.0" || rawHost === "::"
    ? "127.0.0.1"
    : rawHost;
  return `http://${host}:${port}`;
}

export function buildScoutPath(origin: string, path: string): string {
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

export function buildScoutSwarmUrl(origin: string, swarmId: string): string {
  return buildScoutPath(origin, `/swarms/${encodeURIComponent(swarmId)}`);
}

export const SCOUT_PLAN_LABEL_PREFIX = "scout.plan=";

/**
 * The swarm an ask belongs to. An explicit plan envelope (workItem.metadata.envelopeId
 * or a scout.plan=<id> label) wins; otherwise a child fanned out under a parent
 * (workItem.parentId, or a joined relation's parentFlightId) shares its parent's swarm.
 */
export function resolveAskSwarmId(input: {
  workItem?: { parentId?: string; labels?: string[]; metadata?: Record<string, unknown> } | null;
  labels?: string[] | null;
  relation?: { kind: "joined" | "continuation"; parentFlightId: string } | null;
}): string | null {
  const envelopeId = input.workItem?.metadata?.envelopeId;
  if (typeof envelopeId === "string" && envelopeId.trim()) {
    return envelopeId.trim();
  }
  for (const label of [...(input.labels ?? []), ...(input.workItem?.labels ?? [])]) {
    if (label.startsWith(SCOUT_PLAN_LABEL_PREFIX)) {
      const planId = label.slice(SCOUT_PLAN_LABEL_PREFIX.length).trim();
      if (planId) return planId;
    }
  }
  const parentWorkId = input.workItem?.parentId?.trim();
  if (parentWorkId) {
    return parentWorkId;
  }
  if (input.relation?.kind === "joined" && input.relation.parentFlightId.trim()) {
    return input.relation.parentFlightId.trim();
  }
  return null;
}

export function buildFollowPath(
  ids: ScoutFollowIds,
  preferredView: ScoutFollowPreferredView,
): string | null {
  const params = new URLSearchParams();
  params.set("view", preferredView);
  if (ids.flightId) params.set("flightId", ids.flightId);
  if (ids.invocationId) params.set("invocationId", ids.invocationId);
  if (ids.conversationId) params.set("conversationId", ids.conversationId);
  if (ids.workId) params.set("workId", ids.workId);
  if (ids.sessionId) params.set("sessionId", ids.sessionId);
  if (ids.targetAgentId) params.set("targetAgentId", ids.targetAgentId);
  const query = params.toString();
  return query === `view=${preferredView}` ? null : `/follow?${query}`;
}

export function buildScoutFollowArtifacts(
  input: {
    flight: ScoutFlightRecord | null;
    conversationId: string | null;
    workItem: ScoutTrackedWorkItem | null;
    workId?: string | null;
    workPageUnavailable?: true;
    flightId?: string | null;
    invocationId?: string | null;
    targetSessionId?: string | null;
    targetAgentId: string | null;
    swarmId?: string | null;
  },
  env: NodeJS.ProcessEnv,
  runtimeFollowUrl?: string,
): { ids: ScoutFollowIds; links: ScoutFollowLinks; followUrl: string | null } {
  const ids: ScoutFollowIds = {
    flightId: input.flight?.id ?? input.flightId ?? null,
    invocationId: input.flight?.invocationId ?? input.invocationId ?? null,
    conversationId: input.conversationId ?? metadataStringValue(input.flight?.metadata, "conversationId"),
    workId: input.workPageUnavailable ? null : input.workItem?.id
      ?? input.workId
      ?? metadataStringValue(input.flight?.metadata, "workId")
      ?? metadataStringValue(input.flight?.metadata, "collaborationRecordId"),
    sessionId: input.targetSessionId ?? null,
    targetAgentId: input.targetAgentId ?? input.flight?.targetAgentId ?? null,
  };
  const origin = runtimeFollowUrl ? new URL(runtimeFollowUrl).origin : resolveScoutWebOrigin(env);
  const observePath = ids.sessionId && ids.targetAgentId
    ? `/agents/${encodeURIComponent(ids.targetAgentId)}/sessions/${encodeURIComponent(ids.sessionId)}`
    : ids.sessionId
    ? `/sessions/${encodeURIComponent(ids.sessionId)}`
    : ids.targetAgentId
    ? `/agents/${encodeURIComponent(ids.targetAgentId)}?tab=observe`
    : null;
  const followPath = (ids.workId ? `/work/${encodeURIComponent(ids.workId)}` : null)
    ?? observePath
    ?? (ids.conversationId ? `/c/${encodeURIComponent(ids.conversationId)}` : null)
    ?? buildFollowPath(ids, "tail");

  const follow = runtimeFollowUrl ?? (followPath ? buildScoutPath(origin, followPath) : null);
  const tailPath = buildFollowPath(ids, "tail");
  const sessionPath = buildFollowPath(ids, "session");
  const observe = observePath ? buildScoutPath(origin, observePath) : null;
  const links: ScoutFollowLinks = {
    follow,
    tail: tailPath ? buildScoutPath(origin, tailPath) : null,
    session: sessionPath ? buildScoutPath(origin, sessionPath) : null,
    chat: ids.conversationId
      ? buildScoutPath(origin, `/c/${encodeURIComponent(ids.conversationId)}`)
      : null,
    work: ids.workId
      ? follow
      : null,
    agent: ids.targetAgentId
      ? buildScoutPath(origin, `/agents/${encodeURIComponent(ids.targetAgentId)}?tab=message`)
      : null,
    observe,
    ...(input.swarmId ? { swarm: buildScoutSwarmUrl(origin, input.swarmId) } : {}),
  };

  return { ids, links, followUrl: follow };
}

export function isTerminalFlightState(state: string | null | undefined): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

export type ScoutMcpFlightWaitStatus =
  | "not_requested"
  | "acknowledged"
  | "completed"
  | "terminal"
  | "pending";

export async function loadInvocationLifecycleForFlight(input: {
  deps: ScoutMcpDependencies;
  brokerUrl: string;
  flight: ScoutFlightRecord | null;
}): Promise<ScoutInvocationLifecycleRecord | null> {
  if (!input.flight?.invocationId || !input.deps.getInvocationLifecycle) {
    return null;
  }
  return await input.deps.getInvocationLifecycle(
    input.brokerUrl,
    input.flight.invocationId,
  );
}

export function isAcknowledgedFlightState(state: string | null | undefined): boolean {
  return state === "running" || state === "waiting";
}

export async function waitForFlightForMcp(input: {
  deps: ScoutMcpDependencies;
  brokerUrl: string;
  flight: ScoutFlightRecord | null;
  timeoutSeconds?: number;
}): Promise<{ flight: ScoutFlightRecord | null; waitStatus: ScoutMcpFlightWaitStatus }> {
  if (!input.flight) {
    return { flight: null, waitStatus: "not_requested" };
  }

  const deadline =
    typeof input.timeoutSeconds === "number" && input.timeoutSeconds > 0
      ? Date.now() + input.timeoutSeconds * 1000
      : Date.now() + DEFAULT_ASK_ACK_TIMEOUT_SECONDS * 1000;
  let latestFlight = input.flight;

  while (true) {
    if (latestFlight.state === "completed") {
      return { flight: latestFlight, waitStatus: "completed" };
    }
    if (flightSettlesAsk(latestFlight)) {
      return { flight: latestFlight, waitStatus: "terminal" };
    }
    if (isAcknowledgedFlightState(latestFlight.state)) {
      return { flight: latestFlight, waitStatus: "acknowledged" };
    }
    if (deadline !== null && Date.now() > deadline) {
      return { flight: latestFlight, waitStatus: "pending" };
    }
    latestFlight = await input.deps.getFlight(input.brokerUrl, input.flight.id) ?? latestFlight;
    if (supersedingFlightId(latestFlight)) {
      // The invocation id names the flight that carries this ask now.
      const current = await input.deps.getFlight(input.brokerUrl, latestFlight.invocationId);
      if (current?.invocationId === latestFlight.invocationId) latestFlight = current;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export function buildInvocationLookupContent(input: {
  currentDirectory: string;
  flightId: string;
  flight: ScoutFlightRecord | null;
  lifecycle?: ScoutInvocationLifecycleRecord | null;
  waitStatus?: "not_requested" | "completed" | "terminal" | "pending";
  env: NodeJS.ProcessEnv;
}) {
  const followArtifacts = buildScoutFollowArtifacts(
    {
      flight: input.flight,
      conversationId: null,
      workItem: null,
      targetAgentId: input.lifecycle?.targetAgentId ?? input.flight?.targetAgentId ?? null,
    },
    input.env,
  );
  const terminal = isTerminalFlightState(input.flight?.state);
  const output = input.flight?.output
    ?? input.flight?.summary
    ?? null;
  // The reply text is carried once, at the top level. Drop the identical copy
  // from the returned flight, on a copy, so other readers of the flight keep it.
  let flight = input.flight;
  if (flight && typeof flight.output === "string" && flight.output.length > 0 && flight.output === output) {
    const { output: _duplicate, ...rest } = flight;
    flight = rest;
  }
  const supersededByFlightId = input.flight ? supersedingFlightId(input.flight) : null;
  // A replaced placeholder is terminal, but the ask is not: a wait on the same
  // id still reaches the reply.
  const replaced = supersededByFlightId !== null && !flightSettlesAsk(input.flight!);
  const reactiveWait = (!terminal || replaced) && input.flightId
    ? buildReactiveWaitGuidance(input.flightId)
    : undefined;
  const isTargetFailure = !replaced && (input.flight?.state === "failed" || input.flight?.state === "cancelled");
  const lookupErrorOrigin = isTargetFailure
    ? { errorOrigin: "target_harness" as const, retryable: false }
    : !input.flight
      ? { errorOrigin: "caller_input" as const, retryable: false }
      : undefined;
  return {
    currentDirectory: input.currentDirectory,
    flightId: input.flightId,
    found: Boolean(input.flight),
    waitStatus: input.waitStatus,
    terminal,
    ...(supersededByFlightId ? { supersededByFlightId } : {}),
    flight,
    lifecycle: input.lifecycle ?? null,
    output,
    error: input.flight?.error
      ?? null,
    ...(lookupErrorOrigin ? lookupErrorOrigin : {}),
    ids: followArtifacts.ids,
    links: followArtifacts.links,
    followUrl: followArtifacts.followUrl,
    ...(reactiveWait ? reactiveWait : {}),
  };
}

export function renderInvocationLookupSummary(result: {
  flightId: string;
  found: boolean;
  waitStatus?: string;
  flight: ScoutFlightRecord | null;
  output: string | null;
  error: string | null;
  followUrl?: string | null;
  links?: ScoutFollowLinks;
  waitCommand?: string;
  waitHint?: string;
}): string {
  if (!result.found || !result.flight) {
    return `Flight ${result.flightId} was not found. [origin=caller_input; Scout broker is healthy]`;
  }
  if (result.flight.state === "completed" && result.output) {
    return result.output;
  }
  const replacementId = supersedingFlightId(result.flight);
  if (replacementId && !flightSettlesAsk(result.flight)) {
    const waitText = result.waitCommand ? ` Run \`${result.waitCommand}\` to follow it to the reply.` : "";
    return `Flight ${result.flightId} is ${result.flight.state}. ${replacementId} replaced it for the same ask.${waitText} Do not send the ask again.`;
  }
  if ((result.flight.state === "failed" || result.flight.state === "cancelled") && result.error) {
    return formatTargetHarnessError(result.error);
  }
  const followText = renderFollowLinkText(result);
  if (result.waitStatus === "pending") {
    const hintText = result.waitHint ? ` ${result.waitHint}` : "";
    return `Flight ${result.flightId} is still ${result.flight.state}.${followText}${hintText}`;
  }
  return `Flight ${result.flightId} is ${result.flight.state}.${followText}`;
}

export function renderMcpLabelBriefSummary(brief: ScoutLabelBrief & { found: boolean }): string {
  if (!brief.found) {
    return `Label ${brief.label} was not found.`;
  }
  const pieces = [
    `Label ${brief.label}`,
    `${brief.counts.activeFlights} active flights`,
    `${brief.counts.flights} total flights`,
    `${brief.counts.workItems} work items`,
  ];
  const active = brief.activeFlights
    .slice(0, 3)
    .map((flight) => `${flight.id} ${flight.state} -> ${flight.targetAgentId}`)
    .join("; ");
  const recent = active ? ` Active: ${active}.` : "";
  return `${pieces.join("; ")}.${recent}`;
}

export function renderMcpLabelFeedSummary(feed: ScoutLabelFeed & { found: boolean }): string {
  if (!feed.found) {
    return `Label ${feed.label} feed is unavailable.`;
  }
  const latest = feed.events.at(-1);
  const latestText = latest
    ? ` Latest: ${latest.kind} from ${latest.actorId ?? "unknown"} - ${latest.summary}`
    : " No events yet.";
  return `Label ${feed.label}; ${feed.counts.events} events; cursor ${feed.cursor ?? "none"}.${latestText}`;
}

export function renderMcpBrokerFeedSummary(feed: ScoutAgentBrokerFeed & { found: boolean }): string {
  if (!feed.found) {
    return `Broker feed for ${feed.agentId} is unavailable.`;
  }
  const latest = feed.items[0];
  const latestText = latest
    ? ` Latest: ${latest.kind} ${latest.severity} - ${latest.summary}`
    : " No broker events yet.";
  return `Broker feed for ${feed.agentId}; ${feed.counts.items} items; ${feed.counts.errors} errors; ${feed.counts.warnings} warnings; cursor ${feed.cursor ?? "none"}.${latestText}`;
}

export function renderMcpTailEventsSummary(result: z.infer<typeof tailEventsResultSchema>): string {
  const latest = result.events.at(-1);
  const filterText = [
    result.filters.sources.length ? `sources=${result.filters.sources.join(",")}` : null,
    result.filters.kinds.length ? `kinds=${result.filters.kinds.join(",")}` : null,
    result.filters.sessionId ? `session=${result.filters.sessionId}` : null,
    result.filters.project ? `project=${result.filters.project}` : null,
    result.filters.query ? `query=${result.filters.query}` : null,
  ].filter(Boolean).join("; ");
  const latestText = latest
    ? ` Latest: ${latest.source} ${latest.kind} ${latest.project} - ${latest.summary}`
    : " No tail events yet.";
  const scope = filterText ? ` (${filterText})` : "";
  return `Tail events${scope}; ${result.counts.events} events; ${result.counts.sources} sources; ${result.counts.sessions} sessions; cursor ${result.cursor ?? "none"}.${latestText}`;
}

export function resolveCurrentCodexThreadId(env: NodeJS.ProcessEnv): string {
  const threadId = env.CODEX_THREAD_ID?.trim();
  if (!threadId) {
    throw new Error(
      "The current host session is not an attachable Codex session. Expected CODEX_THREAD_ID in the environment.",
    );
  }
  return threadId;
}

export function sendScoutReplyNotification(
  server: McpServer,
  params: ScoutReplyNotificationParams,
): Promise<void> {
  return server.server.notification({
    method: "notifications/scout/reply",
    params,
  });
}

export const notificationLifetimes = new WeakMap<McpServer, AbortSignal>();
// Active subscriptions only: terminal history remains in the broker. Retries
// of the same canonical flight must not create more infinite polling tasks.
export const notificationFlights = new WeakMap<McpServer, Set<string>>();

export const sessionScopeResolvers = new WeakMap<McpServer, () => ScoutMcpSessionScope | undefined>();

export function scheduleScoutReplyNotification(input: {
  server: McpServer;
  deps: ScoutMcpDependencies;
  brokerUrl: string;
  flight: Pick<ScoutFlightRecord, "id"> & Partial<Pick<ScoutFlightRecord, "invocationId">>;
  context: Omit<
    ScoutReplyNotificationParams,
    "status" | "flight" | "output" | "error"
  >;
}): void {
  const { server, deps, brokerUrl, context } = input;
  // Do not retain the caller's full FlightRecord (metadata/output/result reply)
  // while waiting. Current flight state is read back by its durable identifiers.
  const flightId = input.flight.id;
  const invocationId = input.flight.invocationId;
  const scope = sessionScopeResolvers.get(server)?.();
  const signal = scope?.lifetime ?? notificationLifetimes.get(server);
  if (signal?.aborted) return;
  let active = scope?.flights;
  if (!active) {
    active = notificationFlights.get(server) ?? new Set<string>();
    notificationFlights.set(server, active);
  }
  const notify = scope
    ? scope.notify
    : (params: ScoutReplyNotificationParams) => sendScoutReplyNotification(server, params);
  if (active.has(flightId)) return;
  active.add(flightId);
  void (async () => {
    try {
      // A queued dispatch may not have materialized the flight yet; give it
      // a few beats before treating the wait failure as terminal.
      let completedFlight: ScoutFlightRecord | undefined;
      for (let attempt = 0; ; attempt += 1) {
        try {
          completedFlight = await deps.waitForFlight(
            brokerUrl,
            flightId,
            { signal, invocationId },
          );
          break;
        } catch (error) {
          if (signal?.aborted || attempt >= 2) throw error;
          await delay(2_000, undefined, { signal });
        }
      }
      await notify({
        ...context,
        status: "completed",
        flight: completedFlight,
        output: completedFlight.output ?? completedFlight.summary ?? null,
        error: null,
      });
    } catch (error) {
      if (signal?.aborted) return;
      await notify({
        ...context,
        status: "failed",
        flight: null,
        output: null,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // Failures, completion and disconnect all release ownership. No terminal
      // IDs accumulate in a long-lived MCP process.
      active.delete(flightId);
    }
  })().catch(() => {
    // The MCP client may have disconnected by the time the flight finishes.
  });
}

export function resolveToolCurrentDirectory(
  currentDirectory: string | undefined,
  fallback: string,
): string {
  const trimmed = currentDirectory?.trim();
  return trimmed || fallback;
}
