import { afterEach, describe, expect, test } from "bun:test";

import { askRuntimeWithRetry } from "./ask-runtime-retry.ts";
import { canRetryLocalAsk, resolveDirectHarnessFallbackPlan } from "./direct-fallback.ts";
import { lookupScoutAskRequestReceipt, recoverScoutAskRequestReceipt } from "./request-receipt.ts";

let servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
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

  test("resolveEffectiveDeliverRequesterId matches unsigned operator claim rewriting", async () => {
    const {
      resolveEffectiveDeliverRequesterId,
      setUnsignedOperatorClaimPolicy,
    } = await import("@openscout/runtime/client");
    try {
      setUnsignedOperatorClaimPolicy({
        isOperatorClaim: (actorId) => actorId === "operator",
        replacement: () => "project.agent.local",
      });
      // Without a signing key, an operator claim rewrites to the named replacement.
      expect(
        resolveEffectiveDeliverRequesterId("http://127.0.0.1:43110", "operator"),
      ).toBe("project.agent.local");
      // Explicit non-operator sender IDs stay unchanged.
      expect(
        resolveEffectiveDeliverRequesterId("http://127.0.0.1:43110", "custom.agent"),
      ).toBe("custom.agent");
    } finally {
      setUnsignedOperatorClaimPolicy(undefined);
    }
  });
});
