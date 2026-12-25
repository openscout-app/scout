import {
  scoutBrokerPaths,
  type CreateOperatorNotificationInput,
  type OperatorNotificationDeliveryReceipt,
  type OperatorNotificationDestination,
  type OperatorNotificationRecord,
  type OperatorNotificationStatus,
} from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";

export interface SendOperatorNotificationResponse {
  ok: true;
  notification: OperatorNotificationRecord;
  delivery: OperatorNotificationDeliveryReceipt;
}

export interface ListOperatorNotificationsResponse {
  ok: true;
  notifications: OperatorNotificationRecord[];
}

export interface GetOperatorNotificationResponse {
  ok: true;
  notification: OperatorNotificationRecord;
}

export async function sendOperatorNotification(
  baseUrl: string,
  body: CreateOperatorNotificationInput,
): Promise<SendOperatorNotificationResponse> {
  return requestScoutBrokerJson<SendOperatorNotificationResponse>(baseUrl, scoutBrokerPaths.v1.notify, {
    method: "POST",
    body,
    socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
    signal: AbortSignal.timeout(20_000),
  });
}

export async function listOperatorNotificationsFromBroker(
  baseUrl: string,
  options: {
    status?: OperatorNotificationStatus | "open" | "all";
    destination?: OperatorNotificationDestination;
    limit?: number;
    since?: number;
  } = {},
): Promise<ListOperatorNotificationsResponse> {
  const query = new URLSearchParams();
  if (options.status) query.set("status", options.status);
  if (options.destination) query.set("destination", options.destination);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.since !== undefined) query.set("since", String(options.since));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return requestScoutBrokerJson<ListOperatorNotificationsResponse>(
    baseUrl,
    `${scoutBrokerPaths.v1.notifications}${suffix}`,
    {
      method: "GET",
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
      signal: AbortSignal.timeout(15_000),
    },
  );
}

export async function getOperatorNotificationFromBroker(
  baseUrl: string,
  id: string,
): Promise<GetOperatorNotificationResponse> {
  return requestScoutBrokerJson<GetOperatorNotificationResponse>(
    baseUrl,
    `${scoutBrokerPaths.v1.notifications}/${encodeURIComponent(id)}`,
    {
      method: "GET",
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
      signal: AbortSignal.timeout(15_000),
    },
  );
}

export async function ackOperatorNotificationOnBroker(
  baseUrl: string,
  id: string,
  body: { status?: OperatorNotificationStatus; actionId?: string; note?: string },
): Promise<GetOperatorNotificationResponse> {
  return requestScoutBrokerJson<GetOperatorNotificationResponse>(
    baseUrl,
    `${scoutBrokerPaths.v1.notifications}/${encodeURIComponent(id)}/ack`,
    {
      method: "POST",
      body,
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
      signal: AbortSignal.timeout(15_000),
    },
  );
}
