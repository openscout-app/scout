import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openScoutBrokerEventStream, registerActiveScoutBrokerService } from "./broker-api.js";
import {
  readBrokerJson,
  ScoutFlightWaitError,
  waitForBrokerFlight,
} from "./broker-flight-wait.js";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(frames: Array<{ delayMs?: number; text: string }>, keepOpen = false): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const frame of frames) {
        if (frame.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, frame.delayMs));
        }
        try {
          controller.enqueue(encoder.encode(frame.text));
        } catch {
          return;
        }
      }
      if (!keepOpen) {
        try {
          controller.close();
        } catch {
          // Stream already cancelled.
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

describe("waitForBrokerFlight", () => {
  test("wakes immediately on SSE flight.updated completion without polling", async () => {
    const paths: string[] = [];
    const updates: string[] = [];
    const baseFlight = {
      id: "flt-sse-1",
      invocationId: "inv-sse-1",
      requesterId: "operator",
      targetAgentId: "worker",
      state: "running",
      summary: "Working",
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      paths.push(path);
      if (path === "/v1/invocations/inv-sse-1/stream") {
        return sseResponse([
          {
            text: `event: snapshot\ndata: ${JSON.stringify({ invocationId: "inv-sse-1", invocation: { id: "inv-sse-1" }, flight: baseFlight })}\n\n`,
          },
          {
            delayMs: 15,
            text: `event: event\ndata: ${JSON.stringify({
              kind: "flight.updated",
              payload: { flight: { ...baseFlight, state: "completed", summary: "Done", output: "sse ok" } },
            })}\n\n`,
          },
        ]);
      }
      throw new Error(`unexpected path: ${path}`);
    }) as typeof fetch;

    const started = performance.now();
    const flight = await waitForBrokerFlight("https://broker.test", "flt-sse-1", {
      invocationId: "inv-sse-1",
      timeoutSeconds: 5,
      onUpdate: (_f, detail) => updates.push(detail),
    });
    const elapsedMs = performance.now() - started;

    expect(flight.state).toBe("completed");
    expect(flight.output).toBe("sse ok");
    expect(elapsedMs).toBeLessThan(500);
    expect(paths).toEqual(["/v1/invocations/inv-sse-1/stream"]);
    expect(updates).toEqual(["running - Working", "completed - Done"]);
  });

  test("follows peer handoff over SSE and emits onHandoff", async () => {
    const handoffs: Array<{ fromFlightId: string; toFlightId: string; invocationId: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path === "/v1/invocations/inv-handoff-sse/stream") {
        return sseResponse([
          {
            text: `event: snapshot\ndata: ${JSON.stringify({
              invocationId: "inv-handoff-sse",
              invocation: { id: "inv-handoff-sse" },
              flight: {
                id: "flt-local",
                invocationId: "inv-handoff-sse",
                requesterId: "operator",
                targetAgentId: "worker.peer",
                state: "queued",
              },
            })}\n\n`,
          },
          {
            delayMs: 10,
            text: `event: event\ndata: ${JSON.stringify({
              kind: "flight.updated",
              payload: {
                flight: {
                  id: "flt-peer",
                  invocationId: "inv-handoff-sse",
                  requesterId: "operator",
                  targetAgentId: "worker.peer",
                  state: "completed",
                  output: "peer done",
                },
              },
            })}\n\n`,
          },
        ]);
      }
      throw new Error(`unexpected path: ${path}`);
    }) as typeof fetch;

    const flight = await waitForBrokerFlight("https://broker.test", "flt-local", {
      invocationId: "inv-handoff-sse",
      timeoutSeconds: 2,
      onHandoff: (event) => handoffs.push({
        fromFlightId: event.fromFlightId,
        toFlightId: event.toFlightId,
        invocationId: event.invocationId,
      }),
    });

    expect(flight.id).toBe("flt-peer");
    expect(flight.output).toBe("peer done");
    expect(handoffs).toEqual([
      { fromFlightId: "flt-local", toFlightId: "flt-peer", invocationId: "inv-handoff-sse" },
    ]);
  });

  test("reconciles via authoritative JSON read when SSE stream closes early (EOF)", async () => {
    const paths: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      paths.push(path);
      if (path === "/v1/invocations/inv-eof/stream") {
        // Stream emits initial running snapshot then closes cleanly (EOF).
        return sseResponse([
          {
            text: `event: snapshot\ndata: ${JSON.stringify({
              invocationId: "inv-eof",
              invocation: { id: "inv-eof" },
              flight: {
                id: "flt-eof",
                invocationId: "inv-eof",
                requesterId: "operator",
                targetAgentId: "worker",
                state: "running",
              },
            })}\n\n`,
          },
        ]);
      }
      if (path === "/v1/invocations/inv-eof") {
        return jsonResponse({
          invocationId: "inv-eof",
          flight: {
            id: "flt-eof",
            invocationId: "inv-eof",
            requesterId: "operator",
            targetAgentId: "worker",
            state: "completed",
            output: "reconciled after EOF",
          },
        });
      }
      throw new Error(`unexpected path: ${path}`);
    }) as typeof fetch;

    const flight = await waitForBrokerFlight("https://broker.test", "flt-eof", {
      invocationId: "inv-eof",
      timeoutSeconds: 2,
      pollIntervalMs: 5,
    });

    expect(flight.state).toBe("completed");
    expect(flight.output).toBe("reconciled after EOF");
    expect(paths).toEqual(["/v1/invocations/inv-eof/stream", "/v1/invocations/inv-eof"]);
  });

  test("honors external AbortSignal on an open SSE stream without hanging", async () => {
    const controller = new AbortController();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(
            new TextEncoder().encode(
              `event: snapshot\ndata: ${JSON.stringify({
                invocationId: "inv-abort",
                invocation: { id: "inv-abort" },
                flight: {
                  id: "flt-abort",
                  invocationId: "inv-abort",
                  requesterId: "operator",
                  targetAgentId: "worker",
                  state: "running",
                },
              })}\n\n`,
            ),
          );
          init?.signal?.addEventListener("abort", () => {
            streamController.error(new Error("aborted"));
          }, { once: true });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    setTimeout(() => controller.abort(new Error("caller cancelled")), 20);

    await expect(
      waitForBrokerFlight("https://broker.test", "flt-abort", {
        invocationId: "inv-abort",
        signal: controller.signal,
        timeoutSeconds: 10,
      }),
    ).rejects.toThrow("caller cancelled");
  });

  test("times out an open SSE stream cleanly with latest flight state", async () => {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(
            new TextEncoder().encode(
              `event: snapshot\ndata: ${JSON.stringify({
                invocationId: "inv-timeout",
                invocation: { id: "inv-timeout" },
                flight: {
                  id: "flt-timeout",
                  invocationId: "inv-timeout",
                  requesterId: "operator",
                  targetAgentId: "worker",
                  state: "running",
                  summary: "Still crunching",
                },
              })}\n\n`,
            ),
          );
          init?.signal?.addEventListener("abort", () => {
            streamController.error(Object.assign(new Error("timed out"), { name: "AbortError" }));
          }, { once: true });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    let caught: unknown;
    try {
      await waitForBrokerFlight("https://broker.test", "flt-timeout", {
        invocationId: "inv-timeout",
        timeoutSeconds: 0.04,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ScoutFlightWaitError);
    const waitError = caught as ScoutFlightWaitError;
    expect(waitError.kind).toBe("timeout");
    expect(waitError.flightId).toBe("flt-timeout");
    expect(waitError.flight?.summary).toBe("Still crunching");
  });

  test("openScoutBrokerEventStream streams SSE directly over a Unix domain socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-uds-sse-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "broker.sock");

    const server = createServer((req, res) => {
      if (req.url === "/v1/invocations/inv-uds/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: snapshot\ndata: ${JSON.stringify({ invocationId: "inv-uds", flight: { id: "flt-uds", state: "running" } })}\n\n`);
        setTimeout(() => {
          res.write(`event: event\ndata: ${JSON.stringify({ kind: "flight.updated", payload: { flight: { id: "flt-uds", state: "completed" } } })}\n\n`);
          res.end();
        }, 10);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const response = await openScoutBrokerEventStream(
        "http://127.0.0.1:43110",
        "/v1/invocations/inv-uds/stream",
        { socketPath },
      );
      expect(response.ok).toBe(true);
      expect(response.trace.transport).toBe("unix_socket");
      expect(response.contentType).toContain("text/event-stream");
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      response.close();
      expect(received).toContain("event: snapshot");
      expect(received).toContain("\"state\":\"completed\"");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("reconciles superseded placeholder cancellation on SSE without failing an active peer handoff", async () => {
    const handoffs: Array<{ from: string; to: string }> = [];
    const peerRunning = {
      id: "flt-peer-1",
      invocationId: "inv-superseded",
      requesterId: "operator",
      targetAgentId: "worker-b",
      state: "running",
      summary: "Peer running",
    };
    const origCancelled = {
      id: "flt-orig-1",
      invocationId: "inv-superseded",
      requesterId: "operator",
      targetAgentId: "worker-a",
      state: "cancelled",
      summary: "Superseded by peer",
      metadata: { supersededByFlightId: "flt-peer-1" },
    };
    const peerCompleted = {
      ...peerRunning,
      state: "completed",
      summary: "Peer finished",
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/invocations/inv-superseded/stream") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode(
              `event: snapshot\ndata: ${JSON.stringify({ invocationId: "inv-superseded", invocation: { id: "inv-superseded" }, flight: peerRunning })}\n\n`,
            ));
            setTimeout(() => {
              controller.enqueue(enc.encode(
                `event: event\ndata: ${JSON.stringify({ kind: "flight.updated", payload: { flight: origCancelled } })}\n\n`,
              ));
            }, 10);
            setTimeout(() => {
              controller.enqueue(enc.encode(
                `event: event\ndata: ${JSON.stringify({ kind: "flight.updated", payload: { flight: peerCompleted } })}\n\n`,
              ));
              controller.close();
            }, 25);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname === "/v1/invocations/inv-superseded") {
        return jsonResponse({ invocationId: "inv-superseded", flight: peerRunning });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    }) as typeof fetch;

    const result = await waitForBrokerFlight("https://broker.test", "flt-orig-1", {
      invocationId: "inv-superseded",
      timeoutSeconds: 2,
      onHandoff: (event) => {
        handoffs.push({ from: event.fromFlightId, to: event.toFlightId });
      },
    });

    expect(result.id).toBe("flt-peer-1");
    expect(result.state).toBe("completed");
    expect(handoffs).toEqual([{ from: "flt-orig-1", to: "flt-peer-1" }]);
  });

  test("cancels HTTP SSE subscription promptly on terminal failure and handles split CRLF boundaries", async () => {
    let streamCancelled = false;
    let fetchAborted = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/invocations/inv-fail-sse/stream") {
        init?.signal?.addEventListener("abort", () => {
          fetchAborted = true;
        }, { once: true });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            const failedBlock = `event: event\r\ndata: ${JSON.stringify({
              kind: "flight.updated",
              payload: {
                flight: {
                  id: "flt-fail-sse",
                  invocationId: "inv-fail-sse",
                  requesterId: "operator",
                  targetAgentId: "worker",
                  state: "failed",
                  error: "Boom on SSE",
                },
              },
            })}\r\n\r\n`;
            // Split right inside the terminating CRLF pair.
            controller.enqueue(enc.encode(failedBlock.slice(0, failedBlock.length - 1)));
            setTimeout(() => {
              controller.enqueue(enc.encode(failedBlock.slice(failedBlock.length - 1)));
            }, 5);
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    }) as typeof fetch;

    await expect(
      waitForBrokerFlight("https://broker.test", "flt-fail-sse", {
        invocationId: "inv-fail-sse",
        timeoutSeconds: 2,
      }),
    ).rejects.toThrow("Boom on SSE");

    // Allow microtasks from reader.cancel() / transportController.abort() to settle.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(streamCancelled || fetchAborted).toBe(true);
    expect(fetchAborted).toBe(true);
  });

  test("deadline and external abort preempt slow fallbackLoadFlight", async () => {
    globalThis.fetch = (async () => jsonResponse({ error: "not_found" }, 404)) as typeof fetch;

    const slowFallback = async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return {
        id: "flt-slow-fb",
        invocationId: "inv-slow-fb",
        requesterId: "operator",
        targetAgentId: "worker",
        state: "completed",
      };
    };

    const timeoutStart = performance.now();
    await expect(
      waitForBrokerFlight("https://broker.test", "flt-slow-fb", {
        exactFlight: true,
        timeoutSeconds: 0.05,
        fallbackLoadFlight: slowFallback,
      }),
    ).rejects.toMatchObject({ kind: "timeout" });
    expect(performance.now() - timeoutStart).toBeLessThan(200);

    const abortController = new AbortController();
    setTimeout(() => abortController.abort(new Error("caller_cancelled")), 25);
    const abortStart = performance.now();
    await expect(
      waitForBrokerFlight("https://broker.test", "flt-slow-fb", {
        exactFlight: true,
        timeoutSeconds: 2,
        signal: abortController.signal,
        fallbackLoadFlight: slowFallback,
      }),
    ).rejects.toThrow("caller_cancelled");
    expect(performance.now() - abortStart).toBeLessThan(200);
  });

  test("openScoutBrokerEventStream applies backpressure over UDS when consumer does not pull", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-uds-bp-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "broker.sock");
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    let chunksWritten = 0;

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const pump = () => {
        while (chunksWritten < 256) {
          chunksWritten += 1;
          if (!res.write(chunk)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const response = await openScoutBrokerEventStream(
        "http://127.0.0.1:43110",
        "/v1/invocations/inv-bp/stream",
        { socketPath },
      );
      // Wait without reading from response.body: backpressure must stop the server
      // well before writing all 256 * 64 KiB (16 MiB).
      await new Promise((resolve) => setTimeout(resolve, 60));
      const writtenWithoutReader = chunksWritten;
      response.close();
      expect(writtenWithoutReader).toBeLessThan(256);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("deadline and external abort preempt a stalled in-process active broker service read", async () => {
    registerActiveScoutBrokerService({
      baseUrl: "http://stalled-inproc.test",
      readNode: () => new Promise(() => {
        // Never resolves — simulates a stalled in-process broker read.
      }),
    } as never);
    try {
      const t0 = performance.now();
      await expect(
        readBrokerJson("http://stalled-inproc.test", "/v1/node", AbortSignal.timeout(40)),
      ).rejects.toThrow();
      expect(performance.now() - t0).toBeLessThan(200);

      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("stalled_inproc_aborted")), 25);
      const t1 = performance.now();
      await expect(
        readBrokerJson("http://stalled-inproc.test", "/v1/node", ac.signal),
      ).rejects.toThrow("stalled_inproc_aborted");
      expect(performance.now() - t1).toBeLessThan(200);
    } finally {
      registerActiveScoutBrokerService(null);
    }
  });

  test("returnOnWaiting wakes immediately on SSE flight.updated waiting state", async () => {
    const waitingOn = {
      kind: "permission" as const,
      summary: "Approve command: gh repo view example/repo",
      requestRef: "permission-9",
      since: 12345,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path === "/v1/invocations/inv-wait-1/stream") {
        return sseResponse([
          {
            text: `event: snapshot\ndata: ${JSON.stringify({
              invocationId: "inv-wait-1",
              invocation: { id: "inv-wait-1" },
              flight: {
                id: "flt-wait-1",
                invocationId: "inv-wait-1",
                requesterId: "operator",
                targetAgentId: "worker",
                state: "running",
              },
            })}\n\n`,
          },
          {
            delayMs: 10,
            text: `event: event\ndata: ${JSON.stringify({
              kind: "flight.updated",
              payload: {
                flight: {
                  id: "flt-wait-1",
                  invocationId: "inv-wait-1",
                  requesterId: "operator",
                  targetAgentId: "worker",
                  state: "waiting",
                  summary: waitingOn.summary,
                  waitingOn,
                  metadata: { waitingOn },
                },
              },
            })}\n\n`,
          },
        ], true);
      }
      throw new Error(`unexpected path: ${path}`);
    }) as typeof fetch;

    const started = performance.now();
    const flight = await waitForBrokerFlight("https://broker.test", "flt-wait-1", {
      invocationId: "inv-wait-1",
      timeoutSeconds: 10,
      returnOnWaiting: true,
    });
    expect(performance.now() - started).toBeLessThan(500);
    expect(flight.state).toBe("waiting");
    expect(flight.metadata?.waitingOn).toEqual(waitingOn);
  });
});
