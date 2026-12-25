import { afterEach, describe, expect, test } from "bun:test";

import {
  DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
  MAX_INLINE_ASK_TIMEOUT_SECONDS,
  resolveInlineAskTimeoutSeconds,
  waitInlineForAskReceipt,
} from "./ask-inline.ts";
import { loadScoutFlight, waitForScoutFlight } from "./flights.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("resolveInlineAskTimeoutSeconds", () => {
  test("defaults to a finite budget and clamps values above the maximum", () => {
    expect(resolveInlineAskTimeoutSeconds(undefined)).toBe(DEFAULT_INLINE_ASK_TIMEOUT_SECONDS);
    expect(resolveInlineAskTimeoutSeconds(0)).toBe(DEFAULT_INLINE_ASK_TIMEOUT_SECONDS);
    expect(resolveInlineAskTimeoutSeconds(-5)).toBe(DEFAULT_INLINE_ASK_TIMEOUT_SECONDS);
    expect(resolveInlineAskTimeoutSeconds(12)).toBe(12);
    expect(resolveInlineAskTimeoutSeconds(MAX_INLINE_ASK_TIMEOUT_SECONDS + 50)).toBe(MAX_INLINE_ASK_TIMEOUT_SECONDS);
  });
});

describe("waitInlineForAskReceipt with real waitForScoutFlight", () => {
  const acceptedReceipt = {
    ok: true,
    state: "queued" as const,
    ids: {
      targetAgentId: "worker.peer",
      invocationId: "inv-task",
      flightId: "flight-local",
      messageId: "msg-1",
      conversationId: "dm.operator.worker",
      workId: "work-1",
    },
  };

  test("follows a peer handoff through the real waiter and waits for the handed-off flight to complete", async () => {
    let listCalls = 0;
    let homeReads = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/spine/flight/flight-local") {
        return jsonResponse({
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            requesterId: "operator",
            targetAgentId: "worker.peer",
            state: "queued",
            generation: 1,
          },
        });
      }
      if (url.pathname === "/v1/spine/flight/flight-home") {
        homeReads += 1;
        return jsonResponse({
          record: {
            id: "flight-home",
            invocationId: "inv-task",
            requesterId: "operator",
            targetAgentId: "worker.peer",
            state: homeReads >= 2 ? "completed" : "running",
            ...(homeReads >= 2 ? { output: "Remote answer" } : {}),
            generation: 2,
          },
        });
      }
      if (url.pathname === "/v1/spine/flight") {
        expect(url.searchParams.get("invocationId")).toBe("inv-task");
        listCalls += 1;
        return jsonResponse({
          items: listCalls === 1
            ? [{
                id: "flight-local",
                invocationId: "inv-task",
                requesterId: "operator",
                targetAgentId: "worker.peer",
                state: "queued",
                generation: 1,
              }]
            : [
                {
                  id: "flight-local",
                  invocationId: "inv-task",
                  requesterId: "operator",
                  targetAgentId: "worker.peer",
                  state: "queued",
                  generation: 1,
                },
                {
                  id: "flight-home",
                  invocationId: "inv-task",
                  requesterId: "operator",
                  targetAgentId: "worker.peer",
                  state: homeReads >= 2 ? "completed" : "running",
                  ...(homeReads >= 2 ? { output: "Remote answer" } : {}),
                  generation: 2,
                },
              ],
          hasMore: false,
        });
      }
      return jsonResponse({ error: `unexpected ${url.pathname}` }, 404);
    }) as typeof fetch;

    const result = await waitInlineForAskReceipt({
      receipt: acceptedReceipt,
      brokerUrl: "https://broker.test",
      timeoutSeconds: 2,
      waitForFlight: (baseUrl, flightId, options) => waitForScoutFlight(baseUrl, flightId, {
        ...options,
        useStream: false,
        pollIntervalMs: 5,
      }),
      getFlight: loadScoutFlight,
    });

    expect(homeReads).toBeGreaterThanOrEqual(2);
    expect(result.receipt).toMatchObject({
      ok: true,
      state: "completed",
      delivery: "inline",
      reply: "Remote answer",
      ids: {
        invocationId: "inv-task",
        flightId: "flight-home",
        messageId: "msg-1",
        workId: "work-1",
      },
      wait: {
        status: "completed",
        flightState: "completed",
        taskOpen: false,
        handedOffFromFlightId: "flight-local",
      },
    });
  });

  test("preserves the handed-off flight ID when inline wait times out while the remote flight is still running", async () => {
    let listCalls = 0;
    const runningHome = {
      id: "flight-home",
      invocationId: "inv-task",
      requesterId: "operator",
      targetAgentId: "worker.peer",
      state: "running",
      generation: 2,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/spine/flight/flight-local") {
        return jsonResponse({
          record: {
            id: "flight-local",
            invocationId: "inv-task",
            requesterId: "operator",
            targetAgentId: "worker.peer",
            state: "queued",
            generation: 1,
          },
        });
      }
      if (url.pathname === "/v1/spine/flight/flight-home") {
        return jsonResponse({ record: runningHome });
      }
      if (url.pathname === "/v1/spine/flight") {
        listCalls += 1;
        return jsonResponse({
          items: listCalls === 1
            ? [{
                id: "flight-local",
                invocationId: "inv-task",
                requesterId: "operator",
                targetAgentId: "worker.peer",
                state: "queued",
                generation: 1,
              }]
            : [
                {
                  id: "flight-local",
                  invocationId: "inv-task",
                  requesterId: "operator",
                  targetAgentId: "worker.peer",
                  state: "queued",
                  generation: 1,
                },
                runningHome,
              ],
          hasMore: false,
        });
      }
      return jsonResponse({ error: `unexpected ${url.pathname}` }, 404);
    }) as typeof fetch;

    const result = await waitInlineForAskReceipt({
      receipt: acceptedReceipt,
      brokerUrl: "https://broker.test",
      timeoutSeconds: 0.04,
      waitForFlight: (baseUrl, flightId, options) => waitForScoutFlight(baseUrl, flightId, {
        ...options,
        useStream: false,
        pollIntervalMs: 5,
      }),
      getFlight: loadScoutFlight,
    });

    expect(result.receipt).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "inline",
      ids: {
        invocationId: "inv-task",
        flightId: "flight-home",
        messageId: "msg-1",
        workId: "work-1",
      },
      wait: {
        status: "timed_out",
        flightState: "running",
        taskOpen: true,
        handedOffFromFlightId: "flight-local",
      },
    });
  });

  test("distinguishes timeout, terminal failure, and HTTP 503 transport failure", async () => {
    // 1. Timeout
    const queuedFlight = {
      id: "flight-local",
      invocationId: "inv-task",
      requesterId: "operator",
      targetAgentId: "worker.peer",
      state: "queued",
      generation: 1,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/spine/flight/flight-local") return jsonResponse({ record: queuedFlight });
      if (url.pathname === "/v1/spine/flight") return jsonResponse({ items: [queuedFlight], hasMore: false });
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    const timedOut = await waitInlineForAskReceipt({
      receipt: acceptedReceipt,
      brokerUrl: "https://broker.test",
      timeoutSeconds: 0.02,
      waitForFlight: (baseUrl, flightId, options) => waitForScoutFlight(baseUrl, flightId, {
        ...options,
        useStream: false,
        pollIntervalMs: 5,
      }),
      getFlight: loadScoutFlight,
    });
    expect(timedOut.receipt).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "inline",
      ids: acceptedReceipt.ids,
      wait: { status: "timed_out", flightState: "queued", taskOpen: true },
    });
    expect(timedOut.receipt.error).toBeUndefined();

    // A cancelled placeholder whose replacement can't be read leaves the ask open too.
    const replacedFlight = { ...queuedFlight, state: "cancelled", metadata: { supersededByFlightId: "flight-missing" } };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/spine/flight/flight-local") return jsonResponse({ record: replacedFlight });
      if (url.pathname === "/v1/spine/flight") return jsonResponse({ items: [replacedFlight], hasMore: false });
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;
    const replaced = await waitInlineForAskReceipt({
      receipt: acceptedReceipt,
      brokerUrl: "https://broker.test",
      timeoutSeconds: 0.02,
      waitForFlight: (baseUrl, flightId, options) => waitForScoutFlight(baseUrl, flightId, {
        ...options,
        useStream: false,
        pollIntervalMs: 5,
      }),
      getFlight: loadScoutFlight,
    });
    expect(replaced.receipt).toMatchObject({ ok: true, state: "queued", wait: { status: "timed_out", taskOpen: true } });

    // 2. Terminal failure
    const failedPeerFlight = {
      id: "flight-home",
      invocationId: "inv-task",
      requesterId: "operator",
      targetAgentId: "worker.peer",
      state: "failed",
      error: "Harness exited: no session",
      generation: 2,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/spine/flight/flight-local") return jsonResponse({ record: queuedFlight });
      if (url.pathname === "/v1/spine/flight") return jsonResponse({ items: [queuedFlight, failedPeerFlight], hasMore: false });
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    const failed = await waitInlineForAskReceipt({
      receipt: acceptedReceipt,
      brokerUrl: "https://broker.test",
      timeoutSeconds: 2,
      waitForFlight: (baseUrl, flightId, options) => waitForScoutFlight(baseUrl, flightId, {
        ...options,
        useStream: false,
        pollIntervalMs: 5,
      }),
      getFlight: loadScoutFlight,
    });
    expect(failed.receipt).toMatchObject({
      ok: false,
      state: "failed",
      delivery: "inline",
      ids: { ...acceptedReceipt.ids, flightId: "flight-home" },
      wait: {
        status: "terminal_failure",
        flightState: "failed",
        taskOpen: false,
        handedOffFromFlightId: "flight-local",
        error: "Harness exited: no session",
      },
      error: {
        code: "flight_failed",
        message: "Harness exited: no session",
        reason: "failed",
      },
    });

    // 3. HTTP 503 transport failure
    globalThis.fetch = (async () => jsonResponse({ error: "broker_restarting" }, 503)) as unknown as typeof fetch;

    const transport = await waitInlineForAskReceipt({
      receipt: acceptedReceipt,
      brokerUrl: "https://broker.test",
      timeoutSeconds: 2,
      waitForFlight: (baseUrl, flightId, options) => waitForScoutFlight(baseUrl, flightId, {
        ...options,
        useStream: false,
        pollIntervalMs: 5,
      }),
      getFlight: loadScoutFlight,
    });
    expect(transport.receipt).toMatchObject({
      ok: false,
      state: "queued",
      delivery: "inline",
      ids: acceptedReceipt.ids,
      wait: { status: "transport_error", taskOpen: true },
      error: { code: "wait_transport_failed", reason: "http_503" },
    });
  });
});
