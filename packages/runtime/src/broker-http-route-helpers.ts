/** Checks and error responses shared by the broker HTTP route modules. */
import { TaskClosedError } from "@openscout/protocol";
import { HostLaunchDeferred } from "./host-launch-admission.js";
import { BrokerBusyError } from "./broker-storage-pressure.js";
import { brokerAttributionRequiresOperator } from "./broker-attribution.js";
import { ProvenRequestFailure } from "./broker-request-receipts.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { badRequest as writeBadRequest, json } from "./broker-http-helpers.js";

export function isLocalReviewOperator(request: RuntimeHttpRequestLike): boolean {
  const context = request.transportContext;
  return !!context && brokerAttributionRequiresOperator(context)
    && !context.guest && !context.scoped && !context.peer
    && request.headers.origin === undefined && request.headers["x-openscout-forwarded-node-id"] === undefined;
}

export function badRequest(response: RuntimeHttpResponseLike, error: unknown): void {
  if (error instanceof TaskClosedError) json(response, 409, { ...error.toJSON(), detail: error.message });
  else if (error instanceof ProvenRequestFailure) json(response, 409, { error: error.code, detail: error.message, evidence: error.evidence });
  else if (error instanceof HostLaunchDeferred) json(response, 503, { error: error.code, retryable: true, retryAt: error.retryAt, detail: error.message });
  else if (error instanceof BrokerBusyError) json(response, 503, { error: error.code, retryable: true, detail: error.message });
  else writeBadRequest(response, error);
}
