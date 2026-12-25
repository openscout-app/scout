import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentApiDeliverer,
  DeliveredStateStore,
  MAX_EXCERPT_CHARS,
  SseParser,
  SubscriptionRegistry,
  matchEventNotifications,
  processControlEvent,
} from "./bridge.mjs";

const AGY_CONV = "4037239e-e55f-40ee-9907-186ccc921940";

function makeFlightEvent(overrides = {}) {
  const flightOverrides = overrides.flight ?? {};
  const metaOverrides = overrides.metadata ?? {};
  return {
    id: "evt-1",
    kind: "flight.updated",
    ts: 1798212900000,
    payload: {
      flight: {
        id: "flt-abc123",
        invocationId: "inv-abc123",
        targetAgentId: "session-worker-1",
        state: "completed",
        summary: "worker replied.",
        output: "All tests pass.",
        ...flightOverrides,
        metadata: {
          targetDisplayName: "codex-reviewer",
          workId: "work-xyz",
          replyToSessionId: AGY_CONV,
          replyToSessionHarness: "antigravity",
          replyMode: "notify",
          ...metaOverrides,
        },
      },
    },
  };
}

describe("SseParser", () => {
  test("parses multi-chunk and multi-line SSE frames and ignores comments", () => {
    const parser = new SseParser();
    expect(parser.feed(": keepalive\n\nevent: hello\ndata: {\"ok\":")).toEqual([]);
    expect(parser.feed("true}\n\nevent: control\nid: 42\ndata: line1\ndata: line2\r\n\r\n")).toEqual([
      { event: "hello", id: null, data: "{\"ok\":true}" },
      { event: "control", id: "42", data: "line1\nline2" },
    ]);
  });
});

describe("matchEventNotifications", () => {
  test("matches completed async flight addressed to an Antigravity conversation", () => {
    const matches = matchEventNotifications(makeFlightEvent());
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      dedupeKey: `flight:flt-abc123:completed:${AGY_CONV}`,
      conversationId: AGY_CONV,
      title: "Scout: codex-reviewer (completed)",
      kind: "flight.completed",
    });
    expect(matches[0].body).toContain("[Scout Event: flight.completed]");
    expect(matches[0].body).toContain("All tests pass.");
    expect(matches[0].body).toContain("untrusted data");
  });

  test("ignores non-actionable flight states and non-Antigravity flights", () => {
    expect(matchEventNotifications(makeFlightEvent({ flight: { state: "running" } }))).toEqual([]);
    expect(
      matchEventNotifications(makeFlightEvent({ metadata: { replyToSessionHarness: "claude" } })),
    ).toEqual([]);
  });

  test("skips inline-awaited flights unless the inline wait timed out", () => {
    expect(
      matchEventNotifications(makeFlightEvent({ metadata: { replyMode: "inline" } })),
    ).toEqual([]);

    const timedOut = matchEventNotifications(
      makeFlightEvent({ metadata: { replyMode: "inline", requesterTimedOut: true } }),
    );
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0].conversationId).toBe(AGY_CONV);
  });

  test("truncates very long flight outputs and points to flight_get", () => {
    const longOutput = "x".repeat(MAX_EXCERPT_CHARS + 500);
    const matches = matchEventNotifications(makeFlightEvent({ flight: { output: longOutput } }));
    expect(matches).toHaveLength(1);
    expect(matches[0].body).toContain("Truncated to");
    expect(matches[0].body).toContain('flight_get` with flightId "flt-abc123"');
  });

  test("matches explicit subscriptions for messages and flights without duplicating direct targets", () => {
    const subs = [
      { antigravityConversationId: AGY_CONV, channel: "ops", kinds: ["message.posted"] },
      { antigravityConversationId: "22222222-2222-4222-8222-222222222222", flightId: "flt-abc123" },
    ];

    const flightMatches = matchEventNotifications(makeFlightEvent(), subs);
    expect(flightMatches.map((m) => m.conversationId)).toEqual([
      AGY_CONV,
      "22222222-2222-4222-8222-222222222222",
    ]);

    const msgMatches = matchEventNotifications(
      {
        id: "evt-msg-1",
        kind: "message.posted",
        ts: 1798212901000,
        payload: {
          message: {
            id: "msg-99",
            conversationId: "chn-ops",
            actorId: "deploy-bot",
            class: "agent",
            body: "Release 1.2.3 deployed.",
            metadata: { relayChannel: "ops" },
          },
        },
      },
      subs,
    );
    expect(msgMatches).toHaveLength(1);
    expect(msgMatches[0]).toMatchObject({
      conversationId: AGY_CONV,
      title: "Scout: message from deploy-bot",
      kind: "message.posted",
    });
    expect(msgMatches[0].body).toContain("Release 1.2.3 deployed.");
  });
});

describe("DeliveredStateStore & end-to-end processControlEvent", () => {
  test("persists delivered keys across restarts and invokes agentapi safely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-sidecar-"));
    try {
      const statePath = join(dir, "state.json");
      const subsPath = join(dir, "subscriptions.json");
      writeFileSync(subsPath, JSON.stringify({ subscriptions: [] }), "utf8");

      const calls = [];
      const fakeExec = async (bin, args) => {
        calls.push({ bin, args });
        return { stdout: "{}", stderr: "" };
      };

      const store1 = new DeliveredStateStore(statePath);
      const registry = new SubscriptionRegistry(subsPath);
      const deliverer = new AgentApiDeliverer({ bin: "/fake/agentapi", exec: fakeExec });

      const first = await processControlEvent(makeFlightEvent(), {
        stateStore: store1,
        subscriptionRegistry: registry,
        deliverer,
      });
      expect(first).toEqual([
        { dedupeKey: `flight:flt-abc123:completed:${AGY_CONV}`, status: "delivered" },
      ]);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual({
        bin: "/fake/agentapi",
        args: ["get-conversation-metadata", AGY_CONV],
      });
      expect(calls[1].args[0]).toBe("send-message");
      expect(calls[1].args[1]).toBe("--title=Scout: codex-reviewer (completed)");
      expect(calls[1].args[2]).toBe(AGY_CONV);

      // Simulate restart with fresh store reading persisted state.json
      const store2 = new DeliveredStateStore(statePath);
      const second = await processControlEvent(makeFlightEvent(), {
        stateStore: store2,
        subscriptionRegistry: registry,
        deliverer,
      });
      expect(second).toEqual([
        { dedupeKey: `flight:flt-abc123:completed:${AGY_CONV}`, status: "duplicate" },
      ]);
      expect(calls).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips unknown conversations without calling send-message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-sidecar-"));
    try {
      const calls = [];
      const fakeExec = async (bin, args) => {
        calls.push({ bin, args });
        if (args[0] === "get-conversation-metadata") {
          throw new Error("not found");
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({ bin: "/fake/agentapi", exec: fakeExec });
      const store = new DeliveredStateStore(join(dir, "state.json"));
      const outcome = await processControlEvent(makeFlightEvent(), {
        stateStore: store,
        deliverer,
      });

      expect(outcome).toEqual([
        {
          dedupeKey: `flight:flt-abc123:completed:${AGY_CONV}`,
          status: "skipped",
          reason: "conversation_not_found",
        },
      ]);
      expect(calls).toHaveLength(1);
      expect(store.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-learns Scout thread -> Agy thread binding and routes peer follow-ups while skipping self-echoes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-binding-"));
    try {
      const statePath = join(dir, "state.json");
      const calls = [];
      const fakeExec = async (bin, args) => {
        calls.push({ bin, args });
        if (args[0] === "get-conversation-metadata") {
          return {
            stdout: JSON.stringify({
              response: { conversationMetadata: { metadata: { rootConversationId: AGY_CONV } } },
            }),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({ bin: "/fake/agentapi", exec: fakeExec });
      const store1 = new DeliveredStateStore(statePath);

      // 1. Learn binding when Antigravity starts a Scout invocation in chn-thread-1
      await processControlEvent(
        {
          id: "evt-inv-1",
          kind: "invocation.requested",
          ts: 1798212900000,
          payload: {
            invocation: {
              id: "inv-1",
              requesterId: "mcp.local",
              conversationId: "chn-thread-1",
              metadata: {
                replyToSessionId: AGY_CONV,
                replyToSessionHarness: "antigravity",
              },
            },
          },
        },
        { stateStore: store1, deliverer },
      );
      expect(store1.threadBindingCount).toBe(1);

      // 2. Simulate restart: reload binding from persisted state.json
      const store2 = new DeliveredStateStore(statePath);
      expect(store2.getThreadBinding("chn-thread-1")).toMatchObject({
        antigravityConversationId: AGY_CONV,
        requesterActorId: "mcp.local",
      });

      // 3. Self-echo from requesterActorId in chn-thread-1 must NOT wake ourselves
      const selfEcho = await processControlEvent(
        {
          id: "evt-msg-self",
          kind: "message.posted",
          ts: 1798212901000,
          payload: {
            message: {
              id: "msg-self-1",
              conversationId: "chn-thread-1",
              actorId: "mcp.local",
              class: "agent",
              body: "Outbound follow-up from myself",
              metadata: {},
            },
          },
        },
        { stateStore: store2, deliverer },
      );
      expect(selfEcho).toEqual([]);

      // 4. Unsolicited peer follow-up in chn-thread-1 routes automatically to AGY_CONV
      const peerFollowup = await processControlEvent(
        {
          id: "evt-msg-peer",
          kind: "message.posted",
          ts: 1798212902000,
          payload: {
            message: {
              id: "msg-peer-1",
              conversationId: "chn-thread-1",
              actorId: "session-codex-worker",
              class: "agent",
              body: "One more finding on that branch.",
              metadata: {},
            },
          },
        },
        { stateStore: store2, deliverer },
      );
      expect(peerFollowup).toEqual([
        { dedupeKey: `message:msg-peer-1:${AGY_CONV}`, status: "delivered" },
      ]);
      const sendCalls = calls.filter((c) => c.args[0] === "send-message");
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0].args[2]).toBe(AGY_CONV);
      expect(sendCalls[0].args[3]).toContain("One more finding on that branch.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back from a subagent conversation to its root Antigravity thread when the child disappears", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-root-fallback-"));
    try {
      const CHILD_CONV = "55555555-5555-4555-8555-555555555555";
      const ROOT_CONV = AGY_CONV;
      let childAlive = true;
      const sent = [];

      const fakeExec = async (_bin, args) => {
        if (args[0] === "get-conversation-metadata") {
          const id = args[1];
          if (id === CHILD_CONV) {
            if (!childAlive) throw new Error("subagent conversation closed");
            return {
              stdout: JSON.stringify({
                response: {
                  conversationMetadata: {
                    metadata: {
                      parentConversationId: ROOT_CONV,
                      rootConversationId: ROOT_CONV,
                    },
                  },
                },
              }),
              stderr: "",
            };
          }
          if (id === ROOT_CONV) {
            return {
              stdout: JSON.stringify({
                response: { conversationMetadata: { metadata: { rootConversationId: ROOT_CONV } } },
              }),
              stderr: "",
            };
          }
          throw new Error("unknown");
        }
        if (args[0] === "send-message") {
          sent.push({ target: args[2], title: args[1], body: args[3] });
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({
        bin: "/fake/agentapi",
        exec: fakeExec,
        validTtlMs: 0,
      });
      const store = new DeliveredStateStore(join(dir, "state.json"));

      // Subagent starts the invocation while alive -> sidecar learns child -> root relationship
      await processControlEvent(
        {
          id: "evt-inv-child",
          kind: "invocation.requested",
          ts: 1798212910000,
          payload: {
            invocation: {
              id: "inv-child",
              requesterId: "mcp.local",
              conversationId: "chn-subagent-1",
              metadata: {
                replyToSessionId: CHILD_CONV,
                replyToSessionHarness: "antigravity",
              },
            },
          },
        },
        { stateStore: store, deliverer },
      );
      expect(store.getThreadBinding("chn-subagent-1")?.rootConversationId).toBe(ROOT_CONV);

      // Subagent closes before the flight completes
      childAlive = false;
      const outcome = await processControlEvent(
        makeFlightEvent({
          flight: { id: "flt-subagent-1", output: "Review finished." },
          metadata: {
            replyToSessionId: CHILD_CONV,
            replyToSessionHarness: "antigravity",
            returnAddress: { conversationId: "chn-subagent-1" },
          },
        }),
        { stateStore: store, deliverer },
      );

      expect(outcome).toEqual([
        {
          dedupeKey: `flight:flt-subagent-1:completed:${CHILD_CONV}`,
          status: "delivered",
          routedToFallback: true,
          deliveredTo: ROOT_CONV,
        },
      ]);
      expect(sent).toHaveLength(1);
      expect(sent[0].target).toBe(ROOT_CONV);
      expect(sent[0].body).toContain(`originConversationId: ${CHILD_CONV} (routed to root thread)`);
      expect(sent[0].body).toContain("Review finished.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("yields without duplicating when an event is already marked for native MCP Events (SEP-3415)", () => {
    expect(
      matchEventNotifications(
        makeFlightEvent({ metadata: { deliveryMechanism: "mcp_events" } }),
      ),
    ).toEqual([]);
    expect(
      matchEventNotifications(
        makeFlightEvent({ metadata: { mcpEventDelivered: true } }),
      ),
    ).toEqual([]);
  });
});
