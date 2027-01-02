import { describe, expect, test } from "bun:test";
import type { InvocationRequest, OperatorCardView, WorkRunSummary } from "@openscout/protocol";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import { LEDGER_CARD_LEASE_MS, LedgerCards } from "./ledger-cards.ts";
import { readWorkLedger, type LedgerSource } from "./ledger-read.ts";

const NOW = 1_800_000_000_000;
const ago = (minutes: number) => NOW - minutes * 60_000;
type Ask = { id: string; chat?: string | null; state?: string; sent?: number; done?: number; agent?: string; meta?: object; run?: string };

function runtime(asks: Ask[], over: Partial<LedgerSource> = {}) {
  const reads: string[] = [];
  const flight = (ask: Ask) => ({
    id: `flt-${ask.id}`, invocationId: `inv-${ask.id}`, requesterId: "builder.host", targetAgentId: ask.agent ?? `${ask.id}.host`, state: ask.state ?? "running",
    startedAt: ago(ask.sent ?? 5), completedAt: ask.done === undefined ? undefined : ago(ask.done),
    metadata: { workId: `work-${ask.id}`, harness: "codex", ...ask.meta },
  }) as unknown as ScoutFlightRecord;
  const invocation = (ask: Ask) => ({
    id: `inv-${ask.id}`, requesterId: "builder.host", createdAt: ago(ask.sent ?? 5), conversationId: "c1",
    metadata: { ...(ask.chat === null ? {} : { requesterSessionId: ask.chat ?? "chat-1" }), ...(ask.run ? { workPlanRootWorkId: ask.run } : {}) },
  }) as unknown as InvocationRequest;
  const find = (id: string) => asks.find((ask) => id === `flt-${ask.id}` || id === `inv-${ask.id}`);
  const source: LedgerSource = {
    flight: async (id) => { reads.push("flight"); const ask = find(id); return ask ? flight(ask) : null; },
    invocation: async (id) => { const ask = find(id); return ask ? invocation(ask) : null; },
    asksFrom: async (_, limit) => { reads.push(`asks:${limit}`); return asks.map(invocation); },
    latestFlight: async (id) => { const ask = find(id); return ask ? flight(ask) : null; },
    workTitle: async (id) => `Title of ${id}`,
    openQuestions: async () => [],
    run: async () => null,
    nativeSession: async () => null,
    steps: async () => [],
    links: ({ workId }) => ({ workUrl: `http://127.0.0.1:1/work/${workId}`, followUrl: null }),
    ...over,
  };
  return { source, reads };
}

const read = (source: LedgerSource, id: string, card: object = {}, cards = new LedgerCards(), now = NOW) =>
  readWorkLedger(source, cards, { flightId: `flt-${id}`, card }, now);
const titles = (ledger: Awaited<ReturnType<typeof read>>) => ledger?.rows?.map((row) => row.title);

describe("the stack", () => {
  test("lists active tasks newest-first ahead of recent finished tasks", async () => {
    const { source } = runtime([
      { id: "new", sent: 2 }, { id: "recent", sent: 40, state: "completed", done: 10 }, { id: "old", sent: 90, state: "completed", done: 60 },
      { id: "other-chat", chat: "chat-2" }, { id: "no-chat", chat: null }, { id: "first", sent: 50 },
    ]);
    const ledger = await read(source, "new");
    expect(titles(ledger)).toEqual(["Title of work-new", "Title of work-first", "Title of work-recent"]);
    expect(ledger).toMatchObject({ superseded: false, more: 0, rows: [{ mark: "working", name: "new", workUrl: "http://127.0.0.1:1/work/work-new" }, { mark: "working" }, { mark: "done" }] });
  });

  test("an ask that names no chat shows alone, since one requester covers many chats", async () => {
    const { source, reads } = runtime([{ id: "a", chat: null }, { id: "b", chat: null }, { id: "c" }]);
    expect(titles(await read(source, "a"))).toEqual(["Title of work-a"]);
    expect(reads).toEqual(["flight"]);
  });

  test("keeps five rows with its own task among them, counts the rest, and expands on request", async () => {
    const { source, reads } = runtime(Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, sent: i + 1, ...(i === 7 ? { state: "completed", done: 5 } : {}) })));
    const ledger = await read(source, "t7");
    expect(titles(ledger)).toEqual(["t0", "t1", "t2", "t3", "t7"].map((id) => `Title of work-${id}`));
    expect(ledger?.more).toBe(3);
    expect(reads).toEqual(["flight", "asks:24"]);
    const expanded = await read(source, "t7", { expanded: true });
    expect(expanded?.rows).toHaveLength(8);
    expect(expanded?.more).toBe(0);
  });

  test("follows supersededByFlightId so a cancelled placeholder shows the live replacement flight", async () => {
    const { source } = runtime([
      { id: "placeholder", sent: 2, state: "cancelled", done: 2, agent: "scout-platform-virgil-5.host", meta: { supersededByFlightId: "flt-real", harness: null } },
      { id: "real", sent: 2, state: "running", agent: "scout-drover-10.host", meta: { harness: "claude", model: "claude-opus-5-6" } },
    ]);
    const ledger = await read(source, "placeholder");
    expect(ledger?.rows?.find((row) => row.flightId === "flt-real")).toMatchObject({ flightId: "flt-real", mark: "working", harness: "claude", actor: "Opus" });
    expect(ledger?.summary).toContain("Opus is working");
  });

  test("falls back to the flight's title, then the target, when the work record does not answer", async () => {
    const { source } = runtime([{ id: "a", meta: { title: "From the flight" } }, { id: "b" }], { workTitle: async () => { throw new Error("down"); } });
    expect(titles(await read(source, "a"))).toEqual(["From the flight", "b"]);
  });

  test("a run is one row whose parts say what each waits on", async () => {
    const members = ["one", "two", "three"].map((id, i) => ({ id, run: "work-run", sent: 20 - i, state: id === "three" ? "waiting" : "running",
      meta: id === "three" ? { waitingOn: { kind: "permission", summary: "Chrome", since: ago(8) } } : {} }));
    const run = { title: "Publish everywhere", state: "active", synthesizer: null, workers: members.map((m, i) => ({ index: i, label: `codex #${i + 1}: Listing ${m.id}`, state: m.state, flightId: `flt-${m.id}` })) };
    const { source } = runtime([...members, { id: "solo", sent: 1 }], { run: async () => run as unknown as WorkRunSummary });
    const ledger = await read(source, "one");
    expect(ledger?.rows).toHaveLength(2);
    expect(ledger?.rows?.[1]).toMatchObject({
      key: "work-run", title: "Publish everywhere", mark: "part", lead: "1 of 3 waiting on ", status: "Chrome", canCancel: false,
      parts: [{ label: "Listing one" }, { label: "Listing two" }, { label: "Listing three", state: "Chrome", waits: true, since: ago(8) }],
    });
  });

  test("permission cards stay with the exact task even when one agent has newer work", async () => {
    const hook = (id: string, taskId?: string): OperatorCardView => ({
      id, taskId, askedBy: "worker.host", state: "open", origin: "permission", createdAt: ago(1),
      plain: { question: "Review the command?", options: ["Allow once", "Deny"] },
    });
    const { source } = runtime([
      { id: "a", agent: "worker.host", sent: 20, state: "waiting", meta: { permissionRequestId: "p1", permissionSummary: "Review\n " + "x".repeat(500) } },
      { id: "b", agent: "worker.host", sent: 10 },
    ], { openQuestions: async () => [hook("p1", "inv-a"), hook("p2", "inv-a"), hook("unlinked")] });
    const rows = (await read(source, "b"))!.rows!;
    const waiting = rows.find(row => row.flightId === "flt-a");
    expect(waiting).toMatchObject({ status: "Waiting for approval", onYou: true });
    expect(waiting?.questions).toMatchObject([
      { id: "p1", permission: true }, { id: "p2", permission: true },
    ]);
    expect(rows.find(row => row.flightId === "flt-b")?.questions).toHaveLength(0);
    source.openQuestions = async () => [];
    const first = (await read(source, "a"))!.rows!.find(row => row.flightId === "flt-a");
    expect(first?.questions).toMatchObject([{ id: "p1", permission: true, text: "Review " + "x".repeat(273) }]);
  });

  test("a question goes to the latest task its agent had when it asked", async () => {
    const view = (id: string, minutes: number, askedBy = "worker.host") => ({ id, askedBy, state: "open", createdAt: ago(minutes), plain: { question: "Cover Android?", options: ["Yes", "No"] } }) as unknown as OperatorCardView;
    const { source } = runtime([{ id: "a", agent: "worker.host", sent: 30 }, { id: "b", agent: "worker.host", sent: 10 }], {
      openQuestions: async () => [view("early", 20), view("late", 4), view("before", 40), view("stranger", 4, "someone.host")],
    });
    const rows = (await read(source, "b"))?.rows;
    expect(rows?.map((row) => row.questions.map((question) => question.id))).toEqual([["late"], ["early"]]);
    expect(rows?.[0]).toMatchObject({ mark: "part", status: "1 question waiting", questions: [{ text: "Cover Android?", options: ["Yes", "No"], since: ago(4) }] });
  });

  test("shows only steps from after the ask, read under the harness's own session id", async () => {
    const asked: string[] = [];
    const { source } = runtime([{ id: "a", sent: 10, meta: { dispatchAck: { sessionId: "relay-1", endpointId: "ep-1", nodeId: "node-1" } } }], {
      nativeSession: async () => "native-1",
      steps: async ({ sessionId }) => { asked.push(sessionId); return [
        { ts: ago(15), kind: "assistant", summary: "Work for an earlier ask" }, { ts: ago(3), kind: "assistant", summary: "Running the tests" }, { ts: ago(1), kind: "system", summary: "tokens · 465368" },
      ]; },
    });
    expect((await read(source, "a"))?.rows?.[0]).toMatchObject({ status: "Running the tests", latest: [{ text: "Running the tests" }, { text: "Sent" }] });
    expect(asked).toEqual(["native-1"]);
  });
});

describe("older cards", () => {
  const both = () => runtime([{ id: "a", sent: 9 }, { id: "b", sent: 1 }]).source;

  test("fold once the newest card on screen lists their task, and open again when it is gone", async () => {
    const cards = new LedgerCards();
    const source = both();
    expect((await read(source, "a", { at: 1 }, cards))?.rows).toHaveLength(2);
    expect((await read(source, "b", { at: 2 }, cards))?.rows).toHaveLength(2);
    expect(await read(source, "a", { at: 1 }, cards)).toEqual({ superseded: true, rows: null, more: 0 });
    // The newer card has not reported for longer than its lease.
    expect((await read(source, "a", { at: 1 }, cards, NOW + LEDGER_CARD_LEASE_MS + 1))?.superseded).toBe(false);
  });

  test("a second card for the same task replaces the first", async () => {
    const cards = new LedgerCards();
    const source = both();
    await read(source, "a", { at: 1 }, cards);
    await read(source, "a", { at: 5 }, cards);
    expect((await read(source, "a", { at: 1 }, cards))?.superseded).toBe(true);
    expect((await read(source, "a", { at: 5 }, cards))?.superseded).toBe(false);
  });

  test("a task the newest card does not list keeps its own card, with that task alone", async () => {
    const cards = new LedgerCards();
    const { source } = runtime([{ id: "old", sent: 200, state: "completed", done: 120 }, { id: "b", sent: 1 }]);
    await read(source, "old", { at: 1 }, cards);
    expect(titles(await read(source, "b", { at: 2 }, cards))).toEqual(["Title of work-b"]);
    expect(await read(source, "old", { at: 1 }, cards)).toMatchObject({ superseded: false, rows: [{ title: "Title of work-old" }] });
  });

  test("a card someone brought back stays, with its own task alone", async () => {
    const cards = new LedgerCards();
    const source = both();
    await read(source, "a", { at: 1 }, cards);
    await read(source, "b", { at: 2 }, cards);
    expect(titles(await read(source, "a", { at: 1, pinned: true }, cards))).toEqual(["Title of work-a"]);
  });

  test("another chat's card never folds this one, and an idle card costs no runtime read", async () => {
    const cards = new LedgerCards();
    const { source, reads } = runtime([{ id: "a" }, { id: "b", chat: "chat-2" }]);
    await read(source, "a", { at: 1 }, cards);
    await read(source, "b", { at: 2 }, cards);
    reads.length = 0;
    expect(await read(source, "a", { at: 1, idle: true }, cards)).toEqual({ superseded: false, rows: null, more: 0 });
    expect(reads).toEqual([]);
    // After a restart the registry is empty, so the card reads its tasks once more.
    expect((await read(source, "a", { at: 1, idle: true }))?.rows).toHaveLength(1);
  });

  test("the registry stays bounded", () => {
    const cards = new LedgerCards();
    for (let i = 0; i < 500; i += 1) cards.place(`chat-${i}`, { flightId: "f", at: i }, NOW);
    for (let i = 0; i < 200; i += 1) cards.place("busy", { flightId: "f", at: 1_000 + i }, NOW);
    expect((cards as any).chats.size).toBeLessThanOrEqual(200);
    expect((cards as any).chats.get("busy").size).toBeLessThanOrEqual(60);
    expect((cards as any).chatOf.size).toBeLessThanOrEqual(260);
  });

  test("an unknown task has no ledger", async () => {
    expect(await read(both(), "missing")).toBeNull();
  });

  test("consecutive flightless FYI notes in one chat fold into the newest card and expand on request", async () => {
    const cards = new LedgerCards();
    const { source } = runtime([]);
    for (let i = 1; i <= 6; i += 1) {
      cards.recordNote({
        key: `note:m-${i}`,
        chat: "chat-1",
        requesterId: "builder.host",
        at: NOW + i,
        row: {
          key: `note:m-${i}`,
          flightId: null,
          kind: "note",
          title: `Session ${i}`,
          name: null,
          project: "repo",
          harness: i % 2 === 0 ? "antigravity" : "claude",
          host: null,
          mark: "done",
          status: "FYI · Runtime update complete.",
          lead: null,
          onYou: false,
          since: NOW + i,
          canCancel: false,
          wait: null,
          said: "FYI: Runtime update complete.",
          parts: [],
          questions: [],
          latest: [],
          workUrl: null,
          followUrl: `http://127.0.0.1:1/sessions/s-${i}`,
        },
      });
    }
    const newest = await readWorkLedger(source, cards, { flightId: "note:m-6", card: { at: NOW + 6 } }, NOW + 10);
    expect(newest?.superseded).toBe(false);
    expect(newest?.summary).toBe("6 notes sent");
    expect(newest?.more).toBe(1);
    expect(newest?.rows?.map((r) => r.title)).toEqual(["Session 6", "Session 5", "Session 4", "Session 3", "Session 2"]);

    const older = await readWorkLedger(source, cards, { flightId: "note:m-1", card: { at: NOW + 1 } }, NOW + 10);
    expect(older).toEqual({ superseded: true, rows: null, more: 0 });

    const expanded = await readWorkLedger(source, cards, { flightId: "note:m-6", card: { at: NOW + 6, expanded: true } }, NOW + 10);
    expect(expanded?.rows).toHaveLength(6);
    expect(expanded?.more).toBe(0);
  });
});
