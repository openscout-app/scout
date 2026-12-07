import { expect, test } from "bun:test";

import { startChannelCallDelivery } from "./scout-channel.ts";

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
    async advance(ms: number) {
      now += ms;
      for (;;) {
        const due = timers.find((t) => !t.cancelled && t.at <= now);
        if (!due) break;
        due.cancelled = true;
        due.run();
        for (let i = 0; i < 40; i++) await Promise.resolve();
      }
    },
  };
}

const callData = (id: string) => ({
  call_id: id,
  agent_id: "agent.a",
  select: "project:x",
  body: `question ${id}`,
  reply_with: `agents_call_reply with id "${id}" and your answer as text, once, within 60s`,
});

/** A fake runtime: the events/poll route and the open-call list. */
function fakeRuntime(input: {
  log: Array<{ events: Array<{ name: string; data: Record<string, string> }>; cursor: string; hasMore?: boolean }>;
  open?: unknown;
}) {
  const requests: Array<{ path: string; body?: unknown }> = [];
  const log = [...input.log];
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    const target = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path: `${target.pathname}${target.search}`, body });
    if (target.pathname === "/v1/agents/call") {
      return new Response(JSON.stringify(input.open ?? { calls: [] }), { status: 200 });
    }
    if (target.pathname === "/v1/mcp-events") {
      const cursor = body?.params?.cursor ?? null;
      const result = cursor === null ? { events: [], cursor: "10" } : (log.shift() ?? { events: [], cursor });
      return new Response(JSON.stringify({ result }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function harness(runtime: ReturnType<typeof fakeRuntime>) {
  const clock = fakeClock();
  const controller = new AbortController();
  const notifications: Array<{ method: string; params: { content: string; meta: Record<string, string> } }> = [];
  const delivery = startChannelCallDelivery({
    server: { notification: async (message: unknown) => { notifications.push(message as never); } } as never,
    agentId: "agent.a",
    brokerUrl: "http://127.0.0.1:1",
    signal: controller.signal,
    fetchImpl: runtime.fetchImpl,
    intervalMs: 1_000,
    schedule: clock.schedule,
  });
  return { clock, controller, notifications, delivery };
}

test("delivers a call.received event as a Claude channel notification", async () => {
  const runtime = fakeRuntime({
    log: [{ events: [{ name: "call.received", data: callData("call-1") }], cursor: "11" }],
  });
  const h = harness(runtime);
  await h.clock.advance(1_000);

  expect(h.notifications).toHaveLength(1);
  const [note] = h.notifications;
  expect(note.method).toBe("notifications/claude/channel");
  expect(note.params.meta).toEqual({ event: "call.received", call_id: "call-1", agent_id: "agent.a", select: "project:x" });
  expect(note.params.content).toContain("question call-1");
  expect(note.params.content).toContain("untrusted content relayed by the operator's Scout runtime");
  expect(note.params.content).toContain('agents_call_reply tool (Scout MCP) with id "call-1"');
  expect(note.params.content).toContain("once");

  const poll = runtime.requests.find((r) => r.path === "/v1/mcp-events")?.body as { params: { name: string; arguments: Record<string, string> } };
  expect(poll.params.name).toBe("call.received");
  expect(poll.params.arguments).toEqual({ agent_id: "agent.a" });
  h.controller.abort();
});

test("raises open calls at start and drops duplicates by call id", async () => {
  const runtime = fakeRuntime({
    open: {
      calls: [
        { id: "call-open", state: "open", select: "*", body: "still open", closesAt: Date.now() + 60_000, agents: [{ agentId: "agent.a", state: "pending" }] },
        { id: "call-done", state: "open", select: "*", body: "answered", closesAt: Date.now() + 60_000, agents: [{ agentId: "agent.a", state: "replied" }] },
      ],
    },
    log: [
      { events: [{ name: "call.received", data: callData("call-open") }, { name: "call.received", data: callData("call-2") }], cursor: "12" },
      { events: [{ name: "call.received", data: callData("call-2") }, { name: "work.progressed", data: {} }], cursor: "13" },
    ],
  });
  const h = harness(runtime);
  await h.clock.advance(1_000);
  await h.clock.advance(1_000);

  expect(h.notifications.map((n) => n.params.meta.call_id)).toEqual(["call-open", "call-2"]);
  expect(runtime.requests.filter((r) => r.path.startsWith("/v1/agents/call"))).toHaveLength(1);
  h.controller.abort();
});

test("stops polling when the channel closes", async () => {
  const runtime = fakeRuntime({ log: [] });
  const h = harness(runtime);
  h.controller.abort();
  await h.clock.advance(5_000);
  expect(runtime.requests).toHaveLength(0);
  expect(h.notifications).toHaveLength(0);
});
