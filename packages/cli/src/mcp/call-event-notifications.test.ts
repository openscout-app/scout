import { describe, expect, test } from "bun:test";
import {
  claudeChannelCallNotification,
  openCallsForAgent,
  startCallEventPoller,
  type CallEventPollResult,
  type ScoutEventNotification,
} from "./call-event-notifications.ts";

/** A manual clock: scheduled runs fire only when the test advances time. */
function fakeClock() {
  let now = 0;
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = [];
  return {
    schedule(run: () => void, delayMs: number) {
      const timer = { at: now + delayMs, run, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    /** Advance and run due timers, letting each run's promise chain settle. */
    async advance(ms: number) {
      now += ms;
      for (;;) {
        const due = timers.find((t) => !t.cancelled && t.at <= now);
        if (!due) break;
        due.cancelled = true;
        due.run();
        for (let i = 0; i < 20; i++) await Promise.resolve();
      }
    },
  };
}

const event = (callId: string, seq: number) => ({
  name: "call.received",
  cursor: String(seq),
  data: { call_id: callId, agent_id: "agent.a", select: "*", body: `q ${callId}`, reply_with: "agents_call_reply" },
});

function harness(options: {
  agentId?: string | undefined;
  log?: Array<CallEventPollResult | Error>;
  open?: Array<Record<string, string>>;
} = {}) {
  const clock = fakeClock();
  const controller = new AbortController();
  const notes: ScoutEventNotification[] = [];
  const polls: Array<string | null> = [];
  const log = [...(options.log ?? [])];
  const poller = startCallEventPoller({
    resolveAgentId: async () => ("agentId" in options ? options.agentId : "agent.a"),
    poll: async (_agentId, cursor) => {
      polls.push(cursor);
      if (cursor === null) return { events: [], cursor: "10" };
      const next = log.shift() ?? { events: [], cursor: cursor };
      if (next instanceof Error) throw next;
      return next;
    },
    openCalls: async () => options.open ?? [],
    notify: async (note) => { notes.push(note); },
    signal: controller.signal,
    intervalMs: 1_000,
    maxBackoffMs: 8_000,
    schedule: clock.schedule,
  });
  return { clock, controller, notes, polls, poller };
}

describe("startCallEventPoller", () => {
  test("starts at the current cursor, raises open calls once, then new events", async () => {
    const h = harness({
      open: [{ call_id: "call-open", agent_id: "agent.a", select: "*", body: "still open", reply_with: "x" }],
      log: [
        { events: [event("call-1", 11), event("call-open", 12)], cursor: "12" },
        { events: [{ name: "work.progressed", data: {} }, event("call-2", 14)], cursor: "14" },
      ],
    });
    expect(h.polls).toEqual([]);
    await h.clock.advance(1_000);
    expect(h.polls).toEqual([null, "10"]);
    expect(h.notes.map((n) => n.data.call_id)).toEqual(["call-open", "call-1"]);
    expect(h.notes[1]).toEqual({ name: "call.received", data: event("call-1", 11).data });

    await h.clock.advance(1_000);
    expect(h.polls).toEqual([null, "10", "12"]);
    expect(h.notes.map((n) => n.data.call_id)).toEqual(["call-open", "call-1", "call-2"]);
  });

  test("reads every page the runtime reports in one tick", async () => {
    const h = harness({
      log: [
        { events: [event("call-1", 11)], cursor: "11", hasMore: true },
        { events: [event("call-2", 12)], cursor: "12" },
      ],
    });
    await h.clock.advance(1_000);
    expect(h.polls).toEqual([null, "10", "11"]);
    expect(h.notes).toHaveLength(2);
  });

  test("backs off after failures and recovers", async () => {
    const h = harness({
      log: [new Error("down"), new Error("down"), { events: [event("call-1", 11)], cursor: "11" }],
    });
    await h.clock.advance(1_000); // first tick: initial cursor ok, poll fails -> next in 2s
    await h.clock.advance(1_999);
    expect(h.polls).toEqual([null, "10"]);
    await h.clock.advance(1); // second failure -> next in 4s
    expect(h.polls).toEqual([null, "10", "10"]);
    await h.clock.advance(4_000);
    expect(h.notes.map((n) => n.data.call_id)).toEqual(["call-1"]);
    await h.clock.advance(1_000); // back to the normal interval
    expect(h.polls).toHaveLength(5);
  });

  test("without an agent id it never polls", async () => {
    const h = harness({ agentId: undefined });
    await h.clock.advance(10_000);
    expect(h.polls).toEqual([]);
  });

  test("stops cleanly when the connection closes", async () => {
    const h = harness({ log: [{ events: [event("call-1", 11)], cursor: "11" }] });
    h.controller.abort();
    await h.clock.advance(10_000);
    expect(h.polls).toEqual([]);
    await h.poller.tick();
    expect(h.notes).toEqual([]);
  });
});

describe("openCallsForAgent", () => {
  const now = 1_000_000;
  const call = (over: Record<string, unknown>) => ({
    id: "call-1", state: "open", select: "*", body: "Which branch?", closesAt: now + 30_000,
    agents: [{ agentId: "agent.a", state: "pending" }, { agentId: "agent.b", state: "replied" }],
    ...over,
  });

  test("keeps open calls still waiting on the agent", () => {
    const status = { calls: [call({}), call({ id: "call-2", state: "closed" }), call({ id: "call-3", closesAt: now - 1 })] };
    expect(openCallsForAgent(status, "agent.a", now)).toEqual([{
      call_id: "call-1", agent_id: "agent.a", select: "*", body: "Which branch?",
      reply_with: 'agents_call_reply with id "call-1" and your answer as text, once, within 30s',
    }]);
    expect(openCallsForAgent(status, "agent.b", now)).toEqual([]);
    expect(openCallsForAgent(status, "agent.c", now)).toEqual([]);
    expect(openCallsForAgent({ error: "nope" }, "agent.a", now)).toEqual([]);
  });

  test("a board call carries its board post, and the channel note says the runtime relays the reply", () => {
    const board = { connectionId: "team", channel: "scout/calls", messageId: "msg-1", url: "https://board.example/b", labels: {}, text: "" };
    const [data] = openCallsForAgent({ calls: [call({ via: "board", board })] }, "agent.a", now);
    expect(data).toMatchObject({ board_ref: "board:team:scout/calls", board_message_id: "msg-1", board_url: "https://board.example/b" });
    const note = claudeChannelCallNotification(data!);
    expect(note.content).toContain("posted on a board (board:team:scout/calls, message msg-1)");
    expect(note.meta).toMatchObject({ board_ref: "board:team:scout/calls", board_message_id: "msg-1", board_url: "https://board.example/b" });
    // A dry-run style board (no message) is not a board post.
    expect(openCallsForAgent({ calls: [call({ board: { ...board, messageId: undefined } })] }, "agent.a", now)[0]).not.toHaveProperty("board_ref");
  });
});

test("claudeChannelCallNotification marks the body as untrusted and says how to answer", () => {
  const note = claudeChannelCallNotification(event("call-1", 1).data);
  expect(note.content).toContain("q call-1");
  expect(note.content).toContain("untrusted content relayed by the operator's Scout runtime");
  expect(note.content).toContain('agents_call_reply tool (Scout MCP) with id "call-1"');
  expect(note.content).toContain("once");
  expect(note.meta).toEqual({ event: "call.received", call_id: "call-1", agent_id: "agent.a", select: "*" });
});
