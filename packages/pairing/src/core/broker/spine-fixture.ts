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
  if (path === "/v1/endpoint") return Response.json({ items: Object.values(snapshot.endpoints ?? {}), hasMore: false });
  if (path === "/v1/conversation") return Response.json({ items: Object.values(snapshot.conversations ?? {}), hasMore: false });
  if (path === "/v1/member") {
    const items = Object.values(snapshot.readCursors ?? {}).map((cursor: any) => ({
      ...cursor,
      readSeq: cursor.lastReadSeq,
    }));
    return Response.json({ items, hasMore: false });
  }
  if (path === "/v1/message") return Response.json({ items: Object.values(snapshot.messages ?? {}), hasMore: false });
  if (path === "/v1/invocation") return Response.json({ items: Object.values(snapshot.invocations ?? {}), hasMore: false });
  if (path === "/v1/flight") return Response.json({ items: Object.values(snapshot.flights ?? {}), hasMore: false });
  return null;
}
