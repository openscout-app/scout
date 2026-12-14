import { createHash } from "node:crypto";
import type { MessageRecord } from "@openscout/protocol";
import { canonicalRequest, type BrokerRequestReceipts } from "../broker-request-receipts.js";
import type { HubDelivery, HubRecipient } from "./mailbox.js";

/**
 * Adapter between one polled MCP Event and the Hub mailbox.
 * The source's event ID and data are external text: they never travel and never
 * appear in an error. Only a policy name and an opaque 64-hex reference are published.
 * The caller owns the grant, poll loop and cursor. Halt a truncated page before
 * publishing any of it. Advance only after every publish on a complete page.
 */

export type McpEventHubBinding = { id: string; serverId: string; eventName: string; delivery: "poll"; topic: string };
/** Minimum metadata from the configured MCP client. Discovery is not a grant. */
export type McpEventHubSource = { serverId: string; eventName: string; delivery: readonly string[]; untrustedExternalContent: true };
export type McpEventHubEvent = { eventId: string; name: string };
export type McpEventHubAuthorize = (binding: Readonly<McpEventHubBinding>) => unknown;
export type McpEventHubSubscription = { id: string; topic: string; bindingId: string; eventName: string; destination: string };
export type McpEventHubEffect<T = unknown> = (input: { destination: string; binding: string; name: string; reference: string }) => Promise<T>;
type Transport = (url: string, init: RequestInit) => Promise<Response>;

export class McpEventHubDenied extends Error { override readonly name = "McpEventHubDenied"; }
export class McpEventHubConflict extends Error { override readonly name = "McpEventHubConflict"; }
export class McpEventHubRejected extends Error {
  override readonly name = "McpEventHubRejected";
  /** True only for 429: retry later, and do not advance the poll cursor. */
  constructor(message: string, readonly retryLater = false) { super(message); }
}

const POLICY_ID = /^[a-z][a-z0-9_.-]{0,63}$/;
const REFERENCE = /^[a-f0-9]{64}$/;
const BODY_KEYS = ["binding", "kind", "name", "reference", "v"];
const validPolicyId = (value: unknown) => typeof value === "string" && POLICY_ID.test(value);
const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const sha256 = (value: unknown) => createHash("sha256").update(canonicalRequest(value)).digest("hex");

/** Ingress key: the mailbox idempotency key. Never includes the poll cursor. */
export function mcpEventReference(bindingId: string, eventName: string, eventId: string): string {
  return sha256(["mcp-event/v1", bindingId, eventName, eventId]);
}

async function authorized(binding: Readonly<McpEventHubBinding>, authorize: McpEventHubAuthorize | undefined) {
  if (typeof authorize !== "function") return false;
  // Only an explicit "allow" admits. Unlike the Events service, no policy means no.
  try { return (await authorize(binding)) === "allow"; } catch { return false; }
}

export async function publishMcpEventToHub(input: {
  binding: McpEventHubBinding; source: McpEventHubSource; event: McpEventHubEvent;
  authorize?: McpEventHubAuthorize; credential?: string; send?: Transport;
}): Promise<{ hubEventId: string; reference: string; duplicate: boolean }> {
  // Authorize and publish the same snapshot, even if a caller reuses its input
  // for the next poll while the policy lookup is outstanding.
  const { source, event, credential, send = fetch } = input;
  const binding = Object.freeze({ ...input.binding });
  const eventId = event?.eventId, name = event?.name;
  if (!validPolicyId(binding.id) || !validPolicyId(binding.topic) || !validPolicyId(binding.eventName)
    || !nonblank(binding.serverId) || binding.delivery !== "poll") {
    throw new McpEventHubDenied("The MCP Event binding is not a valid poll binding.");
  }
  if (!source || source.serverId !== binding.serverId || source.eventName !== binding.eventName
    || !Array.isArray(source.delivery) || !source.delivery.includes("poll") || source.untrustedExternalContent !== true) {
    throw new McpEventHubDenied("The MCP Event source does not match its binding.");
  }
  if (!await authorized(binding, input.authorize)) throw new McpEventHubDenied("The MCP Event binding is not authorized.");
  if (typeof credential !== "string" || !/^oshp_[a-f0-9]{64}$/.test(credential)) {
    throw new McpEventHubDenied("A Hub source credential is required.");
  }
  if (name !== binding.eventName) throw new McpEventHubRejected("The MCP Event name does not match its binding.");
  if (typeof eventId !== "string" || !eventId || eventId.length > 256) {
    throw new McpEventHubRejected("The MCP Event ID is missing or too long.");
  }
  const reference = mcpEventReference(binding.id, binding.eventName, eventId);
  const body = JSON.stringify({ v: 1, kind: "mcp.event", binding: binding.id, name: binding.eventName, reference });
  let response: Response;
  try {
    response = await send("https://console.openscout.app/v1/hub/events", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": reference },
      body,
    });
  } catch {
    // The mailbox may already have accepted it. Never echo transport diagnostics or headers.
    throw new McpEventHubRejected("Hub publish outcome unknown; retry the same event without advancing the cursor.");
  }
  if (response.status === 401 || response.status === 403) throw new McpEventHubDenied("Hub publish was refused (HTTP " + response.status + ").");
  if (response.status === 409) throw new McpEventHubConflict("Hub holds this reference with different content; do not advance the cursor.");
  if (response.status === 429) throw new McpEventHubRejected("Hub mailbox is full; retry later and do not advance the cursor.", true);
  if (response.status !== 200 && response.status !== 202) throw new McpEventHubRejected("Hub publish failed (HTTP " + response.status + ").");
  const result = await response.json().catch(() => null) as { id?: unknown } | null;
  if (!nonblank(result?.id)) throw new McpEventHubRejected("Hub publish returned no event ID.");
  return { hubEventId: result.id, reference, duplicate: response.status === 200 };
}

function checkDelivery(delivery: HubDelivery, subscription: McpEventHubSubscription): string {
  const payload = delivery?.payload;
  const keys = payload && typeof payload === "object" && !Array.isArray(payload) ? Object.keys(payload).sort() : [];
  if (!nonblank(subscription?.id) || !nonblank(subscription.destination) || !validPolicyId(subscription.topic)
    || !validPolicyId(subscription.bindingId) || !validPolicyId(subscription.eventName)
    || !nonblank(delivery?.id) || delivery.topic !== subscription.topic
    || keys.length !== BODY_KEYS.length || keys.some((key, index) => key !== BODY_KEYS[index])
    || payload.v !== 1 || payload.kind !== "mcp.event" || payload.binding !== subscription.bindingId
    || payload.name !== subscription.eventName || typeof payload.reference !== "string" || !REFERENCE.test(payload.reference)) {
    throw new McpEventHubRejected("The Hub delivery does not match this subscription's MCP Event policy.");
  }
  return payload.reference;
}

/**
 * Use the broker's shared ledger. A late duplicate with a new Hub ID replays
 * the original effect result but acknowledges the current delivery. An ordinary
 * failure leaves an unknown receipt: no reconcile, no repeat, no acknowledgment.
 * The effect owner must check its own grant before unattended work. Neither a
 * receipt nor a confirmed mailbox acknowledgment means a task has completed.
 */
export async function consumeHubMcpEvent<T = unknown>(input: {
  delivery: HubDelivery; recipient: Pick<HubRecipient, "acknowledge">; receipts: BrokerRequestReceipts;
  subscription: McpEventHubSubscription; effect: McpEventHubEffect<T>;
}): Promise<{ result: { hubEventId: string; value: T }; reference: string; acknowledged: boolean }> {
  const { delivery, subscription, effect, recipient } = input;
  const reference = checkDelivery(delivery, subscription);
  const hubEventId = delivery.id;
  const command = { destination: subscription.destination, binding: subscription.bindingId, name: subscription.eventName, reference };
  const result = await input.receipts.run(
    "hub-subscription:" + subscription.id,
    sha256(["mcp-event-effect/v1", subscription.id, reference]),
    "hub.mcp-event.observe",
    command,
    async () => ({ hubEventId, value: await effect(command) }),
  );
  let acknowledged = false;
  try {
    // Hub returns the original acknowledgment time in epoch milliseconds, even on replay.
    const { acknowledged: acknowledgedAt } = await recipient.acknowledge(hubEventId);
    acknowledged = Number.isSafeInteger(acknowledgedAt) && acknowledgedAt > 0;
  } catch {
    // A lost response can leave the item acknowledged but unconfirmed here.
  }
  return { result, reference, acknowledged };
}

/** The one permitted update back to MCP: a fixed-template message.created record. Pure; nothing is written. */
export function hubMcpEventUpdate(input: { channelId: string; actorId: string; originNodeId: string; eventName: string; reference: string; at: number }): MessageRecord {
  if (!validPolicyId(input.eventName) || typeof input.reference !== "string" || !REFERENCE.test(input.reference)) {
    throw new McpEventHubRejected("Invalid MCP Event update.");
  }
  return {
    id: "msg_mcp_event_" + sha256(["mcp-event-update/v1", input.channelId, input.reference]).slice(0, 32),
    conversationId: input.channelId,
    actorId: input.actorId,
    originNodeId: input.originNodeId,
    class: "status",
    body: `MCP Event ${input.eventName} observed (${input.reference.slice(0, 16)}).`,
    visibility: "workspace",
    policy: "durable",
    createdAt: input.at,
  };
}
