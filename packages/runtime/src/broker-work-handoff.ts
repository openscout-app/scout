/**
 * Handing work over in the runtime.
 *
 * The runtime is the one writer of an offer. Every step reads the item under
 * the durable writer and commits the item and its ledger event together, so an
 * accept and a withdrawal cannot both win, and a repeated accept returns the
 * first result. Only the agent the offer names can accept it. Accepting ends
 * the lead's claim and gives the recipient a new one, whose lease generation
 * fences anything the former lead publishes late.
 *
 * Making an offer sends one ordinary ask to the recipient. Its request ID comes
 * from the offer ID, so a retry cannot ask twice. The ask is not linked to the
 * work item: answering it neither moves nor finishes the work. Reading the view
 * sends nothing.
 */
import { createHash } from "node:crypto";

import {
  WORK_HANDOFF_LIMITS,
  WORK_HANDOFF_METADATA_KEY,
  WORK_REVISION_METADATA_KEY,
  computeUnmetWorkNeeds,
  formatWorkHandoffOffer,
  workClaimOf,
  workClaimStatus,
  workHandoffContextOf,
  workHandoffLapse,
  workHandoffOf,
  workNotOpenReason,
  workRevisionOf,
  workTaskCheckpointsOf,
  type CollaborationEvent,
  type CollaborationRecord,
  type FlightRecord,
  type ScoutAttribution,
  type ScoutDeliverRequest,
  type ScoutDeliverResponse,
  type WorkClaim,
  type WorkHandoffAction,
  type WorkHandoffCandidate,
  type WorkHandoffConflict,
  type WorkHandoffConflictCode,
  type WorkHandoffDelivery,
  type WorkHandoffItem,
  type WorkHandoffList,
  type WorkHandoffListItem,
  type WorkHandoffOffer,
  type WorkHandoffParty,
  type WorkHandoffRequest,
  type WorkHandoffResponse,
  type WorkHandoffState,
  type WorkHandoffView,
  type WorkItemRecord,
} from "@openscout/protocol";

import { searchBrokerAgents, type BrokerAgentSearchCandidate } from "./broker-agent-search.js";
import { hasRetiredEndpointRegistration } from "./broker-endpoint-selection.js";
import { liveHandoffSession, resolveHandoffTarget } from "./broker-handoff-target.js";
import { actorDirectory, agentDirectory, endpointDirectory, registryValues, routingRegistryView } from "./registry.js";
import { runtimeSessionAddressForEndpoint } from "./runtime-session-address.js";
import { runtimeSessionHandleForEndpoint } from "./runtime-session-handle.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import type { RequestReceipt } from "./broker-request-receipts.js";
import { applyWorkClaim, holdsWorkClaim, releaseHeldClaim, workClaimConflict } from "./broker-work-claims.js";
import { WorkLifecycleError } from "./broker-work-lifecycles.js";

export class WorkHandoffConflictError extends Error {
  readonly status = 409;
  constructor(readonly conflict: WorkHandoffConflict) {
    super(conflict.error);
  }
}

function conflict(code: WorkHandoffConflictCode, record: WorkItemRecord, error: string, hint: string): WorkHandoffConflictError {
  const offer = workHandoffOf(record)?.offer;
  return new WorkHandoffConflictError({
    error: `${error} ${hint}`, code, workId: record.id,
    ...(record.ownerId ? { ownerId: record.ownerId } : {}),
    ...(offer ? { offerId: offer.id, offerStatus: workHandoffLapse(record, offer) ? "lapsed" : offer.status } : {}),
    hint,
  });
}

type WorkService = {
  list(): Iterable<WorkItemRecord>;
  read(workId: string): WorkItemRecord;
  eventsOf(workId: string, limit?: number): CollaborationEvent[];
  change<T>(
    workId: string,
    plan: (record: WorkItemRecord, context: { now: number; allRecords: Record<string, CollaborationRecord> }) =>
      { result: T; record?: WorkItemRecord; event?: CollaborationEvent },
  ): Promise<T>;
};

export interface BrokerWorkHandoffServiceOptions {
  work: WorkService;
  directory(): RuntimeSnapshot;
  flight(flightId: string): FlightRecord | undefined;
  deliver(request: ScoutDeliverRequest, recipientId: string): Promise<ScoutDeliverResponse>;
  deliveryReceipt(actorId: string, requestId: string): Promise<Pick<RequestReceipt, "state" | "result"> | null>;
  createId(prefix: string): string;
  nodeId: string;
  operatorActorId: string;
  now?: () => number;
}

type Recipient = Pick<BrokerAgentSearchCandidate, "agentId" | "label" | "displayName" | "harness" | "model" | "projectRoot" | "workspace">
  & { state: string; handle?: string | null; selector?: string | null; defaultSelector?: string | null; session?: WorkHandoffParty["session"] };

function targetFor(to: WorkHandoffParty, nodeId: string): ScoutDeliverRequest["target"] {
  return to.session
    ? { kind: "session_id", sessionId: to.session.handle, harness: to.session.harness, host: nodeId }
    : { kind: "agent_id", agentId: to.id };
}

type Command = WorkHandoffRequest & { actorId: string; attribution?: ScoutAttribution };

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function text(value: unknown, field: string, limit: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new WorkLifecycleError(400, `${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > limit) throw new WorkLifecycleError(400, `${field} is ${trimmed.length} characters; the limit is ${limit}.`);
  return trimmed || undefined;
}

/** Why this work cannot be offered at all, whoever asks. */
function notOfferable(record: WorkItemRecord): string | undefined {
  const closed = workNotOpenReason(record);
  if (closed) return closed;
  if (!record.ownerId) return "This work has no lead. Claim it before offering it.";
  if (record.runContract) return "A run contract names the one agent that may write this work.";
  if (record.externalContext?.source.adapterId === "vercel-board") return "The external board that owns this task decides who has it.";
  return undefined;
}

export function workHandoffContextHash(record: WorkItemRecord, items: WorkHandoffItem[] = workHandoffContextOf(record)): string {
  // A draft predating a different offer must not reopen it, even after the
  // original request ages out of the recent event window.
  return sha256([record.ownerId, workClaimOf(record)?.leaseGeneration, workHandoffOf(record)?.offer.id, record.title, items]).slice(0, 32);
}

/** Use the same selection for an offered message and for its dry run. */
export function selectedHandoffItems(items: WorkHandoffItem[], leaveOut: string[] = [], note?: string): WorkHandoffItem[] {
  const selected = items.filter(item => !leaveOut.includes(item.id));
  if (note?.trim()) selected.push({ id: "note", kind: "note", label: "Note", detail: note.trim() });
  return selected;
}

export class BrokerWorkHandoffService {
  constructor(private readonly options: BrokerWorkHandoffServiceOptions) {}

  private party(id: string): WorkHandoffParty {
    if (id === this.options.operatorActorId) return { id, name: "The operator" };
    const { agents, actors, endpoints } = this.options.directory();
    const agent = agents[id] ?? actors[id];
    const harness = Object.values(endpointDirectory(endpoints)).find((endpoint) => endpoint.agentId === id)?.harness;
    return { id, name: agent?.displayName || agent?.handle || id, ...(harness ? { harness } : {}) };
  }

  private localRecipient(to: WorkHandoffParty): boolean {
    const { nodeId } = this.options;
    return !!resolveHandoffTarget(this.options.directory(), nodeId, to.id, targetFor(to, nodeId));
  }

  /** Search live sessions independently: the first page of cards may contain no live agents at all. */
  private search(leadId: string, query: string): { found: Recipient[]; more: boolean } {
    const snapshot = routingRegistryView(this.options.directory());
    const { agents, endpoints } = snapshot;
    const { nodeId, operatorActorId } = this.options;
    const identities = actorDirectory(snapshot.actors);
    const cardsById = agentDirectory(agents);
    const local = [...registryValues(endpoints)].filter(ep => ep.nodeId === nodeId && !hasRetiredEndpointRegistration(ep));
    const leadRoot = local.find(endpoint => endpoint.agentId === leadId)?.projectRoot;
    const eligible = (id: string) => id !== leadId && id !== operatorActorId;
    const result = searchBrokerAgents({
      agents, endpoints: Object.fromEntries(local.map(ep => [ep.id, ep])), query, currentDirectory: leadRoot, limit: 50,
      eligible: candidate => candidate.routable && eligible(candidate.agentId) && cardsById[candidate.agentId]?.authorityNodeId === nodeId,
    });

    const wanted = query.replace(/^@/, "").toLowerCase();
    // The picker posts an actor ID. Never let iteration order pick one of
    // several different live sessions for the same actor.
    const sessions = new Map<string, Recipient | null>();
    for (const ep of local) {
      const id = ep.agentId;
      if (!eligible(id) || !liveHandoffSession(snapshot, ep, nodeId)) continue;
      const actor = identities[id]!;
      const handle = runtimeSessionHandleForEndpoint(ep);
      if (!handle) continue;
      const label = runtimeSessionAddressForEndpoint(snapshot, ep) ?? handle;
      const root = ep.projectRoot ?? ep.cwd ?? null;
      const session = { handle, harness: ep.harness };
      if (sessions.has(id)) {
        if (sessions.get(id)?.session?.handle !== handle) sessions.set(id, null);
        continue;
      }
      sessions.set(id, {
        agentId: id, displayName: actor.displayName || actor.handle || id, handle: actor.handle, label, session,
        harness: ep.harness, state: ep.state, projectRoot: root, workspace: null,
        model: typeof ep.metadata?.model === "string" ? ep.metadata.model : null,
      });
    }
    // Put exact matches first and leave room in the picker for both kinds.
    const rank = (c: Recipient) => c.agentId === query || c.label === query || c.session?.handle === query ? 0
      : leadRoot && c.projectRoot === leadRoot ? 1 : 2;
    const cards = result.candidates;
    const live: Recipient[] = [];
    for (const c of sessions.values()) {
      if (!c) continue;
      if (wanted && ![c.agentId, c.label, c.handle, c.displayName, c.harness, c.projectRoot?.split("/").at(-1)]
        .some(value => value?.toLowerCase().includes(wanted))) continue;
      const target = targetFor({ id: c.agentId, name: c.displayName, session: c.session }, nodeId);
      if (resolveHandoffTarget(snapshot, nodeId, c.agentId, target)) live.push(c);
    }
    const active = (c: Recipient) => Number(c.state === "active" || c.state === "working");
    live.sort((a, b) => rank(a) - rank(b) || active(b) - active(a));
    const found: Recipient[] = [];
    for (let i = 0; i < Math.max(live.length, cards.length); i++) {
      if (live[i]) found.push(live[i]!);
      if (cards[i]) found.push(cards[i]!);
    }
    return { found: found.sort((a, b) => rank(a) - rank(b)), more: result.totalMatched > cards.length };
  }

  /** Use the same directory and unambiguous match rules for a dry run and the actual ask. */
  readonly previewRecipient = (workId: string, to: string) => {
    try {
      const match = this.recipient(this.options.work.read(workId), to);
      return { recipient: { id: match.agentId, name: match.displayName } };
    } catch (error) {
      if (error instanceof WorkHandoffConflictError) return { cannotOffer: error.message };
      throw error;
    }
  };

  private recipient(record: WorkItemRecord, to: string): Recipient {
    const wanted = to.replace(/^@/, "").toLowerCase();
    if (to === record.ownerId) {
      throw conflict("handoff_recipient_unavailable", record, "That agent already has the lead.", "Name another agent.");
    }
    const { found } = this.search(record.ownerId!, to);
    const directory = this.options.directory();
    const selector = to.replace(/^@/, "");
    const address = wanted.startsWith("sess.");
    const exact = !address && found.find(candidate => candidate.agentId === selector);
    if (exact) return exact;
    // Never reinterpret a stale picker ID or a session address as a display name.
    const knownId = directory.agents[selector] || directory.actors[selector] || /^session-/i.test(selector);
    const named = found.filter(candidate => {
      if (address) return candidate.session && [candidate.label, candidate.session.handle].includes(wanted);
      return !knownId && [candidate.agentId, candidate.label, candidate.displayName, candidate.handle,
        candidate.selector, candidate.defaultSelector].some(name => name?.replace(/^@/, "").toLowerCase() === wanted);
    });
    if (named.length === 1) return named[0]!;
    throw conflict("handoff_recipient_unavailable", record,
      named.length ? `"${to}" matches ${named.length} agents.` : `No live agent on this runtime matches "${to}".`,
      named.length ? `Name one by ID: ${named.slice(0, 5).map((candidate) => candidate.agentId).join(", ")}.`
        : "Read the handoff to see who can take it. To start a new agent on this, use ask.");
  }

  /** Work the caller can hand on, or is being offered, newest first. */
  readonly list = (actorId: string | undefined): WorkHandoffList => {
    const mine: WorkHandoffListItem[] = [];
    for (const record of actorId ? this.options.work.list() : []) {
      if (workNotOpenReason(record)) continue;
      const offer = workHandoffOf(record)?.offer;
      const open = offer?.status === "pending" && !workHandoffLapse(record, offer) ? offer : undefined;
      const role = record.ownerId === actorId ? "lead" as const : open?.to.id === actorId ? "recipient" as const : undefined;
      if (!role) continue;
      mine.push({ workId: record.id, title: record.title, state: record.state, role, updatedAt: record.updatedAt,
        ...(open ? { offered: role === "lead" ? open.to : open.from } : {}) });
    }
    // An offer that waits for the caller's answer comes first.
    mine.sort((a, b) => Number(b.role === "recipient") - Number(a.role === "recipient") || b.updatedAt - a.updatedAt || (a.workId < b.workId ? -1 : 1));
    return { work: mine.slice(0, WORK_HANDOFF_LIMITS.list), more: mine.length > WORK_HANDOFF_LIMITS.list };
  };

  /** The work, its lead, the offer that stands, and what an offer could carry. Reading sends nothing. */
  readonly view = (query: { workId: string; actorId?: string; query?: string }): WorkHandoffView => {
    const record = this.options.work.read(query.workId);
    const actorId = query.actorId?.trim() || null;
    const handoff = workHandoffOf(record);
    const stored = handoff?.offer;
    const lapsedReason = stored && workHandoffLapse(record, stored);
    const pending = stored?.status === "pending";
    const leadId = record.ownerId;
    const isOperator = actorId === this.options.operatorActorId;
    const isLead = !!leadId && actorId === leadId;
    const isRecipient = Boolean(actorId) && actorId === stored?.to.id;
    const blocked = notOfferable(record)
      ?? (!leadId || isLead || isOperator ? undefined : `Only ${this.party(leadId).name}, who has the lead, can hand this on.`);
    const may: WorkHandoffAction[] = [
      ...(!blocked && (!pending || lapsedReason) ? ["offer" as const] : []),
      ...(pending && !lapsedReason && isRecipient && this.localRecipient(stored.to) ? ["accept" as const] : []),
      ...(pending && isRecipient ? ["decline" as const] : []),
      ...(pending && !isRecipient && (isLead || isOperator || actorId === stored.offeredById) ? ["withdraw" as const] : []),
    ];
    // A recipient gets the frozen offer. Returning the lead's draft here would reattach omitted items.
    const context = may.includes("offer") ? workHandoffContextOf(record) : [];
    const since = stored ? workTaskCheckpointsOf(record).filter((checkpoint) => checkpoint.createdAt > stored.offeredAt).length : 0;
    const flightState = stored?.delivery.flightId ? this.options.flight(stored.delivery.flightId)?.state : undefined;
    const { found, more } = leadId && may.includes("offer")
      ? this.search(leadId, query.query?.trim() ?? "") : { found: [], more: false };
    const claim = workClaimOf(record);
    return {
      workId: record.id, title: record.title, state: record.state, lead: leadId ? this.party(leadId) : null,
      claim: claim && workClaimStatus(claim, this.now()) === "active" ? claim : null,
      passes: handoff?.passes ?? 0,
      viewer: { id: actorId, role: isLead ? "lead" : isOperator ? "operator" : isRecipient ? "recipient" : "other", may,
        ...(blocked ? { cannotOffer: blocked } : {}) },
      context, contextHash: workHandoffContextHash(record, context),
      offer: stored ? {
        ...stored, status: lapsedReason ? "lapsed" : stored.status, ...(lapsedReason ? { lapsedReason } : {}),
        ...(flightState ? { flightState } : {}), ...(since ? { checkpointsSince: since } : {}),
      } : null,
      candidates: found.slice(0, WORK_HANDOFF_LIMITS.candidates).map((candidate): WorkHandoffCandidate => ({
        id: candidate.agentId, name: candidate.displayName, label: candidate.label, harness: candidate.harness,
        model: candidate.model, project: candidate.projectRoot?.split("/").filter(Boolean).at(-1) ?? candidate.workspace, state: candidate.state,
      })),
      moreCandidates: more || found.length > WORK_HANDOFF_LIMITS.candidates,
    };
  };

  readonly apply = async (request: Command): Promise<WorkHandoffResponse> => {
    if (typeof request.workId !== "string" || !request.workId.trim()) throw new WorkLifecycleError(400, "workId is required.");
    const command = { ...request, workId: request.workId.trim() };
    switch (command.action) {
      case "offer": return this.offer(command);
      case "accept": return this.accept(command);
      case "decline":
      case "withdraw": return this.close(command, command.action);
      default: throw new WorkLifecycleError(400, "action is offer, accept, decline or withdraw.");
    }
  };

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private respond(command: Command, handoffId: string, extra: Partial<WorkHandoffResponse> = {}): WorkHandoffResponse {
    return { ok: true, action: command.action, handoffId, ...extra, view: this.view({ workId: command.workId, actorId: command.actorId }) };
  }

  private event(command: Command, now: number, kind: CollaborationEvent["kind"], summary: string, offer: WorkHandoffOffer, extra = {}): CollaborationEvent {
    return {
      id: this.options.createId("handoff-event"), recordId: command.workId, recordKind: "work_item", kind, actorId: command.actorId, at: now, summary,
      metadata: { workHandoff: { action: command.action, offer }, ...extra, ...(command.attribution ? { attribution: command.attribution } : {}) },
    };
  }

  private async offer(command: Command): Promise<WorkHandoffResponse> {
    const to = text(command.to, "to", 512);
    if (!to) throw new WorkLifecycleError(400, "to is required: the agent to offer this work to.");
    const note = text(command.note, "note", WORK_HANDOFF_LIMITS.noteCharacters);
    const requestId = text(command.requestId, "requestId", 200);
    if (command.leaveOut !== undefined && (!Array.isArray(command.leaveOut) || command.leaveOut.some((id) => typeof id !== "string"))) {
      throw new WorkLifecycleError(400, "leaveOut is a list of item IDs.");
    }
    const leaveOut = [...new Set(command.leaveOut ?? [])].sort();
    const requestSha256 = sha256([to, note ?? null, leaveOut]);

    const { offer, replayed } = await this.options.work.change(command.workId, (record, { now }) => {
      const handoff = workHandoffOf(record);
      const earlier = requestId ? this.offerForRequest(record, command.actorId, requestId) : undefined;
      if (earlier) {
        if (earlier.requestSha256 !== requestSha256) {
          throw conflict("handoff_request_reused", record, `Request ${requestId} already made a different offer.`, "Use a new request ID.");
        }
        const current = handoff?.offer.id === earlier.id ? handoff.offer : undefined;
        if (current?.status !== "pending" || workHandoffLapse(record, current)) {
          throw conflict("handoff_settled", record, `Request ${requestId} already made offer ${earlier.id}, which is closed.`, "Use a new request ID to offer the work again.");
        }
        return { result: { offer: current, replayed: true } };
      }
      const blocked = notOfferable(record);
      if (blocked) throw conflict("handoff_work_not_open", record, `Offer refused: ${blocked}`, "Pick work that is still open.");
      if (command.actorId !== record.ownerId && command.actorId !== this.options.operatorActorId) {
        throw conflict("handoff_not_lead", record, `Offer refused: ${record.ownerId ?? "nobody"} has the lead on ${record.id}.`, "Only the lead or the operator can hand it on.");
      }
      if (handoff?.offer.status === "pending" && !workHandoffLapse(record, handoff.offer)) {
        throw conflict("handoff_pending", record, `${record.id} is already offered to ${handoff.offer.to.name}.`, "Wait for the answer, or withdraw that offer first.");
      }
      const context = workHandoffContextOf(record);
      if (command.contextHash !== undefined && command.contextHash !== workHandoffContextHash(record, context)) {
        throw conflict("handoff_context_changed", record, "The work changed since you looked, so nothing was sent.", "Read the handoff again and offer what it shows now.");
      }
      for (const id of leaveOut) {
        const item = context.find((entry) => entry.id === id);
        if (!item) throw conflict("handoff_context_changed", record, `There is no item ${id} to leave out.`, "Read the handoff again for its current items.");
        if (item.required) throw new WorkLifecycleError(400, `${item.label} is always sent.`);
      }
      const recipient = this.recipient(record, to);
      const left = context.filter((item) => leaveOut.includes(item.id));
      const offer: WorkHandoffOffer = {
        id: this.options.createId("handoff"), status: "pending", from: this.party(record.ownerId!),
        to: { id: recipient.agentId, name: recipient.displayName, ...(recipient.harness ? { harness: recipient.harness } : {}),
          ...(recipient.session ? { session: recipient.session } : {}) },
        offeredById: command.actorId, offeredAt: now, ...(requestId ? { requestId } : {}), requestSha256,
        items: selectedHandoffItems(context, leaveOut, note),
        left: left.map(({ id, kind, label }) => ({ id, kind, label })),
        delivery: { state: "sending", nodeId: this.options.nodeId },
      };
      return {
        result: { offer, replayed: false },
        record: withHandoff(record, { version: 1, passes: handoff?.passes ?? 0, ...(handoff?.lastPass ? { lastPass: handoff.lastPass } : {}), offer }, now),
        event: this.event(command, now, "progressed", `${offer.from.name} offered the lead to ${offer.to.name}.`, offer),
      };
    });
    if (offer.delivery.state !== "sent") await this.send(command.workId, offer);
    return this.respond(command, offer.id, replayed ? { replayed: true } : {});
  }

  /** The offer a request made before, open or settled. The ledger keeps the ones the item no longer holds. */
  private offerForRequest(record: WorkItemRecord, actorId: string, requestId: string): WorkHandoffOffer | undefined {
    const matches = (offer: WorkHandoffOffer | undefined) => offer?.requestId === requestId && offer.offeredById === actorId;
    const current = workHandoffOf(record)?.offer;
    if (matches(current)) return current;
    for (const event of this.options.work.eventsOf(record.id)) {
      const logged = event.metadata?.workHandoff as { offer?: WorkHandoffOffer } | undefined;
      if (matches(logged?.offer)) return logged!.offer;
    }
    return undefined;
  }

  /** A stop can leave an offer committed on either side of delivery. Submit the frozen
   * request under its original key. The delivery ledger owns admission and replay. */
  async recoverSending(): Promise<void> {
    const failures: unknown[] = [];
    for (const record of this.options.work.list()) {
      const offer = workHandoffOf(record)?.offer;
      if (!offer || (offer.delivery?.state !== "sending" && offer.delivery?.state !== "unknown")
        || offer.delivery.nodeId !== this.options.nodeId) continue;
      if (offer.offeredById !== offer.from.id && offer.offeredById !== this.options.operatorActorId) continue;
      try {
        await this.send(record.id, offer);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Could not reconcile all handoff receipts");
  }

  /** Ask the recipient, then record what the delivery path said. Runs outside the writer: delivery takes it too. */
  private async send(workId: string, offer: WorkHandoffOffer): Promise<void> {
    const record = this.options.work.read(workId);
    const standing = workHandoffOf(record)?.offer;
    if (standing?.id !== offer.id || standing.delivery.state === "sent" || standing.delivery.nodeId !== this.options.nodeId) return;
    // A decision can land before the ask's receipt is saved. Reconcile it without
    // reopening a closed offer, redirecting it off-host or resending an uncertain ask.
    const canSend = standing.status === "pending" && standing.delivery.state !== "unknown"
      && !workHandoffLapse(record, standing) && !notOfferable(record) && this.localRecipient(standing.to);
    const delivery = await this.deliverOffer(record, standing, canSend);
    if (delivery.state === "unknown" && standing.delivery.state === "unknown") return;
    await this.options.work.change(workId, (current, { now }) => {
      const handoff = workHandoffOf(current);
      if (handoff?.offer.id !== offer.id || handoff.offer.delivery.state === "sent") return { result: undefined };
      return { result: undefined, record: withHandoff(current, { ...handoff, offer: { ...handoff.offer, delivery } }, now) };
    });
  }

  private async deliverOffer(record: WorkItemRecord, offer: WorkHandoffOffer, canSend: boolean): Promise<WorkHandoffDelivery> {
    // Not `workId`: a linked ask would move the work when its flight ends.
    const metadata = { source: "work-handoff", handoffId: offer.id, handoffWorkId: record.id };
    const nodeId = this.options.nodeId;
    const requestId = `work-handoff.${offer.id}`;
    const result = (sent: ScoutDeliverResponse): WorkHandoffDelivery => sent.accepted
      ? { state: "sent", messageId: sent.message.id, conversationId: sent.conversation.id, ...(sent.flight ? { flightId: sent.flight.id } : {}), at: this.now() }
      : { state: "failed", nodeId, reason: (sent.kind === "question" ? sent.question : sent.rejection).detail.slice(0, 300), at: this.now() };
    if (canSend) {
      try {
        return result(await this.options.deliver({
          requestId, caller: { actorId: offer.offeredById, nodeId },
          target: targetFor(offer.to, nodeId),
          ensureAwake: false,
          intent: "consult",
          body: formatWorkHandoffOffer(record, offer),
          messageMetadata: metadata,
          invocationMetadata: metadata,
        }, offer.to.id));
      } catch {
        // A lost response or failed receipt flush does not prove non-delivery.
      }
    }
    try {
      const receipt = await this.options.deliveryReceipt(offer.offeredById, requestId);
      if (receipt?.state === "done") return result(receipt.result as ScoutDeliverResponse);
      if (receipt?.state === "failed" || receipt?.state === "retryable") {
        return { state: "failed", nodeId, reason: "The runtime could not accept the ask.", at: this.now() };
      }
    } catch {
      // No reliable outcome yet. The next recovery can look again.
    }
    return { state: "unknown", nodeId, at: this.now() };
  }

  /** The offer a command names, when it is the one that stands. */
  private standing(record: WorkItemRecord, handoffId: string | undefined): WorkHandoffState {
    const id = text(handoffId, "handoffId", 200);
    if (!id) throw new WorkLifecycleError(400, "handoffId is required: it names the offer you are answering.");
    const handoff = workHandoffOf(record);
    if (handoff?.offer.id === id) return handoff;
    throw conflict("handoff_not_found", record, `${id} is not the offer that stands on ${record.id}.`,
      handoff ? `The latest offer is ${handoff.offer.id}, to ${handoff.offer.to.name}.` : "Nobody has offered this work.");
  }

  private async accept(command: Command): Promise<WorkHandoffResponse> {
    const { handoffId, claim, replayed } = await this.options.work.change(command.workId, (record, { now, allRecords }) => {
      const lastPass = workHandoffOf(record)?.lastPass;
      // Still the lead through this offer: the first accept stands, whatever has happened to it since.
      if (lastPass && lastPass.offerId === command.handoffId && lastPass.toId === command.actorId && record.ownerId === command.actorId) {
        const held = workClaimOf(record);
        const claim = held && held.leaseGeneration === lastPass.leaseGeneration && workClaimStatus(held, now) === "active" ? held : null;
        return { result: { handoffId: lastPass.offerId, claim, replayed: true } };
      }
      const handoff = this.standing(record, command.handoffId);
      const { offer } = handoff;
      if (command.actorId !== offer.to.id) {
        throw conflict("handoff_not_recipient", record, `This offer is for ${offer.to.name}, not ${command.actorId}.`, `Only ${offer.to.id} can accept it.`);
      }
      if (offer.status !== "pending") {
        throw conflict("handoff_settled", record, `This offer is already ${offer.status}.`, `${record.ownerId} has the lead. Ask for a new offer to take the work.`);
      }
      const lapsed = workHandoffLapse(record, offer);
      if (lapsed) throw conflict("handoff_lapsed", record, `This offer lapsed. ${lapsed}`, "Ask the lead for a new offer.");

      const blocked = notOfferable(record);
      if (blocked) throw conflict("handoff_work_not_open", record, blocked, "Read the work again.");
      if (!this.localRecipient(offer.to)) {
        throw conflict("handoff_recipient_unavailable", record, "The recipient is no longer on this runtime.", "Ask the lead to offer the work to a local agent.");
      }
      const held = workClaimOf(record);
      if (held && workClaimStatus(held, now) === "active" && !holdsWorkClaim(held, offer.from.id, undefined)) {
        throw workClaimConflict("work_claim_held", record, `Accept refused: ${held.claimantId} holds the claim.`, "Read the item again.", now, held);
      }
      const released = held ? releaseHeldClaim(record, held, now) : record;
      let taken: WorkItemRecord = { ...released, ownerId: offer.to.id, nextMoveOwnerId: offer.to.id };
      let claim: WorkClaim | null = null;
      // Work that waits on other work changes lead now and is claimed when it is ready.
      if (computeUnmetWorkNeeds(taken, allRecords).unmetNeeds.length === 0) {
        ({ record: taken, claim } = applyWorkClaim(taken, { actorId: offer.to.id, sessionAddress: command.sessionAddress, leaseMs: command.leaseMs }, now, allRecords));
      }
      // A blocker that belongs to someone else, such as the operator, is still theirs.
      if (taken.state === "waiting" && record.nextMoveOwnerId && record.nextMoveOwnerId !== offer.from.id) {
        taken = { ...taken, nextMoveOwnerId: record.nextMoveOwnerId };
      }
      const accepted: WorkHandoffOffer = {
        ...offer, status: "accepted", settledAt: now, settledById: command.actorId,
        ...(claim?.sessionAddress ? { sessionAddress: claim.sessionAddress } : {}),
      };
      const next = withHandoff(taken, {
        version: 1, passes: handoff.passes + 1, offer: accepted,
        lastPass: {
          offerId: offer.id, fromId: offer.from.id, toId: offer.to.id, at: now,
          ...(claim && { leaseGeneration: claim.leaseGeneration }),
          ...(lastPass && { previousAt: lastPass.at }),
        },
      }, now);
      next.metadata = { ...next.metadata, [WORK_REVISION_METADATA_KEY]: workRevisionOf(record) + 1 };
      return {
        result: { handoffId: offer.id, claim, replayed: false }, record: next,
        event: this.event(command, now, "handoff", `${offer.to.name} took the lead from ${offer.from.name}.`, accepted, claim ? { workClaim: { action: "claim", claim } } : {}),
      };
    });
    return this.respond(command, handoffId, { claim, ...(replayed ? { replayed: true } : {}) });
  }

  private async close(command: Command, action: "decline" | "withdraw"): Promise<WorkHandoffResponse> {
    const reason = text(command.reason, "reason", WORK_HANDOFF_LIMITS.reasonCharacters);
    const status = action === "decline" ? "declined" : "withdrawn";
    const { handoffId, replayed } = await this.options.work.change(command.workId, (record, { now }) => {
      const handoff = this.standing(record, command.handoffId);
      const { offer } = handoff;
      if (action === "decline" && command.actorId !== offer.to.id) {
        throw conflict("handoff_not_recipient", record, `This offer is for ${offer.to.name}, not ${command.actorId}.`, "The lead can withdraw it.");
      }
      if (action === "withdraw" && ![offer.from.id, offer.offeredById, record.ownerId, this.options.operatorActorId].includes(command.actorId)) {
        throw conflict("handoff_not_lead", record, `Only ${offer.from.name} or the operator can withdraw this offer.`, "The recipient can decline it.");
      }
      if (offer.status === status) return { result: { handoffId: offer.id, replayed: true } };
      if (offer.status !== "pending") {
        throw conflict("handoff_settled", record, `This offer is already ${offer.status}.`, `${record.ownerId} has the lead.`);
      }
      const closed: WorkHandoffOffer = { ...offer, status, settledAt: now, settledById: command.actorId, ...(reason ? { reason } : {}) };
      return {
        result: { handoffId: offer.id, replayed: false },
        record: withHandoff(record, { ...handoff, offer: closed }, now),
        event: this.event(command, now, "progressed", action === "decline"
          ? `${offer.to.name} declined the lead.${reason ? ` ${reason}` : ""}`
          : `The offer to ${offer.to.name} was withdrawn.${reason ? ` ${reason}` : ""}`, closed),
      };
    });
    return this.respond(command, handoffId, replayed ? { replayed: true } : {});
  }
}

function withHandoff(record: WorkItemRecord, handoff: WorkHandoffState, now: number): WorkItemRecord {
  return { ...record, updatedAt: Math.max(now, record.updatedAt), metadata: { ...(record.metadata ?? {}), [WORK_HANDOFF_METADATA_KEY]: handoff } };
}
