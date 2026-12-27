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
async function workCard(answers: Array<WorkLedger | Error>, { honours = true } = {}) {
  const calls: any[] = [];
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
    if (message.method === "ui/initialize") queueMicrotask(() => send({ id: message.id, result: { hostCapabilities: { serverTools: {}, openLinks: {} } } }));
    if (message.method === "ui/open-link") { links.push(message.params.url); queueMicrotask(() => send({ id: message.id, result: {} })); }
    if (message.method === "ui/notifications/size-changed") { heights.push(message.params.height); if (honours) windowStub.innerHeight = message.params.height; }
    if (message.method !== "tools/call") return;
    calls.push(message.params);
    const ledger = answers.length > 1 ? answers.shift()! : answers[0]!;
    queueMicrotask(() => send({ id: message.id, result: ledger instanceof Error ? { isError: true, content: [] } : { content: [], structuredContent: { ledger } } }));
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
    root, calls, heights, links, settle,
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
  const card = await workCard([listed(row("a", { questions: [{ id: "q", text: "Cover Android?", options: ["Yes"], since: null }] }), row("b"))]);
  await card.result(receipt);
  expect(await card.click("row:a")).toContain("Cover Android?");
  await card.click("answer");
  await card.click("open:b");
  await card.click("scout");
  expect(card.links).toEqual(["http://127.0.0.1:1/inbox", "http://127.0.0.1:1/work/b", "http://127.0.0.1:1/work"]);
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
  expect(await card.click("row:note:m-1")).toContain("Open in Scout");
  await card.settle(170);
  expect(card.heights.at(-1)).toBe(0);
});
