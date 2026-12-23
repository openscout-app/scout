import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { askRuntimeWithRetry } from "./ask-runtime-retry.ts";
import { canRetryLocalAsk, resolveDirectHarnessFallbackPlan } from "./direct-fallback.ts";
import {
  lookupScoutAskRequestReceipt,
  recoverScoutAskRequestReceipt,
  resolveEffectiveAskRequesterId,
  resolveWaitReceiptRequesterCandidates,
} from "./request-receipt.ts";
import { directoryAgentSenderId } from "./sender.ts";

let servers: Array<ReturnType<typeof Bun.serve>> = [];
let tempDirs: string[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("direct fallback execution constraints", () => {
  const baseInput = {
    error: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    harness: "codex",
    projectPath: "/tmp/repo",
    env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
  };

  test("refuses direct fallback for sandbox, workload, non-background placement, and new_worktree while keeping runtime retries enabled", () => {
    const constrainedCases = [
      { ...baseInput, sandbox: { profile: "strict" } },
      { ...baseInput, sandbox: { require: { network: "none" as const } } },
      { ...baseInput, workload: "nightly-build" },
      { ...baseInput, executionMode: "workload" as const },
      { ...baseInput, placement: "foreground" as const },
      { ...baseInput, placement: "attached" as const },
      { ...baseInput, placement: "sandboxed" as const },
      { ...baseInput, workspace: "new_worktree" as const },
    ];

    for (const candidate of constrainedCases) {
      expect(resolveDirectHarnessFallbackPlan(candidate)).toBeNull();
      // Retrying the same requestId against the runtime preserves all constraints.
      expect(canRetryLocalAsk(candidate)).toBe(true);
    }

    // Explicit opt-out sandbox (`profile: "none"`) and background placement stay eligible.
    expect(resolveDirectHarnessFallbackPlan({
      ...baseInput,
      sandbox: { profile: "none" },
      placement: "background",
      workspace: "same",
    })).toMatchObject({ harness: "codex" });
  });

  test("refuses direct fallback when receipt outcome is uncertain or request_outcome_unknown", () => {
    expect(resolveDirectHarnessFallbackPlan({
      ...baseInput,
      outcomeUncertain: true,
    })).toBeNull();

    expect(resolveDirectHarnessFallbackPlan({
      ...baseInput,
      error: new Error("request_outcome_unknown: reconcile this request; do not replace it"),
    })).toBeNull();
  });
});

describe("request-receipt lookup and accepted-then-disconnected recovery", () => {
  test("queries requester-scoped GET /v1/request-receipts/:id and maps done/unknown/absent states", async () => {
    const seenUrls: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seenUrls.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/v1/request-receipts/ask-accepted-1") {
          return Response.json({
            receipt: {
              requesterId: "operator.main",
              requestId: "ask-accepted-1",
              operation: "deliver",
              state: "done",
              result: {
                kind: "delivery",
                accepted: true,
                conversation: { id: "dm.operator.codex" },
                message: { id: "msg-accepted-1", conversationId: "dm.operator.codex" },
                flight: {
                  id: "flt-accepted-1",
                  invocationId: "inv-accepted-1",
                  requesterId: "operator.main",
                  targetAgentId: "codex.main",
                  state: "running",
                },
                targetAgentId: "codex.main",
              },
            },
          });
        }
        if (url.pathname === "/v1/request-receipts/ask-unknown-1") {
          return Response.json({
            receipt: {
              requesterId: "operator.main",
              requestId: "ask-unknown-1",
              operation: "deliver",
              state: "unknown",
            },
          });
        }
        return Response.json({ receipt: null });
      },
    });
    servers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const done = await lookupScoutAskRequestReceipt(baseUrl, {
      requestId: "ask-accepted-1",
      requesterId: "operator.main",
    });
    expect(done).toMatchObject({
      state: "done",
      flightId: "flt-accepted-1",
      invocationId: "inv-accepted-1",
      messageId: "msg-accepted-1",
      conversationId: "dm.operator.codex",
      targetAgentId: "codex.main",
      receipt: {
        ok: true,
        state: "queued",
        ids: {
          flightId: "flt-accepted-1",
          invocationId: "inv-accepted-1",
          messageId: "msg-accepted-1",
          conversationId: "dm.operator.codex",
          targetAgentId: "codex.main",
        },
      },
    });
    expect(seenUrls[0]).toBe("/v1/request-receipts/ask-accepted-1?requesterId=operator.main&operation=deliver");

    expect(await lookupScoutAskRequestReceipt(baseUrl, {
      requestId: "ask-unknown-1",
      requesterId: "operator.main",
    })).toEqual({ state: "unknown" });

    expect(await lookupScoutAskRequestReceipt(baseUrl, {
      requestId: "ask-missing-1",
      requesterId: "operator.main",
    })).toEqual({ state: "absent" });
  });

  test("accepted-then-disconnected ask reconciles via request-receipts with zero duplicate launches", async () => {
    let acceptedCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/request-receipts/req-disconnect-1" && acceptedCount === 1) {
          return Response.json({
            receipt: {
              requesterId: "operator.main",
              requestId: "req-disconnect-1",
              operation: "deliver",
              state: "done",
              result: {
                kind: "delivery",
                accepted: true,
                flight: {
                  id: "flt-recovered-1",
                  invocationId: "inv-recovered-1",
                  requesterId: "operator.main",
                  targetAgentId: "codex.main",
                  state: "running",
                },
                targetAgentId: "codex.main",
              },
            },
          });
        }
        return Response.json({ receipt: null });
      },
    });
    servers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}`;

    let clock = 0;
    const outcome = await askRuntimeWithRetry({
      ask: async () => {
        if (acceptedCount === 0) acceptedCount = 1;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
      baseUrl: () => baseUrl,
      canRetry: () => true,
      reconcileReceipt: () => recoverScoutAskRequestReceipt(baseUrl, {
        requestId: "req-disconnect-1",
        requesterId: "operator.main",
      }),
      retry: { now: () => clock, sleep: async (ms) => { clock += ms; } },
    });

    expect(outcome.outcomeUncertain).toBe(false);
    expect(outcome.trigger).toBeNull();
    expect(outcome.receipt).toMatchObject({
      ok: true,
      ids: { flightId: "flt-recovered-1", invocationId: "inv-recovered-1" },
    });
    expect(acceptedCount).toBe(1);
  });

  test("marks outcomeUncertain when disconnect retries exhaust without positive reconciliation", async () => {
    let clock = 0;
    const outcome = await askRuntimeWithRetry({
      ask: async () => {
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
      baseUrl: () => "http://127.0.0.1:43110",
      canRetry: () => true,
      reconcileReceipt: async () => null,
      retry: { now: () => clock, sleep: async (ms) => { clock += ms; } },
    });

    expect(outcome.outcomeUncertain).toBe(true);
    expect(outcome.receipt).toBeNull();
    expect(resolveDirectHarnessFallbackPlan({
      error: outcome.trigger,
      outcomeUncertain: outcome.outcomeUncertain,
      harness: "codex",
      projectPath: "/tmp/repo",
      env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
    })).toBeNull();
  });

  test("preserves outcomeUncertain when ECONNRESET is followed by ENOENT (socket disappeared) and blocks direct fallback", async () => {
    let attempts = 0;
    let reconcileCalls = 0;
    const outcome = await askRuntimeWithRetry({
      ask: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        throw Object.assign(new Error("connect ENOENT /tmp/scout-broker.sock"), { code: "ENOENT" });
      },
      baseUrl: () => "http://127.0.0.1:43110",
      canRetry: () => true,
      reconcileReceipt: async () => {
        reconcileCalls += 1;
        return null;
      },
      retry: { windowMs: 5_000, absentWindowMs: 5_000, sleep: async () => {} },
    });

    expect(attempts).toBe(2);
    expect(reconcileCalls).toBe(0);
    expect(outcome.outcomeUncertain).toBe(true);
    expect(resolveDirectHarnessFallbackPlan({
      error: outcome.trigger,
      outcomeUncertain: outcome.outcomeUncertain,
      harness: "codex",
      projectPath: "/tmp/repo",
      env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
    })).toBeNull();
  });

  test("preserves outcomeUncertain when ECONNRESET is followed by BrokerVersionSkewError preflight failure", async () => {
    const { BrokerVersionSkewError } = await import("./broker-capability.ts");
    let attempts = 0;
    const outcome = await askRuntimeWithRetry({
      ask: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        throw new BrokerVersionSkewError("Broker requires deliver/2", "deliver/2");
      },
      baseUrl: () => "http://127.0.0.1:43110",
      canRetry: () => true,
      reconcileReceipt: async () => null,
      retry: { windowMs: 5_000, absentWindowMs: 5_000, sleep: async () => {} },
    });

    expect(attempts).toBe(2);
    expect(outcome.outcomeUncertain).toBe(true);
    expect(resolveDirectHarnessFallbackPlan({
      error: outcome.trigger,
      outcomeUncertain: outcome.outcomeUncertain,
      harness: "codex",
      projectPath: "/tmp/repo",
      env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
    })).toBeNull();
  });

  test("resolveEffectiveDeliverRequesterId and ask/wait helpers mirror unsigned sandbox/workload and exact directory replacement", async () => {
    const {
      adoptBrokerAttributionKey,
      forgetAdoptedBrokerAttributionKey,
      requestScoutBrokerJson,
      resolveEffectiveDeliverRequesterId,
      setUnsignedOperatorClaimPolicy,
    } = await import("@openscout/runtime/client");
    const dir = mkdtempSync(join(tmpdir(), "scout-receipt-attr-"));
    tempDirs.push(dir);
    const keyPath = join(dir, "operator-attribution.key");
    writeFileSync(keyPath, `${"ab".repeat(32)}\n`, { mode: 0o600 });
    chmodSync(keyPath, 0o600);
    const baseUrl = "http://127.0.0.1:43110";
    const expectedDirectoryReplacement = directoryAgentSenderId(dir, {});
    try {
      setUnsignedOperatorClaimPolicy({
        isOperatorClaim: (actorId) => actorId === "operator",
        replacement: () => expectedDirectoryReplacement,
      });
      // Without a signing key, an operator claim rewrites to the named replacement.
      expect(
        resolveEffectiveDeliverRequesterId(baseUrl, "operator"),
      ).toBe(expectedDirectoryReplacement);
      // Explicit non-operator sender IDs stay unchanged.
      expect(
        resolveEffectiveDeliverRequesterId(baseUrl, "custom.agent"),
      ).toBe("custom.agent");

      // With an adopted terminal key (sandbox/workload excluded from signing):
      expect(adoptBrokerAttributionKey(
        { OPENSCOUT_ATTRIBUTION_KEY_FILE: keyPath },
        {
          onlyFor: baseUrl,
          onlyRoutes: ["POST /v1/deliver"],
          unsignedBodyKeys: ["sandbox", "workload"],
        },
      )).toBe(true);

      // Ordinary operator ask is signed -> requesterId stays "operator".
      expect(resolveEffectiveAskRequesterId(baseUrl, {
        requestId: "req-signed-1",
        senderId: "operator",
        body: "plain ask",
      })).toBe("operator");

      // Ask with execution.sandbox or execution.workload goes unsigned -> directory replacement.
      expect(resolveEffectiveAskRequesterId(baseUrl, {
        requestId: "req-sandbox-1",
        senderId: "operator",
        body: "sandboxed ask",
        sandbox: { profile: "strict" },
      })).toBe(expectedDirectoryReplacement);
      expect(resolveEffectiveAskRequesterId(baseUrl, {
        requestId: "req-workload-1",
        senderId: "operator",
        body: "workload ask",
        workload: "nightly-build",
      })).toBe(expectedDirectoryReplacement);

      // wait candidates include signed "operator" and the exact directory replacement (not an unrelated project sender).
      expect(resolveWaitReceiptRequesterCandidates(baseUrl, "operator", dir, {})).toEqual([
        "operator",
        expectedDirectoryReplacement,
      ]);

      // Actual POST /v1/deliver wire requester ID is recorded even when body exceeds the 1 MiB signing cap.
      const seenRequesters: string[] = [];
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/v1/node") {
            return Response.json({ card: { keyId: "node-key-1" } });
          }
          if (url.pathname === "/v1/deliver") {
            const payload = await req.json() as { caller?: { actorId?: string } };
            seenRequesters.push(payload.caller?.actorId ?? "");
            return Response.json({ kind: "delivery", accepted: true });
          }
          return Response.json({ ok: true });
        },
      });
      servers.push(server);
      const wireBaseUrl = `http://127.0.0.1:${server.port}`;
      forgetAdoptedBrokerAttributionKey();
      expect(adoptBrokerAttributionKey(
        { OPENSCOUT_ATTRIBUTION_KEY_FILE: keyPath },
        {
          onlyFor: wireBaseUrl,
          onlyRoutes: ["POST /v1/deliver"],
          unsignedBodyKeys: ["sandbox", "workload"],
        },
      )).toBe(true);
      await requestScoutBrokerJson(wireBaseUrl, "/v1/deliver", {
        method: "POST",
        body: {
          requestId: "req-oversized-1",
          caller: { actorId: "operator" },
          body: "x".repeat(1_050_000),
        },
      });
      expect(seenRequesters).toEqual([expectedDirectoryReplacement]);
      expect(resolveEffectiveDeliverRequesterId(wireBaseUrl, "operator", {
        requestId: "req-oversized-1",
      })).toBe(expectedDirectoryReplacement);

      // Two callers sharing an explicit requestId keep isolated wire-requester cache entries.
      await requestScoutBrokerJson(wireBaseUrl, "/v1/deliver", {
        method: "POST",
        body: { requestId: "req-shared-1", caller: { actorId: "caller-a" }, body: "hi" },
      });
      await requestScoutBrokerJson(wireBaseUrl, "/v1/deliver", {
        method: "POST",
        body: { requestId: "req-shared-1", caller: { actorId: "caller-b" }, body: "hi" },
      });
      expect(resolveEffectiveDeliverRequesterId(wireBaseUrl, "caller-a", { requestId: "req-shared-1" })).toBe("caller-a");
      expect(resolveEffectiveDeliverRequesterId(wireBaseUrl, "caller-b", { requestId: "req-shared-1" })).toBe("caller-b");
    } finally {
      forgetAdoptedBrokerAttributionKey();
      setUnsignedOperatorClaimPolicy(undefined);
    }
  });
});
