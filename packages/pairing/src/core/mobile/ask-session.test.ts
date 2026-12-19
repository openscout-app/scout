import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveOpenScoutPairingHome } from "@openscout/runtime/config";
import { prepareScoutDelivery, scoutDeliveryRequestId } from "@openscout/runtime/client";
import { BrokerRequestReceipts } from "../../../../runtime/src/broker-request-receipts.ts";
import { storePairingAttachmentBlob } from "../pairing/runtime/bridge/fileserver.ts";

import type { ScoutAskResult } from "../broker/service.ts";
import { askMobileHarnessSession, MOBILE_ATTACHMENT_SESSION_SENDER_ID } from "./ask-session.ts";
import { mobileAskSessionInputSchema } from "../pairing/runtime/bridge/router.ts";

const SOURCE = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";
const FORK = "9b1c2d3e-0000-4000-8000-000000000001";

function fakeAsk(result: ScoutAskResult) {
  const calls: Array<Parameters<typeof import("../broker/service.ts").askScoutQuestion>[0]> = [];
  const ask = (async (input) => {
    calls.push(input);
    return result;
  }) as typeof import("../broker/service.ts").askScoutQuestion;
  return { ask, calls };
}

describe("mobile.askSession", () => {
  test("a file-only Antigravity reply references a live local upload and never sends a partial retry", async () => {
    const { ask, calls } = fakeAsk({ usedBroker: true, conversationId: "dm", targetSessionId: SOURCE, flight: { id: "f" } as never });
    const upload = storePairingAttachmentBlob({ data: "aGk=", mediaType: "text/plain", fileName: "notes.txt" }, { port: 1 });
    const path = join(resolveOpenScoutPairingHome(), "attachments", upload.id);
    try {
      const input = { sessionId: SOURCE, harness: "antigravity", clientMessageId: "file-1", body: "", attachmentIds: [upload.id] };
      const deps = { ask, senderId: "operator" };
      expect(await askMobileHarnessSession(input, deps)).toMatchObject({ ok: true, sessionId: SOURCE });
      expect(calls[0]).toMatchObject({ target: { sessionId: SOURCE, harness: "antigravity", forkIfLive: false },
        sessionDelivery: "in_place_or_resume", clientMessageId: "file-1", messageMetadata: { targetHarness: "antigravity" } });
      expect(calls[0]!.body).toContain(JSON.stringify({ name: "notes.txt", type: "text/plain", path }));
      await askMobileHarnessSession(input, deps);
      expect(calls[1]).toEqual(calls[0]);
      expect(await askMobileHarnessSession({ ...input, body: "check", attachmentIds: [upload.id, "../missing"] }, deps))
        .toMatchObject({ ok: false, code: "attachment_unavailable" });
      expect(calls).toHaveLength(2);
    } finally {
      rmSync(path, { force: true });
      rmSync(path + ".json", { force: true });
    }
  });

  test("resumes a session nothing holds with an exact-session ask that never forks", async () => {
    const { ask, calls } = fakeAsk({ usedBroker: true, conversationId: "dm.1", messageId: "msg.1", targetSessionId: SOURCE, flight: { id: "flt.1" } as never });
    const result = await askMobileHarnessSession(
      { sessionId: ` ${SOURCE} `, harness: "claude", cwd: "/Users/you/dev/openscout", body: " keep going ", clientMessageId: "c-1" },
      { ask, senderId: "art" },
    );
    expect(calls).toEqual([{
      senderId: "art",
      target: { kind: "session_id", sessionId: SOURCE, harness: "claude", forkIfLive: false },
      body: "keep going",
      sessionDelivery: "in_place_or_resume",
      clientMessageId: "c-1",
      currentDirectory: "/Users/you/dev/openscout",
      source: "scout-mobile",
    }]);
    expect(calls[0]!.messageMetadata).toBeUndefined();
    expect(result).toEqual({ ok: true, mode: "resumed", delivery: "resumed", sessionId: SOURCE, sourceSessionId: SOURCE, conversationId: "dm.1", flightId: "flt.1", messageId: "msg.1" });
  });

  test("reports a fork when the broker delivered to a different session", async () => {
    const { ask } = fakeAsk({ usedBroker: true, conversationId: "dm.1", messageId: "msg.1", targetSessionId: FORK, flight: { id: "flt.1" } as never });
    expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "claude", body: "hi", clientMessageId: "c-1" }, { ask, senderId: "art" }))
      .toMatchObject({ ok: true, mode: "forked", sessionId: FORK, sourceSessionId: SOURCE });
  });

  test("turns known wake refusals into plain operator messages", async () => {
    for (const [code, fragment] of [
      ["session_unknown", "couldn't find this session"],
      ["session_live_fork_unsupported", "Close it there"],
      ["session_cwd_conflict", "different folder"],
    ] as const) {
      const { ask } = fakeAsk({
        usedBroker: true,
        unresolvedTarget: `session:claude:${SOURCE}`,
        targetDiagnostic: { agentId: `session:claude:${SOURCE}`, state: "unknown", registrationKind: null, projectRoot: null, sessionWakeReason: code, detail: "raw" },
      });
      const result = await askMobileHarnessSession({ sessionId: SOURCE, harness: "claude", body: "hi", clientMessageId: "c-1" }, { ask, senderId: "art" });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(code);
        expect(result.message).toContain(fragment);
      }
    }
  });

  test("does not throw for a missing broker, an empty body, or an unexpected failure", async () => {
    const offline = fakeAsk({ usedBroker: false, unresolvedTarget: "x" });
    expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "codex", body: "hi", clientMessageId: "c-1" }, { ask: offline.ask, senderId: "art" }))
      .toMatchObject({ ok: false, code: "broker_unavailable" });

    const empty = fakeAsk({ usedBroker: true });
    expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "codex", body: "   ", clientMessageId: "c-1" }, { ask: empty.ask, senderId: "art" }))
      .toMatchObject({ ok: false, code: "empty_body" });
    expect(empty.calls).toHaveLength(0);

    const thrown = (async () => { throw new Error("socket closed"); }) as unknown as typeof import("../broker/service.ts").askScoutQuestion;
    expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "codex", body: "hi", clientMessageId: "c-1" }, { ask: thrown, senderId: "art" }))
      .toMatchObject({ ok: false, code: "delivery_unconfirmed" });
  });

  test("an unreachable broker on a nearly full disk names the disk, not a stopped Scout", async () => {
    const input = { sessionId: SOURCE, harness: "claude", body: "hi", clientMessageId: "c-disk" };
    const offline = fakeAsk({ usedBroker: false, unresolvedTarget: "x" });
    const MB = 1024 * 1024;

    const full = await askMobileHarnessSession(input, { ask: offline.ask, senderId: "art", freeDiskBytes: async () => 600 * MB });
    expect(full).toMatchObject({ ok: false, code: "host_disk_full" });
    if (!full.ok) {
      expect(full.message).toContain("out of disk space");
      expect(full.message).toContain("nothing was sent");
      expect(full.requestProvenUnaccepted).toBeUndefined();
    }

    const roomy = await askMobileHarnessSession(input, { ask: offline.ask, senderId: "art", freeDiskBytes: async () => 40_000 * MB });
    expect(roomy).toMatchObject({ ok: false, code: "broker_unavailable" });
    if (!roomy.ok) {
      expect(roomy.message).toContain("didn't answer");
      expect(roomy.message).not.toContain("isn't running");
    }

    const unreadable = await askMobileHarnessSession(input, { ask: offline.ask, senderId: "art", freeDiskBytes: async () => null });
    expect(unreadable).toMatchObject({ ok: false, code: "broker_unavailable" });
    const throwing = await askMobileHarnessSession(input, {
      ask: offline.ask, senderId: "art", freeDiskBytes: async () => { throw new Error("EACCES"); },
    });
    expect(throwing).toMatchObject({ ok: false, code: "broker_unavailable" });
  });

  test("a broker that refuses admission for disk space names the disk", async () => {
    const busy = (async () => {
      throw new Error('/v1/deliver returned 503: {"error":"broker_busy","retryable":true,"detail":"Broker admission paused: available disk space is below the durable-write reserve. Retry with the same request ID."}');
    }) as unknown as typeof import("../broker/service.ts").askScoutQuestion;
    expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "codex", body: "hi", clientMessageId: "c-busy" }, { ask: busy, senderId: "art" }))
      .toMatchObject({ ok: false, code: "host_disk_full" });

    // A queue-capacity refusal is not a disk problem and keeps the cautious answer.
    const queue = (async () => {
      throw new Error('/v1/deliver returned 503: {"error":"broker_busy","retryable":true,"detail":"Broker admission paused: the durable acceptance queue is at capacity. Retry with the same request ID."}');
    }) as unknown as typeof import("../broker/service.ts").askScoutQuestion;
    expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "codex", body: "hi", clientMessageId: "c-queue" }, { ask: queue, senderId: "art" }))
      .toMatchObject({ ok: false, code: "delivery_unconfirmed" });
  });

  test("router input schema accepts the phone payload and rejects a missing session id", () => {
    expect(mobileAskSessionInputSchema.safeParse({ sessionId: SOURCE, harness: "claude", cwd: null, body: "hi", clientMessageId: "c-1" }).success).toBe(true);
    expect(mobileAskSessionInputSchema.safeParse({ sessionId: "", harness: "claude", body: "hi", clientMessageId: "c-1" }).success).toBe(false);
  });

  test("a Codex resume keeps fork-if-live, which only refuses a thread open elsewhere", async () => {
    const { ask, calls } = fakeAsk({ usedBroker: true, conversationId: "dm.1", targetSessionId: SOURCE });
    await askMobileHarnessSession({ sessionId: SOURCE, harness: "codex", body: "hi", clientMessageId: "c-1" }, { ask, senderId: "art" });
    expect(calls[0]?.target).toMatchObject({ kind: "session_id", harness: "codex", forkIfLive: true });
  });

  test("a live session receipt comes through the broker with a stable key and no execution flight", async () => {
    const { ask, calls } = fakeAsk({ usedBroker: true, conversationId: "dm.1", messageId: "msg.1",
      inputSubmitted: { kind: "in_place", state: "submitted", sessionId: SOURCE, harness: "claude", via: "herdr", location: "pane1" } });
    const input = { sessionId: SOURCE, harness: "claude", body: "keep going", clientMessageId: "retained-key" };
    const result = await askMobileHarnessSession(input, { ask, senderId: "art" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sessionDelivery: "in_place_or_resume", clientMessageId: "retained-key", body: "keep going" });
    expect(result).toEqual({ ok: true, mode: "resumed", delivery: "in_place", via: "herdr", location: "pane1", sessionId: SOURCE, sourceSessionId: SOURCE, conversationId: "dm.1", messageId: "msg.1" });
    expect(await askMobileHarnessSession(input, { ask, senderId: "art" })).toEqual(result);
    expect(calls[1]).toEqual(calls[0]);
  });

  test("refuses missing key or unobserved harness without submitting", async () => {
    const { ask, calls } = fakeAsk({ usedBroker: true });
    expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "claude", body: "hi" }, { ask, senderId: "art" }))
      .toMatchObject({ ok: false, code: "request_id_required" });
    expect(await askMobileHarnessSession({ sessionId: SOURCE, body: "hi", clientMessageId: "c-1" }, { ask, senderId: "art" }))
      .toMatchObject({ ok: false, code: "session_not_resumable" });
    expect(calls).toHaveLength(0);
  });

  test("normalizes harness aliases for claude, codex, and antigravity phone steers", async () => {
    const cases: Array<[string, "claude" | "codex" | "antigravity"]> = [
      ["Claude", "claude"],
      ["claude-code", "claude"],
      ["claude_stream_json", "claude"],
      ["Codex", "codex"],
      ["codex-cli", "codex"],
      ["codex_app_server", "codex"],
      ["Antigravity", "antigravity"],
      ["agy", "antigravity"],
      ["antigravity-acp", "antigravity"],
      ["google-antigravity", "antigravity"],
    ];
    for (const [rawHarness, expectedHarness] of cases) {
      const { ask, calls } = fakeAsk({
        usedBroker: true,
        conversationId: "dm.1",
        targetSessionId: SOURCE,
        flight: { id: "flt-1", invocationId: "inv-1", requesterId: "art", targetAgentId: `flat-${expectedHarness}-${SOURCE}`, state: "queued" },
      });
      const result = await askMobileHarnessSession(
        { sessionId: SOURCE, harness: rawHarness, body: "steer", clientMessageId: `key-${rawHarness}` },
        { ask, senderId: "art" },
      );
      expect(result).toMatchObject({ ok: true, mode: "resumed", sessionId: SOURCE });
      expect(calls[0]?.target).toMatchObject({
        kind: "session_id",
        sessionId: SOURCE,
        harness: expectedHarness,
        forkIfLive: expectedHarness === "codex",
      });
    }
  });

  test("maps live busy, activity_unknown, and sandbox refusals to clear mobile messages", async () => {
    for (const [code, snippet] of [
      ["busy", "busy right now"],
      ["activity_unknown", "idle right now"],
      ["sandbox_session_input_denied", "sandbox policy"],
    ] as const) {
      const { ask } = fakeAsk({
        usedBroker: true,
        unresolvedTarget: SOURCE,
        targetDiagnostic: { agentId: SOURCE, state: "unknown", registrationKind: null, projectRoot: null, sessionWakeReason: code },
      });
      const result = await askMobileHarnessSession(
        { sessionId: SOURCE, harness: "codex", body: "hi", clientMessageId: `k-${code}` },
        { ask, senderId: "art" },
      );
      expect(result).toMatchObject({ ok: false, code });
      if (!result.ok) expect(result.message).toContain(snippet);
    }
  });

  test("unknown submission is never reported as nothing sent or retried under another key", async () => {
    let calls = 0;
    const ask = (async () => { calls++; throw new Error("request_outcome_unknown: keep original request"); }) as typeof import("../broker/service.ts").askScoutQuestion;
    const result = await askMobileHarnessSession({ sessionId: SOURCE, harness: "codex", body: "hi", clientMessageId: "c-1" }, { ask, senderId: "art" });
    expect(result).toMatchObject({ ok: false, code: "request_outcome_unknown" });
    expect(calls).toBe(1);
    if (!result.ok) expect(result.message).not.toContain("nothing was sent");
  });

  test("a no-flight acceptance without a matching input receipt remains unconfirmed", async () => {
    for (const result of [{ usedBroker: true, conversationId: "dm.1" }, { usedBroker: true, conversationId: "dm.1",
      inputSubmitted: { kind: "in_place", state: "submitted", sessionId: "wrong", harness: "claude", via: "tmux", location: "%3" } }] as ScoutAskResult[]) {
      expect(await askMobileHarnessSession({ sessionId: SOURCE, harness: "claude", body: "hi", clientMessageId: "c-1" }, { ask: fakeAsk(result).ask, senderId: "art" }))
        .toMatchObject({ ok: false, code: "delivery_unconfirmed" });
    }
  });

  test("expired attachment retry replays a matching durable delivery receipt before refusing", async () => {
    const expiredId = "att-11111111-1111-4111-8111-111111111111";
    const { ask, calls } = fakeAsk({ usedBroker: true });
    const storedBody = [
      "check this",
      "Attached files on this host:",
      JSON.stringify({ name: "notes.txt", type: "text/plain", path: `/tmp/attachments/${expiredId}` }),
    ].join("\n");
    const inputSubmitted = { kind: "in_place" as const, state: "submitted" as const, sessionId: SOURCE, harness: "claude" as const, via: "herdr" as const, location: "pane1" };
    const delivery = {
      kind: "delivery" as const,
      accepted: true as const,
      routeKind: "dm" as const,
      conversation: { id: "dm.1" } as never,
      message: { id: "msg.1", body: storedBody, metadata: { clientMessageId: "c-expired" } } as never,
      targetAgentId: `flat-claude-${SOURCE}`,
      targetSessionId: SOURCE,
      receipt: { targetLabel: `session:${SOURCE}`, inputSubmitted } as never,
    };
    const lookupReceipt = (async () => ({
      usedBroker: true as const,
      state: "done" as const,
      delivery,
      result: { usedBroker: true, conversationId: "dm.1", messageId: "msg.1", targetSessionId: SOURCE, inputSubmitted },
    })) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>;

    const replayed = await askMobileHarnessSession(
      { sessionId: SOURCE, harness: "claude", body: "check this", attachmentIds: [expiredId], clientMessageId: "c-expired" },
      { ask, lookupReceipt, senderId: "operator" },
    );
    expect(replayed).toEqual({
      ok: true, mode: "resumed", delivery: "in_place", via: "herdr", location: "pane1",
      sessionId: SOURCE, sourceSessionId: SOURCE, conversationId: "dm.1", messageId: "msg.1",
    });
    expect(calls).toHaveLength(0);

    // Payload mismatch (changed body, wrong attachment id, or wrong harness) must never replay ok or prove non-acceptance.
    for (const mismatched of [
      { sessionId: SOURCE, harness: "claude", body: "different text", attachmentIds: [expiredId], clientMessageId: "c-expired" },
      { sessionId: SOURCE, harness: "claude", body: "check this", attachmentIds: ["att-22222222-2222-4222-8222-222222222222"], clientMessageId: "c-expired" },
      { sessionId: SOURCE, harness: "codex", body: "check this", attachmentIds: [expiredId], clientMessageId: "c-expired" },
    ]) {
      const result = await askMobileHarnessSession(mismatched, { ask, lookupReceipt, senderId: "operator" });
      expect(result).toMatchObject({ ok: false, code: "request_outcome_unknown" });
      if (!result.ok) expect(result.requestProvenUnaccepted).toBeUndefined();
    }
  });

  test("expired attachment retry requires positive harness evidence on resumed deliveries", async () => {
    const expiredId = "att-44444444-4444-4444-8444-444444444444";
    const { ask, calls } = fakeAsk({ usedBroker: true });
    const storedBody = [
      "check this",
      "Attached files on this host:",
      JSON.stringify({ name: "notes.txt", type: "text/plain", path: `/tmp/attachments/${expiredId}` }),
    ].join("\n");

    // Without harness metadata and with a non-flat agent id, neither claude nor codex may replay ok.
    const unverifiedDelivery = {
      kind: "delivery" as const,
      accepted: true as const,
      routeKind: "dm" as const,
      conversation: { id: "dm.1" } as never,
      message: { id: "msg.1", body: storedBody, metadata: { clientMessageId: "c-resumed" } } as never,
      targetAgentId: "agent-1",
      targetSessionId: SOURCE,
      flight: { id: "flt.1" } as never,
      receipt: { targetLabel: `session:${SOURCE}` } as never,
    };
    const unverifiedLookup = (async () => ({
      usedBroker: true as const,
      state: "done" as const,
      delivery: unverifiedDelivery,
      result: { usedBroker: true, conversationId: "dm.1", messageId: "msg.1", targetSessionId: SOURCE, flight: { id: "flt.1" } as never },
    })) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>;

    for (const harness of ["claude", "codex"] as const) {
      const result = await askMobileHarnessSession(
        { sessionId: SOURCE, harness, body: "check this", attachmentIds: [expiredId], clientMessageId: "c-resumed" },
        { ask, lookupReceipt: unverifiedLookup, senderId: "operator" },
      );
      expect(result).toMatchObject({ ok: false, code: "request_outcome_unknown" });
      if (!result.ok) expect(result.requestProvenUnaccepted).toBeUndefined();
    }

    // With explicit targetHarness metadata, only the matching harness replays ok.
    const verifiedDelivery = {
      ...unverifiedDelivery,
      message: { id: "msg.1", body: storedBody, metadata: { clientMessageId: "c-resumed", targetHarness: "codex" } } as never,
    };
    const verifiedLookup = (async () => ({
      usedBroker: true as const,
      state: "done" as const,
      delivery: verifiedDelivery,
      result: { usedBroker: true, conversationId: "dm.1", messageId: "msg.1", targetSessionId: SOURCE, flight: { id: "flt.1" } as never },
    })) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>;

    expect(await askMobileHarnessSession(
      { sessionId: SOURCE, harness: "codex", body: "check this", attachmentIds: [expiredId], clientMessageId: "c-resumed" },
      { ask, lookupReceipt: verifiedLookup, senderId: "operator" },
    )).toMatchObject({ ok: true, mode: "resumed", delivery: "resumed", sessionId: SOURCE, flightId: "flt.1" });

    expect(await askMobileHarnessSession(
      { sessionId: SOURCE, harness: "claude", body: "check this", attachmentIds: [expiredId], clientMessageId: "c-resumed" },
      { ask, lookupReceipt: verifiedLookup, senderId: "operator" },
    )).toMatchObject({ ok: false, code: "request_outcome_unknown" });
    expect(calls).toHaveLength(0);
  });

  test("expired attachment retry marks non-acceptance only when durable receipts prove it", async () => {
    const expiredId = "att-33333333-3333-4333-8333-333333333333";
    const { ask, calls } = fakeAsk({ usedBroker: true });
    const input = { sessionId: SOURCE, harness: "antigravity", body: "", attachmentIds: [expiredId], clientMessageId: "c-expired-2" };

    const fenced = await askMobileHarnessSession(input, {
      ask,
      lookupReceipt: (async () => ({ usedBroker: true as const, state: "failed" as const })) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>,
      senderId: "operator",
    });
    expect(fenced).toMatchObject({ ok: false, code: "attachment_unavailable", requestProvenUnaccepted: true });

    const rejected = await askMobileHarnessSession(input, {
      ask,
      lookupReceipt: (async () => ({
        usedBroker: true as const,
        state: "done" as const,
        delivery: { kind: "rejected" as const, accepted: false as const, reason: "invalid_target" as const, rejection: {} as never },
        result: { usedBroker: true, unresolvedTarget: `session:${SOURCE}` },
      })) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>,
      senderId: "operator",
    });
    expect(rejected).toMatchObject({ ok: false, code: "attachment_unavailable", requestProvenUnaccepted: true });

    const unknown = await askMobileHarnessSession(input, {
      ask,
      lookupReceipt: (async () => ({ usedBroker: true as const, state: "unknown" as const })) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>,
      senderId: "operator",
    });
    expect(unknown).toMatchObject({ ok: false, code: "request_outcome_unknown" });
    if (!unknown.ok) expect(unknown.requestProvenUnaccepted).toBeUndefined();

    const offline = await askMobileHarnessSession(input, {
      ask,
      lookupReceipt: (async () => ({ usedBroker: false as const })) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>,
      senderId: "operator",
    });
    expect(offline).toMatchObject({ ok: false, code: "broker_unavailable" });
    if (!offline.ok) expect(offline.requestProvenUnaccepted).toBeUndefined();

    const failedLookup = await askMobileHarnessSession(input, {
      ask,
      lookupReceipt: (async () => { throw new Error("socket closed"); }) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>,
      senderId: "operator",
    });
    expect(failedLookup).toMatchObject({ ok: false, code: "delivery_unconfirmed" });
    if (!failedLookup.ok) expect(failedLookup.requestProvenUnaccepted).toBeUndefined();

    expect(calls).toHaveLength(0);
  });

  test("overlapping expired-attachment retry while initial ask is in flight fails closed as unknown", async () => {
    const upload = storePairingAttachmentBlob({ data: "aGk=", mediaType: "text/plain", fileName: "notes.txt" }, { port: 1 });
    const path = join(resolveOpenScoutPairingHome(), "attachments", upload.id);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let lookupCalls = 0;
    const ask = (async () => {
      await gate;
      return { usedBroker: true, conversationId: "dm.1", targetSessionId: SOURCE, flight: { id: "flt.1" } as never };
    }) as typeof import("../broker/service.ts").askScoutQuestion;
    const lookupReceipt = (async () => {
      lookupCalls++;
      return { usedBroker: true as const, state: "failed" as const };
    }) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>;
    try {
      const input = { sessionId: SOURCE, harness: "antigravity", clientMessageId: "c-overlap", body: "", attachmentIds: [upload.id] };
      const first = askMobileHarnessSession(input, { ask, lookupReceipt, senderId: "operator" });
      rmSync(path, { force: true });
      rmSync(path + ".json", { force: true });
      const overlap = await askMobileHarnessSession(input, { ask, lookupReceipt, senderId: "operator" });
      expect(overlap).toMatchObject({ ok: false, code: "request_outcome_unknown" });
      if (!overlap.ok) expect(overlap.requestProvenUnaccepted).toBeUndefined();
      expect(lookupCalls).toBe(0);
      release();
      expect(await first).toMatchObject({ ok: true, sessionId: SOURCE });
    } finally {
      rmSync(path, { force: true });
      rmSync(path + ".json", { force: true });
    }
  });

  test("text-only session reply preserves pre-upgrade request fingerprint and attachment reply stays bound to immutable operator namespace across upload expiry", async () => {
    const receiptsDir = mkdtempSync(join(tmpdir(), "scout-upgrade-receipts-"));
    const upload = storePairingAttachmentBlob({ data: "aGk=", mediaType: "text/plain", fileName: "notes.txt" }, { port: 1 });
    const uploadPath = join(resolveOpenScoutPairingHome(), "attachments", upload.id);
    try {
      const ledger = new BrokerRequestReceipts(receiptsDir);
      // 1. Pre-upgrade text-only reply recorded without targetHarness in messageMetadata.
      const legacyPrepared = prepareScoutDelivery({
        clientMessageId: "legacy-text-1",
        now: 1_700_000_000_000,
        command: {
          requesterId: "art",
          requesterNodeId: "node-1",
          target: { kind: "session_id", sessionId: SOURCE, harness: "claude", forkIfLive: false },
          targetLabel: `session:${SOURCE}`,
          body: "continue please",
          intent: "consult",
          sessionDelivery: "in_place_or_resume",
          execution: { session: "existing" },
          ensureAwake: true,
          messageMetadata: { source: "scout-mobile", clientMessageId: "legacy-text-1" },
          invocationMetadata: { source: "scout-mobile" },
        },
      });
      const legacyAccepted = {
        kind: "delivery" as const,
        accepted: true as const,
        routeKind: "dm" as const,
        conversation: { id: "dm.legacy" } as never,
        message: { id: "msg.legacy", body: "continue please", metadata: legacyPrepared.messageMetadata } as never,
        targetAgentId: `flat-claude-${SOURCE}`,
        targetSessionId: SOURCE,
        flight: { id: "flt.legacy" } as never,
        receipt: { targetLabel: `session:${SOURCE}` } as never,
      };
      let legacyExecutions = 0;
      await ledger.run("art", legacyPrepared.requestId!, "deliver", legacyPrepared, async () => {
        legacyExecutions++;
        return legacyAccepted;
      });
      // Post-upgrade retry via askMobileHarnessSession must produce the exact same fingerprint and replay without conflict.
      const textRetryAsk = (async (input) => {
        const prepared = prepareScoutDelivery({
          clientMessageId: input.clientMessageId,
          now: 1_700_000_000_000,
          command: {
            requesterId: input.senderId,
            requesterNodeId: "node-1",
            target: input.target,
            targetLabel: `session:${SOURCE}`,
            body: input.body,
            intent: "consult",
            sessionDelivery: input.sessionDelivery,
            execution: { session: "existing" },
            ensureAwake: true,
            messageMetadata: { source: input.source ?? "scout-mobile", clientMessageId: input.clientMessageId!, ...(input.messageMetadata ?? {}) },
            invocationMetadata: { source: input.source ?? "scout-mobile" },
          },
        });
        const replayed = await ledger.run(input.senderId, prepared.requestId!, "deliver", prepared, async () => {
          legacyExecutions++;
          return legacyAccepted;
        });
        return { usedBroker: true, conversationId: replayed.conversation.id, messageId: replayed.message.id, targetSessionId: replayed.targetSessionId, flight: replayed.flight };
      }) as typeof import("../broker/service.ts").askScoutQuestion;
      const replayedText = await askMobileHarnessSession(
        { sessionId: SOURCE, harness: "claude", body: "continue please", clientMessageId: "legacy-text-1" },
        { ask: textRetryAsk, senderId: "art" },
      );
      expect(replayedText).toMatchObject({ ok: true, mode: "resumed", sessionId: SOURCE, flightId: "flt.legacy" });
      expect(legacyExecutions).toBe(1);

      // 2. Attachment reply uses immutable MOBILE_ATTACHMENT_SESSION_SENDER_ID ("operator"), so even after upload expiry
      //    it recovers the accepted receipt in the same requester namespace instead of certifying non-acceptance.
      expect(MOBILE_ATTACHMENT_SESSION_SENDER_ID).toBe("operator");
      let attachExecutions = 0;
      const attachAsk = (async (input) => {
        const requestId = scoutDeliveryRequestId(input.clientMessageId!);
        const delivery = await ledger.run(input.senderId, requestId, "deliver", { body: input.body, target: input.target }, async () => {
          attachExecutions++;
          return {
            kind: "delivery" as const,
            accepted: true as const,
            routeKind: "dm" as const,
            conversation: { id: "dm.att" } as never,
            message: { id: "msg.att", body: input.body, metadata: { clientMessageId: input.clientMessageId, ...(input.messageMetadata ?? {}) } } as never,
            targetAgentId: "agent-named",
            targetSessionId: SOURCE,
            flight: { id: "flt.att" } as never,
            receipt: { targetLabel: `session:${SOURCE}` } as never,
          };
        });
        return { usedBroker: true, conversationId: delivery.conversation.id, messageId: delivery.message.id, targetSessionId: delivery.targetSessionId, flight: delivery.flight };
      }) as typeof import("../broker/service.ts").askScoutQuestion;
      const attachLookup = (async (input) => {
        const requestId = scoutDeliveryRequestId(input.clientMessageId);
        const receipt = await ledger.closeIfAbsent(input.senderId, requestId, "deliver", {
          code: "attachment_unavailable",
          message: "expired",
          evidence: "attachment_expired_before_acceptance",
        });
        if (receipt.state === "done") {
          const delivery = receipt.result as any;
          return {
            usedBroker: true as const,
            state: "done" as const,
            delivery,
            result: { usedBroker: true, conversationId: delivery.conversation.id, messageId: delivery.message.id, targetSessionId: delivery.targetSessionId, flight: delivery.flight },
          };
        }
        return { usedBroker: true as const, state: receipt.state === "failed" ? "failed" as const : "unknown" as const };
      }) as NonNullable<Parameters<typeof askMobileHarnessSession>[1]["lookupReceipt"]>;

      const attachInput = { sessionId: SOURCE, harness: "codex", body: "check attachment", attachmentIds: [upload.id], clientMessageId: "att-stable-1" };
      // Attempt 1 succeeds (response assumed lost by phone).
      expect(await askMobileHarnessSession(attachInput, { ask: attachAsk, lookupReceipt: attachLookup, senderId: MOBILE_ATTACHMENT_SESSION_SENDER_ID }))
        .toMatchObject({ ok: true, flightId: "flt.att" });
      // Upload expires on disk after 6h.
      rmSync(uploadPath, { force: true });
      rmSync(uploadPath + ".json", { force: true });
      // Retry resolves the original "operator" receipt and replays ok (never returns requestProvenUnaccepted).
      expect(await askMobileHarnessSession(attachInput, { ask: attachAsk, lookupReceipt: attachLookup, senderId: MOBILE_ATTACHMENT_SESSION_SENDER_ID }))
        .toMatchObject({ ok: true, mode: "resumed", delivery: "resumed", sessionId: SOURCE, flightId: "flt.att" });
      expect(attachExecutions).toBe(1);
    } finally {
      rmSync(uploadPath, { force: true });
      rmSync(uploadPath + ".json", { force: true });
      rmSync(receiptsDir, { recursive: true, force: true });
    }
  });
});
