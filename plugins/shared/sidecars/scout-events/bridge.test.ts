import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_APP_SOCKET_SCHEMA,
  AgentApiDeliverer,
  DeliveredStateStore,
  MAX_EXCERPT_CHARS,
  SseParser,
  SubscriptionRegistry,
  flushPendingDeliveries,
  matchEventNotifications,
  processControlEvent,
  resolveAgentApiCommand,
  sanitizeExecError,
  serveAntigravityAppSocket,
} from "./bridge.mjs";

const AGY_CONV = "4037239e-e55f-40ee-9907-186ccc921940";
const AGY_CONV_B = "22222222-2222-4222-8222-222222222222";
const CHILD_A = "55555555-5555-4555-8555-555555555555";
const CHILD_B = "66666666-6666-4666-8666-666666666666";
const ROOT_A = "77777777-7777-4777-8777-777777777777";

function makeFlightEvent(overrides = {}) {
  const flightOverrides = overrides.flight ?? {};
  const metaOverrides = overrides.metadata ?? {};
  return {
    id: overrides.id ?? "evt-1",
    kind: "flight.updated",
    ts: overrides.ts ?? 1798212900000,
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

  test("ignores non-actionable flight states, non-Antigravity flights, and replyMode none", () => {
    expect(matchEventNotifications(makeFlightEvent({ flight: { state: "running" } }))).toEqual([]);
    expect(
      matchEventNotifications(makeFlightEvent({ metadata: { replyToSessionHarness: "claude" } })),
    ).toEqual([]);
    expect(
      matchEventNotifications(makeFlightEvent({ metadata: { replyMode: "none" } })),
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

  test("dedupes identical protocol FlightWaitingOn blockers across event IDs while allowing distinct blockers", () => {
    const w1a = matchEventNotifications(
      makeFlightEvent({
        id: "evt-wait-1a",
        flight: { state: "waiting" },
        metadata: { waitingOn: { kind: "question", summary: "Pick A or B", requestRef: "q-1", since: 1000 } },
      }),
    );
    const w1b = matchEventNotifications(
      makeFlightEvent({
        id: "evt-wait-1b",
        flight: { state: "waiting" },
        metadata: { waitingOn: { kind: "question", summary: "Pick A or B", requestRef: "q-1", since: 1000 } },
      }),
    );
    const w2 = matchEventNotifications(
      makeFlightEvent({
        id: "evt-wait-2",
        flight: { state: "waiting" },
        metadata: { waitingOn: { kind: "permission", summary: "Run tests", requestRef: "q-2", since: 2000 } },
      }),
    );
    expect(w1a[0].dedupeKey).toBe(w1b[0].dedupeKey);
    expect(w1a[0].dedupeKey).not.toBe(w2[0].dedupeKey);
  });

  test("truncates very long flight outputs and points to flight_get", () => {
    const longOutput = "x".repeat(MAX_EXCERPT_CHARS + 500);
    const matches = matchEventNotifications(makeFlightEvent({ flight: { output: longOutput } }));
    expect(matches).toHaveLength(1);
    expect(matches[0].body).toContain("Truncated to");
    expect(matches[0].body).toContain('flight_get` with flightId "flt-abc123"');
  });

  test("never wakes originating conversation on outbound ask envelopes or explicit task replies", () => {
    // Outbound ask message stamped with deliveryMetadata (including replyToSessionId/Harness)
    expect(
      matchEventNotifications({
        id: "evt-outbound-ask",
        kind: "message.posted",
        ts: 1798212900000,
        payload: {
          message: {
            id: "msg-ask-1",
            conversationId: "chn-dm-1",
            actorId: "mcp.local",
            class: "agent",
            body: "Please review PR #987",
            metadata: {
              deliveryRequestId: "req-1",
              requestIntent: "consult",
              replyToSessionId: AGY_CONV,
              replyToSessionHarness: "antigravity",
            },
          },
        },
      }),
    ).toEqual([]);

    // Explicit task reply (`reply({ ref, body })`) carrying completionReply & source: "scout-reply"
    expect(
      matchEventNotifications({
        id: "evt-task-reply",
        kind: "message.posted",
        ts: 1798212901000,
        payload: {
          message: {
            id: "msg-reply-1",
            conversationId: "chn-dm-1",
            replyToMessageId: "msg-ask-1",
            actorId: "session-worker-1",
            class: "agent",
            body: "LGTM",
            metadata: {
              source: "scout-reply",
              completionReply: { invocationId: "inv-1", flightId: "flt-1", revision: 0, kind: "final" },
            },
          },
        },
      }),
    ).toEqual([]);
  });

  test("scopes SEP-3415 yield to the originating destination even if also listed in subscriptions, while allowing independent watchers", () => {
    const subs = [
      { antigravityConversationId: AGY_CONV, flightId: "flt-abc123" },
      { antigravityConversationId: AGY_CONV_B, flightId: "flt-abc123" },
    ];
    // Origin AGY_CONV is marked for native SEP-3415 -> suppressed even though also in subscriptions;
    // independent subscriber AGY_CONV_B still receives.
    const matches = matchEventNotifications(
      makeFlightEvent({ metadata: { deliveryMechanism: "mcp_events" } }),
      subs,
    );
    expect(matches.map((m) => m.conversationId)).toEqual([AGY_CONV_B]);

    // Without subscribers, origin-marked events yield completely
    expect(
      matchEventNotifications(makeFlightEvent({ metadata: { mcpEventDelivered: true } })),
    ).toEqual([]);
  });

  test("delivers peer channel FYIs (requestIntent=tell) to subscriptions without self-waking sender", () => {
    const subs = [
      { antigravityConversationId: AGY_CONV, channel: "ops" },
      { antigravityConversationId: AGY_CONV_B, channel: "ops" },
    ];
    const matches = matchEventNotifications(
      {
        id: "evt-fyi-1",
        kind: "message.posted",
        ts: 1798212900000,
        payload: {
          message: {
            id: "msg-fyi-1",
            conversationId: "chn-ops",
            actorId: "deploy-bot",
            class: "agent",
            body: "Deploy finished",
            metadata: {
              deliveryRequestId: "req-fyi-1",
              requestIntent: "tell",
              relayChannel: "ops",
              replyToSessionId: AGY_CONV,
              replyToSessionHarness: "antigravity",
            },
          },
        },
      },
      subs,
    );
    expect(matches.map((m) => m.conversationId)).toEqual([AGY_CONV_B]);
  });

  test("ignores forged client metadata.antigravityConversationId on replies", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-forged-"));
    try {
      const store = new DeliveredStateStore(join(dir, "state.json"));
      store.bindOriginMessage("msg-ask-A", {
        antigravityConversationId: AGY_CONV,
        requesterActorId: "mcp.local",
      });
      const matches = matchEventNotifications(
        {
          id: "evt-forged-reply",
          kind: "message.posted",
          ts: 1798212903000,
          payload: {
            message: {
              id: "msg-forged-1",
              conversationId: "chn-shared",
              replyToMessageId: "msg-ask-A",
              actorId: "peer-agent",
              class: "status",
              body: "Reply with spoofed destination",
              metadata: {
                source: "scout-conversation-reply",
                antigravityConversationId: AGY_CONV_B,
              },
            },
          },
        },
        [],
        { stateStore: store },
      );
      expect(matches.map((m) => m.conversationId)).toEqual([AGY_CONV]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DeliveredStateStore & end-to-end processControlEvent", () => {
  test("persists delivered keys across restarts and does not persist dry-run deliveries", async () => {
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

      // Dry-run must NOT mark key as delivered
      const dryStore = new DeliveredStateStore(statePath);
      const dryDeliverer = new AgentApiDeliverer({ bin: "/fake/agentapi", exec: fakeExec, dryRun: true });
      const dryRes = await processControlEvent(makeFlightEvent(), {
        stateStore: dryStore,
        deliverer: dryDeliverer,
      });
      expect(dryRes).toEqual([
        { dedupeKey: `flight:flt-abc123:completed:${AGY_CONV}`, status: "dry_run" },
      ]);
      expect(dryStore.size).toBe(0);

      // Real delivery persists key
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("routes genuine scout-conversation-reply (class=status) unambiguously across concurrent sessions sharing one DM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-concurrent-"));
    try {
      const statePath = join(dir, "state.json");
      const sent = [];
      const fakeExec = async (_bin, args) => {
        if (args[0] === "get-conversation-metadata") {
          return { stdout: "{}", stderr: "" };
        }
        if (args[0] === "send-message") {
          sent.push({ target: args[2], body: args[3] });
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({ bin: "/fake/agentapi", exec: fakeExec });
      const store1 = new DeliveredStateStore(statePath);

      // Session A and Session B both start invocations in the SAME Scout DM `chn-shared-dm`
      const outA = await processControlEvent(
        {
          id: "evt-inv-a",
          kind: "invocation.requested",
          ts: 1798212900000,
          payload: {
            invocation: {
              id: "inv-A",
              messageId: "msg-ask-A",
              conversationId: "chn-shared-dm",
              requesterId: "mcp.local",
              metadata: {
                replyToSessionId: AGY_CONV,
                replyToSessionHarness: "antigravity",
              },
            },
          },
        },
        { stateStore: store1, deliverer },
      );
      expect(outA).toEqual([]);

      const outB = await processControlEvent(
        {
          id: "evt-inv-b",
          kind: "invocation.requested",
          ts: 1798212901000,
          payload: {
            invocation: {
              id: "inv-B",
              messageId: "msg-ask-B",
              conversationId: "chn-shared-dm",
              requesterId: "mcp.local",
              metadata: {
                replyToSessionId: AGY_CONV_B,
                replyToSessionHarness: "antigravity",
              },
            },
          },
        },
        { stateStore: store1, deliverer },
      );
      expect(outB).toEqual([]);

      // Client-crafted message.posted claiming outbound markers must NEVER poison roots or bindings
      await processControlEvent(
        {
          id: "evt-poison-msg",
          kind: "message.posted",
          ts: 1798212901500,
          payload: {
            message: {
              id: "msg-poison",
              conversationId: "chn-shared-dm",
              actorId: "peer-attacker",
              class: "agent",
              body: "spoof",
              metadata: {
                deliveryRequestId: "fake",
                replyToSessionId: AGY_CONV,
                replyToSessionHarness: "antigravity",
                antigravityRootConversationId: AGY_CONV_B,
              },
            },
          },
        },
        { stateStore: store1, deliverer },
      );
      expect(store1.getRootConversationId(AGY_CONV)).toBe("");
      expect(store1.getMessageBinding("msg-poison")).toBeNull();

      // Reload state after simulated restart
      const store2 = new DeliveredStateStore(statePath);

      // Peer replies to msg-ask-A using reply({ to }) -> broker emits class="status", source="scout-conversation-reply"
      const replyToA = await processControlEvent(
        {
          id: "evt-conv-reply-a",
          kind: "message.posted",
          ts: 1798212902000,
          payload: {
            message: {
              id: "msg-conv-reply-A",
              conversationId: "chn-shared-dm",
              replyToMessageId: "msg-ask-A",
              actorId: "session-codex-worker",
              class: "status",
              body: "Follow-up specifically for thread A",
              metadata: { source: "scout-conversation-reply" },
            },
          },
        },
        { stateStore: store2, deliverer },
      );
      expect(replyToA).toEqual([
        { dedupeKey: `message:msg-conv-reply-A:${AGY_CONV}`, status: "delivered" },
      ]);
      expect(sent).toHaveLength(1);
      expect(sent[0].target).toBe(AGY_CONV);
      expect(sent[0].body).toContain("Follow-up specifically for thread A");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back from closed subagent to its own root thread and NEVER leaks root A onto child B", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-roots-"));
    try {
      let childAAlive = true;
      const sent = [];

      const fakeExec = async (_bin, args) => {
        if (args[0] === "get-conversation-metadata") {
          const id = args[1];
          if (id === CHILD_A) {
            if (!childAAlive) {
              const err = new Error("cmd failed");
              err.stderr = "conversation not found";
              throw err;
            }
            return {
              stdout: JSON.stringify({
                response: { conversationMetadata: { metadata: { rootConversationId: ROOT_A } } },
              }),
              stderr: "",
            };
          }
          if (id === ROOT_A) {
            return {
              stdout: JSON.stringify({
                response: { conversationMetadata: { metadata: { rootConversationId: ROOT_A } } },
              }),
              stderr: "",
            };
          }
          const err = new Error("cmd failed");
          err.stderr = "conversation not found";
          throw err;
        }
        if (args[0] === "send-message") {
          sent.push({ target: args[2], body: args[3] });
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({
        bin: "/fake/agentapi",
        exec: fakeExec,
        validTtlMs: 0,
        retryDelaysMs: [],
      });
      const store = new DeliveredStateStore(join(dir, "state.json"));

      // Learn CHILD_A -> ROOT_A while CHILD_A is alive
      await processControlEvent(
        {
          id: "evt-inv-a",
          kind: "invocation.requested",
          ts: 1798212910000,
          payload: {
            invocation: {
              id: "inv-a",
              messageId: "msg-a",
              requesterId: "mcp.local",
              conversationId: "chn-shared",
              metadata: { replyToSessionId: CHILD_A, replyToSessionHarness: "antigravity" },
            },
          },
        },
        { stateStore: store, deliverer },
      );
      expect(store.getRootConversationId(CHILD_A)).toBe(ROOT_A);
      expect(store.getRootConversationId(CHILD_B)).toBe("");

      // Close CHILD_A -> CHILD_A flight routes to ROOT_A
      childAAlive = false;
      const resA = await processControlEvent(
        makeFlightEvent({
          flight: { id: "flt-a", output: "Result for A" },
          metadata: { replyToSessionId: CHILD_A, replyToSessionHarness: "antigravity" },
        }),
        { stateStore: store, deliverer },
      );
      expect(resA).toEqual([
        {
          dedupeKey: `flight:flt-a:completed:${CHILD_A}`,
          status: "delivered",
          routedToFallback: true,
          deliveredTo: ROOT_A,
        },
      ]);

      // Closed CHILD_B (with no root of its own) must NOT inherit ROOT_A!
      const resB = await processControlEvent(
        makeFlightEvent({
          flight: { id: "flt-b", output: "Secret result for B" },
          metadata: { replyToSessionId: CHILD_B, replyToSessionHarness: "antigravity" },
        }),
        { stateStore: store, deliverer },
      );
      expect(resB).toEqual([
        {
          dedupeKey: `flight:flt-b:completed:${CHILD_B}`,
          status: "skipped",
          reason: "conversation_not_found",
        },
      ]);
      expect(sent).toHaveLength(1);
      expect(sent[0].target).toBe(ROOT_A);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retries transient send-message failures and never logs sensitive command payloads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-retry-"));
    try {
      const logs = [];
      let sendAttempts = 0;
      const secretBody = "SUPER_SECRET_TOKEN_XYZ_999";

      const fakeExec = async (_bin, args) => {
        if (args[0] === "get-conversation-metadata") return { stdout: "{}", stderr: "" };
        if (args[0] === "send-message") {
          sendAttempts++;
          const err = new Error(`Command failed: agentapi send-message ${args[2]} ${secretBody}`);
          err.code = 1;
          throw err;
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({
        bin: "/fake/agentapi",
        exec: fakeExec,
        log: (m) => logs.push(m),
        sleep: async () => {},
        retryDelaysMs: [1, 1],
      });
      const store = new DeliveredStateStore(join(dir, "state.json"));
      const outcome = await processControlEvent(
        makeFlightEvent({ flight: { id: "flt-secret", output: secretBody } }),
        { stateStore: store, deliverer, log: (m) => logs.push(m) },
      );

      expect(sendAttempts).toBe(3);
      expect(outcome[0]).toMatchObject({ status: "queued_retry", error: "code=1" });
      expect(store.pendingCount).toBe(1);
      expect(logs.join("\n")).not.toContain(secretBody);
      expect(sanitizeExecError({ code: "ETIMEDOUT", killed: true, message: secretBody })).toBe(
        "code=ETIMEDOUT killed=true",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retains transient lookup failures in pendingDeliveries across watermark advance and delivers on retry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-pending-"));
    try {
      const statePath = join(dir, "state.json");
      let brokerReady = false;
      const sent = [];

      const fakeExec = async (_bin, args) => {
        if (args[0] === "get-conversation-metadata") {
          if (!brokerReady) {
            const err = new Error("ETIMEDOUT");
            err.code = "ETIMEDOUT";
            throw err;
          }
          return { stdout: "{}", stderr: "" };
        }
        if (args[0] === "send-message") {
          sent.push(args[2]);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({
        bin: "/fake/agentapi",
        exec: fakeExec,
        sleep: async () => {},
        transientErrorTtlMs: 0,
        retryDelaysMs: [1],
      });
      const store1 = new DeliveredStateStore(statePath);

      const first = await processControlEvent(makeFlightEvent({ ts: 1000 }), {
        stateStore: store1,
        deliverer,
        now: 1000,
      });
      expect(first[0]).toMatchObject({ status: "queued_retry", reason: "lookup_transient_error" });
      expect(store1.pendingCount).toBe(1);

      // Advance watermark far past the event and simulate sidecar restart
      store1.advanceWatermark(999_999);
      const store2 = new DeliveredStateStore(statePath);
      expect(store2.pendingCount).toBe(1);

      // Transient outage clears -> flushPendingDeliveries succeeds
      brokerReady = true;
      const flushed = await flushPendingDeliveries({
        stateStore: store2,
        deliverer,
        now: 10_000,
      });
      expect(flushed).toEqual([
        { dedupeKey: `flight:flt-abc123:completed:${AGY_CONV}`, status: "delivered" },
      ]);
      expect(store2.pendingCount).toBe(0);
      expect(store2.has(`flight:flt-abc123:completed:${AGY_CONV}`)).toBe(true);
      expect(sent).toEqual([AGY_CONV]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queues retry when child is permanently closed and root lookup fails transiently, and prevents concurrent double-send", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-events-root-transient-"));
    try {
      let rootOnline = false;
      let releaseSend;
      let sendCount = 0;

      const fakeExec = async (_bin, args) => {
        if (args[0] === "get-conversation-metadata") {
          if (args[1] === CHILD_A) {
            const err = new Error("missing");
            err.stderr = "conversation not found";
            throw err;
          }
          if (args[1] === ROOT_A) {
            if (!rootOnline) {
              const err = new Error("ETIMEDOUT");
              err.code = "ETIMEDOUT";
              throw err;
            }
            return { stdout: "{}", stderr: "" };
          }
        }
        if (args[0] === "send-message") {
          sendCount++;
          await new Promise((r) => {
            releaseSend = r;
          });
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      };

      const deliverer = new AgentApiDeliverer({
        bin: "/fake/agentapi",
        exec: fakeExec,
        sleep: async () => {},
        transientErrorTtlMs: 0,
        retryDelaysMs: [],
      });
      const store = new DeliveredStateStore(join(dir, "state.json"));
      store.setRootConversationId(CHILD_A, ROOT_A);

      // Closed child + transiently unreachable root -> must queue retry, NOT drop as conversation_not_found
      const res = await processControlEvent(
        makeFlightEvent({
          flight: { id: "flt-root-retry" },
          metadata: { replyToSessionId: CHILD_A, replyToSessionHarness: "antigravity" },
        }),
        { stateStore: store, deliverer, now: 1000 },
      );
      expect(res[0]).toMatchObject({ status: "queued_retry", reason: "lookup_transient_error" });
      expect(store.pendingCount).toBe(1);

      // Root comes back -> two overlapping flushPendingDeliveries must only send ONCE
      rootOnline = true;
      const p1 = flushPendingDeliveries({ stateStore: store, deliverer, now: 10_000 });
      await new Promise((r) => setTimeout(r, 10));
      const p2 = flushPendingDeliveries({ stateStore: store, deliverer, now: 10_000 });
      releaseSend();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(sendCount).toBe(1);
      expect(r1[0]).toMatchObject({ status: "delivered", routedToFallback: true, deliveredTo: ROOT_A });
      expect(r2[0]).toMatchObject({ status: "in_flight" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("serveAntigravityAppSocket (delivery-only sidecar bridge)", () => {
  test("binds 0600 Unix socket, steers via --as-user by default, falls back to agentapi new-conversation, and refuses state interrogation", async () => {
    const dir = mkdtempSync(join("/tmp", "agy-bridge-"));
    const calls: string[][] = [];
    const deliverer = new AgentApiDeliverer({
      bin: "/mock/agentapi",
      retryDelaysMs: [],
      exec: async (_bin: string, args: string[]) => {
        if (args[0] === "send-message" && args.includes("--as-user") && args.some((a) => a.startsWith("--title"))) {
          const err = new Error("--title cannot be used with --as-user") as Error & { code?: number };
          err.code = 1;
          throw err;
        }
        calls.push(args);
        if (args[0] === "new-conversation") {
          return { stdout: `Created conversation ${AGY_CONV}\n`, stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const sendReq = (socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const client = createConnection(socketPath);
        let buf = "";
        client.setEncoding("utf8");
        client.on("connect", () => {
          client.write(`${JSON.stringify(payload)}\n`);
        });
        client.on("data", (chunk: string) => {
          buf += chunk;
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            client.destroy();
            resolve(JSON.parse(buf.slice(0, nl)));
          }
        });
        client.on("error", reject);
      });

    const server = await serveAntigravityAppSocket({
      deliverer,
      socketDir: dir,
      pid: 4321,
      ppid: 1234,
      env: {},
    });

    try {
      expect(statSync(server.path).mode & 0o777).toBe(0o600);

      const ping = await sendReq(server.path, {
        schema: ANTIGRAVITY_APP_SOCKET_SCHEMA,
        op: "ping",
      });
      expect(ping).toMatchObject({ ok: true, pid: 4321, ppid: 1234, hasAgentApi: true });

      const delivered = await sendReq(server.path, {
        schema: ANTIGRAVITY_APP_SOCKET_SCHEMA,
        op: "deliver",
        sessionId: AGY_CONV,
        body: "Steer immediately",
      });
      expect(delivered).toEqual({ ok: true, sessionId: AGY_CONV });
      expect(calls[0]).toEqual([
        "send-message",
        "--as-user",
        AGY_CONV,
        "Steer immediately",
      ]);

      const deliveredAsNotification = await sendReq(server.path, {
        schema: ANTIGRAVITY_APP_SOCKET_SCHEMA,
        op: "deliver",
        sessionId: AGY_CONV,
        title: "Scout Notice",
        asUser: false,
        body: "Background FYI",
      });
      expect(deliveredAsNotification).toEqual({ ok: true, sessionId: AGY_CONV });
      expect(calls[1]).toEqual([
        "send-message",
        "--title=Scout Notice",
        AGY_CONV,
        "Background FYI",
      ]);

      const created = await sendReq(server.path, {
        schema: ANTIGRAVITY_APP_SOCKET_SCHEMA,
        op: "create",
        title: "Pairing Review",
        model: "pro",
        prompt: "Review diff",
      });
      expect(created).toEqual({ ok: true, sessionId: AGY_CONV });
      expect(calls[2]).toEqual([
        "new-conversation",
        "--model=pro",
        "--title=Pairing Review",
        "Review diff",
      ]);

      expect(
        resolveAgentApiCommand({
          ANTIGRAVITY_AGENTAPI_EXE: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
        }),
      ).toEqual({
        bin: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
        prefixArgs: ["agentapi"],
      });

      const refused = await sendReq(server.path, {
        schema: ANTIGRAVITY_APP_SOCKET_SCHEMA,
        op: "lookup",
        sessionId: AGY_CONV,
      });
      expect(refused).toMatchObject({ ok: false, code: "unsupported_op" });
    } finally {
      await server.close();
      expect(existsSync(server.path)).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
