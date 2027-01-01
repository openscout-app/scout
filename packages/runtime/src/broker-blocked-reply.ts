import {
  completionReply,
  flightPermissionRefusals,
  flightPermissionRequest,
  flightWaitingOn,
  parseReplyWaitingOn,
  taskReadyOf,
  type CollaborationRecord,
  type FlightPermissionRefusal,
  type FlightRecord,
  type FlightWaitingOn,
  type MessageRecord,
  type MetadataMap,
} from "@openscout/protocol";
import type { InvocationStatusPatch } from "./broker-local-invocation-helpers.js";
import { findSignInUrl, redactPromptText, showsDeviceLogin } from "./permission-sign-in.js";

const TERMINAL = ["completed", "failed", "cancelled"];
const KIND_LABEL = { permission: "permission", question: "an answer", review: "review", auth: "sign-in" } as const;
const AUTH_COMMAND_RE = /\b(?:gh\s+auth\s+login|wrangler\s+login|cf\s+login|gcloud\s+auth\s+login|aws\s+sso\s+login|npm\s+login|vercel\s+login|fly(?:ctl)?\s+auth\s+login|stripe\s+login|supabase\s+login|docker\s+login|tailscale\s+login|scout\s+login)\b/i;

export type PermissionWaitDetail = {
  summary?: string;
  version?: string;
  sessionId?: string;
  harness?: string;
  decisions?: readonly string[];
  auth?: boolean;
  actionUrl?: string;
};

/**
 * Extracts a concise single-line blocker summary without secrets, detects CLI
 * sign-in prompts, and keeps the sign-in URL such a prompt shows.
 */
export function summarizePermissionBlocker(input: {
  text?: string;
  view?: { view?: string; command?: string; tool?: string; summary?: string; files?: Array<{ path?: string }> };
}): { summary: string; auth: boolean; actionUrl?: string } {
  const clip = (value: string) => {
    const collapsed = value.replace(/\s+/g, " ").trim();
    return collapsed.length > 220 ? `${collapsed.slice(0, 219)}…` : collapsed;
  };
  const view = input.view;
  let candidate = "";
  if (view?.view === "turn.approve.command" && view.command?.trim()) {
    candidate = `Bash: ${view.command.trim()}`;
  } else if (view?.view === "turn.approve.edit") {
    const file = view.files?.[0]?.path?.trim();
    candidate = file ? `Edit: ${file}` : (view.summary?.trim() ? `Edit: ${view.summary.trim()}` : "Edit files");
  } else if (view?.view === "turn.approve.tool") {
    candidate = [view.tool?.trim(), view.summary?.trim()].filter(Boolean).join(": ");
  }
  if (!candidate && input.text) {
    const lines = input.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^(?:do you want to proceed|esc to cancel|[❯›]?\s*\d+\.)/i.test(line));
    candidate = lines.slice(0, 2).join(" — ");
  }
  const summary = clip(redactPromptText(candidate || "Waiting on permission"));
  const auth = AUTH_COMMAND_RE.test(summary) || AUTH_COMMAND_RE.test(input.text ?? "") || showsDeviceLogin(input.text);
  const actionUrl = auth ? findSignInUrl(candidate) ?? findSignInUrl(input.text) : undefined;
  return { summary, auth, ...(actionUrl ? { actionUrl } : {}) };
}

/** The permission request a waiting flight shows the operator, while that request is open. */
export function openPermissionRequestId(
  flight: FlightRecord | undefined,
  read: (id: string) => CollaborationRecord | undefined,
): string | undefined {
  const id = flight?.metadata?.permissionRequestId;
  if (flight?.state !== "waiting" || typeof id !== "string" || !id) return undefined;
  const record = read(id);
  return record?.kind === "question" && record.state === "open" ? id : undefined;
}

/**
 * While its flight waits on an open permission request, a reply cannot end
 * the task: the harness is still showing the prompt. A final reply is recorded
 * as blocked on that request. A failed reply still ends the task.
 */
export function holdFinalReplyWhilePermissionOpen(message: MessageRecord, permissionRequestId: string | undefined): MessageRecord {
  const reply = completionReply(message);
  if (!permissionRequestId || reply?.kind !== "final" || reply.outcome === "failed") return message;
  return { ...message, metadata: { ...message.metadata, completionReply: { ...reply, kind: "blocked", held: "final",
    waitingOn: { kind: "permission", summary: "Waiting on permission", requestRef: permissionRequestId } } } };
}

/** The flight a blocked reply leaves: waiting on what the reply names. */
export function blockedFlight(flight: FlightRecord, message: MessageRecord): FlightRecord | undefined {
  const reply = completionReply(message);
  const waiting = reply?.kind === "blocked" ? parseReplyWaitingOn(reply.waitingOn) : undefined;
  if (!waiting || TERMINAL.includes(flight.state)) return undefined;
  const permissionRequestId = typeof flight.metadata?.permissionRequestId === "string" ? flight.metadata.permissionRequestId : undefined;
  // A device login prints its URL in the output the agent reports.
  const actionUrl = waiting.kind === "auth"
    ? waiting.actionUrl ?? findSignInUrl(waiting.summary) ?? findSignInUrl(message.body) : undefined;
  const waitingOn: FlightWaitingOn = {
    ...waiting,
    ...(actionUrl ? { actionUrl } : {}),
    ...(!waiting.requestRef && waiting.kind === "permission" && permissionRequestId ? { requestRef: permissionRequestId } : {}),
    since: message.createdAt,
    replyMessageId: message.id,
  };
  return { ...flight, state: "waiting", summary: `Waiting on ${KIND_LABEL[waiting.kind]}: ${waiting.summary}`,
    metadata: { ...flight.metadata, waitingOn } };
}

/** A progress reply after a blocked one says the work moved again. */
export function resumedFlight(flight: FlightRecord, message: MessageRecord): FlightRecord | undefined {
  if (completionReply(message)?.kind !== "progress" || TERMINAL.includes(flight.state)) return undefined;
  if (!flightWaitingOn(flight)?.replyMessageId) return undefined;
  const { waitingOn: _waitingOn, ...metadata } = flight.metadata ?? {};
  const permissionOpen = Boolean(flight.metadata?.waitingOnPermission);
  return { ...flight, state: permissionOpen ? "waiting" : "running", summary: permissionOpen ? "Waiting on permission" : message.body,
    metadata: permissionOpen ? { ...metadata, waitingOn: permissionWaitingOn(String(flight.metadata?.permissionRequestId), message.createdAt,
      flightPermissionRequest(flight)) } : metadata };
}

function permissionWaitingOn(requestId: string, since: number, detail?: PermissionWaitDetail): FlightWaitingOn {
  const kind = detail?.auth ? "auth" : "permission";
  const summary = detail?.summary?.trim() || (kind === "auth" ? "Waiting on sign-in" : "Waiting on permission");
  return {
    kind,
    summary: summary.slice(0, 500),
    requestRef: requestId,
    since,
    ...(detail?.actionUrl ? { actionUrl: detail.actionUrl } : {}),
  };
}

/**
 * The patch for a permission wait. Opening one records a typed waitingOn
 * unless a blocked reply set one; it replaces the one an earlier prompt left.
 * Resolving it clears a permission waitingOn for that request; any other
 * blocker stays.
 */
export function permissionWaitPatch(
  current: FlightRecord | undefined,
  state: "waiting" | "running",
  requestId: string | null,
  operatorActorId: string,
  now: number,
  detail?: PermissionWaitDetail,
): InvocationStatusPatch {
  const existing = flightWaitingOn(current);
  const metadata: MetadataMap = {
    permissionRequestId: requestId,
    permissionVersion: requestId ? (detail?.version ?? null) : null,
    permissionSummary: requestId ? (detail?.summary ?? null) : null,
    permissionSessionId: requestId ? (detail?.sessionId ?? null) : null,
    permissionDecisions: requestId && detail?.decisions ? [...detail.decisions] : null,
    permissionAuth: requestId ? Boolean(detail?.auth) : null,
    permissionActionUrl: requestId ? (detail?.actionUrl ?? null) : null,
    waitingOnPermission: Boolean(requestId),
    nextMoveOwnerId: requestId ? operatorActorId : null,
  };
  if (requestId) {
    const waitingOn = permissionWaitingOn(requestId, now, detail);
    if (!existing?.replyMessageId) metadata.waitingOn = waitingOn;
    const label = detail?.auth ? "Waiting on sign-in" : "Waiting on permission";
    const summary = detail?.summary && detail.summary !== "Waiting on permission"
      ? `${label}: ${detail.summary}`
      : label;
    return { state, summary, metadata };
  }
  const resolved = current?.metadata?.permissionRequestId;
  // A sign-in an agent reported without a request is not settled by some other prompt.
  const clears = (existing?.kind === "permission" || existing?.kind === "auth")
    && (existing.requestRef ? existing.requestRef === resolved : existing.kind === "permission");
  if (existing && !clears) return { state: "waiting", metadata };
  return { state, summary: "Permission wait resolved; continuing live session.",
    metadata: { ...metadata, ...(existing ? { waitingOn: undefined } : {}) } };
}

/**
 * The end of a harness turn does not finish a task its agent said is
 * blocked. Only a final reply, a failed reply, or a cancel ends it.
 */
export function holdBlockedFlight(previous: FlightRecord | undefined, next: FlightRecord): FlightRecord {
  const waitingOn = flightWaitingOn(previous);
  if (!previous || !waitingOn?.replyMessageId || TERMINAL.includes(previous.state)) return next;
  if (next.metadata?.completedByBrokerReply === true || next.state === "cancelled") return next;
  // The operator's Done settles the review the flight waited on.
  if (taskReadyOf(next)?.state === "done") return next;
  const turnEnded = next.state === "completed"
    || (next.state === "failed" && ["empty_reply", "empty_completed_output"].includes(String(next.metadata?.failureStage)));
  if (!turnEnded && next.state !== "running") return next;
  if (next.state === "running" && flightWaitingOn(next)?.replyMessageId !== waitingOn.replyMessageId) return next;
  const { resultReply: _result, failureStage: _failure, ...metadata } = next.metadata ?? {};
  return { ...next, state: "waiting", completedAt: undefined, output: undefined, error: undefined,
    summary: previous.summary, metadata: { ...metadata, waitingOn } };
}

/** One entry per tool, refuser and reason. */
export const sameFlightRefusal = (a: FlightPermissionRefusal, b: FlightPermissionRefusal) =>
  a.tool === b.tool && a.refusedBy === b.refusedBy && a.reason === b.reason;

/** A status update built from an older copy of the flight must not erase a refusal recorded meanwhile. */
export function keepFlightRefusals(previous: FlightRecord | undefined, next: FlightRecord): FlightRecord {
  const before = flightPermissionRefusals(previous);
  if (!before.length || next.metadata?.permissionRefusals === previous?.metadata?.permissionRefusals) return next;
  const merged = flightPermissionRefusals(next);
  for (const entry of before) {
    const index = merged.findIndex((other) => sameFlightRefusal(entry, other));
    if (index < 0) merged.push(entry);
    else if (entry.count > merged[index]!.count) merged[index] = entry;
  }
  return { ...next, metadata: { ...next.metadata, permissionRefusals: merged } };
}
