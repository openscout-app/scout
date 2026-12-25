import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const lines: Array<{ category: string; data: any }> = [];
mock.module("./log.ts", () => ({
  log: {
    debug() {},
    warn() {},
    error() {},
    info: (category: string, _msg: string, data?: unknown) => lines.push({ category, data }),
  },
}));

const mobileService = await import("../../../mobile/service.ts");
mock.module("../../../mobile/service.ts", () => ({
  ...mobileService,
  getScoutMobileAgents: async () => {
    await new Promise((r) => setTimeout(r, 15));
    return { agents: [{ id: "secret-agent-id" }] };
  },
  getScoutMobileConversations: async () => {
    throw new Error("boom with secret detail");
  },
}));

const { dispatchRPC } = await import("./server.ts");
const { markRpcIngress, RPC_TRACE_ENV } = await import("./rpc-trace.ts");

const bridge = {} as never;
const traces = () => lines.filter((l) => l.category === "rpc:trace").map((l) => l.data);

beforeEach(() => {
  lines.length = 0;
  process.env[RPC_TRACE_ENV] = "1";
});
afterEach(() => {
  delete process.env[RPC_TRACE_ENV];
});

describe("paired read trace", () => {
  test("times each phase of a traced read without leaking payload", async () => {
    const sent: string[] = [];
    const ingress = markRpcIngress("frame-bytes", "relay");
    await dispatchRPC(
      bridge,
      { id: "req-1", method: "mobile/agents", params: { query: "private-query" } },
      { deviceId: "device-secret" },
      (json) => sent.push(json),
      ingress,
    );
    expect(sent).toHaveLength(1);
    const [event] = traces();
    expect(event).toMatchObject({
      method: "mobile/agents", rpcId: "req-1", transport: "relay", ok: true, requestBytes: 11,
      responseBytes: Buffer.byteLength(sent[0]!),
    });
    expect(event.handlerMs).toBeGreaterThanOrEqual(10);
    expect(event.totalMs).toBeGreaterThanOrEqual(event.handlerMs);
    for (const key of ["ingressMs", "loopWaitMs", "encodeMs", "sendMs", "sentAtMs"]) {
      expect(typeof event[key]).toBe("number");
    }
    const serialized = JSON.stringify(lines);
    for (const secret of ["private-query", "device-secret", "secret-agent-id"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  test("records failures by code only", async () => {
    await dispatchRPC(
      bridge,
      { id: 7, method: "mobile/comms/conversations" },
      undefined,
      () => {},
      markRpcIngress("x", "direct"),
    );
    const [event] = traces();
    expect(event).toMatchObject({ method: "mobile/comms/conversations", rpcId: 7, ok: false });
    expect(typeof event.errorCode).toBe("number");
    expect(JSON.stringify(lines)).not.toContain("secret detail");
  });

  test("drops request ids that are not short tokens", async () => {
    await dispatchRPC(
      bridge,
      { id: "user@example.com/with space", method: "mobile/agents" },
      undefined,
      () => {},
      markRpcIngress("x", "direct"),
    );
    expect("rpcId" in traces()[0]).toBe(false);
  });

  test("is silent when the env flag is off, for other methods, or without ingress", async () => {
    const send = () => {};
    delete process.env[RPC_TRACE_ENV];
    expect(markRpcIngress("x", "direct")).toBeUndefined();
    await dispatchRPC(bridge, { id: "1", method: "mobile/agents" }, undefined, send, undefined);
    process.env[RPC_TRACE_ENV] = "1";
    await dispatchRPC(bridge, { id: "2", method: "mobile/agents" }, undefined, send, undefined);
    await dispatchRPC(bridge, { id: "3", method: "nope/unknown" }, undefined, send, markRpcIngress("x", "direct"));
    expect(traces()).toHaveLength(0);
  });
});
