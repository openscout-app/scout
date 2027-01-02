import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { LedgerRow, WorkLedger } from "./ledger-row.ts";

const script = readFileSync(new URL("./html/flight-tail.html", import.meta.url), "utf8").match(/<script type="module">([\s\S]+?)<\/script>/u)![1]!;
const timers = new Set<ReturnType<typeof setTimeout>>();
afterEach(() => { for (const timer of timers) clearTimeout(timer); timers.clear(); });

const row = (key: string, over: Partial<LedgerRow> = {}): LedgerRow => ({
  key, flightId: `flt-${key}`, title: `Task ${key}`, name: null, harness: "codex", host: null, mark: "working", status: "Running the tests", lead: null, onYou: false, since: Date.now(),
  canCancel: false, wait: null, said: null, parts: [], questions: [], latest: [], workUrl: `http://127.0.0.1:1/work/${key}`, followUrl: null, ...over,
});

/**
 * Runs the shipped Work card against a synthetic host, not a browser. `honours` is a host that gives a card the height it
 * asks for, zero included. The card's own waits run 100 times faster.
 */
async function workCard(answers: Array<WorkLedger | { plan: object } | Error>, { honours = true, chats = false } = {}) {
  const calls: any[] = [];
  const said: string[] = [];
  const heights: number[] = [];
  const links: string[] = [];
  let receive!: (event: { source: unknown; data: unknown }) => void;
  const listeners: Record<string, (event: any) => void> = {};
  const root = { innerHTML: "", addEventListener: (type: string, listener: any) => { listeners[type] = listener; }, querySelector: () => null };
  // 34px for a card with rows, 24px for one line, nothing for an empty card.
  const measured = () => (root.innerHTML.includes("l-rows") ? 34 : root.innerHTML.includes("l-note") ? 24 : 0);
  const windowStub: any = { innerWidth: 700, innerHeight: 150, addEventListener: (_: string, listener: typeof receive) => { receive = listener; } };
  const send = (message: object) => receive({ source: parent, data: { jsonrpc: "2.0", ...message } });
  const parent = { postMessage(message: any) {
    if (message.method === "ui/initialize") queueMicrotask(() => send({ id: message.id, result: { hostCapabilities: { serverTools: {}, openLinks: {}, ...(chats && { message: {} }) } } }));
    if (message.method === "ui/open-link") { links.push(message.params.url); queueMicrotask(() => send({ id: message.id, result: {} })); }
    if (message.method === "ui/message") { said.push(message.params.content[0].text); queueMicrotask(() => send({ id: message.id, result: {} })); }
    if (message.method === "ui/notifications/size-changed") { heights.push(message.params.height); if (honours) windowStub.innerHeight = message.params.height; }
    if (message.method !== "tools/call") return;
    calls.push(message.params);
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    queueMicrotask(() => send({ id: message.id, result: answer instanceof Error ? { isError: true, content: [] } : { content: [], structuredContent: "plan" in answer ? answer : { ledger: answer } } }));
  } };
  windowStub.parent = parent;
  runInNewContext(script, {
    window: windowStub, URL, queueMicrotask, clearTimeout, requestAnimationFrame: () => 0, ResizeObserver: class { observe() {} }, performance, CSS: { escape: String },
    setTimeout: (run: () => void, ms = 0) => { const timer = setTimeout(run, ms > 60_000 ? ms : ms / 100); timers.add(timer); return timer; },
    document: {
      documentElement: { style: { setProperty() {} }, setAttribute() {}, getBoundingClientRect: () => ({ height: measured() }) },
      hidden: false, activeElement: null, getElementById: () => root, querySelector: () => null, addEventListener() {},
    },
  });
  await Bun.sleep(5);
  const settle = (ms = 25) => Bun.sleep(ms);
  return {
    root, calls, said, heights, links, settle,
    input: async (args: object) => { send({ method: "ui/notifications/tool-input", params: { arguments: args } }); await settle(5); return root.innerHTML; },
    result: async (params: object) => { send({ method: "ui/notifications/tool-result", params }); await settle(); return root.innerHTML; },
    click: async (key: string) => {
      const target = { dataset: { key }, closest: (selector: string) => (selector === "[data-key]" ? target : null) };
      listeners.click!({ target });
      await settle(5);
      return root.innerHTML;
    },
  };
}

const receipt = { structuredContent: { flightId: "flt-a", state: "queued", targetAgentId: "builder.host", prompt: "Private instructions" }, _meta: { "openscout/card-at": 42, "openscout/web": "http://127.0.0.1:1" } };
const listed = (...rows: LedgerRow[]): WorkLedger => ({ superseded: false, rows, more: 0 });
const withSummary = (rows: LedgerRow[], more: number, summary: string): WorkLedger => ({ superseded: false, rows, more, summary });
const folded: WorkLedger = { superseded: true, rows: null, more: 0 };

test("the shipped card draws bundled harness marks, including a cancelled Grok row", async () => {
  const since = Date.now() - 4 * 60_000;
  const card = await workCard([withSummary([
    row("g", { title: "Draft the migration notes", harness: "grok-acp", status: "Reading the schema", since }),
    row("k", { title: "Review the sign-in flow", harness: "claude", status: "Checks are green", since: Date.now() - 14 * 60_000 }),
    row("u", { title: "Watch the queue", harness: "zeta", status: "Waiting on the log", since }),
    row("x", { title: "Tighten the query plan", harness: "codex", status: "Running the tests", since: Date.now() - 16 * 60_000 }),
    row("c", { title: "Drop the extra pass", harness: "grok-acp", mark: "cancelled", status: "Cancelled", since }),
  ], 1, "4 working — 1 more")]);
  const html = await card.result(receipt);
  expect(html).toContain("4 working — 1 more");
  expect(html).toContain("viewBox='0 0 34 33'");
  expect(html).toContain("viewBox='0 0 24 24'><path d='m4.7 16");
  expect(html).toContain('aria-label="Draft the migration notes, Grok, Reading the schema, in progress"');
  expect(html).toContain('aria-label="Drop the extra pass, Grok, Cancelled, cancelled"');
  expect(html).toContain('class="l-stop"');
  expect(html).toContain("<b>Z</b>");
  expect(html).not.toContain("<b>G</b>");
  expect(html).not.toContain("<b>C</b>");
});

test("a permission wait asks for review without navigating or sending a decision", async () => {
  const card = await workCard([listed(row("a", { mark: "waiting", permission: true }))]);
  await card.result(receipt);
  expect(await card.click("row:a")).toContain("Review permission");
  await card.click("review:flt-a");
  expect(card.calls.filter(call => call.name === "scout_permission_review").map(call => call.arguments))
    .toEqual([{ flightId: "flt-a" }]);
  expect(card.links).toEqual([]);
  expect(card.said).toEqual([]);
});

test("the card says which card it is, then draws the rows the server sends", async () => {
  const card = await workCard([withSummary([row("a"), row("b", { mark: "waiting", status: "Waiting on you", onYou: true })], 0, "Waiting on you — 1 working")]);
  const html = await card.result(receipt);
  expect(card.calls[0]).toMatchObject({ name: "scout_flight_tail" });
  expect(card.calls[0].arguments).toEqual({ flightId: "flt-a", card: { at: 42 } });
  expect(html).toContain("Waiting on you — 1 working");
  expect(html).toContain("Task b");
  expect(html).not.toContain("Private instructions");
});

test("clicking Show more expands in place even after tasks finish, and Show fewer collapses back", async () => {
  const five = Array.from({ length: 5 }, (_, i) => row(`t${i}`, { mark: "done", status: "Done" }));
  const seven = [...five, row("t5", { mark: "done", status: "Done" }), row("t6", { mark: "done", status: "Done" })];
  const card = await workCard([withSummary(five, 2, "7 finished"), withSummary(seven, 0, "7 finished"), withSummary(five, 2, "7 finished")]);
  const initial = await card.result(receipt);
  expect(initial).toContain("7 finished");
  expect(initial).toContain("Show 2 more");
  await card.click("more");
  await card.settle();
  expect(card.calls[1].arguments.card).toEqual({ at: 42, expanded: true });
  expect(card.root.innerHTML).toContain("Task t6");
  expect(card.root.innerHTML).toContain("Show fewer");
  await card.click("less");
  await card.settle();
  expect(card.calls[2].arguments.card).toEqual({ at: 42 });
  expect(card.root.innerHTML).toContain("Show 2 more");
});

test("a row opens in place, and its links go to Scout through the host", async () => {
  const card = await workCard([listed(row("a", { questions: [
    { id: "q", text: "Cover Android?", options: ["Yes"], since: null },
    { id: "permission-17", permission: true, text: "Run tests?", options: ["Allow once"], since: null },
  ] }), row("b"))]);
  await card.result(receipt);
  expect(await card.click("row:a")).toContain("Cover Android?");
  await card.click("answer");
  await card.click("answer:permission-17");
  await card.click("open:b");
  await card.click("scout");
  expect(card.links).toEqual([
    "http://127.0.0.1:1/inbox", "http://127.0.0.1:1/inbox?request=permission%3Apermission-17",
    "http://127.0.0.1:1/work/b", "http://127.0.0.1:1/work",
  ]);
  expect(card.calls.every((call) => call.name === "scout_flight_tail")).toBe(true);
  expect(await card.click("row:a")).not.toContain("Cover Android?");
});

test("a superseded card takes zero height in a host that allows it", async () => {
  const card = await workCard([folded]);
  await card.result(receipt);
  expect(card.root.innerHTML).toBe('<div class="card"></div>');
  expect(card.heights).toEqual([0]);
});

test("a host that keeps the frame open gets one line, and Show brings the task back to stay", async () => {
  const card = await workCard([folded, listed(row("a"))], { honours: false });
  await card.result(receipt);
  expect(card.root.innerHTML).toContain("Moved to the newer Work card");
  expect(card.heights).toEqual([0, 24]);
  await card.click("show");
  await card.settle();
  expect(card.root.innerHTML).toContain("Task a");
  expect(card.calls[1].arguments.card).toMatchObject({ at: 42, pinned: true });
});

test("a finished card only asks whether it is still the newest, and folds when it is not", async () => {
  const card = await workCard([listed(row("a", { mark: "done", status: "Done" })), folded]);
  await card.result(receipt);
  await card.settle(170);
  expect(card.calls[1].arguments.card).toEqual({ at: 42, idle: true });
  expect(card.heights.at(-1)).toBe(0);
});

test("a failed refresh keeps the rows, and a runtime that is down says how to start Scout", async () => {
  const card = await workCard([listed(row("a")), new Error("down")]);
  await card.result(receipt);
  await card.settle(60);
  expect(card.calls.length).toBeGreaterThan(1);
  expect(card.root.innerHTML).toContain("Task a");
  expect(await card.result({ isError: true, content: [{ type: "text", text: "ECONNREFUSED" }], _meta: { "openscout/runtime": "unavailable" } })).toContain("Scout isn't running");
});

test("hydrates flightless FYI card rows from _meta and folds superseded FYI cards", async () => {
  const noteRow: LedgerRow = {
    key: "note:m-1",
    flightId: null,
    kind: "note",
    title: "UI Layout Review",
    name: null,
    project: "workspace",
    harness: "antigravity",
    host: null,
    mark: "done",
    status: "FYI · Main is green.",
    lead: null,
    onYou: false,
    since: 100,
    canCancel: false,
    wait: null,
    said: "FYI: Main is green.",
    parts: [],
    questions: [],
    latest: [],
    workUrl: null,
    followUrl: "http://127.0.0.1:1/sessions/55d6a8",
  };
  const card = await workCard([withSummary([noteRow], 0, "1 note sent"), folded]);
  const html = await card.result({
    structuredContent: { ok: true, state: "queued", ids: { messageId: "m-1", targetAgentId: "flat-antigravity-55d6a8a8" } },
    _meta: { "openscout/card-at": 100, "openscout/web": "http://127.0.0.1:1", "openscout/card-row": noteRow },
  });
  expect(card.calls[0].arguments).toEqual({ flightId: "note:m-1", card: { at: 100 } });
  expect(html).toContain("UI Layout Review");
  expect(html).toContain("FYI · Main is green.");
  expect(await card.click("row:note:m-1")).toContain("Open session");
  await card.settle(170);
  expect(card.heights.at(-1)).toBe(0);
});

/* ── plans ── */

const words = (html: string) => html.replace(/<svg[\s\S]*?<\/svg>|<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const count = (html: string, text: string) => html.split(text).length - 1;
const web = { "openscout/web": "http://127.0.0.1:1" };

const worker = (index: number, label: string, over: object = {}) => ({
  index, label, raw: label, stageRole: "worker", stageIndex: 0, role: null, profile: null, harness: "claude", model: null, resolvedModel: null, reasoningEffort: null, host: null, agentTarget: null, workId: null, flightId: null, state: "planned", ...over,
});
const dryRun = {
  dryRun: true, workId: "work-run-1", runId: "run-1", mode: "panel", title: "Review the sign-in flow", brief: "Find what breaks when a session expires.", state: "planned",
  workers: [
    worker(0, "opus", { profile: "opus", resolvedModel: "claude-opus-5-6" }),
    worker(1, "codex", { harness: "codex", host: "build-host" }),
    worker(2, "security", { raw: "security:codex", harness: "codex", model: "gpt-5.4", reasoningEffort: "high" }),
  ],
  synthesizer: worker(3, "opus", { stageRole: "synthesizer", stageIndex: 1, profile: "opus", resolvedModel: "claude-opus-5-6" }),
  flightId: null, workUrl: "http://127.0.0.1:1/work/work-run-1",
};

const task = (key: string, needs: string[] = [], over: object = {}) => ({
  key, workId: `work-${key}`, title: `Task ${key}`, stage: null, lane: null, host: null, harness: "claude", model: null, summary: `Scope of ${key}.`,
  needs: needs.map((need) => `work-${need}`), feedsBackTo: [] as string[], unmetNeeds: [] as string[], contextPaths: [], readiness: needs.length ? "waiting" : "ready", ...over,
});
const boardPlan = (tasks: object[]) => ({ senderId: "agent.lead", rootWorkId: "swarm-1", parentWorkId: null, title: "Ship the importer", summary: "Import old boards.", deputizeLead: false, localHost: "workstation", tasks, readyWorkIds: [], backEdges: [] });
const relay = boardPlan([
  task("design", [], { stage: "Design", lane: "workstation", host: "workstation", model: "claude-opus-5-6" }),
  task("review", ["design"], { stage: "Review", lane: "build-host", host: "build-host", harness: "codex", feedsBackTo: ["work-design"] }),
  task("build", ["review"], { stage: "Build", lane: "build-host", host: "build-host", harness: "codex" }),
]);
const stands = (...readiness: string[]) => ({ plan: { rootWorkId: "swarm-1", title: "Ship the importer", tasks: relay.tasks.map((entry: any, i) => ({ key: entry.key, workId: entry.workId, readiness: readiness[i], unmetNeeds: [], summary: null, updatedAt: 1 })) } });

test("a dry run draws every worker and the last step as a preview, and never says that anything was sent", async () => {
  const card = await workCard([listed(row("a"))], { chats: true });
  expect(words(await card.input({ brief: dryRun.brief, dryRun: true }))).toBe("Planning…");
  const html = await card.result({ structuredContent: dryRun, _meta: web });
  const text = words(html);
  expect(text).toStartWith("Preview Review the sign-in flow");
  expect(text).toContain("4 agents on 2 hosts. Nothing saved or started.");
  expect(text).not.toMatch(/Sent|Sending/);
  // The runtime's own model wins over the profile's name, and a target without one keeps its harness.
  for (const row of ["Worker 1 Opus 5.6 this host", "Worker 2 Codex build-host", "Security GPT-5.4 this host", "Synthesis Opus 5.6 this host"]) expect(text).toContain(row);
  expect(count(html, "data-away")).toBe(1);
  expect(text).toContain("The same brief. Find what breaks when a session expires.");
  // Three taps join one bus, which ends in the last step.
  expect(count(html, 'class="p-tap" data-kind="join"')).toBe(4);
  expect(count(html, 'class="p-tip"')).toBe(1);
  // It exists only in this chat: there is nothing to follow or to open.
  expect(card.calls).toEqual([]);
  expect(html).not.toContain('data-key="open:');
  expect(words(await card.click("row:4"))).toContain("Starts after Worker 1, Worker 2 and Security.");
  expect(words(await card.click("start"))).toContain("Asked in the chat to start it.");
  expect(card.said).toEqual(['Start "Review the sign-in flow": run work_start again with the same arguments, without dryRun.']);
  expect(card.root.innerHTML).not.toContain('data-key="start"');
});

test("a planned run without an ask reads Planned, and a run with one keeps its ledger row", async () => {
  const card = await workCard([new Error("down")]);
  expect(words(await card.result({ structuredContent: { ...dryRun, dryRun: false } }))).toStartWith("Planned Review the sign-in flow");
  const sent = await workCard([new Error("down")]);
  const text = words(await sent.result({ structuredContent: { ...dryRun, dryRun: false, state: "active", flightId: "flt-a" } }));
  expect(text).toContain("Sent");
  expect(text).not.toContain("Preview");
});

test("a board plan draws its order and its dashed loop, then follows the stages in place", async () => {
  const card = await workCard([
    stands("ready", "waiting", "waiting"), stands("claimed", "waiting", "waiting"), stands("claimed", "review", "waiting"), stands("completed", "completed", "completed"),
  ]);
  const planned = await card.result({ structuredContent: relay, _meta: web });
  expect(card.calls[0]).toMatchObject({ name: "scout_flight_tail" });
  expect(card.calls[0].arguments).toEqual({ workId: "swarm-1" });
  expect(words(planned)).toStartWith("Planned Ship the importer");
  expect(words(planned)).toContain("3 stages on 2 hosts. On the board, not started.");
  expect(words(planned)).not.toContain("Sent");
  // The rail shows the order, so the column that says it in words stays hidden until there is a state to show.
  expect(planned).toContain('class="p-rows p-quiet" data-rail');
  expect(count(planned, 'class="p-into"')).toBe(2);
  expect(count(planned, 'class="p-tap" data-kind="loop"')).toBe(2);
  expect(count(planned, "data-on")).toBe(0);
  const order = (html: string) => [...html.matchAll(/data-key="row:(\d)"/g)].map((match) => match[1]);
  const opened = await card.click("row:2");
  expect(words(opened)).toContain("Scope of review. Starts after Design. Can send work back to Design.");
  expect(words(opened)).toContain("work-review");

  const until = async (text: string) => {
    for (let i = 0; i < 500 && !words(card.root.innerHTML).includes(text); i += 1) await card.settle(2);
    expect(words(card.root.innerHTML)).toContain(text);
    return card.root.innerHTML;
  };
  expect(words(await until("0 of 3 done."))).toStartWith("Working");
  expect(await until("0 of 3 done. Review sent it back to Design.")).toContain('class="p-tap" data-kind="loop" data-on');
  expect(words(await until("3 of 3 done."))).toStartWith("Done");
  // The rows and the open stage stay where they are, and a finished plan is not read again.
  expect(order(card.root.innerHTML)).toEqual(["1", "2", "3"]);
  expect(card.root.innerHTML).toContain('aria-expanded="true"');
  const reads = card.calls.length;
  await card.settle(150);
  expect(card.calls.length).toBe(reads);
  await card.click("open:swarm-1");
  expect(card.links).toEqual(["http://127.0.0.1:1/work/swarm-1"]);
});

test("a plan that one rail cannot draw says its order in words", async () => {
  const card = await workCard([new Error("old runtime")]);
  const tangled = boardPlan([task("a"), task("b", ["a"]), task("c", ["a"]), task("d", ["b", "c"], { feedsBackTo: ["work-a"] })]);
  const html = await card.result({ structuredContent: tangled });
  expect(html).not.toContain("p-rail\"");
  expect(words(html)).toContain("Starts 1 Task a");
  for (const order of ["First", "After 1", "After 2 and 3", "to 1"]) expect(words(html)).toContain(order);
  // The runtime could not say where the stages stand, so the card does not claim that none started.
  expect(words(html)).toContain("4 stages. On the board.");
  expect(words(html)).not.toContain("not started");
});

test("a long plan lists eight stages until the rest are asked for", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `t${i + 1}`);
  const card = await workCard([new Error("down")]);
  const rows = (html: string) => count(html, 'data-key="row:');
  const html = await card.result({ structuredContent: boardPlan(names.map((name, i) => task(name, i ? [names[i - 1]!] : []))) });
  expect(rows(html)).toBe(8);
  expect(words(html)).toContain("Show all 12 stages");
  expect(rows(await card.click("more"))).toBe(12);
  await card.click("row:12");
  const fewer = await card.click("less");
  expect(rows(fewer)).toBe(8);
  expect(fewer).not.toContain("p-detail\"");
});
