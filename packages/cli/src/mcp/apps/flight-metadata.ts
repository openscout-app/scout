import { flightSessionTrace, flightWaitingOn } from "@openscout/protocol";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import { metadataStringValue } from "../target-text.ts";

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const asOptionalNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** What a flight's metadata says about who runs it, where, and what it waits on. */
export function extractFlightRuntimeMetadata(flight: ScoutFlightRecord) {
  const meta = isPlainObject(flight.metadata) ? flight.metadata : {};
  const trace = flightSessionTrace(meta as Parameters<typeof flightSessionTrace>[0]);
  const lastTrace = trace.at(-1);
  const dispatchAck = isPlainObject(meta.dispatchAck) ? meta.dispatchAck : null;
  const dispatchOutcome = isPlainObject(meta.dispatchOutcome) ? meta.dispatchOutcome : null;
  const waitingOn = isPlainObject(meta.waitingOn) ? meta.waitingOn : null;
  const blocked = flightWaitingOn({ metadata: meta } as Parameters<typeof flightWaitingOn>[0]);
  const returnAddress = isPlainObject(meta.returnAddress) ? meta.returnAddress : null;

  const rawTargetSession = metadataStringValue(meta, "targetSessionId");
  const nonPlaceholderTargetSession =
    rawTargetSession && !rawTargetSession.startsWith("session-") ? rawTargetSession : null;
  const rawRuntime = metadataStringValue(meta, "runtime");
  const runtimeParts = rawRuntime ? rawRuntime.split("/").map((part) => part.trim()).filter(Boolean) : [];
  const runtimeHarness = runtimeParts[0] || null;
  const runtimeModel = runtimeParts[1] || null;

  return {
    sessionId: lastTrace?.sessionId
      ?? metadataStringValue(dispatchAck ?? undefined, "sessionId")
      ?? metadataStringValue(meta, "sessionId")
      ?? nonPlaceholderTargetSession,
    endpointId: metadataStringValue(dispatchAck ?? undefined, "endpointId"),
    nodeId: metadataStringValue(dispatchAck ?? undefined, "nodeId") ?? metadataStringValue(meta, "targetNodeId"),
    harness: lastTrace?.harness
      ?? metadataStringValue(dispatchAck ?? undefined, "harness")
      ?? metadataStringValue(meta, "harness")
      ?? metadataStringValue(meta, "targetHarness")
      ?? metadataStringValue(meta, "requestedHarness")
      ?? runtimeHarness,
    model: metadataStringValue(dispatchAck ?? undefined, "model")
      ?? metadataStringValue(meta, "model")
      ?? metadataStringValue(meta, "requestedModel")
      ?? runtimeModel,
    lastActivityAt: asOptionalNumber(meta.lastEvidenceAt)
      ?? asOptionalNumber(meta.lastActivityAt)
      ?? asOptionalNumber(lastTrace?.lastAcknowledgedAt)
      ?? asOptionalNumber(dispatchAck?.acknowledgedAt),
    acknowledgedAt: asOptionalNumber(dispatchAck?.acknowledgedAt) ?? asOptionalNumber(lastTrace?.startedAt),
    workId: metadataStringValue(meta, "workId") ?? metadataStringValue(meta, "collaborationRecordId"),
    conversationId: metadataStringValue(meta, "conversationId")
      ?? metadataStringValue(returnAddress ?? undefined, "conversationId"),
    waitingOnKind: blocked?.kind ?? null,
    waitingOnSince: blocked?.since ?? asOptionalNumber(waitingOn?.since),
    waitingOnLabel: blocked?.summary
      ?? metadataStringValue(waitingOn ?? undefined, "label")
      ?? metadataStringValue(waitingOn ?? undefined, "reason"),
    dispatchReason: metadataStringValue(dispatchOutcome ?? undefined, "reason")
      ?? metadataStringValue(dispatchOutcome ?? undefined, "status"),
  };
}
