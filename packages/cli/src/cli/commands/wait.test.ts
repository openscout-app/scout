import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { waitForScoutInvocation } from "../../lib/core/broker/flights.ts";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import { createScoutCommandContext } from "../context.ts";
import {
  parseWaitCommandOptions,
  renderWaitCommandHelp,
  renderWaitCommandResult,
  runWaitCommand,
} from "./wait.ts";

describe("renderWaitCommandHelp", () => {
  test("documents generic wait refs", () => {
    const help = renderWaitCommandHelp();

    expect(help).toContain("Usage: scout wait <ref>");
    expect(help).toContain("invocation id, flight id, message id, ref:<short-id>, or the session-… id it was sent to");
  });
});

describe("parseWaitCommandOptions", () => {
  test("parses a ref and timeout", () => {
    expect(parseWaitCommandOptions(["ref:abc123", "--timeout", "120"])).toEqual({
      command: "wait",
      ref: "ref:abc123",
      timeoutSeconds: 120,
    });
  });

  test("rejects extra positional args", () => {
    expect(() => parseWaitCommandOptions(["inv-1", "inv-2"])).toThrow("unexpected extra argument");
  });
});

describe("renderWaitCommandResult", () => {
  test("renders completed invocation output", () => {
    const completed: Parameters<typeof renderWaitCommandResult>[0] = {
      input: "ref:abc123",
      found: true,
      timedOut: false,
      resolution: {
        found: true,
        input: "ref:abc123",
        kind: "ref",
        invocationId: "inv-1",
        flightId: "flt-1",
        messageId: "msg-1",
        bindingRef: "abc123",
      },
      invocationId: "inv-1",
      flight: {
        id: "flt-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "codex",
        state: "completed",
        summary: "Review complete.",
        output: "Looks good.",
      },
      output: "Looks good.",
      summary: "Review complete.",
      error: null,
      nextAction: null,
    };

    expect(renderWaitCommandResult(completed)).toBe("Looks good.");
    const refused = { tool: "Write", reason: "Access denied.", refusedBy: "operator", at: 1, count: 1 };
    expect(renderWaitCommandResult({
      ...completed,
      flight: { ...completed.flight!, metadata: { permissionRefusals: [refused] } },
    })).toBe("Looks good.\n\nRefused call: Write. Access denied.");
    for (const patch of [{ timedOut: true }, { error: "no answer" }, { output: "   " }]) {
      expect(renderWaitCommandResult({ ...completed, ...patch })).toContain("Flight: flt-1");
    }
    const failed = renderWaitCommandResult({
      ...completed, flight: { ...completed.flight!, state: "failed" }, error: "worker exited",
    });
    expect(failed).toContain("State: failed");
    expect(failed).toContain("Error: worker exited");
  });
});

describe("an ask that moves to another flight", () => {
  const BROKER = "https://broker.test";
  const saved = {
    fetch: globalThis.fetch,
    url: process.env.OPENSCOUT_BROKER_URL,
    socket: process.env.OPENSCOUT_BROKER_SOCKET_PATH,
  };
  beforeEach(() => {
    process.env.OPENSCOUT_BROKER_URL = BROKER;
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/openscout-wait-test.sock";
  });
  afterEach(() => {
    globalThis.fetch = saved.fetch;
    if (saved.url === undefined) delete process.env.OPENSCOUT_BROKER_URL;
    else process.env.OPENSCOUT_BROKER_URL = saved.url;
    if (saved.socket === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
    else process.env.OPENSCOUT_BROKER_SOCKET_PATH = saved.socket;
  });

  const flight = (id: string, state: string, extra: Partial<ScoutFlightRecord> = {}): ScoutFlightRecord => ({
    id, invocationId: "inv-ask", requesterId: "operator", targetAgentId: "worker", state, ...extra,
  });
  const replacedBy = (id: string, next: string, extra: Record<string, unknown> = {}) =>
    flight(id, "cancelled", { summary: `Superseded by flight ${next}.`, metadata: { supersededByFlightId: next, ...extra } });

  /**
   * A runtime with one ask. Each update is recorded before the stream reports
   * it, as the real runtime does. `current` is the flight the runtime names for
   * the ask, and an update changes it only when it says so.
   */
  function serve(input: {
    records: ScoutFlightRecord[];
    current: string;
    updates?: Array<{ flight: ScoutFlightRecord; current?: true }>;
  }) {
    const records = new Map(input.records.map((record) => [record.id, record]));
    let current = input.current;
    const snapshot = () => ({
      invocationId: "inv-ask", invocation: { id: "inv-ask" }, flight: records.get(current) ?? null, deliveries: [], dispatches: [],
    });
    globalThis.fetch = (async (request: RequestInfo | URL) => {
      const { pathname } = new URL(request instanceof Request ? request.url : String(request));
      const id = decodeURIComponent(pathname.split("/").at(-1) ?? "");
      if (pathname === "/v1/invocations/inv-ask") return Response.json(snapshot());
      if (pathname === "/v1/invocations/inv-ask/stream") {
        const frame = (event: string, data: unknown) => new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(frame("snapshot", snapshot()));
            for (const update of input.updates ?? []) {
              await new Promise((resolve) => setTimeout(resolve, 2));
              records.set(update.flight.id, update.flight);
              if (update.current) current = update.flight.id;
              try {
                controller.enqueue(frame("event", { kind: "flight.updated", payload: { flight: update.flight } }));
              } catch {
                return;
              }
            }
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      if (pathname.startsWith("/v1/flights/")) {
        return records.has(id) ? Response.json({ flight: records.get(id) }) : Response.json({ error: "flight_not_found" }, { status: 404 });
      }
      if (pathname.startsWith("/v1/spine/flight/") && records.has(id)) return Response.json({ record: records.get(id) });
      if (pathname === "/v1/spine/invocation/inv-ask") {
        return Response.json({ record: { id: "inv-ask", requesterId: "operator", targetAgentId: "worker", task: "Review", createdAt: 1 } });
      }
      return Response.json({ items: [], hasMore: false });
    }) as unknown as typeof fetch;
  }

  async function runWait(...args: string[]) {
    const lines: string[] = [];
    await runWaitCommand(createScoutCommandContext({
      cwd: "/tmp", env: {}, outputMode: "json", stdout: (line) => lines.push(line), stderr: () => undefined, isTty: false,
    }), args);
    return JSON.parse(lines.join("\n"));
  }

  test("a wait on the placeholder outlives its cancellation and returns the reply", async () => {
    serve({
      records: [flight("flt-placeholder", "queued"), flight("flt-worker", "running")],
      current: "flt-worker",
      updates: [
        { flight: replacedBy("flt-placeholder", "flt-worker") },
        { flight: flight("flt-worker", "completed", { output: "The reply." }) },
      ],
    });
    expect(await runWait("flt-placeholder", "--timeout", "5")).toMatchObject({
      input: "flt-placeholder", timedOut: false, output: "The reply.", error: null, nextAction: null,
      flight: { id: "flt-worker", state: "completed" },
    });
  });

  test("a wait that starts on the placeholder follows each move", async () => {
    serve({
      records: [flight("flt-a", "queued")],
      current: "flt-a",
      updates: [
        { flight: flight("flt-b", "running"), current: true },
        { flight: replacedBy("flt-a", "flt-b") },
        { flight: flight("flt-c", "running"), current: true },
        { flight: replacedBy("flt-b", "flt-c") },
        { flight: flight("flt-c", "completed", { output: "The reply." }) },
      ],
    });
    const result = await waitForScoutInvocation(BROKER, "inv-ask", { timeoutSeconds: 5 });
    expect(result.flight).toMatchObject({ id: "flt-c", output: "The reply." });
  });

  test("follows recorded replacements when the runtime still names the placeholder", async () => {
    serve({
      records: [replacedBy("flt-a", "flt-b"), replacedBy("flt-b", "flt-c"), flight("flt-c", "completed", { output: "The reply." })],
      current: "flt-a",
    });
    const result = await waitForScoutInvocation(BROKER, "inv-ask", { timeoutSeconds: 5 });
    expect(result.flight).toMatchObject({ id: "flt-c", output: "The reply." });
  });

  test("a real cancellation still ends the wait, before or after a move", async () => {
    const cancelled = { summary: "Cancelled by its asker." };
    serve({ records: [flight("flt-a", "running")], current: "flt-a", updates: [{ flight: flight("flt-a", "cancelled", cancelled) }] });
    expect((await waitForScoutInvocation(BROKER, "inv-ask", { timeoutSeconds: 5 })).flight).toMatchObject({ id: "flt-a", state: "cancelled" });

    serve({
      records: [replacedBy("flt-a", "flt-b"), flight("flt-b", "running")],
      current: "flt-b",
      updates: [{ flight: flight("flt-b", "cancelled", cancelled) }],
    });
    expect(await runWait("flt-a", "--timeout", "5")).toMatchObject({
      flight: { id: "flt-b", state: "cancelled" }, summary: "Cancelled by its asker.", errorOrigin: "target_harness",
    });
  });

  test.each([
    ["missing", []],
    ["circular", [replacedBy("flt-b", "flt-a")]],
    ["another ask's", [{ ...flight("flt-b", "completed", { output: "Someone else's reply." }), invocationId: "inv-other" }]],
  ])("a %s replacement is reported as unknown, never as an outcome", async (_name, others) => {
    serve({ records: [replacedBy("flt-a", "flt-b"), ...others], current: "flt-a" });
    await expect(waitForScoutInvocation(BROKER, "inv-ask", { replacementGraceMs: 5 })).rejects.toThrow(/flt-a was replaced by flt-b.*outcome is unknown/);
    // A wait that ends first says the ask is open, not that it failed.
    const pending = await runWait("flt-a", "--timeout", "0.02");
    expect(pending).toMatchObject({ timedOut: true, output: null, flight: { id: "flt-a", state: "cancelled" } });
    expect(pending.nextAction).toContain("Do not send the ask again");
    expect(pending).not.toHaveProperty("errorOrigin");
  });

  test("a twin copy answers for a twin that is gone", async () => {
    const copy = { ...replacedBy("flt-a", "flt-b", { twinCopy: true }), state: "completed", output: "The reply." };
    serve({ records: [copy], current: "flt-a" });
    const result = await waitForScoutInvocation(BROKER, "inv-ask", { timeoutSeconds: 5 });
    expect(result.flight).toMatchObject({ id: "flt-a", output: "The reply." });
  });

  test("returns when a flight waits, with the request that unblocks it", async () => {
    const authWaitingOn = {
      kind: "auth" as const,
      summary: "Sign-in required: gh auth login",
      requestRef: "permission-auth-1",
      actionUrl: "https://github.com/login/device",
      since: 12345,
    };
    serve({
      records: [flight("flt-auth", "running")],
      current: "flt-auth",
      updates: [{
        flight: flight("flt-auth", "waiting", {
          summary: authWaitingOn.summary,
          waitingOn: authWaitingOn,
          metadata: {
            waitingOn: authWaitingOn, permissionRequestId: "permission-auth-1", permissionVersion: "v-7", permissionSummary: authWaitingOn.summary,
            permissionDecisions: ["once", "deny"], permissionAuth: true, permissionActionUrl: authWaitingOn.actionUrl,
          },
        }),
      }],
    });
    const waitResult = await runWait("flt-auth", "--timeout", "5");
    expect(waitResult).toMatchObject({
      timedOut: false,
      flight: { id: "flt-auth", state: "waiting", waitingOn: authWaitingOn },
      pendingPermission: { requestId: "permission-auth-1", version: "v-7", decisions: ["once", "deny"], auth: true, actionUrl: authWaitingOn.actionUrl },
    });
    expect(waitResult.nextAction).toContain("scout permissions decide permission-auth-1 --version v-7 --decision <once|deny>");
    expect(waitResult.nextAction).toContain("Then run `scout wait inv-ask");
    expect(waitResult.nextAction).toContain("https://github.com/login/device");

    const rendered = renderWaitCommandResult(waitResult);
    expect(rendered).toContain("Waiting on: auth (permission-auth-1) — Sign-in required: gh auth login");
    expect(rendered).toContain("Action URL: https://github.com/login/device");
  });
});
