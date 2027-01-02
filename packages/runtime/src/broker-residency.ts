import {
  isActiveCollaborationWithinWarmWindow,
  isAgedPastRecencyWindow,
  pinRegistry,
  resolveBrokerRecencyPolicy,
  warmParticipants,
  type BrokerRecencyOptions,
  type BrokerRecencyPolicy,
} from "./broker-cold-registry.js";
import { indexedCollection, residentRows } from "./registry.js";
import { flightCompletion, isCollaborationTerminalState, type FlightRecord, type InvocationRequest } from "@openscout/protocol";
import type { InMemoryControlRuntime } from "./broker.js";
import { isTerminalFlightState } from "./broker-local-invocation-helpers.js";
import { asyncMessageRecordView } from "./broker-message-records.js";
import type { SpineBrokerStore } from "./spine-broker-store.js";
import { normalizeSessionRefForMatch } from "./tail/recent-filter.js";

export type InvocationLookup = Pick<BrokerResidency, "get"> & Partial<Pick<BrokerResidency,
  "listForSession" | "flight" | "pageFlight" | "byRequester">>;

function overBudget<T extends { id: string }>(rows: T[], limit: number, time: (row: T) => number): string[] {
  if (rows.length <= limit) return [];
  return rows.sort((a, b) => time(b) - time(a)).slice(limit).map(row => row.id);
}

/** The runtime dictionary is the only payload cache. Indexes here hold ids and sizes only. */
export class BrokerResidency {
  private readonly activeIds = new Set<string>();
  private readonly liveFlights = new Map<string, string>();
  private readonly liveByInvocation = new Map<string, number>();
  private readonly terminal = new Map<string, number>();
  private readonly recency: BrokerRecencyPolicy;
  private bytes = 0;
  private completions = 0;
  private readonly lastCompletion = new Map<string, number>();

  constructor(
    private runtime: InMemoryControlRuntime,
    private store: SpineBrokerStore,
    options: { recency?: BrokerRecencyOptions } = {},
  ) {
    this.recency = resolveBrokerRecencyPolicy(options.recency);
    runtime.attachHistory(store);
    const view = runtime.peek();
    for (const f of Object.values(view.flights)) this.trackFlight(f);
    for (const inv of Object.values(view.invocations).sort((a, b) => a.createdAt - b.createdAt)) {
      this.remember(inv);
    }
    runtime.subscribe(event => {
      if (event.kind === "collaboration.upserted") warmParticipants(view, event.payload.record);
      if (event.kind !== "flight.updated") return;
      const flight = event.payload.flight;
      if (!runtime.peek().flights[flight.id]) return;
      this.trackFlight(flight);
      const inv = runtime.peek().invocations[flight.invocationId]
        ?? (this.liveByInvocation.has(flight.invocationId) ? store.getInvocation(flight.invocationId) : undefined);
      if (inv) this.remember(inv);
      if (isTerminalFlightState(flight.state)) {
        if (inv?.conversationId) this.lastCompletion.set(inv.conversationId, Date.now());
        if (++this.completions >= 64) this.rotate();
      }
    });
  }

  private trackFlight(f: FlightRecord) {
    const previous = this.liveFlights.get(f.id);
    if (previous) {
      const remaining = this.liveByInvocation.get(previous)! - 1;
      if (remaining) this.liveByInvocation.set(previous, remaining);
      else this.liveByInvocation.delete(previous);
      this.liveFlights.delete(f.id);
    }
    if (!isTerminalFlightState(f.state) || flightCompletion(f)?.awaitingFinal) {
      this.liveFlights.set(f.id, f.invocationId);
      this.liveByInvocation.set(f.invocationId, (this.liveByInvocation.get(f.invocationId) ?? 0) + 1);
    }
  }

  get(id: string) { return this.runtime.invocation(id); }
  flight(id: string) { return this.runtime.flight(id); }
  currentFlight(id: string) { return this.runtime.flightForInvocation(id); }
  pageFlight(inv: InvocationRequest) { return this.store.pageFlight(inv); }
  byRequester(id: string) { return this.store.invocationsForRef(id, true); }

  *active() {
    for (const id of this.activeIds) {
      const inv = this.get(id);
      if (inv) yield inv;
    }
  }

  *listRelevantForRecovery() {
    // Dispatches normally have a live flight. Include durable inflight jobs whose
    // flight falls outside the startup window, without repeating point reads.
    const seen = new Set(this.activeIds);
    yield* this.active();
    const pending = this.store.listRecoverableInvocationDispatchJobs({ limit: 5000 })
      .map(job => job.invocationId).filter(id => !seen.has(id));
    for (const inv of this.store.readInvocations(pending).values()) {
      seen.add(inv.id);
      yield inv;
    }
    for (const inv of this.store.invocationsForRef("external")) {
      if (!seen.has(inv.id)) yield inv;
    }
  }

  *listForSession(session?: string | null, origins: Iterable<string> = [], traces: Iterable<string> = []) {
    const refs = new Set<string>();
    if (session) {
      refs.add("session:" + normalizeSessionRefForMatch(session));
      refs.add("owner:" + session);
    }
    for (const id of origins) refs.add("origin:" + id);
    for (const id of traces) refs.add("trace:" + id);
    if (!refs.size) { yield* this.store.invocationsForRef(); return; }
    const seen = new Set<string>();
    for (const ref of refs) {
      for (const inv of this.store.invocationsForRef(ref)) {
        if (seen.has(inv.id)) continue;
        seen.add(inv.id);
        yield inv;
      }
    }
  }

  remember(inv: InvocationRequest) {
    this.runtime.rememberInvocation(inv);
    this.bytes -= this.terminal.get(inv.id) ?? 0;
    this.terminal.delete(inv.id);
    if (this.liveByInvocation.has(inv.id) || !this.currentFlight(inv.id)) {
      if (!this.activeIds.has(inv.id)) warmParticipants(this.runtime.peek(), inv);
      this.activeIds.add(inv.id);
      return;
    }
    this.activeIds.delete(inv.id);
    const size = Buffer.byteLength(JSON.stringify(inv));
    if (size > 8 * 1024 * 1024) {
      this.runtime.applyHistoryRotation({ invocationIds: [inv.id], flightIds: [], messageIds: [] });
      return;
    }
    this.terminal.set(inv.id, size);
    this.bytes += size;
    while (this.terminal.size > 512 || this.bytes > 8 * 1024 * 1024) {
      const id = this.terminal.keys().next().value!;
      this.bytes -= this.terminal.get(id)!;
      this.terminal.delete(id);
      this.runtime.applyHistoryRotation({ invocationIds: [id], flightIds: [], messageIds: [] });
    }
  }

  stats() {
    const counts = this.runtime.registryCounts();
    const view = this.runtime.peek();
    return {
      ...counts,
      hotActors: indexedCollection(view.actors)?.hot.size ?? counts.actors,
      hotAgents: indexedCollection(view.agents)?.hot.size ?? counts.agents,
      hotEndpoints: indexedCollection(view.endpoints)?.hot.size ?? counts.endpoints,
      hotConversations: indexedCollection(view.conversations)?.hot.size ?? counts.conversations,
      activeInvocations: this.activeIds.size,
      terminalInvocations: this.terminal.size,
      terminalInvocationBytes: this.bytes,
      activeFlights: this.liveFlights.size,
      terminalFlights: counts.flights - this.liveFlights.size,
      recencyWindows: {
        hotHours: this.recency.hotWindowMs / (60 * 60 * 1000),
        warmHours: this.recency.warmWindowMs / (60 * 60 * 1000),
      },
    };
  }

  rotate(now = Date.now(), clearTerminalCache = false) {
    this.completions = 0;
    const view = this.runtime.peek();
    const pinned = new Set(this.liveFlights.keys());
    const predecessors = new Map<string, string[]>();
    const flights = Object.values(view.flights);
    for (const flight of flights) {
      if (this.liveByInvocation.has(flight.invocationId) && this.currentFlight(flight.invocationId)?.id === flight.id) {
        pinned.add(flight.id);
      }
      const next = flight.metadata?.supersededByFlightId;
      if (typeof next === "string") {
        const ids = predecessors.get(next) ?? [];
        ids.push(flight.id);
        predecessors.set(next, ids);
      }
    }
    // Set iteration visits newly added siblings too, including cyclic chains.
    for (const id of pinned) {
      for (const prior of predecessors.get(id) ?? []) pinned.add(prior);
      const next = view.flights[id]?.metadata?.supersededByFlightId;
      if (typeof next === "string") pinned.add(next);
    }
    const unpinnedFlights = flights.filter(f => !pinned.has(f.id));
    const agedFlightIds = new Set(
      unpinnedFlights
        .filter(f => isAgedPastRecencyWindow(f.completedAt ?? f.startedAt ?? 0, this.recency.hotWindowMs, now))
        .map(f => f.id),
    );
    const flightIds = [
      ...agedFlightIds,
      ...overBudget(unpinnedFlights.filter(f => !agedFlightIds.has(f.id)), 200, f => f.completedAt ?? f.startedAt ?? 0),
    ];

    const liveWorkIds = new Set<string>();
    for (const inv of this.active()) {
      const workId = typeof inv.metadata?.workId === "string" ? inv.metadata.workId : undefined;
      if (workId) liveWorkIds.add(workId);
    }
    const records = Object.values(view.collaborationRecords);
    const terminal = records.filter(isCollaborationTerminalState);
    const cold = new Set<string>();
    for (const record of terminal) {
      if (isAgedPastRecencyWindow(record.updatedAt ?? record.createdAt, this.recency.hotWindowMs, now)) {
        cold.add(record.id);
      }
    }
    for (const id of overBudget(terminal.filter(r => !cold.has(r.id)), 500, r => r.updatedAt)) {
      cold.add(id);
    }
    for (const record of records) {
      if (isCollaborationTerminalState(record)) continue;
      if (liveWorkIds.has(record.id)) continue;
      if (!isActiveCollaborationWithinWarmWindow(record, this.recency, now)) {
        cold.add(record.id);
      }
    }
    // Keep the ancestor chain of each retained record, not every historical parent.
    for (const record of records) {
      if (cold.has(record.id)) continue;
      let parent = record.parentId;
      while (parent && cold.delete(parent)) parent = view.collaborationRecords[parent]?.parentId;
    }
    const collaborationIds = [...cold];
    const conversations = pinRegistry(view, this.active(), { now, recency: this.recency });
    const messages = new Set<string>();
    for (const inv of this.active()) {
      if (inv.conversationId) conversations.add(inv.conversationId);
      if (inv.messageId) messages.add(inv.messageId);
    }
    const cutoff = now - 60_000;
    for (const [id, at] of this.lastCompletion) {
      if (at < cutoff) this.lastCompletion.delete(id);
      else conversations.add(id);
    }
    const resident = asyncMessageRecordView(view.messages) ? [] : Object.values(view.messages);
    const evictableMessages = resident.filter(m => !messages.has(m.id) && !conversations.has(m.conversationId)
      && m.createdAt < cutoff && !m.metadata?.pinned);
    const agedMessageIds = new Set(
      evictableMessages
        .filter(m => isAgedPastRecencyWindow(m.createdAt, this.recency.hotWindowMs, now))
        .map(m => m.id),
    );
    const messageIds = [
      ...agedMessageIds,
      ...overBudget(evictableMessages.filter(m => !agedMessageIds.has(m.id)), 2000, m => m.createdAt),
    ];
    for (const m of resident) {
      if ((m.createdAt >= cutoff || m.metadata?.pinned) && !agedMessageIds.has(m.id)) {
        conversations.add(m.conversationId);
      }
    }
    const all = residentRows(view.conversations);
    for (const c of all) {
      if (c.parentConversationId) conversations.add(c.parentConversationId);
    }
    const updated = (c: typeof all[number]) => Number(c.metadata?.updatedAt ?? c.createdAt ?? now);
    const evictableConversations = all.filter(c => !conversations.has(c.id) && !c.metadata?.pinned && updated(c) < cutoff);
    const agedConversationIds = new Set(
      evictableConversations
        .filter(c => isAgedPastRecencyWindow(updated(c), this.recency.hotWindowMs, now))
        .map(c => c.id),
    );
    const conversationIds = [
      ...agedConversationIds,
      ...overBudget(
        evictableConversations.filter(c => !agedConversationIds.has(c.id)),
        clearTerminalCache ? 0 : 128,
        updated,
      ),
    ];
    // A cursor write alone need not load its entire conversation. Such
    // cursors are also recoverable from the member primary key.
    const chats = indexedCollection(view.conversations);
    if (chats) {
      const orphaned = new Set(Object.values(view.readCursors).map(c => c.conversationId)
        .filter(id => !chats.hot.has(id) && !conversations.has(id)));
      for (const id of orphaned) conversationIds.push(id);
    }
    const invocationIds: string[] = [];
    if (clearTerminalCache) {
      invocationIds.push(...this.terminal.keys());
      this.terminal.clear();
      this.bytes = 0;
    } else {
      for (const [id, size] of this.terminal) {
        const inv = view.invocations[id];
        if (!inv || isAgedPastRecencyWindow(inv.createdAt, this.recency.hotWindowMs, now)) {
          invocationIds.push(id);
          this.bytes -= size;
          this.terminal.delete(id);
        }
      }
    }
    this.runtime.applyHistoryRotation({ flightIds, messageIds, conversationIds, collaborationIds, invocationIds });
    return { flights: flightIds.length, messages: messageIds.length, conversations: conversationIds.length,
      collaborationRecords: collaborationIds.length, invocations: invocationIds.length };
  }
}
