import { corpusSchema, type Corpus, type RecordEntry } from "./corpus";
import type { Scenario, Group, Source } from "./types";
const hosts = ["arts-mini", "air-local", "mini"];
const groups: Group[] = ["yours", "working", "blocked", "done"];
const bridges: Source[] = ["vercel", "slack", "linear", "a2a"];
const policies = ["deploy", "read", "budget", "publish", "review", "connect", "write", "merge"];
const titles = [
  "Approve cutover plan",
  "Project peer deliveries",
  "Review replay evidence",
  "Freeze wire contract",
  "Deploy preview",
  "Notify operators",
  "Update tracker",
  "Verify agent handoff",
];
export function fixture(scenario: Scenario, seed: number): Corpus {
  const scale = scenario === "scale-1000x";
  const startMs = 1780000000000;
  const initial: RecordEntry[] = [],
    events: RecordEntry[] = [];
  const offset = Math.abs(seed) % 12;
  function row(kind: RecordEntry["kind"], id: string, extra: Partial<RecordEntry> = {}): RecordEntry {
    return { kind, id, node: "arts-mini", actorId: "coordinator", createdAt: startMs, ...extra };
  }
  function emit(kind: RecordEntry["kind"], id: string, summary: string, extra: Partial<RecordEntry> = {}) {
    events.push(row(kind, id, { summary, ...extra, createdAt: startMs + 1000 * (events.length + 1) }));
  }
  for (let i = 0; i < (scale ? 12 : 1); i++)
    initial.push(
      row("mission", "m" + i, {
        title: scale ? "Cutover wave " + (i + 1) : "Scout Coordination v4 Cutover",
        ...(scale && i >= 10 ? { parentId: "m0" } : {}),
      }),
    );
  for (let i = 0; i < (scale ? 1000 : 8); i++) {
    const n = scale ? i + offset : i;
    const bridge = scale ? n % 10 === 9 : i >= 4;
    const source = bridge ? bridges[scale ? Math.floor(n / 10) % 4 : i - 4] : "scout";
    initial.push(
      row("work", "w" + i, {
        node: bridge ? source : hosts[n % 3],
        source,
        title: titles[i % 8] + (scale ? " #" + (i + 1) : ""),
        group: groups[(n + Math.floor(n / 12)) % 4],
        parentId: "m" + (scale ? n % 12 : 0),
        ...(i === 2 ? { needs: ["w1"], feedsBackTo: ["w1"] } : {}),
        ...(i % 5 === 1 ? { workloadId: "wl_" + i, used: 10 + (n % 75) } : {}),
        ...(scale
          ? {
              proof: ("Check " + i + ": dry-run route verified; peer acknowledged; receipt stored.\n").repeat(
                54,
              ),
            }
          : {}),
      }),
    );
  }
  for (let i = 0; i < (scale ? 40 : 1); i++) {
    initial.push(
      row("chat", "c" + i, { title: "Cutover room " + (i + 1) }),
      row("message", "intro" + i, { conversationId: "c" + i, summary: "Ready for wave " + (i + 1) }),
    );
  }
  if (scale) {
    for (let i = 0; i < 250; i++)
      initial.push(
        row("flight", "f" + i, {
          node: hosts[(i + offset) % 3],
          workId: "w" + i,
          state: "running",
          invocationId: "i" + i,
        }),
      );
    for (let i = 0; i < 80; i++)
      initial.push(
        row("decision", "d" + i, { workId: "w" + i, state: "open", policyKey: policies[(i + offset) % 8] }),
      );
    for (let i = 0; i < 250; i++)
      emit("flight", "f" + i, "Wave check passed", {
        node: hosts[(i + offset) % 3],
        invocationId: "i" + i,
        state: "completed",
        workId: "w" + i,
      });
  } else {
    const link = { requestId: "r", invocationId: "i", workId: "w1", flightId: "f" };
    const peer = { ...link, node: "air-local", actorId: "builder" };
    const review = { ...link, node: "mini", actorId: "reviewer", workId: "w2" };
    const traceId = "1".repeat(32),
      spanId = "2".repeat(16);
    emit("request", "r", "Queue peer projection", {
      ...link,
      state: "queued",
      traceparent: "00-" + traceId + "-" + spanId + "-01",
    });
    emit("message", "ask", "Can you verify peer delivery?", { ...link, conversationId: "c0" });
    emit("invocation", "i", "Dispatch builder", { ...peer, state: "queued", messageId: "ask" });
    emit("flight", "f", "Wake builder", { ...peer, state: "waking" });
    emit("hop", "out", "Deliver ask to air-local", { ...peer, fromNode: "arts-mini", toNode: "air-local" });
    emit("flight", "f", "Project peer hops", { ...peer, state: "running" });
    emit("span", spanId, "Check receipt", { ...peer, traceId, spanId });
    emit("hop", "review", "Forward receipt to mini", { ...review, fromNode: "air-local", toNode: "mini" });
    emit("decision", "d", "Allow preview upload?", { ...peer, state: "open", policyKey: "deploy" });
    emit("flight", "f", "Permission gate", { ...peer, state: "waiting" });
    emit("work", "w1", "Waiting for permission", { ...peer, group: "blocked" });
    emit("decision", "d", "Upload approved", { ...peer, actorId: "operator", state: "approved" });
    emit("work", "w1", "Upload preview", { ...peer, group: "working" });
    emit("flight", "f", "Gather proof", { ...peer, state: "running" });
    emit("work", "w1", "Show proof attached", {
      ...peer,
      proof: "Receipt #" + seed + ": peer acknowledged",
      group: "done",
    });
    emit("work", "w2", "Review proof", { ...review, group: "working" });
    emit("event", "feedback", "Return receipt for revision", { ...review, state: "reopened" });
    emit("work", "w1", "Reopen after review", { ...peer, group: "working" });
    emit("hop", "fix", "Deliver corrected proof", { ...peer, fromNode: "air-local", toNode: "mini" });
    emit("work", "w1", "Proof accepted", { ...peer, group: "done", proof: "Corrected receipt #" + seed });
    emit("work", "w2", "Review complete", { ...review, group: "done" });
    emit("message", "reply", "Verified both delivery hops.", {
      ...peer,
      conversationId: "c0",
      replyToMessageId: "ask",
    });
    emit("flight", "f", "Cutover verified", { ...peer, state: "completed" });
    for (const i of [0, 4, 5, 6])
      emit("work", "w" + i, "Close " + titles[i], {
        group: "done",
        node: i === 0 ? "arts-mini" : bridges[i - 4],
      });
  }
  return { schema: corpusSchema, startMs, initial, events };
}
