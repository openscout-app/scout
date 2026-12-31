import assert from 'node:assert/strict';
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationDefinition, McpEventPrincipal } from "@openscout/protocol";
import { BrokerMcpEvents } from "@openscout/runtime/client";
// The Hub adapter is not yet exported from a runtime entry point. Import it by
// source path from this side so the runtime never depends on the bridge package.
import { consumeHubMcpEvent, hubMcpEventUpdate, mcpEventReference } from "../../runtime/src/hub/mcp-event.ts";
import { BrokerRequestReceipts } from "../../runtime/src/broker-request-receipts.ts";
import { deliverMcpEvent } from "./mcp-events.ts";

/**
 * Offline integration: one Hub MCP Event update travels through the broker
 * outbox and the bridge's signed webhook delivery to an inert in-memory MCP
 * client. No outbound HTTP, live broker, real subscription or stored credential.
 *
 * Scout guarantees (asserted here): a stable webhook-id and identical signed
 * body across retries, retry after an unconfirmed attempt, settlement, and a
 * data-free termination when access is lost before a retry. Transport is
 * at-least-once: the receiver can see one event twice.
 * Recipient guarantees (the receiver below models them): verify the signature
 * and deduplicate by webhook-id before acting.
 */

const principal: McpEventPrincipal = { kind: "oauth", id: "grant-hub", ownerKey: "owner:hub", node: "default", agentId: "agent:subscriber" };
const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const callback = "https://receiver.example.com/mcp-events";
const channelId = "channel:hub-updates";
// Source event ID from the polled MCP server: external, private input.
const privateEventId = "private-ticket-4711 customer=jane@example.com";
const binding = { id: "tickets", eventName: "ticket.updated", topic: "builds" };
const termination = { type: "terminated", error: { code: -32024, message: "Access revoked" } };

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()?.(); });

type Received = { id: string; body: string; headers: Record<string, string> };

/** An inert MCP client endpoint. It owns signature checks and deduplication. */
function receiver() {
  const seen = new Set<string>();
  const applied: Array<Record<string, unknown>> = [];
  const deliveries: Received[] = [];
  let ended = false;
  let loseNextResponse = false;
  const verify = (body: string, headers: Record<string, string>) => {
    const key = Buffer.from(secret.slice(6), "base64");
    const expected = Buffer.from("v1," + createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64"));
    return (headers["webhook-signature"] ?? "").split(" ").some((signature) => {
      const actual = Buffer.from(signature);
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    });
  };
  const post = async (url: string, body: string, headers: Record<string, string>) => {
    expect(url).toBe(callback);
    if (!verify(body, headers)) return { status: 401, body: "" };
    const payload = JSON.parse(body);
    // Synthetic challenge: echo it to confirm the destination.
    if (payload.type === "verification") return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
    deliveries.push({ id: headers["webhook-id"], body, headers });
    if (!seen.has(headers["webhook-id"])) {
      seen.add(headers["webhook-id"]);
      if (payload.type === "terminated") ended = true;
      else applied.push(payload);
    }
    if (loseNextResponse) {
      loseNextResponse = false;
      // Accepted and applied, but the success response never reaches the bridge.
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    }
    return { status: 200, body: "" };
  };
  return { post, verify, applied, deliveries, get ended() { return ended; }, loseNext() { loseNextResponse = true; } };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "scout-hub-mcp-delivery-"));
  const db = new Database(":memory:");
  cleanup.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = 1_800_000_000_000;
  let policy = true;
  const channel = { id: channelId, kind: "channel", participantIds: [principal.agentId] } as ConversationDefinition;
  const client = receiver();
  const service = new BrokerMcpEvents(db, { flight: () => undefined, work: () => undefined, channel: (id) => id === channelId ? channel : undefined },
    { now: () => now, post: client.post, permits: () => policy });
  const receipts = new BrokerRequestReceipts(dir);
  let effects = 0;
  let acknowledgedAt = 0;
  const hubRecipient = { acknowledge: async () => ({ acknowledged: acknowledgedAt ||= now }) };
  const subscription = { id: "hub-sub-1", topic: binding.topic, bindingId: binding.id, eventName: binding.eventName, destination: channelId };
  const referenceOf = (eventId: string) => mcpEventReference(binding.id, binding.eventName, eventId);
  const reference = referenceOf(privateEventId);
  const hubDelivery = (id: string, eventId: string) => ({ id, source: "src_hub", topic: binding.topic, created: now,
    payload: { v: 1, kind: "mcp.event", binding: binding.id, name: binding.eventName, reference: referenceOf(eventId) } });
  /** Hub handler: the receipt-guarded effect writes the one permitted update into the broker journal path. */
  const consume = (hubId: string, eventId = privateEventId) => consumeHubMcpEvent({
    delivery: hubDelivery(hubId, eventId), recipient: hubRecipient, receipts, subscription,
    effect: async (command) => {
      effects++;
      const update = hubMcpEventUpdate({ channelId: command.destination, actorId: "agent:hub", originNodeId: "node:local", eventName: command.name, reference: command.reference, at: now });
      service.capture([{ kind: "message.record", message: update }] as Parameters<typeof service.capture>[0]);
      return update.id;
    },
  });
  /** One bridge worker tick, with the worker's own mapping of a thrown delivery to 503. */
  const tick = async (authorized = true) => {
    const job = service.claim(principal.ownerKey, principal.node);
    if (!job) return null;
    let result: { status: number; revoked: boolean };
    try {
      result = await deliverMcpEvent(job, async () => authorized, client.post,
        async (current, revoked) => service.prepare(current.id, current.lease, revoked));
    } catch { result = { status: 503, revoked: false }; }
    service.settle(job.id, job.lease, result.status, result.revoked);
    return { job, result };
  };
  const outbox = () => db.query<{ id: string; attempts: number }, []>("SELECT id, attempts FROM mcp_event_outbox").all();
  return { service, client, channel, consume, tick, outbox, reference,
    get effects() { return effects; }, advance: (ms: number) => { now += ms; }, deny: () => { policy = false; } };
}

async function subscribe(f: ReturnType<typeof fixture>) {
  return f.service.subscribe(principal, { name: "message.created", arguments: { channel_id: channelId }, delivery: { mode: "webhook", url: callback, secret } });
}

test("a Hub MCP Event update reaches the MCP client once across a lost success response", async () => {
  const f = fixture();
  const sub = await subscribe(f);
  const consumed = await f.consume("hub_evt_1");
  expect(consumed).toMatchObject({ reference: f.reference, acknowledged: true });
  expect(f.effects).toBe(1);

  // Attempt 1: the receiver accepts and applies, but the response is lost.
  f.client.loseNext();
  const first = await f.tick(); assert(first);
  expect(first.result).toEqual({ status: 503, revoked: false });
  expect(f.client.applied).toHaveLength(1);
  expect(f.outbox()).toEqual([{ id: first.job.id, attempts: 1 }]);
  expect(f.service.claim(principal.ownerKey, principal.node)).toBeNull(); // backoff holds the retry

  // Attempt 2: the normal retry redelivers the same event; the receiver deduplicates it.
  f.advance(1001);
  const second = await f.tick(); assert(second);
  expect(second.result).toEqual({ status: 200, revoked: false });
  expect(second.job.id).toBe(first.job.id);
  expect(second.job.lease).not.toBe(first.job.lease);
  expect(f.outbox()).toEqual([]); // settled
  expect(await f.tick()).toBeNull();

  // Transport delivered twice (at-least-once). The recipient applied once.
  expect(f.client.deliveries).toHaveLength(2);
  expect(f.client.applied).toHaveLength(1);
  const [a, b] = f.client.deliveries as [Received, Received];
  expect(b.id).toBe(a.id);
  expect(b.body).toBe(a.body); // byte-identical payload across retries
  expect(b.headers["X-MCP-Subscription-Id"]).toBe(sub.id);
  for (const delivery of f.client.deliveries) expect(f.client.verify(delivery.body, delivery.headers)).toBe(true);
  expect(f.client.verify(a.body.replace("observed", "0bserved"), a.headers)).toBe(false); // tampering is detectable

  // The delivered payload is the fixed-template update. No private input travels.
  const event = f.client.applied[0] as { eventId: string; name: string; data: Record<string, string> };
  expect(event.name).toBe("message.created");
  expect(event.eventId).toMatch(/^evt_[a-f0-9]{64}$/);
  expect(event.data).toEqual({ channel_id: channelId, message_id: expect.stringMatching(/^msg_mcp_event_[a-f0-9]{32}$/), actor_id: "agent:hub",
    text: `MCP Event ${binding.eventName} observed (${f.reference.slice(0, 16)}).` });
  for (const delivery of f.client.deliveries) {
    const wire = delivery.body + JSON.stringify(delivery.headers);
    expect(wire).not.toContain("private-ticket");
    expect(wire).not.toContain("jane@example.com");
    expect(wire).not.toContain(f.reference); // only a 16-hex prefix of the opaque reference
  }

  // A late Hub redelivery replays the receipt: no second effect, nothing new for the MCP client.
  expect((await f.consume("hub_evt_1_redelivered")).result).toEqual(consumed.result);
  expect(f.effects).toBe(1);
  expect(await f.tick()).toBeNull();
  expect(f.client.deliveries).toHaveLength(2);
});

for (const loss of ["channel access", "bridge grant", "principal policy"] as const) {
  test(`losing ${loss} before the retry stops the event without sending its data`, async () => {
    const f = fixture();
    await subscribe(f);
    await f.consume("hub_evt_1");
    f.client.loseNext();
    expect((await f.tick())?.result.status).toBe(503);
    const applied = JSON.stringify(f.client.applied);
    expect(f.client.applied).toHaveLength(1); // the first attempt already reached the receiver

    if (loss === "channel access") f.channel.participantIds = [];
    if (loss === "principal policy") f.deny();
    f.advance(1001);
    const retry = await f.tick(loss !== "bridge grant");

    if (loss === "principal policy") {
      // Policy denial ends the subscription silently: nothing is posted.
      expect(retry).toBeNull();
      expect(f.client.deliveries).toHaveLength(1);
      expect(f.client.ended).toBe(false);
    } else {
      // A final data-free envelope goes only to the already verified destination.
      assert(retry);
      expect(retry.result.revoked).toBe(false);
      const last = f.client.deliveries.at(-1); assert(last);
      expect(JSON.parse(last.body)).toEqual(termination);
      expect(last.id).toStartWith("msg_terminated_");
      expect(last.id).not.toBe(retry.job.id);
      expect(f.client.verify(last.body, last.headers)).toBe(true);
      expect(f.client.ended).toBe(true);
    }
    expect(JSON.stringify(f.client.applied)).toBe(applied); // no event data after the loss
    expect(f.outbox()).toEqual([]);

    // The subscription is gone: a later Hub update is not delivered.
    f.advance(60_000);
    if (loss === "channel access") f.channel.participantIds = [principal.agentId];
    expect((await f.consume("hub_evt_2", "private-ticket-4712")).acknowledged).toBe(true);
    expect(f.effects).toBe(2);
    expect(await f.tick()).toBeNull();
    expect(JSON.stringify(f.client.applied)).toBe(applied);
  });
}
