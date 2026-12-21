import type {
  CreateOperatorNotificationInput,
  OperatorNotificationDestination,
  OperatorNotificationStatus,
} from "@openscout/protocol";

import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json, readRequestBody } from "./broker-http-helpers.js";
import {
  ackOperatorNotification,
  dispatchOperatorNotification,
  getOperatorNotification,
  listOperatorNotifications,
  OPERATOR_NOTIFICATION_DESTINATIONS,
  type DispatchOperatorNotificationResult,
} from "./operator-notification-store.js";

const DESTINATION_SET = new Set<string>(OPERATOR_NOTIFICATION_DESTINATIONS);
const STATUS_FILTER_SET = new Set(["unread", "read", "acted", "archived", "dismissed", "open", "all"]);
const MAX_NOTIFY_BODY_BYTES = 128 * 1024;

export interface OperatorNotificationHttpDeps {
  dispatch?: (input: CreateOperatorNotificationInput) => Promise<DispatchOperatorNotificationResult>;
  onNotificationCreated?: (result: DispatchOperatorNotificationResult) => void;
}

function rejectIfUntrustedRemote(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  allowOperatorRemote: boolean,
): boolean {
  if (
    request.headers.origin !== undefined ||
    request.headers["x-openscout-forwarded-node-id"] !== undefined
  ) {
    json(response, 403, { error: "notification_forbidden" });
    return true;
  }
  const ctx = request.transportContext;
  if (!ctx) {
    json(response, 403, { error: allowOperatorRemote ? "notification_forbidden" : "notification_local_only" });
    return true;
  }
  if (ctx.guest || ctx.scoped) {
    json(response, 403, { error: "notification_forbidden" });
    return true;
  }
  if (ctx.transport === "remote") {
    if (!allowOperatorRemote) {
      json(response, 403, { error: "notification_local_only" });
      return true;
    }
    if (!ctx.operator || !ctx.peer) {
      json(response, 403, { error: "notification_forbidden" });
      return true;
    }
  } else if (!allowOperatorRemote && ctx.peer) {
    json(response, 403, { error: "notification_local_only" });
    return true;
  }
  return false;
}

export async function handleOperatorNotificationRoute(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  deps: OperatorNotificationHttpDeps = {},
): Promise<boolean> {
  const method = (request.method ?? "GET").toUpperCase();

  if (method === "POST" && url.pathname === "/v1/notify") {
    if (rejectIfUntrustedRemote(request, response, false)) return true;
    try {
      const body = await readRequestBody<CreateOperatorNotificationInput>(request, {
        maxBytes: MAX_NOTIFY_BODY_BYTES,
      });
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        json(response, 400, { error: "invalid_notification", detail: "request body must be a JSON object" });
        return true;
      }
      const dispatch = deps.dispatch ?? ((input: CreateOperatorNotificationInput) => dispatchOperatorNotification(input));
      const result = await dispatch(body);
      deps.onNotificationCreated?.(result);
      json(response, 200, {
        ok: true,
        notification: result.notification,
        delivery: result.delivery,
      });
    } catch (error) {
      json(response, 400, {
        error: "invalid_notification",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/notifications") {
    if (rejectIfUntrustedRemote(request, response, true)) return true;
    const rawStatus = url.searchParams.get("status")?.trim();
    const rawDestination = url.searchParams.get("destination")?.trim().toLowerCase();
    const rawLimit = url.searchParams.get("limit");
    const rawSince = url.searchParams.get("since");
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const since = rawSince ? Number.parseInt(rawSince, 10) : undefined;
    const notifications = listOperatorNotifications({
      ...(rawStatus && STATUS_FILTER_SET.has(rawStatus)
        ? { status: rawStatus as OperatorNotificationStatus | "open" | "all" }
        : {}),
      ...(rawDestination && DESTINATION_SET.has(rawDestination)
        ? { destination: rawDestination as OperatorNotificationDestination }
        : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      ...(since !== undefined && Number.isFinite(since) ? { since } : {}),
    });
    json(response, 200, { ok: true, notifications });
    return true;
  }

  const ackMatch = method === "POST" ? url.pathname.match(/^\/v1\/notifications\/([^/]+)\/ack$/) : null;
  if (ackMatch) {
    if (rejectIfUntrustedRemote(request, response, true)) return true;
    const id = decodeURIComponent(ackMatch[1]!);
    try {
      const body = await readRequestBody<{ status?: OperatorNotificationStatus; actionId?: string; note?: string }>(
        request,
        { maxBytes: 16 * 1024 },
      ).catch(() => ({} as { status?: OperatorNotificationStatus; actionId?: string; note?: string }));
      const updated = ackOperatorNotification(id, body ?? {});
      if (!updated) {
        json(response, 404, { error: "notification_not_found" });
        return true;
      }
      json(response, 200, { ok: true, notification: updated });
    } catch (error) {
      json(response, 400, {
        error: "invalid_notification_ack",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  const itemMatch = method === "GET" ? url.pathname.match(/^\/v1\/notifications\/([^/]+)$/) : null;
  if (itemMatch) {
    if (rejectIfUntrustedRemote(request, response, true)) return true;
    const id = decodeURIComponent(itemMatch[1]!);
    const notification = getOperatorNotification(id);
    if (!notification) {
      json(response, 404, { error: "notification_not_found" });
      return true;
    }
    json(response, 200, { ok: true, notification });
    return true;
  }

  return false;
}
