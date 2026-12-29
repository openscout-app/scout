import { flightCompletion, isCollaborationTerminalState, type CollaborationRecord, type InvocationRequest } from "@openscout/protocol";
import { agentDirectory, endpointDirectory, conversationDirectory, indexedCollection, isAgentOnActiveField, isCollaborationDormant, isEndpointOnActiveField, type RuntimeRegistrySnapshot } from "./registry.js";
import { isTerminalFlightState } from "./broker-local-invocation-helpers.js";

function workParticipants(r: CollaborationRecord) {
  return [r.ownerId, r.createdById, r.nextMoveOwnerId,
    ...(r.kind === "work_item" ? [r.requestedById, r.waitingOn?.targetId] : [r.askedById, r.answeredById])];
}

/** A newly arrived flight or work item can reference an entirely cold thread. */
export function warmParticipants(view: RuntimeRegistrySnapshot, record: InvocationRequest | CollaborationRecord) {
  if (!indexedCollection(view.actors)) return;
  const ids = new Set<string>();
  if ("targetAgentId" in record) {
    ids.add(record.requesterId);
    ids.add(record.targetAgentId);
  } else {
    if (isCollaborationTerminalState(record)) return;
    for (const id of workParticipants(record)) if (id) ids.add(id);
  }
  if (record.conversationId) {
    indexedCollection(view.conversations)?.pin([record.conversationId]);
    for (const id of view.conversations[record.conversationId]?.participantIds ?? []) ids.add(id);
  }
  indexedCollection(view.actors)?.pin(ids);
  indexedCollection(view.agents)?.pin(ids);
}

export function pinRegistry(snapshot: RuntimeRegistrySnapshot, active: Iterable<InvocationRequest>) {
  const ids = new Set<string>();
  const chats = new Set(Object.values(snapshot.bindings).map(b => b.conversationId));
  for (const f of Object.values(snapshot.flights)) {
    if (isTerminalFlightState(f.state) && !flightCompletion(f)?.awaitingFinal) continue;
    ids.add(f.requesterId);
    ids.add(f.targetAgentId);
  }
  for (const inv of active) {
    ids.add(inv.requesterId);
    ids.add(inv.targetAgentId);
    if (inv.conversationId) chats.add(inv.conversationId);
  }
  for (const r of Object.values(snapshot.collaborationRecords)) {
    if (isCollaborationTerminalState(r) || isCollaborationDormant(r)) continue;
    if (r.conversationId) chats.add(r.conversationId);
    for (const id of workParticipants(r)) if (id) ids.add(id);
  }
  const conversations = indexedCollection(snapshot.conversations);
  if (!conversations) return chats;
  const directory = conversationDirectory(snapshot.conversations);
  for (const id of chats) {
    const parent = directory[id]?.parentConversationId;
    if (parent) chats.add(parent);
    for (const actor of directory[id]?.participantIds ?? []) ids.add(actor);
  }
  conversations.pin(chats);
  const agents = agentDirectory(snapshot.agents);
  for (const a of Object.values(agents)) {
    if (!isAgentOnActiveField(a)) continue;
    const source = a.metadata?.source;
    if (a.metadata?.managedByScout === true || !source || source === "relay-agent-registry" || source === "scout-managed") {
      ids.add(a.id);
      if (a.ownerId) ids.add(a.ownerId);
    }
  }
  const endpoints = Object.values(endpointDirectory(snapshot.endpoints));
  const pinnedEndpoints = new Set<string>();
  for (const e of endpoints) {
    if (!isEndpointOnActiveField(e)) continue;
    if (e.metadata?.managedByScout === true || !["offline", "stopped", "failed", "superseded", "unreachable"].includes(e.state)) ids.add(e.agentId);
  }
  for (const e of endpoints) {
    if (isEndpointOnActiveField(e) && ids.has(e.agentId)) pinnedEndpoints.add(e.id);
  }
  for (const id of ids) if (agents[id]?.ownerId) ids.add(agents[id]!.ownerId!);
  for (const [view, keep] of [[snapshot.actors, ids], [snapshot.agents, ids], [snapshot.endpoints, pinnedEndpoints]] as const) {
    const collection = indexedCollection(view)!;
    collection.pin(keep);
    for (const id of collection.hot.keys()) if (!keep.has(id)) collection.hot.delete(id);
  }
  return chats;
}
