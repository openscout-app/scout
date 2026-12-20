export { startOtlpReceiver, type OtlpReceiverOptions } from "./receiver.js";
export { isBrokerOtlpEnabled, startBrokerOtlpReceiver, type OtlpReceiverHandle } from "./broker-lifecycle.js";
export { OtlpObservationStore } from "./store.js";
export {
  aggregateByHarness,
  inferOtlpHarness,
  listObservedSessions,
  querySessionEvents,
  type OtlpHarnessAggregate,
  type OtlpObservedSessionSummary,
  type OtlpSessionEventsOptions,
  type OtlpStructuredEvent,
  type OtlpTokenTotals,
} from "./query.js";
export { DEFAULT_OTLP_PORT, OTLP_HOST, otlpPaths, otlpDefaults, resolveOtlpLimits, resolveOtlpPort, otlpBaseUrl, type OtlpLimits } from "./config.js";
export type { OtlpObservation, OtlpSignal } from "./sanitize.js";
// the wire codec alone (strict JSON + protobuf decode, no sanitizing): for receivers that keep their own policy
export { decodeOtlpRequest, encodeOtlpResponse, OtlpDecodeError, type OtlpEncoding } from "./codec.js";
