/** Serve the current broker read routes from a test snapshot. */
export function respondSpineSnapshot(
  url: URL,
  snapshot: Record<string, any>,
  localNode: Record<string, any> = { id: "node-1", meshId: "mesh-1", name: "node-1", advertiseScope: "local" },
): Response | null {
  const path = url.pathname;
  const nodeId = String(localNode.id ?? "node-1");
  const nodesMap: Record<string, any> = { [nodeId]: localNode, ...(snapshot.nodes ?? {}) };
  if (path === "/v1/head") return Response.json({ nodeId, seq: 1, storeEpoch: "test:1" });
  if (path === "/v1/nodes") return Response.json({ items: Object.values(nodesMap), hasMore: false });
  if (path.startsWith("/v1/actor/")) {
    const id = decodeURIComponent(path.slice("/v1/actor/".length));
    const agent = snapshot.agents?.[id];
    if (agent && typeof agent === "object") {
      return Response.json({ record: { kind: "agent", ...agent } });
    }
    const actor = snapshot.actors?.[id];
    if (actor && typeof actor === "object") {
      return Response.json({ record: actor });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  if (path === "/v1/actor") {
    const byId = new Map<string, any>();
    for (const actor of Object.values(snapshot.actors ?? {})) {
      if (actor && typeof actor === "object" && "id" in actor) byId.set(String((actor as any).id), actor);
    }
    for (const agent of Object.values(snapshot.agents ?? {})) {
      if (agent && typeof agent === "object" && "id" in agent) {
        byId.set(String((agent as any).id), { kind: "agent", ...(agent as any) });
      }
    }
    return Response.json({ items: [...byId.values()], hasMore: false });
  }
  if (path === "/v1/endpoint") {
    const actorId = url.searchParams.get("actorId");
    const all = Object.values(snapshot.endpoints ?? {}) as Array<Record<string, any>>;
    const items = actorId
      ? all.filter((ep) => ep?.agentId === actorId || ep?.actorId === actorId)
      : all;
    return Response.json({ items, hasMore: false });
  }
  if (path.startsWith("/v1/conversation/")) {
    const id = decodeURIComponent(path.slice("/v1/conversation/".length));
    const conv = snapshot.conversations?.[id];
    return conv ? Response.json({ record: conv }) : Response.json({ error: "not_found" }, { status: 404 });
  }
  if (path === "/v1/conversation") return Response.json({ items: Object.values(snapshot.conversations ?? {}), hasMore: false });
  if (path === "/v1/member") {
    const items = Object.values(snapshot.readCursors ?? {}).map((cursor: any) => ({
      ...cursor,
      readSeq: cursor.lastReadSeq,
    }));
    return Response.json({ items, hasMore: false });
  }
  if (path.startsWith("/v1/message/")) {
    const id = decodeURIComponent(path.slice("/v1/message/".length));
    const message = snapshot.messages?.[id];
    return message ? Response.json({ record: message }) : Response.json({ error: "not_found" }, { status: 404 });
  }
  if (path === "/v1/message") {
    const conversationId = url.searchParams.get("conversationId");
    const all = Object.values(snapshot.messages ?? {}) as Array<Record<string, any>>;
    const items = conversationId ? all.filter((m) => m?.conversationId === conversationId) : all;
    return Response.json({ items, hasMore: false });
  }
  if (path === "/v1/messages") {
    const conversationId = url.searchParams.get("conversationId");
    const since = Number(url.searchParams.get("since") ?? 0);
    const items = (Object.values(snapshot.messages ?? {}) as Array<Record<string, any>>)
      .filter((m) => (!conversationId || m?.conversationId === conversationId) && m?.createdAt >= since)
      .sort((a, b) => a.createdAt - b.createdAt);
    return Response.json(items.slice(-Math.min(Number(url.searchParams.get("limit") ?? 100), 500)));
  }
  if (path.startsWith("/v1/invocation/")) {
    const id = decodeURIComponent(path.slice("/v1/invocation/".length));
    const invocation = snapshot.invocations?.[id];
    return invocation ? Response.json({ record: invocation }) : Response.json({ error: "not_found" }, { status: 404 });
  }
  if (path === "/v1/invocation") {
    const conversationId = url.searchParams.get("conversationId");
    const all = Object.values(snapshot.invocations ?? {}) as Array<Record<string, any>>;
    const items = conversationId ? all.filter((inv) => inv?.conversationId === conversationId) : all;
    return Response.json({ items, hasMore: false });
  }
  if (path === "/v1/flight") {
    const invocationId = url.searchParams.get("invocationId");
    const targetActorId = url.searchParams.get("targetActorId");
    let items = Object.values(snapshot.flights ?? {}) as Array<Record<string, any>>;
    if (invocationId) items = items.filter((f) => f?.invocationId === invocationId);
    if (targetActorId) items = items.filter((f) => f?.targetAgentId === targetActorId);
    const state = url.searchParams.get("state");
    if (state) items = items.filter((f) => f?.state === state);
    return Response.json({ items, hasMore: false });
  }
  return null;
}
