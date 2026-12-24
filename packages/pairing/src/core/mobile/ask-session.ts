import { statfs } from "node:fs/promises";
import { basename } from "node:path";
import { isSessionReplyHarness, scoutSessionReplyTarget, validateScoutSessionReplyResult } from "@openscout/runtime/client";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import { canonicalSessionHarness } from "../../shared/session-route-ref.ts";
import { sessionAttachmentReference } from "../pairing/runtime/bridge/fileserver.ts";
// Reply from the phone to a harness session Scout did not start (seen in the
// transcript tail: session id, harness, cwd). A session open somewhere gets
// the words where it runs — its Herdr pane, its Orca terminal, its tmux pane, or its terminal tab
// (see @openscout/runtime/harnesses). Only a session nothing holds is resumed, as an
// exact-session ask. Replies never split off into a fork or a background copy.

import type { ScoutDeliverResponse, ScoutSessionInputReceipt } from "@openscout/protocol";

import type { ScoutAskResult, askScoutQuestion, lookupScoutAskReceipt } from "../broker/service.ts";

/**
 * Immutable requester namespace for attachment-bearing mobile session replies.
 * Never derive this from the configurable operator display name: renaming the
 * operator before a 6-hour attachment expiry must not shift receipt lookup into
 * a different requester namespace.
 */
export const MOBILE_ATTACHMENT_SESSION_SENDER_ID = "operator";

export type MobileAskSessionInput = {
  sessionId: string;
  harness?: string | null;
  cwd?: string | null;
  body: string;
  attachmentIds?: string[];
  clientMessageId?: string | null;
};

export type MobileAskSessionResult =
  | {
      ok: true;
      /**
       * "resumed" when the reply reached the session itself — typed into the
       * place it runs (see `delivery`) or resumed because nothing held it.
       * "forked" only from an older broker path; this route no longer forks.
       */
      mode: "resumed" | "forked";
      /** "in_place" when the words were typed into the live session. */
      delivery?: "in_place" | "resumed";
      /** How it got in: herdr, orca, tmux, t3, claude-channel, scout-computer (formerly lattices) or scout-app. */
      via?: ScoutSessionInputReceipt["via"];
      /** Where, in the operator's words: "Herdr scout · w1:p1". */
      location?: string;
      /** The session the reply actually went to (the fork's id when forked). */
      sessionId: string;
      /** The session the phone asked for. */
      sourceSessionId: string;
      conversationId?: string;
      flightId?: string;
      messageId?: string;
    }
  | { ok: false; code: string; message: string; requestProvenUnaccepted?: boolean };

export type MobileAskSessionDeps = {
  ask: typeof askScoutQuestion;
  lookupReceipt?: typeof lookupScoutAskReceipt;
  senderId: string;
  /** Sender context when the phone sends no cwd. */
  fallbackCurrentDirectory?: string;
  /** Recorded on the ask; defaults to the phone. */
  source?: string;
  /**
   * Free bytes on the volume that holds the broker's databases, or null when
   * it cannot be read. Lets an unreachable broker be explained instead of
   * reported as stopped.
   */
  freeDiskBytes?: () => Promise<number | null>;
};

/**
 * Below this much free space, an unreachable broker is most likely failing its
 * writes. The broker's own write reserve is 256 MB; this is wider because free
 * space moves under a full disk faster than the broker samples it.
 */
const LOW_DISK_BYTES = 1024 * 1024 * 1024;

export async function scoutStateFreeDiskBytes(): Promise<number | null> {
  try {
    const disk = await statfs(resolveOpenScoutSupportPaths().controlHome);
    return disk.bavail * disk.bsize;
  } catch {
    return null;
  }
}

/** The broker did not answer. Say why when this host can tell. */
async function brokerUnreachableRefusal(deps: MobileAskSessionDeps): Promise<MobileAskSessionResult> {
  let free: number | null = null;
  try { free = (await deps.freeDiskBytes?.()) ?? null; } catch { free = null; }
  return mobileAskSessionRefusal(free !== null && free < LOW_DISK_BYTES ? "host_disk_full" : "broker_unavailable");
}

/** The broker answered, but refused new work because its disk is below the write reserve. */
function isBrokerDiskRefusal(detail: string): boolean {
  return detail.includes("broker_busy") && detail.includes("disk space");
}

const REFUSAL_MESSAGES: Record<string, string> = {
  attachment_unavailable: "An upload expired or is missing on this host. Check the thread before attaching the file again.",
  empty_body: "Type a reply before sending.",
  request_id_required: "Update the app on this device before sending this reply.",
  session_input_unsupported: "Update Scout on this Mac before sending replies into open sessions.",
  delivery_unconfirmed: "Scout could not confirm whether this reply was submitted. Keep this reply and retry it here.",
  request_outcome_unknown: "This reply may have been submitted. Keep this reply while Scout checks the outcome; do not send a new copy.",
  broker_unavailable: "Scout on this Mac didn't answer, so nothing was sent. It may be restarting; send again in a moment.",
  host_disk_full: "This Mac is almost out of disk space, so Scout couldn't take the reply and nothing was sent. Free up space on the Mac, then send again.",
  session_unknown: "Scout couldn't find this session on this Mac.",
  session_ambiguous_harness: "More than one kind of session uses this id, so nothing was sent.",
  session_ambiguous: "This session is open in more than one place, so nothing was sent.",
  session_cwd_conflict: "This session belongs to a different folder than the one sent with the reply.",
  session_not_resumable: "This session can't be continued from Scout.",
  session_live_unbound: "This session is open in a terminal Scout can't reach (not in Herdr, Orca, tmux, or a Terminal or iTerm2 tab Scout Computer can type into), so nothing was sent.",
  session_live_fork_unsupported: "This Codex session is open in another app. Close it there, then send again.",
  session_runtime_unobserved: "Scout couldn't check whether this session is still open, so nothing was sent.",
  session_wake_failed: "Scout couldn't start this session, so nothing was sent.",
  session_fork_unroutable: "Scout couldn't start a copy of this session, so nothing was sent.",
  session_blocked: "This session is waiting on a prompt in its terminal. Answer that first, then send again.",
  busy: "This session is busy right now, so nothing was sent. Send again when it finishes.",
  activity_unknown: "Scout couldn't tell whether this session is idle right now, so nothing was sent. Send again in a moment.",
  sandbox_reuse_refused: "This session’s sandbox policy prevents Scout from reopening it. Nothing was sent.",
  sandbox_session_input_denied: "This session runs under a sandbox policy, so direct host input was refused and nothing was sent.",
  in_place_failed: "Scout could not confirm whether input reached this session. Keep this reply; do not send a new copy.",
  scout_app_unavailable: "This session is open in the ChatGPT app. Send the reply there, or use Scout's draft mode on this Mac; nothing was sent.",
  scout_app_accessibility: "Scout.app has no Accessibility permission. Use draft mode on this Mac and send manually; nothing was sent.",
  delivery_failed: "Scout couldn't deliver this reply.",
};

export function mobileAskSessionRefusal(
  code: string,
  options?: { requestProvenUnaccepted?: boolean },
): { ok: false; code: string; message: string; requestProvenUnaccepted?: boolean } {
  return {
    ok: false,
    code,
    message: REFUSAL_MESSAGES[code] ?? REFUSAL_MESSAGES.delivery_failed!,
    ...(options?.requestProvenUnaccepted ? { requestProvenUnaccepted: true } : {}),
  };
}

function sessionReplyResultFromAsk(
  expected: { sessionId: string; harness: ScoutSessionInputReceipt["harness"] },
  result: ScoutAskResult,
): MobileAskSessionResult {
  const { sessionId, harness } = expected;
  if (!result.usedBroker) return mobileAskSessionRefusal("broker_unavailable");
  if (!result.conversationId || result.unresolvedTarget !== undefined) {
    const diagnostic = result.targetDiagnostic;
    const code = diagnostic && "sessionWakeReason" in diagnostic && diagnostic.sessionWakeReason
      ? diagnostic.sessionWakeReason
      : "delivery_failed";
    return mobileAskSessionRefusal(code, { requestProvenUnaccepted: result.requestProvenUnaccepted });
  }

  let submission;
  try { submission = validateScoutSessionReplyResult({ sessionId, harness }, result); }
  catch { return mobileAskSessionRefusal("delivery_unconfirmed"); }
  if (submission.kind === "in_place") {
    const submitted = submission.receipt;
    return { ok: true, mode: "resumed", delivery: "in_place", via: submitted.via, location: submitted.location,
      sessionId, sourceSessionId: sessionId, conversationId: result.conversationId, messageId: result.messageId };
  }
  const deliveredSessionId = submission.sessionId;
  return {
    ok: true,
    mode: deliveredSessionId === sessionId ? "resumed" : "forked",
    delivery: "resumed",
    sessionId: deliveredSessionId,
    sourceSessionId: sessionId,
    conversationId: result.conversationId,
    ...(result.flight?.id ? { flightId: result.flight.id } : {}),
    ...(result.messageId ? { messageId: result.messageId } : {}),
  };
}

const inFlightSessionReplies = new Map<string, number>();

function matchesExpiredAttachmentDelivery(
  expected: {
    sessionId: string;
    harness: ScoutSessionInputReceipt["harness"];
    body: string;
    attachmentIds: string[];
    clientMessageId: string;
  },
  delivery: Extract<ScoutDeliverResponse, { kind: "delivery" }>,
): boolean {
  const messageBody = delivery.message?.body;
  if (typeof messageBody !== "string") return false;
  const recordedClientMessageId = delivery.message?.metadata?.clientMessageId;
  if (typeof recordedClientMessageId === "string" && recordedClientMessageId !== expected.clientMessageId) {
    return false;
  }
  const expectedPrefix = `${expected.body || "Review the attached files."}\nAttached files on this host:\n`;
  if (!messageBody.startsWith(expectedPrefix)) return false;
  const refLines = messageBody.slice(expectedPrefix.length).split("\n");
  if (refLines.length !== expected.attachmentIds.length) return false;
  for (let i = 0; i < expected.attachmentIds.length; i++) {
    const id = expected.attachmentIds[i]!;
    if (!/^att-[a-f0-9-]{36}$/.test(id)) return false;
    let parsed: unknown;
    try { parsed = JSON.parse(refLines[i]!); } catch { return false; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const path = (parsed as { path?: unknown }).path;
    if (typeof path !== "string" || basename(path) !== id) return false;
  }
  const inputSubmitted = delivery.receipt?.inputSubmitted;
  if (inputSubmitted) {
    return inputSubmitted.sessionId === expected.sessionId && inputSubmitted.harness === expected.harness;
  }
  const recordedSessionId = delivery.message?.metadata?.targetSessionId;
  const sessionMatches = delivery.receipt?.targetLabel === `session:${expected.sessionId}`
    || delivery.targetSessionId === expected.sessionId
    || recordedSessionId === expected.sessionId;
  if (!sessionMatches) return false;
  const flatSuffix = `-${expected.sessionId}`;
  const flatHarness = typeof delivery.targetAgentId === "string"
    && delivery.targetAgentId.startsWith("flat-")
    && delivery.targetAgentId.endsWith(flatSuffix)
    ? delivery.targetAgentId.slice("flat-".length, -flatSuffix.length)
    : undefined;
  const recordedHarness = typeof delivery.flight?.metadata?.harness === "string"
    ? delivery.flight.metadata.harness
    : typeof delivery.message?.metadata?.targetHarness === "string"
    ? delivery.message.metadata.targetHarness
    : flatHarness;
  // Require positive harness evidence; never replay when harness provenance is absent.
  if (!recordedHarness || recordedHarness !== expected.harness) return false;
  return true;
}

export async function askMobileHarnessSession(
  input: MobileAskSessionInput,
  deps: MobileAskSessionDeps,
): Promise<MobileAskSessionResult> {
  const sessionId = input.sessionId.trim();
  const harness = canonicalSessionHarness(input.harness) ?? "";
  const originalBody = input.body.trim();
  let body = originalBody;
  if (!body && !input.attachmentIds?.length) return mobileAskSessionRefusal("empty_body");
  if (!sessionId) return mobileAskSessionRefusal("session_unknown");

  const clientMessageId = input.clientMessageId?.trim();
  if (!clientMessageId) return mobileAskSessionRefusal("request_id_required");
  if (!isSessionReplyHarness(harness)) return mobileAskSessionRefusal("session_not_resumable");
  const cwd = input.cwd?.trim() || undefined;
  const target = scoutSessionReplyTarget(sessionId, harness);
  const inFlightKey = `${deps.senderId}\0${clientMessageId}`;
  if (input.attachmentIds?.length) {
    const references = input.attachmentIds.map(sessionAttachmentReference);
    if (references.includes(null)) {
      if ((inFlightSessionReplies.get(inFlightKey) ?? 0) > 0) {
        return mobileAskSessionRefusal("request_outcome_unknown");
      }
      if (deps.lookupReceipt) {
        let lookup;
        try {
          lookup = await deps.lookupReceipt({
            senderId: deps.senderId,
            clientMessageId,
            target,
            currentDirectory: cwd ?? deps.fallbackCurrentDirectory,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const code = ["request_id_required", "session_input_unsupported", "request_outcome_unknown"]
            .find(candidate => detail.includes(candidate));
          return mobileAskSessionRefusal(code ?? "delivery_unconfirmed");
        }
        if (!lookup.usedBroker) return brokerUnreachableRefusal(deps);
        if (lookup.state !== "done") {
          if (lookup.state === "failed") {
            return mobileAskSessionRefusal("attachment_unavailable", { requestProvenUnaccepted: true });
          }
          return mobileAskSessionRefusal("request_outcome_unknown");
        }
        if (lookup.delivery.kind !== "delivery") {
          return mobileAskSessionRefusal("attachment_unavailable", { requestProvenUnaccepted: true });
        }
        if (!matchesExpiredAttachmentDelivery({
          sessionId,
          harness,
          body: originalBody,
          attachmentIds: input.attachmentIds,
          clientMessageId,
        }, lookup.delivery)) {
          return mobileAskSessionRefusal("request_outcome_unknown");
        }
        return sessionReplyResultFromAsk({ sessionId, harness }, lookup.result);
      }
      return mobileAskSessionRefusal("attachment_unavailable");
    }
    body = [body || "Review the attached files.", "Attached files on this host:", ...references].join("\n");
  }

  // The broker reserves one durable command before typing or resuming.
  let result: ScoutAskResult;
  inFlightSessionReplies.set(inFlightKey, (inFlightSessionReplies.get(inFlightKey) ?? 0) + 1);
  try {
    result = await deps.ask({
      senderId: deps.senderId,
      target,
      body,
      sessionDelivery: "in_place_or_resume",
      clientMessageId,
      // Preserve legacy text-only request fingerprints across upgrades; only the
      // new attachment-bearing path records targetHarness for resumed replay verification.
      ...(input.attachmentIds?.length ? { messageMetadata: { targetHarness: harness } } : {}),
      // Sender-context only: the broker wakes the session in the cwd recorded
      // in its own transcript, not this directory.
      currentDirectory: cwd ?? deps.fallbackCurrentDirectory,
      source: deps.source ?? "scout-mobile",
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Admission is refused before the broker reserves the command, so nothing was taken.
    if (isBrokerDiskRefusal(detail)) return mobileAskSessionRefusal("host_disk_full");
    const code = ["request_id_required", "session_input_unsupported", "request_outcome_unknown"]
      .find(candidate => detail.includes(candidate));
    return mobileAskSessionRefusal(code ?? "delivery_unconfirmed");
  } finally {
    const remaining = (inFlightSessionReplies.get(inFlightKey) ?? 1) - 1;
    if (remaining <= 0) inFlightSessionReplies.delete(inFlightKey);
    else inFlightSessionReplies.set(inFlightKey, remaining);
  }

  if (!result.usedBroker) return brokerUnreachableRefusal(deps);
  return sessionReplyResultFromAsk({ sessionId, harness }, result);
}
