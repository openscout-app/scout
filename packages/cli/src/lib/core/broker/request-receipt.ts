/**
 * Requester-scoped lookup against the runtime's durable request-receipt ledger
 * (`GET /v1/request-receipts/:id?requesterId=...&operation=...`).
 *
 * Used to reconcile an ask whose HTTP acknowledgement dropped mid-flight and
 * to let `wait` resolve a caller-supplied or generated `requestId` without
 * launching a replacement ask.
 */
import {
  requestScoutBrokerJson,
  resolveEffectiveDeliverRequesterId,
  ScoutBrokerHttpError,
} from "@openscout/runtime/client";

import type { ScoutAskCommand, ScoutAskReceipt } from "./ask-types.ts";
import { directoryAgentSenderId, isOperatorSenderId } from "./sender.ts";
import type { ScoutFlightRecord } from "./transport.ts";

export type ScoutRequestReceiptOperation = "deliver" | "invoke";

export type RawBrokerRequestReceipt = {
  requesterId?: string;
  requestId?: string;
  operation?: string;
  state?: "unknown" | "done" | "retryable" | "failed";
  result?: unknown;
  failure?: {
    message?: string;
    code?: string;
    evidence?: string;
  };
};

export type ScoutRequestReceiptLookupResult =
  | {
      readonly state: "done";
      readonly receipt: ScoutAskReceipt;
      readonly flightId?: string;
      readonly invocationId?: string;
      readonly messageId?: string;
      readonly conversationId?: string;
      readonly targetAgentId?: string;
    }
  | {
      readonly state: "unknown";
    }
  | {
      readonly state: "failed" | "retryable";
      readonly message?: string;
      readonly code?: string;
    }
  | {
      readonly state: "absent";
    }
  | {
      readonly state: "unreachable";
      readonly error: unknown;
    };

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function receiptStateFromFlight(flight: ScoutFlightRecord | undefined): ScoutAskReceipt["state"] {
  if (!flight) return "queued";
  if (flight.state === "completed") return "completed";
  if (flight.state === "failed" || flight.state === "cancelled") return "failed";
  return "queued";
}

function mapDeliveryResultToAskReceipt(rawResult: unknown): {
  receipt: ScoutAskReceipt;
  flightId?: string;
  invocationId?: string;
  messageId?: string;
  conversationId?: string;
  targetAgentId?: string;
} | null {
  if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) {
    return null;
  }
  const result = rawResult as {
    accepted?: unknown;
    flight?: ScoutFlightRecord;
    flightId?: unknown;
    invocationId?: unknown;
    targetAgentId?: unknown;
    bindingRef?: unknown;
    sessionAlias?: unknown;
    conversation?: { id?: unknown };
    message?: { id?: unknown; conversationId?: unknown };
    workItem?: { id?: unknown };
    workPageUnavailable?: unknown;
  };
  const flight = result.flight && typeof result.flight === "object" ? result.flight : undefined;
  const flightId = nonEmptyString(flight?.id) ?? nonEmptyString(result.flightId);
  const invocationId = nonEmptyString(flight?.invocationId) ?? nonEmptyString(result.invocationId);
  const messageId = nonEmptyString(result.message?.id);
  const conversationId = nonEmptyString(result.conversation?.id) ?? nonEmptyString(result.message?.conversationId);
  const targetAgentId = nonEmptyString(flight?.targetAgentId) ?? nonEmptyString(result.targetAgentId);
  const workId = nonEmptyString(result.workItem?.id);
  const bindingRef = nonEmptyString(result.bindingRef);
  const sessionAlias = nonEmptyString(result.sessionAlias);
  const sessionId = typeof flight?.metadata?.targetSessionId === "string"
    ? nonEmptyString(flight.metadata.targetSessionId)
    : undefined;

  if (result.accepted !== true && !flightId && !invocationId && !messageId) {
    return null;
  }

  const state = receiptStateFromFlight(flight);
  const ids: ScoutAskReceipt["ids"] = {
    ...(targetAgentId ? { targetAgentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(invocationId ? { invocationId } : {}),
    ...(flightId ? { flightId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(workId ? { workId } : {}),
    ...(bindingRef ? { bindingRef } : {}),
    ...(sessionAlias ? { sessionAlias } : {}),
  };

  return {
    receipt: {
      ok: state !== "failed",
      state,
      ...(result.accepted === true ? { recording: "recorded" as const } : {}),
      ...(result.workPageUnavailable === true ? { workPageUnavailable: true } : {}),
      ids,
    },
    ...(flightId ? { flightId } : {}),
    ...(invocationId ? { invocationId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(targetAgentId ? { targetAgentId } : {}),
  };
}

export async function lookupScoutAskRequestReceipt(
  baseUrl: string,
  input: {
    readonly requestId: string;
    readonly requesterId: string;
    readonly operation?: ScoutRequestReceiptOperation;
    readonly signal?: AbortSignal;
  },
): Promise<ScoutRequestReceiptLookupResult> {
  const requestId = input.requestId.trim();
  const requesterId = input.requesterId.trim();
  if (!requestId || !requesterId) {
    return { state: "absent" };
  }
  const operation = input.operation ?? "deliver";
  const path = `/v1/request-receipts/${encodeURIComponent(requestId)}`
    + `?requesterId=${encodeURIComponent(requesterId)}`
    + `&operation=${encodeURIComponent(operation)}`;
  try {
    const payload = await requestScoutBrokerJson<{ receipt?: RawBrokerRequestReceipt | null }>(
      baseUrl,
      path,
      { signal: input.signal ?? AbortSignal.timeout(5_000) },
    );
    const record = payload?.receipt;
    if (!record || typeof record !== "object") {
      return { state: "absent" };
    }
    if (record.state === "done") {
      const mapped = mapDeliveryResultToAskReceipt(record.result);
      if (mapped) {
        return { state: "done", ...mapped };
      }
      return { state: "unknown" };
    }
    if (record.state === "unknown") {
      return { state: "unknown" };
    }
    if (record.state === "failed" || record.state === "retryable") {
      return {
        state: record.state,
        ...(nonEmptyString(record.failure?.message) ? { message: nonEmptyString(record.failure?.message) } : {}),
        ...(nonEmptyString(record.failure?.code) ? { code: nonEmptyString(record.failure?.code) } : {}),
      };
    }
    return { state: "absent" };
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && error.status === 404) {
      return { state: "absent" };
    }
    return { state: "unreachable", error };
  }
}

export async function recoverScoutAskRequestReceipt(
  baseUrl: string,
  input: {
    readonly requestId: string;
    readonly requesterId: string;
    readonly signal?: AbortSignal;
  },
): Promise<ScoutAskReceipt | null> {
  const lookup = await lookupScoutAskRequestReceipt(baseUrl, {
    ...input,
    operation: "deliver",
  });
  return lookup.state === "done" ? lookup.receipt : null;
}

/**
 * Resolve the effective requester actor ID that `POST /v1/deliver` uses for a
 * `ScoutAskCommand` (preferring the exact wire actor ID recorded when the
 * delivery ran, and otherwise evaluating the full delivery payload including
 * `execution.sandbox`, `execution.workload`, `body`, and attachments).
 */
export function resolveEffectiveAskRequesterId(
  brokerUrl: string,
  command: Pick<
    ScoutAskCommand,
    | "requestId"
    | "senderId"
    | "body"
    | "task"
    | "image"
    | "decisionImages"
    | "runContract"
    | "workItem"
    | "harness"
    | "model"
    | "reasoningEffort"
    | "placement"
    | "executionMode"
    | "workload"
    | "sandbox"
  >,
): string {
  const probeBody = {
    ...(command.requestId ? { requestId: command.requestId } : {}),
    caller: { actorId: command.senderId },
    body: command.body,
    ...(command.task ? { task: command.task } : {}),
    ...(command.image ? { image: command.image } : {}),
    ...(command.decisionImages?.length ? { decisionImages: command.decisionImages } : {}),
    ...(command.runContract ? { runContract: command.runContract } : {}),
    ...(command.workItem ? { workItem: command.workItem } : {}),
    ...(!command.task?.fyi && !command.task?.ref
      ? {
          execution: {
            ...(command.harness ? { harness: command.harness } : {}),
            ...(command.model?.trim() ? { model: command.model.trim() } : {}),
            ...(command.reasoningEffort?.trim() ? { reasoningEffort: command.reasoningEffort.trim() } : {}),
            ...(command.placement ? { placement: command.placement } : {}),
            ...(command.executionMode ? { executionMode: command.executionMode } : {}),
            ...(command.workload ? { workload: command.workload } : {}),
            ...(command.sandbox ? { sandbox: command.sandbox } : {}),
          },
        }
      : {}),
  };
  return resolveEffectiveDeliverRequesterId(brokerUrl, command.senderId, probeBody);
}

/**
 * Resolve ordered requester ID candidates for looking up a `requestId` receipt
 * during `wait`: the primary effective requester ID first, followed by the
 * exact unsigned operator replacement when `claimedActorId` is an operator
 * claim (covering asks sent unsigned because of `sandbox`, `workload`, or
 * payload size from a signed terminal).
 */
export function resolveWaitReceiptRequesterCandidates(
  brokerUrl: string,
  claimedActorId: string,
  currentDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const primary = resolveEffectiveDeliverRequesterId(brokerUrl, claimedActorId);
  if (!isOperatorSenderId(claimedActorId)) {
    return primary ? [primary] : [];
  }
  const policyReplacement = resolveEffectiveDeliverRequesterId(
    brokerUrl,
    claimedActorId,
    undefined,
    { forceUnsigned: true },
  );
  const unsignedReplacement = policyReplacement !== claimedActorId
    ? policyReplacement
    : directoryAgentSenderId(currentDirectory, env);
  return [...new Set([primary, unsignedReplacement].filter(Boolean))];
}
