// Rebuild only the read-only destinations that inline cards link to. The
// server owns the origin. A card cannot choose a new destination or append arbitrary parameters.
const indexes = new Set(["/", "/work", "/work/board", "/sessions", "/hosts", "/inbox", "/messages", "/chats", "/ops/tail"]);

const validId = /^[\p{L}\p{N}_~-][\p{L}\p{N}\p{M}_.:@+~ -]{0,255}$/u;

function segment(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const id = decodeURIComponent(raw);
    // A session ref can contain colons. Never decode a separator, a traversal
    // segment or another layer of URL escaping into the browser's route.
    return validId.test(id) ? encodeURIComponent(id) : null;
  } catch { return null; }
}

// An ask may have a receipt before it has a work page or a session. Match
// the two view choices and IDs produced by buildFollowPath and the runtime.
function followPath(page: string): string | null {
  const query = new URLSearchParams(page.slice("/follow?".length));
  const view = query.get("view");
  if (view !== "tail" && view !== "session") return null;
  const clean = new URLSearchParams({ view });
  for (const [key, id] of query) {
    if (key === "view") continue;
    if (!["flightId", "invocationId", "conversationId", "workId", "sessionId", "targetAgentId"].includes(key)
      || clean.has(key) || !validId.test(id)) return null;
    clean.set(key, id);
  }
  const path = `/follow?${clean}`;
  return clean.size > 1 && page === path ? path : null;
}

/** Review only. A decision still goes through the Inbox's own confirmation. */
export function permissionInboxPath(id: string): string {
  return `/inbox?request=${encodeURIComponent("permission:" + id)}`;
}

export function localCardPath({ workId, page }: { workId?: string; page?: string }): string | null {
  if (workId !== undefined) {
    return page === undefined && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/.test(workId)
      ? `/work/${workId}` : null;
  }
  if (!page) return null;
  if (indexes.has(page)) return page;
  if (page.startsWith("/inbox?")) {
    const request = new URLSearchParams(page.slice("/inbox?".length)).get("request");
    const id = request?.startsWith("permission:") ? request.slice("permission:".length) : "";
    return validId.test(id) && page === permissionInboxPath(id) ? page : null;
  }
  if (page.startsWith("/follow?")) return followPath(page);
  const parts = page.split("/");
  if (parts[0] !== "") return null;
  const [, area, first, second, third] = parts;
  if (parts.length === 3) {
    if (area === "agents" && first?.endsWith("?tab=observe")) {
      const agent = segment(first.slice(0, -"?tab=observe".length));
      return agent ? `/agents/${agent}?tab=observe` : null;
    }
    const id = segment(first);
    if (!id) return null;
    if (area === "show") return `/show/${id}`;
    if (area === "c") return `/c/${id}`;
    if (area === "sessions" && id !== "hosts") return `/sessions/${id}`;
  }
  if (parts.length === 4 && area === "messages" && first === "agent") {
    const agent = segment(second);
    return agent ? `/messages/agent/${agent}` : null;
  }
  if (parts.length === 5) {
    const session = segment(third);
    if (!session) return null;
    const host = area === "sessions" && first === "hosts" && segment(second);
    if (host) return `/sessions/hosts/${host}/${session}`;
    const agent = area === "agents" && second === "sessions" && segment(first);
    if (agent) return `/agents/${agent}/sessions/${session}`;
  }
  return null;
}
