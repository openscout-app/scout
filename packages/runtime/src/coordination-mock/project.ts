import type { Corpus, RecordEntry } from "./corpus";
import { mockResponder } from "./corpus";
import type { Base, Item, MapNode, Decision, Flight, Chat, Turn, Audit, WorkEvent, Mission } from "./types";

function ref(r: RecordEntry) {
  return Buffer.from(JSON.stringify([r.source ?? "scout", r.node, r.kind, r.id])).toString("base64url");
}
function base(r: RecordEntry, version: number): Base {
  const external = !!r.source && r.source !== "scout";
  const local = r.node === "arts-mini" || r.node === "local";
  return {
    ref: ref(r),
    source: r.source ?? "scout",
    authorityNodeId: r.node,
    reach: external ? "outside" : local ? "this_host" : "my_hosts",
    authority: external
      ? r.source === "vercel"
        ? "scoped"
        : "external"
      : local
        ? "owner"
        : r.node === "mini"
          ? "observe"
          : "control",
    executionMode: r.workloadId ? "workload" : r.kind === "work" || r.kind === "mission" ? "work" : null,
    version,
    updatedAt: r.createdAt,
    actions: ["inspect"],
    stale: false,
  };
}
export function project(corpus: Corpus, step: number) {
  const rows = new Map<string, RecordEntry>(),
    versions = new Map<string, number>();
  const events = corpus.events.slice(0, step);
  function put(r: RecordEntry) {
    const key = r.kind + ":" + r.id;
    const prev = rows.get(key);
    rows.set(key, prev ? { ...prev, ...r } : r);
    versions.set(key, (versions.get(key) ?? 0) + 1);
  }
  corpus.initial.forEach(put);
  events.forEach(put);
  for (const r of rows.values())
    if (r.kind === "message" && r.conversationId && !rows.has("chat:" + r.conversationId)) {
      put({ kind: "chat", id: r.conversationId, node: r.node, actorId: r.actorId, createdAt: r.createdAt });
    }
  const lookup = (kind: string, id?: string) => {
    const row = id && rows.get(kind + ":" + id);
    return row ? ref(row) : undefined;
  };
  const work = (id?: string) => lookup("work", id) ?? lookup("mission", id);
  const links = (ids: string[] = []) => ids.flatMap((id) => work(id) ?? []);
  const items: Item[] = [],
    decisions: Decision[] = [],
    flights: Flight[] = [],
    chats: Chat[] = [],
    turns: Turn[] = [];
  const sources = new Set<Base["source"]>();
  const counts = new Map<string, number>();
  for (const [key, r] of rows) {
    const b = base(r, versions.get(key)!);
    sources.add(b.source);
    const title = r.title ?? r.kind + " " + r.id.slice(0, 8);
    const summary = mockResponder(r) ?? r.summary ?? title;
    const workRef = work(r.workId);
    switch (r.kind) {
      case "mission":
      case "work":
        items.push({
          ...b,
          kind: r.kind,
          title,
          group:
            r.group ??
            (r.state === "done" || r.state === "completed"
              ? "done"
              : r.state === "blocked"
                ? "blocked"
                : "working"),
          parentRef: work(r.parentId),
          needs: links(r.needs),
          feedsBackTo: links(r.feedsBackTo),
          proof: r.proof,
          ...(r.workloadId
            ? { workloadId: r.workloadId, budget: { compartment: "compute", used: r.used ?? 0, limit: 100 } }
            : {}),
        });
        break;
      case "decision": {
        const policyKey = r.policyKey ?? "review",
          clusterKey = "policy:" + policyKey,
          state = r.state ?? "open";
        if (state === "open" || state === "pending")
          counts.set(clusterKey, (counts.get(clusterKey) ?? 0) + 1);
        decisions.push({
          ...b,
          title: r.summary ?? policyKey + " approval",
          workRef,
          state,
          policyKey,
          clusterKey,
          clusterCount: 0,
        });
        break;
      }
      case "flight":
        flights.push({ ...b, workRef, invocationId: r.invocationId, state: r.state ?? "queued", summary });
        break;
      case "chat":
        chats.push({ ...b, title });
        break;
      case "message": {
        const chatRef = lookup("chat", r.conversationId);
        if (chatRef) turns.push({ ...b, chatRef, actorId: r.actorId, body: summary, createdAt: r.createdAt });
      }
    }
  }
  for (const d of decisions) d.clusterCount = counts.get(d.clusterKey) ?? 0;
  const inbox = decisions.filter((d) => ["open", "pending"].includes(d.state));
  const index = new Map(items.map((i) => [i.ref, i]));
  // Walk toward the root, counting each leaf once per ancestor, even on malformed cycles.
  function ancestors(id: string | undefined, add: (m: Mission) => void) {
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const item = index.get(id);
      if (item?.rollup) add(item.rollup);
      id = item?.parentRef;
    }
  }
  for (const i of items)
    if (i.kind === "mission")
      i.rollup = {
        childCounts: { yours: 0, working: 0, blocked: 0, done: 0 },
        activeFlights: 0,
        openDecisions: 0,
      };
  for (const i of items) if (i.kind === "work") ancestors(i.parentRef, (m) => m.childCounts[i.group]++);
  for (const f of flights)
    if (!["completed", "failed", "cancelled"].includes(f.state))
      ancestors(f.workRef, (m) => m.activeFlights++);
  for (const d of inbox) ancestors(d.workRef, (m) => m.openDecisions++);
  for (const i of items)
    if (i.rollup) {
      const { blocked, yours, working } = i.rollup.childCounts;
      i.group = blocked ? "blocked" : yours ? "yours" : working ? "working" : "done";
    }
  const map: MapNode[] = items.map((i) => ({
    ...i,
    unmetNeeds: i.needs.filter((n) => index.get(n)?.group !== "done"),
    loopTargets: i.feedsBackTo,
    edges: [
      ...i.needs.map((to) => ({ from: i.ref, to, kind: "needs" as const, loop: false })),
      ...i.feedsBackTo.map((to) => ({ from: i.ref, to, kind: "feedsBackTo" as const, loop: true })),
    ],
  }));
  const audit: Audit[] = [],
    history: WorkEvent[] = [];
  events.forEach((r, n) => {
    const summary = mockResponder(r) ?? r.summary ?? r.state ?? r.kind;
    const event = {
      withoutOperator: r.withoutOperator ?? r.actorId !== "operator",
      ...base({ ...r, kind: "event", id: "step-" + n }, 1),
      kind: r.eventKind ?? r.kind,
      actorId: r.actorId,
      summary,
      createdAt: r.createdAt,
    };
    audit.push(event);
    const workRef = work(r.workId ?? (r.kind === "work" ? r.id : undefined));
    if (workRef)
      history.push({
        ref: event.ref,
        workRef,
        kind: event.kind,
        actorId: r.actorId,
        summary,
        createdAt: r.createdAt,
      });
  });
  return { sources: [...sources], items, map, inbox, decisions, flights, chats, turns, audit, history };
}
