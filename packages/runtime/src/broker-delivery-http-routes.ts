/** Inbox, delivery attempts, durable actions and request receipts. */
import type {
  DeliveryIntent,
  DurableAction,
  InboxAckRequest,
  InboxClaimRequest,
  InboxNackRequest,
} from "@openscout/protocol";
import { brokerAttributionFor, brokerPersonActorIds } from "./broker-attribution.js";
import { parseInboxReasons, parseInboxStatuses } from "./broker-control-stream-service.js";
import type {
  DeliveryAttemptBody,
  DeliveryClaimBody,
  DeliveryStatusBody,
} from "./broker-delivery-http-service.js";
import type { DurableActionHeartbeatBody } from "./broker-durable-action-http-service.js";
import { json, notFound, parseLimit, readRequestBody } from "./broker-http-helpers.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

export async function handleInboxRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { brokerService, deliveryHttpService, controlStreams } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/inbox") {
    try {
      json(response, 200, await deliveryHttpService.readInboxItems({
        targetId: url.searchParams.get("targetId"),
        statuses: parseInboxStatuses(url),
        reasons: parseInboxReasons(url),
        limit: parseLimit(url),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/inbox/stream") {
    try {
      const snapshot = await deliveryHttpService.readInboxSnapshot({
        targetId: url.searchParams.get("targetId"),
        statuses: parseInboxStatuses(url),
        reasons: parseInboxReasons(url),
        limit: parseLimit(url),
      });
      controlStreams.addInboxStream({
        request,
        response,
        targetId: snapshot.targetId,
        snapshot,
      });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/inbox/claim") {
    try {
      const body = await readRequestBody<InboxClaimRequest>(request);
      json(response, 200, await deliveryHttpService.claimInboxItem(body));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/inbox/ack") {
    try {
      const body = await readRequestBody<InboxAckRequest>(request);
      const result = await deliveryHttpService.acknowledgeInboxItem(body);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/inbox/nack") {
    try {
      const body = await readRequestBody<InboxNackRequest>(request);
      const result = await deliveryHttpService.nackInboxItem(body);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/deliveries") {
    json(response, 200, deliveryHttpService.listDeliveries({
      limit: parseLimit(url),
      transport: (url.searchParams.get("transport") as DeliveryIntent["transport"] | null) ?? undefined,
      status: (url.searchParams.get("status") as DeliveryIntent["status"] | null) ?? undefined,
      targetId: url.searchParams.get("targetId"),
      messageId: url.searchParams.get("messageId"),
      reason: url.searchParams.get("reason"),
    }));
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/deliveries/claim") {
    try {
      const body = await readRequestBody<DeliveryClaimBody>(request);
      json(response, 200, await deliveryHttpService.claimDelivery(body));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/delivery-attempts") {
    try {
      json(response, 200, deliveryHttpService.listDeliveryAttempts(url.searchParams.get("deliveryId")));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  const invocationLifecycleMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/invocations\/([^/]+)\/lifecycle$/)
    : null;
  if (invocationLifecycleMatch) {
    const invocationId = decodeURIComponent(invocationLifecycleMatch[1] ?? "");
    const lifecycle = await brokerService.readInvocationLifecycle?.({ invocationId });
    if (!lifecycle) {
      notFound(response);
      return true;
    }
    json(response, 200, lifecycle);
    return true;
  }

  return false;
}

export async function handleDeliveryAttemptRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deliveryHttpService, durableActionHttpService } = ctx.services;

  if (method === "POST" && url.pathname === "/v1/delivery-attempts") {
    try {
      const attempt = await readRequestBody<DeliveryAttemptBody>(request);
      json(response, 200, await deliveryHttpService.recordDeliveryAttempt(attempt));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/durable-actions") {
    try {
      const action = await readRequestBody<DurableAction>(request);
      json(response, 200, await durableActionHttpService.recordAction(action));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleDeliveryStatusAndReceiptRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access } = ctx;
  const {
    runtime,
    deliveryHttpService,
    durableActionHttpService,
    deliveryAcceptanceService,
    requestReceipts,
    currentAttributionSnapshot,
  } = ctx.services;
  const durableActionHeartbeatMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/durable-actions\/([^/]+)\/heartbeat$/)
    : null;

  if (durableActionHeartbeatMatch) {
    try {
      const actionId = decodeURIComponent(durableActionHeartbeatMatch[1] ?? "");
      const body = await readRequestBody<DurableActionHeartbeatBody>(request);
      const result = await durableActionHttpService.heartbeat(actionId, body);
      json(response, result.status, result.body);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/deliveries/status") {
    try {
      const body = await readRequestBody<DeliveryStatusBody>(request);
      json(response, 200, await deliveryHttpService.updateDeliveryStatus(body));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  const closeReceiptMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/request-receipts\/([^/]+)\/close-unaccepted$/)
    : null;
  if (closeReceiptMatch) {
    if (request.transportContext?.guest) { json(response, 403, { error: "access_denied" }); return true; }
    if (access.restricted()) { json(response, 403, { error: "forbidden" }); return true; }
    try {
      const key = decodeURIComponent(closeReceiptMatch[1]!);
      const body = await readRequestBody<{
        requesterId?: string;
        operation?: string;
        code?: string;
        message?: string;
        evidence?: string;
      }>(request);
      const operation = typeof body?.operation === "string" && body.operation.trim() ? body.operation.trim() : "deliver";
      const code = typeof body?.code === "string" && body.code.trim() ? body.code.trim() : "attachment_unavailable";
      const message = typeof body?.message === "string" && body.message.trim() ? body.message.trim() : code;
      const evidence = typeof body?.evidence === "string" && body.evidence.trim() ? body.evidence.trim() : "closed_unaccepted";
      const snapshot = currentAttributionSnapshot();
      const attribution = brokerAttributionFor({
        claimedActorId: typeof body?.requesterId === "string" ? body.requesterId : undefined,
        context: request.transportContext,
        personActorIds: brokerPersonActorIds(snapshot),
      });
      const requesterId = attribution.actorId;
      const reconcile = async (): Promise<unknown | null> => {
        const snap = currentAttributionSnapshot();
        if (operation === "deliver") {
          const recovered = await deliveryAcceptanceService.recoverReceipt?.(requesterId, key);
          if (recovered) return recovered;
          const messageRec = Object.values(snap.messages ?? {}).find(m => m.actorId === requesterId && m.metadata?.requestId === key);
          const invocation = messageRec && Object.values(snap.invocations ?? {}).find(i => i.messageId === messageRec.id);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          const conversation = messageRec && snap.conversations[messageRec.conversationId];
          if (messageRec && conversation && (flight || messageRec.metadata?.requestIntent === "tell")) {
            return {
              kind: "delivery", accepted: true, conversation, message: messageRec,
              ...(flight ? { flight, targetAgentId: flight.targetAgentId } : {}),
            };
          }
        } else if (operation === "invoke") {
          const invocation = Object.values(snap.invocations ?? {}).find(i => i.requesterId === requesterId && i.requestId === key);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          if (invocation && flight) {
            return { accepted: true, invocationId: invocation.id, flightId: flight.id, targetAgentId: flight.targetAgentId, state: flight.state, flight };
          }
        }
        return null;
      };
      const receipt = await requestReceipts.closeIfAbsent(requesterId, key, operation, { message, code, evidence }, reconcile);
      json(response, 200, { receipt });
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (method === "GET" && url.pathname.startsWith("/v1/request-receipts/")) {
    try {
      const key = decodeURIComponent(url.pathname.slice("/v1/request-receipts/".length));
      const requesterId = url.searchParams.get("requesterId") || "";
      const operation = url.searchParams.get("operation") || "deliver";
      let receipt = await requestReceipts.get(requesterId, key, operation);
      // The broker can die after committing canonical work but before saving its
      // receipt. Recover only from positive evidence; absence never authorizes replacement.
      if (receipt?.state === "unknown") {
        const snapshot = currentAttributionSnapshot();
        if (operation === "deliver") {
          const recovered = await deliveryAcceptanceService.recoverReceipt?.(requesterId, key);
          if (recovered) receipt = await requestReceipts.recover(requesterId, key, operation, recovered);
          const message = Object.values(snapshot.messages ?? {}).find(m => m.actorId === requesterId && m.metadata?.requestId === key);
          const invocation = message && Object.values(snapshot.invocations ?? {}).find(i => i.messageId === message.id);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          const conversation = message && snapshot.conversations[message.conversationId];
          if (!recovered && message && conversation && (flight || message.metadata?.requestIntent === "tell")) {
            receipt = await requestReceipts.recover(requesterId, key, operation, {
              kind: "delivery", accepted: true, conversation, message,
              ...(flight ? { flight, targetAgentId: flight.targetAgentId } : {}),
            });
          }
        } else if (operation === "invoke") {
          const invocation = Object.values(snapshot.invocations ?? {}).find(i => i.requesterId === requesterId && i.requestId === key);
          const flight = invocation && runtime.flightForInvocation(invocation.id);
          if (invocation && flight) receipt = await requestReceipts.recover(requesterId, key, operation,
            { accepted: true, invocationId: invocation.id, flightId: flight.id, targetAgentId: flight.targetAgentId, state: flight.state, flight });
        }
      }
      json(response, 200, { receipt });
    } catch (error) { badRequest(response, error); }
    return true;
  }

  return false;
}
