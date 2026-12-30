import { describe, expect, test } from "bun:test";
import { buildCardlessSessionActor, buildCardlessSessionEndpoint } from "./broker-cardless-session.js";
import { runtimeSessionHandleForEndpoint } from "./runtime-session-handle.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WORK_HANDOFF_METADATA_KEY, workClaimOf, workHandoffOf, workRevisionOf,
  type AgentDefinition, type AgentEndpoint, type CollaborationEvent, type FlightRecord, type InvocationRequest, type ScoutDeliverRequest,
  type ScoutDeliverResponse, type WorkHandoffOffer, type WorkItemRecord,
} from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import { BrokerRequestReceipts } from "./broker-request-receipts.js";
import { reconcileWorkClaimOnWrite } from "./broker-work-claims.js";
import { BrokerWorkHandoffService, WorkHandoffConflictError, type BrokerWorkHandoffServiceOptions } from "./broker-work-handoff.js";
import { BrokerWorkItemStore } from "./broker-work-item-store.js";
import { BrokerWorkLifecycleService, WorkLifecycleError, WorkLifecycleRegistry } from "./broker-work-lifecycles.js";
import { createHandoffExecuteOperations } from "./execute-handoff-operations.js";
import { ExecuteRegistry } from "./execute-operations.js";
import { TestWriter, type BrokerJournalEntry } from "./test-helpers/spine-fixture.js";

const agent = (id: string, authorityNodeId = "node-1"): AgentDefinition => ({
  id, kind: "agent", definitionId: id, displayName: id[0]!.toUpperCase() + id.slice(1), handle: id, agentClass: "general", capabilities: ["chat"],
  wakePolicy: "on_demand", homeNodeId: authorityNodeId, authorityNodeId, advertiseScope: "local",
} as AgentDefinition);
const endpoint = (agentId: string, state: AgentEndpoint["state"] = "idle"): AgentEndpoint => ({
  id: `ep-${agentId}`, agentId, nodeId: "node-1", harness: "codex", transport: "codex_app_server", state, projectRoot: "/work/repo",
} as AgentEndpoint);

async function setup(input: Partial<WorkItemRecord> = {}, options: Partial<Pick<BrokerWorkHandoffServiceOptions, "deliver" | "deliveryReceipt">> = {}) {
  const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
  await runtime.upsertCollaboration({
    id: "work-1", kind: "work_item", title: "Ship the parser", summary: "Make it stream", createdById: "operator", ownerId: "lead", nextMoveOwnerId: "lead",
    state: "open", acceptanceState: "none", createdAt: 100, updatedAt: 100, ...input,
  });
  const events: CollaborationEvent[] = [];
  const durableStore = new TestWriter({
    journal: { async appendEntries(entries: BrokerJournalEntry[]) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      for (const entry of entries) if (entry.kind === "collaboration.event.record") events.push(entry.event);
      return entries;
    } },
    projection: { async applyEntries() { return []; } },
    threadEvents: { publish() {} },
  });
  const clock = { now: 1_000_000 };
  let seq = 0;
  const createId = (prefix: string) => `${prefix}-${++seq}`;
  const work = new BrokerWorkLifecycleService({
    registry: new WorkLifecycleRegistry(), durableStore, runtime,
    listEvents: ({ recordId, limit }) => events.filter((event) => event.recordId === recordId).reverse().slice(0, limit),
    listWorkItems: () => Object.values(runtime.peek().collaborationRecords).filter((r): r is WorkItemRecord => r.kind === "work_item"),
    childrenOf: () => [], createId, operatorActorId: "operator", now: () => clock.now,
  });
  const asks: ScoutDeliverRequest[] = [];
  const directory = {
    ...runtime.peek(), actors: { ...runtime.peek().actors },
    agents: Object.fromEntries([agent("lead"), agent("next"), agent("other"), agent("asleep"), agent("far", "node-2")].map((a) => [a.id, a])),
    endpoints: Object.fromEntries([endpoint("lead", "active"), endpoint("next"), endpoint("other", "active"), endpoint("asleep", "offline"), endpoint("far")].map((e) => [e.id, e])),
  };
  const flights: Record<string, FlightRecord> = {};
  const handoffs = new BrokerWorkHandoffService({
    work, directory: () => directory, flight: (id) => flights[id], createId, nodeId: "node-1", operatorActorId: "operator", now: () => clock.now,
    deliveryReceipt: options.deliveryReceipt ?? (async () => null),
    deliver: async (request) => {
      asks.push(request);
      if (options.deliver) return options.deliver(request);
      flights["flight-ask"] = { id: "flight-ask", invocationId: "inv-ask", requesterId: "lead", targetAgentId: "next", state: "running" };
      return { kind: "delivery", accepted: true, message: { id: "msg-ask" }, conversation: { id: "dm-1" }, flight: flights["flight-ask"] } as unknown as ScoutDeliverResponse;
    },
  });
  const store = new BrokerWorkItemStore({ runtime, durableStore, createId, operatorActorId: "operator" });
  const item = () => runtime.collaborationRecord("work-1") as WorkItemRecord;
  const offer = (extra = {}) => handoffs.apply({ workId: "work-1", action: "offer", actorId: "lead", to: "next", ...extra });
  const answer = (action: "accept" | "decline" | "withdraw", actorId: string, handoffId: string, extra = {}) =>
    handoffs.apply({ workId: "work-1", action, actorId, handoffId, ...extra });
  return { runtime, events, clock, work, handoffs, store, asks, flights, directory, item, offer, answer };
}

async function refused(promise: Promise<unknown>): Promise<WorkHandoffConflictError["conflict"]> {
  try { await promise; } catch (error) {
    expect(error).toBeInstanceOf(WorkHandoffConflictError);
    return (error as WorkHandoffConflictError).conflict;
  }
  throw new Error("expected a handoff conflict");
}

const rejectDelivery = async () => ({
  kind: "rejected", accepted: false, rejection: { detail: "route unavailable" },
} as ScoutDeliverResponse);

describe("live cardless recipients", () => {
  const input = {
    sessionId: "session-verify", handle: "verifier", nodeId: "node-1", cwd: "/work/repo",
    harness: "codex", transport: "codex_app_server", externalSessionId: "native-thread",
  } as const;
  const actor = buildCardlessSessionActor(input);
  const ep = { ...buildCardlessSessionEndpoint(input), state: "active" as const };
  const handle = runtimeSessionHandleForEndpoint(ep)!;

  test("the picker, dry run and offer reach an exact local session without a card", async () => {
    const { directory, handoffs, asks, answer, item, offer } = await setup();
    directory.actors[actor.id] = actor;
    directory.endpoints[ep.id] = ep;
    for (let i = 0; i < 60; i++) directory.agents["card-" + i] = agent("card-" + i);
    const view = (query = "") => handoffs.view({ workId: "work-1", actorId: "lead", query });
    expect(view().candidates.map(c => c.id)).toContain(actor.id);
    for (const query of [actor.id, "@verifier", handle, handle + "@node-1"]) {
      expect(view(query).candidates).toMatchObject([{ id: actor.id, harness: "codex", state: "active" }]);
    }
    const registry = new ExecuteRegistry(createHandoffExecuteOperations(handoffs));
    const preview = (to: string) => registry.run({ op: "handoff.offer", args: { workId: "work-1", to }, dryRun: true }, { actorId: "lead", operator: false });
    expect(await preview(handle + "@node-1")).toMatchObject({ preview: { allowed: true, recipient: { id: actor.id } } });
    expect(await preview(handle + "@elsewhere")).toMatchObject({ preview: { allowed: false } });
    expect(asks).toEqual([]);
    const made = await offer({ to: actor.id });
    expect(asks).toMatchObject([{ target: { kind: "session_id", sessionId: handle, harness: "codex", host: "node-1" }, ensureAwake: false }]);
    expect(JSON.stringify(asks)).not.toContain(input.externalSessionId);
    expect(item().ownerId).toBe("lead");
    expect((await refused(answer("accept", "next", made.handoffId))).code).toBe("handoff_not_recipient");
    expect(await answer("accept", actor.id, made.handoffId)).toMatchObject({
      claim: { claimantId: actor.id }, view: { lead: { id: actor.id, name: actor.displayName } },
    });
    expect(directory.agents[actor.id]).toBeUndefined();
  });

  test("a moved, offline, retired or flat session cannot receive or accept, even through an alias", async () => {
    const { directory, offer, asks, answer, handoffs } = await setup();
    directory.actors[actor.id] = actor;
    directory.agents.next!.displayName = actor.id;
    for (const patch of [
      { nodeId: "node-2" }, { state: "offline" as const },
      { metadata: { ...ep.metadata, staleLocalRegistration: true } }, { metadata: { ...ep.metadata, flatDispatch: true } },
    ]) {
      directory.endpoints[ep.id] = { ...ep, ...patch };
      expect((await refused(offer({ to: actor.id }))).code).toBe("handoff_recipient_unavailable");
    }
    expect(asks).toEqual([]);
    directory.endpoints[ep.id] = ep;
    const sibling = { ...ep, id: "sibling", metadata: { ...ep.metadata, handle: "another-session" } };
    directory.endpoints[sibling.id] = sibling;
    expect((await refused(offer({ to: actor.id }))).code).toBe("handoff_recipient_unavailable");
    delete directory.endpoints[sibling.id];
    const made = await offer({ to: handle });
    directory.endpoints[ep.id] = { ...ep, nodeId: "node-2" };
    expect(handoffs.view({ workId: "work-1", actorId: actor.id }).viewer.may).not.toContain("accept");
    expect((await refused(answer("accept", actor.id, made.handoffId))).code).toBe("handoff_recipient_unavailable");
  });

  test("restart can replay only the same exact route, or recover its receipt without sending to a replacement", async () => {
    const first = await setup();
    first.directory.actors[actor.id] = actor;
    first.directory.endpoints[ep.id] = ep;
    await first.offer({ to: actor.id });
    const { offer } = first.events[0]!.metadata!.workHandoff as { offer: WorkHandoffOffer };
    const record = { metadata: { [WORK_HANDOFF_METADATA_KEY]: { version: 1, passes: 0, offer } } };
    const same = await setup(record);
    same.directory.actors[actor.id] = actor;
    same.directory.endpoints[ep.id] = ep;
    await same.handoffs.recoverSending();
    expect(same.asks).toEqual(first.asks);
    const replaced = await setup(record, { deliveryReceipt: async () => ({
      state: "done", result: { accepted: true, message: { id: "already-sent" }, conversation: { id: "dm" } },
    }) });
    replaced.directory.agents[actor.id] = agent(actor.id);
    replaced.directory.endpoints[ep.id] = ep;
    await replaced.handoffs.recoverSending();
    expect(replaced.asks).toEqual([]);
    expect(workHandoffOf(replaced.item())?.offer.delivery.messageId).toBe("already-sent");
  });
});

describe("offering work", () => {
  test("reading sends nothing and changes nothing", async () => {
    const { handoffs, asks, item, events } = await setup();
    const before = item();
    const view = handoffs.view({ workId: "work-1", actorId: "lead" });
    expect(view.lead).toEqual({ id: "lead", name: "Lead", harness: "codex" });
    expect(view.viewer).toEqual({ id: "lead", role: "lead", may: ["offer"] });
    expect(view.offer).toBeNull();
    // Offline agents, agents on another machine and the lead cannot take it.
    expect(view.candidates.map((candidate) => candidate.id).sort()).toEqual(["next", "other"]);
    expect(item()).toEqual(before);
    expect(asks).toEqual([]);
    expect(events).toEqual([]);
  });

  test("an offer leaves the lead in place and asks the recipient once, unlinked from the work", async () => {
    const { offer, asks, item, events } = await setup();
    const made = await offer({ note: "Mind the lexer", requestId: "r-1" });
    expect(item()).toMatchObject({ ownerId: "lead", nextMoveOwnerId: "lead", state: "open" });
    expect(made.view.offer).toMatchObject({ id: made.handoffId, status: "pending", to: { id: "next" }, flightState: "running",
      delivery: { state: "sent", messageId: "msg-ask", conversationId: "dm-1", flightId: "flight-ask" } });
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ requestId: `work-handoff.${made.handoffId}`, caller: { actorId: "lead" }, target: { kind: "agent_id", agentId: "next" }, intent: "consult" });
    expect(asks[0]!.collaborationRecordId).toBeUndefined();
    expect(asks[0]!.workItem).toBeUndefined();
    expect(asks[0]!.invocationMetadata).not.toHaveProperty("workId");
    expect(asks[0]!.body).toContain("- Note: Mind the lexer");
    expect(events.map((event) => event.kind)).toEqual(["progressed"]);

    // The same request again is the same offer. It asks nobody.
    const again = await offer({ note: "Mind the lexer", requestId: "r-1" });
    expect(again).toMatchObject({ handoffId: made.handoffId, replayed: true });
    expect(asks).toHaveLength(1);
    expect((await refused(offer({ note: "Different", requestId: "r-1" }))).code).toBe("handoff_request_reused");
    expect((await refused(offer({ to: "other" }))).code).toBe("handoff_pending");
  });

  test("a closed item without an owner does not name its creator as the lead", async () => {
    const { handoffs, asks, offer } = await setup({ state: "done", ownerId: undefined, nextMoveOwnerId: undefined });
    expect(handoffs.view({ workId: "work-1", actorId: "operator" })).toMatchObject({
      lead: null, viewer: { may: [] }, candidates: [],
    });
    expect((await refused(offer({ actorId: "operator" }))).code).toBe("handoff_work_not_open");
    expect(asks).toEqual([]);
  });

  test("only the lead or the operator can offer it", async () => {
    const { offer, item, handoffs } = await setup();
    const conflict = await refused(offer({ actorId: "other" }));
    expect(conflict).toMatchObject({ code: "handoff_not_lead", ownerId: "lead" });
    expect(handoffs.view({ workId: "work-1", actorId: "other" }).viewer).toMatchObject({ role: "other", may: [], cannotOffer: "Only Lead, who has the lead, can hand this on." });
    const made = await offer({ actorId: "operator" });
    expect(made.view.offer).toMatchObject({ from: { id: "lead" }, offeredById: "operator" });
    expect(item().ownerId).toBe("lead");
  });

  test("only a live agent on this runtime can be named", async () => {
    const { offer, asks, directory } = await setup();
    directory.agents.other!.displayName = "asleep";
    for (const to of ["asleep", "far", "nobody", "operator", "lead"]) {
      expect((await refused(offer({ to }))).code).toBe("handoff_recipient_unavailable");
    }
    expect(asks).toEqual([]);
    expect((await offer({ to: "@Next" })).view.offer?.to.id).toBe("next");
  });

  test("the offer freezes what the sender chose, and a changed context sends nothing", async () => {
    const { offer, handoffs, work, asks } = await setup();
    const { claim } = await work.claim({ workId: "work-1", actorId: "lead" });
    await work.checkpoint({ workId: "work-1", actorId: "lead", leaseGeneration: claim!.leaseGeneration, summary: "Lexer done", contextPaths: ["src/lexer.ts"] });
    const seen = handoffs.view({ workId: "work-1", actorId: "lead" });
    const files = seen.context.find((entry) => entry.kind === "files")!;
    await work.checkpoint({ workId: "work-1", actorId: "lead", leaseGeneration: claim!.leaseGeneration, summary: "Parser done", contextPaths: ["src/parser.ts"] });

    expect((await refused(offer({ contextHash: seen.contextHash }))).code).toBe("handoff_context_changed");
    expect((await refused(offer({ leaveOut: [files.id] }))).code).toBe("handoff_context_changed");
    expect(asks).toEqual([]);

    const now = handoffs.view({ workId: "work-1", actorId: "lead" });
    await expect(offer({ leaveOut: ["task"] })).rejects.toThrow("The task is always sent.");
    const made = await offer({ contextHash: now.contextHash, leaveOut: [now.context.find((entry) => entry.kind === "files")!.id] });
    expect(made.view.offer?.items.map((entry) => entry.kind)).toEqual(["task", "progress"]);
    expect(made.view.offer?.left.map((entry) => entry.kind)).toEqual(["files"]);
    expect(asks[0]!.body).not.toContain("src/parser.ts");
    expect(asks[0]!.body).toContain("Not included: files to read.");
    const incoming = handoffs.view({ workId: "work-1", actorId: "next" });
    expect(incoming.viewer.role).toBe("recipient");
    expect(incoming.context).toEqual([]);
    expect(JSON.stringify(incoming)).not.toContain("src/parser.ts");
  });

  test("work that is closed, in review or under a contract stays put", async () => {
    for (const input of [{ state: "done" }, { state: "cancelled" }, { state: "review" }] as Partial<WorkItemRecord>[]) {
      const { offer, handoffs } = await setup(input);
      expect((await refused(offer())).code).toBe("handoff_work_not_open");
      expect(handoffs.view({ workId: "work-1", actorId: "lead" }).viewer.may).toEqual([]);
    }
  });

  for (const interrupted of ["before send", "after acceptance", "during reservation"]) {
    test(`startup recovers the original offer interrupted ${interrupted}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "scout-handoff-"));
      try {
        const first = await setup();
        const { handoffId } = await first.offer({ note: "Mind the lexer" });
        // The journal event is the snapshot before delivery. Reopen that state with a new task title.
        const { offer } = first.events[0]!.metadata!.workHandoff as { offer: WorkHandoffOffer };
        expect(offer.delivery).toMatchObject({ state: "sending" });
        const record = { title: "Later title", metadata: { [WORK_HANDOFF_METADATA_KEY]: { version: 1, passes: 0, offer } } };
        let calls = 0;
        const deliver = (request: ScoutDeliverRequest) =>
          new BrokerRequestReceipts(dir).run("lead", request.requestId!, "deliver", request, async () => {
            calls++;
            if (interrupted === "during reservation") throw new Error("interrupted after reservation");
            return { kind: "delivery", accepted: true, message: { id: "msg" }, conversation: { id: "dm" } } as ScoutDeliverResponse;
          });
        if (interrupted === "after acceptance") await deliver(first.asks[0]!);
        if (interrupted === "during reservation") await expect(deliver(first.asks[0]!)).rejects.toThrow("interrupted");

        const next = await setup(record, { deliver });
        await next.handoffs.recoverSending();
        await next.handoffs.recoverSending();
        expect(next.asks).toEqual(first.asks);
        expect(calls).toBe(1);
        expect(next.item().ownerId).toBe("lead");
        const restored = workHandoffOf(next.item())!.offer;
        expect(restored).toMatchObject({ id: handoffId, status: "pending" });
        if (interrupted === "during reservation") expect(restored.delivery.state).toBe("unknown");
        else expect(restored.delivery).toMatchObject({ state: "sent", messageId: "msg", conversationId: "dm" });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  test("an interrupted delivery can recover a receipt even after the recipient took the work", async () => {
    const first = await setup({}, { deliver: async () => { throw new Error("lost response"); } });
    const made = await first.offer({ requestId: "retry" });
    expect(made.view.offer?.delivery.state).toBe("unknown");
    await first.offer({ requestId: "retry" });
    expect(first.asks).toHaveLength(1);
    await first.answer("accept", "next", made.handoffId);
    const reads: string[][] = [];
    const next = await setup(first.item(), { deliveryReceipt: async (actorId, key) => {
      reads.push([actorId, key]);
      return { state: "done", result: { accepted: true, message: { id: "recovered" }, conversation: { id: "dm" } } };
    } });
    await next.handoffs.recoverSending();
    expect(reads).toEqual([["lead", first.asks[0]!.requestId!]]);
    expect(next.asks).toEqual([]);
    expect(next.item().ownerId).toBe("next");
    expect(workHandoffOf(next.item())?.offer).toMatchObject({
      status: "accepted", delivery: { state: "sent", messageId: "recovered" },
    });
  });

  test("startup never sends a withdrawn, lapsed, foreign or moved offer", async () => {
    const first = await setup();
    await first.offer();
    const { offer } = first.events[0]!.metadata!.workHandoff as { offer: WorkHandoffOffer };
    for (const change of [
      { status: "withdrawn" }, { invalidated: true }, { delivery: { state: "sending", nodeId: "another-node" } },
      { to: { id: "far", name: "Far" } }, { offeredById: "other" },
    ]) {
      const next = await setup({ metadata: { [WORK_HANDOFF_METADATA_KEY]: { version: 1, passes: 0, offer: { ...offer, ...change } } } });
      await next.handoffs.recoverSending();
      expect(next.asks).toEqual([]);
    }
  });

  test("a failed delivery cannot be retried after the lead changes", async () => {
    const { offer, work, asks } = await setup({}, { deliver: rejectDelivery });
    const args = { requestId: "retry-1" };
    const made = await offer(args);
    expect(made.view.offer?.delivery.state).toBe("failed");
    await work.claim({ workId: "work-1", actorId: "other" });
    expect(await refused(offer(args))).toMatchObject({ code: "handoff_settled", offerStatus: "lapsed" });
    expect(asks).toHaveLength(1);
  });

  test("an offer that did not reach them says so and can be withdrawn", async () => {
    const { offer, answer, item } = await setup({}, { deliver: rejectDelivery });
    const made = await offer();
    expect(made.view.offer).toMatchObject({ status: "pending", delivery: { state: "failed", reason: "route unavailable" } });
    await answer("withdraw", "lead", made.handoffId);
    expect(item().ownerId).toBe("lead");
    expect(workHandoffOf(item())?.offer.status).toBe("withdrawn");
  });
});

describe("answering an offer", () => {
  test("only the named agent accepts, and accepting moves the owner and the claim together", async () => {
    const { offer, answer, item, work, events, clock } = await setup();
    const held = await work.claim({ workId: "work-1", actorId: "lead", sessionAddress: "sess.lead" });
    const made = await offer();
    for (const actorId of ["other", "lead", "operator"]) {
      expect((await refused(answer("accept", actorId, made.handoffId))).code).toBe("handoff_not_recipient");
    }
    expect((await refused(answer("accept", "next", "handoff-nope"))).code).toBe("handoff_not_found");
    expect(item().ownerId).toBe("lead");

    const revision = workRevisionOf(item());
    clock.now += 1_000;
    const taken = await answer("accept", "next", made.handoffId, { sessionAddress: "sess.next" });
    expect(item()).toMatchObject({ ownerId: "next", nextMoveOwnerId: "next", state: "working" });
    expect(workClaimOf(item())).toMatchObject({ claimantId: "next", sessionAddress: "sess.next", leaseGeneration: held.claim!.leaseGeneration + 1 });
    expect(workRevisionOf(item())).toBe(revision + 1);
    expect(taken.view).toMatchObject({ passes: 1, lead: { id: "next" }, viewer: { role: "lead", may: ["offer"] },
      offer: { status: "accepted", settledById: "next", sessionAddress: "sess.next" } });
    expect(events.at(-1)).toMatchObject({ kind: "handoff", actorId: "next", summary: "Next took the lead from Lead." });

    // The former lead's claim is over: a late checkpoint is refused.
    await expect(work.checkpoint({ workId: "work-1", actorId: "lead", leaseGeneration: held.claim!.leaseGeneration, summary: "Late" })).rejects.toThrow();
  });

  test("a recipient that moved to another runtime cannot take the work", async () => {
    const { offer, answer, handoffs, directory, item } = await setup();
    const made = await offer();
    directory.agents.next = agent("next", "node-2");
    expect(handoffs.view({ workId: "work-1", actorId: "next" }).viewer.may).not.toContain("accept");
    expect((await refused(answer("accept", "next", made.handoffId))).code).toBe("handoff_recipient_unavailable");
    expect(item().ownerId).toBe("lead");
  });

  test("a retried accept returns the first result and moves nothing twice", async () => {
    const { offer, answer, item, events } = await setup();
    const made = await offer();
    const [first, second] = await Promise.all([answer("accept", "next", made.handoffId), answer("accept", "next", made.handoffId)]);
    expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);
    expect(second.claim).toEqual(first.claim!);
    expect(workHandoffOf(item())?.passes).toBe(1);
    expect(events.filter((event) => event.kind === "handoff")).toHaveLength(1);

    // Once the work has moved on again, the old accept cannot pull it back.
    const onward = await offer({ actorId: "next", to: "other" });
    expect((await answer("accept", "next", made.handoffId)).replayed).toBe(true);
    await answer("accept", "other", onward.handoffId);
    expect((await refused(answer("accept", "next", made.handoffId))).code).toBe("handoff_not_found");
    expect(item().ownerId).toBe("other");
    expect(workHandoffOf(item())).toMatchObject({ passes: 2, lastPass: { fromId: "next", toId: "other" } });
  });

  test("retrying an old acceptance never returns a replacement lease", async () => {
    const { offer, answer, work } = await setup();
    const made = await offer();
    const first = await answer("accept", "next", made.handoffId);
    await work.claim({ action: "release", workId: "work-1", actorId: "next", leaseGeneration: first.claim!.leaseGeneration });
    const current = await work.claim({ workId: "work-1", actorId: "next" });
    expect(current.claim!.leaseGeneration).toBeGreaterThan(first.claim!.leaseGeneration);
    const replay = await answer("accept", "next", made.handoffId);
    expect(replay.replayed).toBe(true);
    expect(replay.claim).toBeNull();
    expect(replay.view.claim?.leaseGeneration).toBe(current.claim!.leaseGeneration);
  });

  test("accept and withdraw cannot both win", async () => {
    const { offer, answer, item } = await setup();
    const made = await offer();
    const results = await Promise.allSettled([answer("withdraw", "lead", made.handoffId), answer("accept", "next", made.handoffId)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason.conflict).toMatchObject({ code: "handoff_settled", offerStatus: "withdrawn", ownerId: "lead" });
    expect(item().ownerId).toBe("lead");
  });

  test("declining keeps the lead and the reason, and the work can be offered again", async () => {
    const { offer, answer, item, asks, handoffs } = await setup();
    const draft = handoffs.view({ workId: "work-1", actorId: "lead" });
    const made = await offer({ requestId: "r-1" });
    expect((await refused(answer("decline", "other", made.handoffId))).code).toBe("handoff_not_recipient");
    const declined = await answer("decline", "next", made.handoffId, { reason: "On the release" });
    expect(declined.view.offer).toMatchObject({ status: "declined", reason: "On the release" });
    expect(item().ownerId).toBe("lead");
    expect((await answer("decline", "next", made.handoffId)).replayed).toBe(true);
    // A late retry of the closed request does not reopen it.
    expect((await refused(offer({ requestId: "r-1" }))).code).toBe("handoff_settled");
    expect((await refused(offer({ contextHash: draft.contextHash }))).code).toBe("handoff_context_changed");
    await offer({ to: "other" });
    expect((await refused(offer({ requestId: "r-1" }))).code).toBe("handoff_settled");
    expect(asks).toHaveLength(2);
  });

  test("an offer lapses when the lead changes another way", async () => {
    const { offer, answer, work, handoffs } = await setup();
    const made = await offer();
    const other = await work.claim({ workId: "work-1", actorId: "other" });
    expect((await refused(answer("accept", "next", made.handoffId)))).toMatchObject({ code: "handoff_lapsed", ownerId: "other", offerStatus: "lapsed" });
    expect(handoffs.view({ workId: "work-1", actorId: "other" })).toMatchObject({ offer: { status: "lapsed" }, viewer: { role: "lead", may: ["offer", "withdraw"] } });
    expect(handoffs.view({ workId: "work-1", actorId: "next" }).viewer.may).toEqual(["decline"]);

    // Returning the work to the same lead cannot reauthorize their previous offer.
    await work.claim({ workId: "work-1", action: "release", actorId: "other", leaseGeneration: other.claim!.leaseGeneration });
    await work.claim({ workId: "work-1", actorId: "lead" });
    expect(handoffs.view({ workId: "work-1", actorId: "next" }).offer?.status).toBe("lapsed");
    expect(await refused(answer("accept", "next", made.handoffId))).toMatchObject({ code: "handoff_lapsed", ownerId: "lead" });
    const fresh = await offer();
    expect(fresh.handoffId).not.toBe(made.handoffId);
    expect((await answer("accept", "next", fresh.handoffId)).view.lead?.id).toBe("next");
  });

  test("a client cannot revive an offer by reopening the work with old metadata", async () => {
    const { handoffs, offer, item, runtime } = await setup();
    await offer();
    const original = item();
    const reviewed = reconcileWorkClaimOnWrite(original, { ...original, state: "review" }, 100);
    const reopened = reconcileWorkClaimOnWrite(reviewed, original, 101);
    await runtime.upsertCollaboration(reopened);
    expect(handoffs.view({ workId: "work-1", actorId: "next" }).offer?.status).toBe("lapsed");
  });

  test("a transfer with unmet dependencies releases the old lease without granting a new one", async () => {
    const { work, offer, answer, item } = await setup({
      metadata: { workSwarmNode: { rootWorkId: "root", needs: ["upstream"] } },
    });
    await work.claim({ workId: "work-1", actorId: "lead", force: true });
    expect(workClaimOf(item())?.claimantId).toBe("lead");
    const made = await offer();
    const accepted = await answer("accept", "next", made.handoffId);
    expect(accepted.claim).toBeNull();
    expect(item().ownerId).toBe("next");
    expect(workClaimOf(item())).toBeUndefined();
    await expect(work.claim({ workId: "work-1", actorId: "next" })).rejects.toThrow("unmet prerequisites");
  });

  test("a blocker that belongs to the operator is still theirs after the pass", async () => {
    const { offer, answer, item } = await setup({ state: "waiting", nextMoveOwnerId: "operator", waitingOn: { kind: "actor", label: "Which region?", targetId: "operator" } });
    const made = await offer();
    expect(made.view.offer?.items.find((entry) => entry.kind === "waiting")?.detail).toBe("Which region?");
    await answer("accept", "next", made.handoffId);
    expect(item()).toMatchObject({ ownerId: "next", state: "waiting", nextMoveOwnerId: "operator" });
  });
});

describe("work a caller can hand on", () => {
  test("lists what it leads and what waits for its answer, and nothing closed", async () => {
    const { runtime, offer, handoffs, answer } = await setup();
    const base = { kind: "work_item" as const, createdById: "operator", nextMoveOwnerId: "next", ownerId: "next", acceptanceState: "none" as const, createdAt: 1 };
    await runtime.upsertCollaboration({ ...base, id: "work-2", title: "Own work", state: "working", updatedAt: 5_000_000 });
    await runtime.upsertCollaboration({ ...base, id: "work-3", title: "Closed", state: "done", updatedAt: 6_000_000 });
    expect(handoffs.list(undefined)).toEqual({ work: [], more: false });
    expect(handoffs.list("next").work.map((entry) => entry.workId)).toEqual(["work-2"]);
    const made = await offer();
    expect(handoffs.list("next").work).toMatchObject([
      { workId: "work-1", role: "recipient", offered: { id: "lead" } }, { workId: "work-2", role: "lead" },
    ]);
    expect(handoffs.list("lead").work).toMatchObject([{ workId: "work-1", role: "lead", offered: { id: "next" } }]);
    await answer("accept", "next", made.handoffId);
    expect(handoffs.list("lead").work).toEqual([]);
  });
});

describe("through execute", () => {
  test("a dry run shows what would be sent and sends nothing; the calls carry the caller's identity", async () => {
    const { handoffs, asks, item } = await setup();
    const registry = new ExecuteRegistry(createHandoffExecuteOperations(handoffs));
    const run = (op: string, args: object, actorId: string, dryRun = false) => registry.run({ op, args, dryRun }, { actorId, operator: false });
    expect(registry.ids()).toEqual(["handoff.accept", "handoff.decline", "handoff.offer", "handoff.withdraw"]);
    expect(await run("handoff.offer", { workId: "work-1", to: "next" }, "lead", true)).toMatchObject({ preview: { allowed: true, offer: null, recipient: { id: "next" }, wouldSend: [{ id: "task" }] } });
    for (const to of ["asleep", "far", "lead", "missing"]) {
      expect(await run("handoff.offer", { workId: "work-1", to }, "lead", true)).toMatchObject({
        preview: { allowed: false, wouldSend: [] },
      });
    }
    expect(asks).toEqual([]);
    const made = await run("handoff.offer", { workId: "work-1", to: "next" }, "lead") as { result: { handoffId: string } };
    const args = { workId: "work-1", handoffId: made.result.handoffId };
    await expect(run("handoff.accept", args, "other")).rejects.toMatchObject({ code: "conflict", status: 409 });
    await expect(run("handoff.accept", { ...args, actorId: "next" }, "other")).rejects.toMatchObject({ code: "invalid_args" });
    await expect(run("handoff.accept", { ...args, workId: "nope" }, "next")).rejects.toMatchObject({ code: "not_found" });
    expect(await run("handoff.accept", args, "next")).toMatchObject({ result: { status: "accepted", lead: { id: "next" }, leaseGeneration: 1 } });
    expect(item().ownerId).toBe("next");

    const onward = { workId: "work-1", to: "other", note: "Read this" };
    expect(await run("handoff.offer", onward, "next", true)).toMatchObject({
      preview: { allowed: true, wouldSend: [{ id: "task" }, { kind: "note", detail: "Read this" }] },
    });
    expect(await run("handoff.offer", { ...onward, contextHash: "old" }, "next", true)).toMatchObject({
      preview: { allowed: false, wouldSend: [] },
    });
    await run("handoff.offer", onward, "next");
    expect(await run("handoff.accept", args, "other", true)).toMatchObject({ preview: { allowed: false } });
    expect(await run("handoff.accept", args, "next")).toMatchObject({
      result: { handoffId: args.handoffId, status: "accepted", to: { id: "next" }, delivery: null, replayed: true },
    });
  });
});

describe("what a handoff protects", () => {
  const invocation = { id: "inv-lead", requesterId: "operator", requesterNodeId: "node-1", targetAgentId: "lead", action: "consult", task: "Ship it",
    collaborationRecordId: "work-1", ensureAwake: true, stream: false, createdAt: 500 } as InvocationRequest;
  const ended: FlightRecord = { id: "flight-lead", invocationId: "inv-lead", requesterId: "operator", targetAgentId: "lead", state: "completed", startedAt: 500, completedAt: 1_000_500, output: "Offered it on" };
  const finish = async (s: Awaited<ReturnType<typeof setup>>) => {
    const flight = s.store.prepareTerminalWorkPromotion(ended, invocation);
    await s.runtime.upsertInvocation?.(invocation);
    await s.runtime.upsertFlight(flight);
    await s.store.promoteInvocationFlightToWork(invocation, flight, ended.output);
    return flight;
  };

  test("the lead's turn ending after an offer does not finish the work", async () => {
    const s = await setup({ state: "working" });
    const made = await s.offer();
    expect((await finish(s)).metadata?.workPromotion).toMatchObject({ status: "superseded", settledReason: "handed_off" });
    expect(s.item().state).toBe("working");
    await s.answer("accept", "next", made.handoffId);
    expect(s.item()).toMatchObject({ ownerId: "next", state: "working" });
  });

  test("operator Done during an offer prevents acceptance after the task reopens", async () => {
    const s = await setup({ state: "working" });
    const made = await s.offer();
    const open = s.item();
    await s.store.settleDoneWorkItem(ended, invocation, { actorId: "operator", now: ++s.clock.now });
    expect(s.item().state).toBe("done");
    await s.runtime.upsertCollaboration(reconcileWorkClaimOnWrite(s.item(), open, ++s.clock.now));
    expect((await refused(s.answer("accept", "next", made.handoffId))).code).toBe("handoff_lapsed");
  });

  test("a former lead's late finish does not finish the new lead's work", async () => {
    const s = await setup({ state: "working" });
    const made = await s.offer();
    await s.answer("accept", "next", made.handoffId);
    await finish(s);
    expect(s.item()).toMatchObject({ ownerId: "next", state: "working" });
  });

  test("handing work back to the original lead does not revive its previous turn", async () => {
    const s = await setup({ state: "working" });
    const oldDraft = s.handoffs.view({ workId: "work-1", actorId: "lead" });
    const first = await s.offer();
    await s.answer("accept", "next", first.handoffId);
    s.clock.now += 100;
    const back = await s.offer({ actorId: "next", to: "lead" });
    await s.answer("accept", "lead", back.handoffId);
    expect((await finish(s)).metadata?.workPromotion).toMatchObject({ status: "superseded", settledReason: "handed_off" });
    expect(s.item()).toMatchObject({ ownerId: "lead", state: "working" });
    expect(workClaimOf(s.item())?.claimantId).toBe("lead");
    expect((await refused(s.offer({ contextHash: oldDraft.contextHash }))).code).toBe("handoff_context_changed");
  });

  test("without a handoff the turn still finishes the work", async () => {
    const s = await setup({ state: "working" });
    await finish(s);
    expect(s.item().state).toBe("done");
  });

  test("clients can neither forge nor erase an offer", async () => {
    const { offer, item, work } = await setup();
    const forged = { version: 1, passes: 9, offer: { id: "x", status: "pending", from: { id: "lead", name: "L" }, to: { id: "other", name: "O" }, items: [] } };
    expect(reconcileWorkClaimOnWrite(undefined, { ...item(), metadata: { [WORK_HANDOFF_METADATA_KEY]: forged } }, 1).metadata).not.toHaveProperty(WORK_HANDOFF_METADATA_KEY);
    const made = await offer();
    await work.update({ workId: "work-1", actorId: "lead", metadata: { [WORK_HANDOFF_METADATA_KEY]: forged } });
    expect(workHandoffOf(item())?.offer.id).toBe(made.handoffId);
    const { [WORK_HANDOFF_METADATA_KEY]: _dropped, ...rest } = item().metadata!;
    expect(workHandoffOf(reconcileWorkClaimOnWrite(item(), { ...item(), metadata: rest }, 1))?.offer.id).toBe(made.handoffId);
  });

  test("bad input is a 400, and unknown work a 404", async () => {
    const { offer, handoffs } = await setup();
    const status = async (promise: Promise<unknown>) => promise.then(() => 200, (error) => error instanceof WorkLifecycleError ? error.status : 500);
    expect(await status(offer({ to: " " }))).toBe(400);
    expect(await status(offer({ note: "x".repeat(601) }))).toBe(400);
    expect(await status(handoffs.apply({ workId: "work-1", action: "accept", actorId: "next" }))).toBe(400);
    expect(await status(handoffs.apply({ workId: "work-1", action: "seize" as never, actorId: "next" }))).toBe(400);
    expect(await status(handoffs.apply({ workId: "nope", action: "offer", actorId: "lead", to: "next" }))).toBe(404);
  });
});
