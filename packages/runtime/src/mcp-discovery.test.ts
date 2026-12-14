import { describe, expect, test } from "bun:test";

import {
  createStdioMcpDiscoveryTransport,
  discoverConfiguredMcpServers,
  McpDiscoveryRpcError,
  type DiscoverMcpServersOptions,
  type McpDiscoveryJsonRpcTransport,
  type RuntimeMcpServerConfig,
} from "./mcp-discovery.js";
import {
  buildRuntimeCapabilityMatrixSnapshot,
  listVerifiedMcpEventDescriptors,
  selectVerifiedMcpEventDescriptor,
} from "./capability-matrix.js";

class FakeMcpTransport implements McpDiscoveryJsonRpcTransport {
  readonly requests: Array<{ method: string; params?: unknown }> = [];
  readonly notifications: Array<{ method: string; params?: unknown }> = [];
  closed = false;

  constructor(
    private readonly handler: (method: string, params?: unknown) => unknown | Promise<unknown>,
  ) {}

  async request<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
    this.requests.push({ method, params });
    return await this.handler(method, params) as TResult;
  }

  async notify(method: string, params?: unknown): Promise<void> {
    this.notifications.push({ method, params });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

const events = { extensions: { "io.modelcontextprotocol/events": {} } };
const modern = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": events,
};

async function probe(
  handler: ConstructorParameters<typeof FakeMcpTransport>[0],
  options: Partial<DiscoverMcpServersOptions> = {},
) {
  const transport = new FakeMcpTransport(handler);
  const result = await discoverConfiguredMcpServers({
    servers: [{ id: "example", command: "ignored" }],
    createTransport: () => transport,
    ...options,
  });
  expect(transport.closed).toBe(true);
  const snapshot = buildRuntimeCapabilityMatrixSnapshot(result);
  return { transport, snapshot, input: result.inputs[0], methods: transport.requests.map(r => r.method) };
}

describe("MCP discovery", () => {
  test("preserves pinned legacy tools, metadata, scope and readiness without invocation", async () => {
    const { transport, methods, input, snapshot } = await probe(method => {
      if (method === "initialize") return {
        protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "filesystem-server" },
      };
      if (method === "tools/list") return { tools: [{
        name: "read_file", description: "Read a file.", annotations: { readOnlyHint: true }, _meta: { label: "read" },
      }] };
      throw new Error(`unexpected method ${method}`);
    }, {
      now: () => 1710000001000,
      scope: { projectRoot: "/repo" },
      requestedProtocolVersion: "2025-11-25",
      servers: [{ id: "filesystem", name: "Filesystem", command: "ignored" }],
    });

    expect(snapshot.warnings).toEqual([]);
    expect(input).toMatchObject({
      kind: "mcp_server", serverId: "filesystem", serverName: "Filesystem",
      protocolVersion: "2025-11-25", capturedAt: 1710000001000, scope: { projectRoot: "/repo" },
      enabled: true, changeNotifications: { toolsListChanged: true },
    });
    expect(methods).toEqual(["initialize", "tools/list"]);
    expect(transport.notifications.map(n => n.method)).toEqual(["notifications/initialized"]);
    expect(snapshot.capabilities).toMatchObject([{
      id: "cap:mcp:filesystem:tool:read_file", methods: [{ effects: ["read"] }],
      metadata: { mcpTool: { meta: { label: "read" } } },
      readiness: { state: "ready", detail: "MCP server responded to initialize and tools/list.", checkedAt: 1710000001000 },
    }]);
    expect(snapshot.capabilities[0].readiness.evidence).toContainEqual(
      expect.objectContaining({ kind: "runtime_probe", ref: "mcp:filesystem:initialize+tools/list", trust: "observed" }),
    );
  });

  test("follows legacy tools/list cursors after an unrecognized modern method", async () => {
    const { transport, input } = await probe((method, params) => {
      if (method === "initialize") return { protocolVersion: "2025-11-25", capabilities: { tools: {} } };
      if (method === "tools/list") return params
        ? { tools: [{ name: "second" }] }
        : { tools: [{ name: "first" }], nextCursor: "page-2" };
      throw new Error(`unexpected method ${method}`);
    });
    expect(transport.requests).toMatchObject([
      { method: "server/discover" },
      { method: "initialize" },
      { method: "tools/list", params: undefined },
      { method: "tools/list", params: { cursor: "page-2" } },
    ]);
    expect(input).toMatchObject({
      kind: "mcp_server", tools: { tools: [{ name: "first" }, { name: "second" }] },
    });
  });

  test("inventories independent servers, keeping successful lists when a sibling method fails", async () => {
    const transports = {
      docs: new FakeMcpTransport(method => {
        if (method === "server/discover") throw new McpDiscoveryRpcError(-32601, "not implemented");
        if (method === "initialize") return {
          capabilities: { resources: { subscribe: true, listChanged: true } },
          serverInfo: { name: "archive" },
        };
        if (method === "resources/list") return { resources: [{ uri: "docs://a/b", mimeType: "text/plain" }] };
        throw new Error(method);
      }),
      feed: new FakeMcpTransport(method => {
        if (method === "server/discover") return {
          supportedVersions: ["2026-07-28"], capabilities: events,
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "Feed" } },
        };
        if (method === "events/list") return {
          events: [{ name: "ci.check.failed", delivery: ["poll"], payloadSchema: { type: "object" } }],
        };
        throw new Error(method);
      }),
      mixed: new FakeMcpTransport(method => {
        if (method === "server/discover") return { capabilities: { tools: true, resources: {}, prompts: {} } };
        if (method === "tools/list") return { tools: [{ name: "search" }] };
        if (method === "resources/list") throw new Error("catalog unavailable");
        if (method === "prompts/list") return { prompts: [{ name: "summary", arguments: [{ name: "file", required: true }] }] };
        throw new Error(method);
      }),
    };
    const result = await discoverConfiguredMcpServers({
      servers: ["docs", "feed", "mixed", "off"].map(id => ({ id, command: "ignored", disabled: id === "off" })),
      createTransport: server => transports[server.id as keyof typeof transports],
      scope: { machineId: "test" }, now: () => 1234,
    });
    const snapshot = buildRuntimeCapabilityMatrixSnapshot(result);
    expect(snapshot.warnings).toEqual(["MCP server mixed resources/list failed: catalog unavailable"]);
    expect(transports.docs.requests).toMatchObject([
      { method: "server/discover", params: { _meta: modern } },
      { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: events } },
      { method: "resources/list", params: undefined },
    ]);
    expect(transports.docs.notifications).toEqual([{ method: "notifications/initialized", params: undefined }]);
    expect(transports.feed.requests).toEqual([
      { method: "server/discover", params: { _meta: modern } },
      { method: "events/list", params: { _meta: modern } },
    ]);
    expect(transports.mixed.requests.map(r => r.method)).toEqual(["server/discover", "tools/list", "resources/list", "prompts/list"]);
    expect([...transports.feed.notifications, ...transports.mixed.notifications]).toEqual([]);
    expect(Object.values(transports).every(t => t.closed)).toBe(true);
    expect(snapshot.sources).toMatchObject([
      { kind: "mcp_server", name: "archive", metadata: {
        supportedMethods: ["resources/list", "resources/read", "resources/subscribe", "resources/unsubscribe"],
        changeNotifications: { resourcesListChanged: true, resourcesSubscribe: true, toolsListChanged: false },
        reconnect: { transportMode: "ephemeral_stdio_probe", handshakeMethod: "initialize", resumableSession: false },
      } },
      { kind: "mcp_server", name: "Feed", metadata: { supportedMethods: ["events/list", "events/poll"] } },
      { kind: "mcp_server", metadata: {
        supportedMethods: ["tools/list", "tools/call", "resources/list", "resources/read", "prompts/list", "prompts/get"],
        readiness: { state: "degraded" },
        methodOutcomes: { "resources/list": { status: "failed", error: "catalog unavailable", complete: false } },
      } },
      { kind: "runtime_probe", raw: { state: "disabled" } },
    ]);
    expect(snapshot.capabilities).toMatchObject([
      { id: "cap:mcp:docs:resource:docs%3A%2F%2Fa%2Fb", methods: [{ name: "read", effects: ["read"], metadata: { mimeType: "text/plain" } }] },
      { id: "cap:mcp:feed:event:ci.check.failed", methods: [{ name: "poll", idempotent: true }] },
      { id: "cap:mcp:mixed:tool:search", readiness: { state: "ready" } },
      { id: "cap:mcp:mixed:prompt:summary", readiness: { state: "ready" },
        methods: [{ name: "get", metadata: { arguments: [{ name: "file", required: true }] } }] },
    ]);
    const saved = JSON.parse(JSON.stringify(snapshot));
    const event = selectVerifiedMcpEventDescriptor(saved, { serverId: "feed", requiredDelivery: "poll" });
    expect(event).toMatchObject({
      eventName: "ci.check.failed", serverId: "feed", serverName: "Feed", delivery: ["poll"],
      handshakeMethod: "server/discover", protocolVersion: "2026-07-28",
      scope: { machineId: "test" }, observedAt: 1234, untrustedExternalContent: true,
    });
    event!.payloadSchema!.type = "mutated";
    expect(listVerifiedMcpEventDescriptors(saved)[0].payloadSchema).toEqual({ type: "object" });
    expect(selectVerifiedMcpEventDescriptor(saved, { serverId: "off" })).toBeNull();
    expect(selectVerifiedMcpEventDescriptor(saved, { serverId: "feed", requiredDelivery: "stream" })).toBeNull();
    const disabled = buildRuntimeCapabilityMatrixSnapshot({
      inputs: [...result.inputs, { kind: "runtime_probe", id: "mcp:feed", raw: { target: "mcp_server", state: "disabled" } }],
    });
    expect(listVerifiedMcpEventDescriptors(disabled)).toEqual([]);
    saved.capabilities[1].enabled = false;
    expect(listVerifiedMcpEventDescriptors(saved)).toEqual([]);
  });

  test("records unsupported advertisements without probing them or guessing tools", async () => {
    const { methods, input, snapshot } = await probe(() => ({
      capabilities: {
        tools: false, resources: [], prompts: null, events: {}, tasks: {}, completions: {}, logging: true,
        extensions: { custom: {}, "io.modelcontextprotocol/events": false },
      },
    }));
    expect(methods).toEqual(["server/discover"]);
    expect(input).toMatchObject({
      supportedMethods: [], methodOutcomes: {},
      unsupportedCapabilities: ["completions", "events", "extensions.custom", "logging", "tasks"],
    });
    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.capabilities).toEqual([]);
    const many = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`extra-${index}`, {}]));
    const capped = await probe(() => ({ capabilities: many }));
    expect(capped.snapshot.sources[0].metadata?.unsupportedCapabilities).toHaveLength(32);
    expect(capped.methods).toEqual(["server/discover"]);
  });

  test("an empty prompt list is a successful discovery", async () => {
    const { methods, input, snapshot } = await probe(method => method === "server/discover"
      ? { capabilities: { prompts: { listChanged: true } } }
      : { prompts: [] });
    expect(methods).toEqual(["server/discover", "prompts/list"]);
    expect(input).toMatchObject({
      changeNotifications: { promptsListChanged: true },
      methodOutcomes: { "prompts/list": { complete: true, status: "ok", pages: 1, returned: 0, retained: 0 } },
    });
    expect(snapshot.warnings).toEqual([]);
  });

  test("prefers modern discovery for dual-era servers and selects only unambiguous event descriptors", async () => {
    const { methods, snapshot, input } = await probe(method => {
      if (method === "initialize") return { capabilities: { tools: {} } };
      if (method === "server/discover") return { capabilities: { tools: {}, resources: {}, ...events } };
      if (method === "tools/list") return { tools: [{ name: "run" }] };
      if (method === "resources/list") return { resources: [] };
      if (method === "events/list") return { events: [
        { name: "build", delivery: ["poll", "webhook", "unknown", "poll"] },
        { name: "merge", delivery: ["stream"] },
      ] };
      throw new Error(method);
    });
    expect(methods).toEqual(["server/discover", "tools/list", "resources/list", "events/list"]);
    expect(input).toMatchObject({ supportedMethods: [
      "tools/list", "tools/call", "resources/list", "resources/read",
      "events/list", "events/poll", "events/subscribe", "events/unsubscribe", "events/stream",
    ] });
    expect(selectVerifiedMcpEventDescriptor(snapshot, { serverId: "example" })).toBeNull();
    expect(selectVerifiedMcpEventDescriptor(snapshot, { serverId: "example", eventName: "build" })?.delivery)
      .toEqual(["poll", "webhook"]);
    expect(snapshot.capabilities[1].methods).toMatchObject([
      { name: "poll", effects: ["read"] }, { name: "subscribe", effects: ["notify", "network"], requiresApproval: true },
    ]);
    expect(snapshot.capabilities[2].methods).toMatchObject([{ name: "stream", effects: ["read"] }]);
    snapshot.sources[0].metadata!.enabled = false;
    expect(listVerifiedMcpEventDescriptors(snapshot)).toEqual([]);
  });

  test("keeps handshake evidence even if every advertised list fails", async () => {
    const { input, snapshot } = await probe(method => {
      if (method === "server/discover") return { capabilities: { resources: {}, prompts: {} }, serverInfo: { name: "docs" } };
      if (method === "resources/list") return { resources: null };
      throw new Error("not available");
    });
    expect(input).toMatchObject({
      kind: "mcp_server", serverInfo: { name: "docs" }, readiness: { state: "degraded" },
      methodOutcomes: { "resources/list": { status: "failed" }, "prompts/list": { status: "failed" } },
    });
    expect(snapshot.capabilities).toEqual([]);
    expect(snapshot.warnings).toHaveLength(2);
  });

  test("fresh pagination per method; failure on page two preserves only that method's degraded prefix", async () => {
    const { transport, input, snapshot } = await probe((method, params) => {
      if (method === "server/discover") return { capabilities: { resources: {}, prompts: {} } };
      const second = (params as { cursor?: string }).cursor === "next";
      if (method === "resources/list") {
        if (second) throw new McpDiscoveryRpcError(-32603, "unavailable");
        return { resources: [{ uri: "test://1" }], nextCursor: "next" };
      }
      if (method === "prompts/list") return second
        ? { prompts: [{ name: "prompt" }] } : { prompts: [], nextCursor: "next" };
      throw new Error(method);
    });
    expect(transport.requests[2]).toEqual({ method: "resources/list", params: { cursor: "next", _meta: modern } });
    expect(input).toMatchObject({ methodOutcomes: {
      "resources/list": { status: "failed", complete: false, pages: 1, returned: 1, retained: 1 },
      "prompts/list": { status: "ok", complete: true, pages: 2, returned: 1, retained: 1 },
    } });
    expect(snapshot.capabilities.map(c => c.readiness.state)).toEqual(["degraded", "ready"]);
    expect(snapshot.warnings).toHaveLength(1);
  });

  test("stops on a repeated cursor and forbids implicit selection from incomplete events", async () => {
    let page = 0;
    const { methods, snapshot, input } = await probe(method => {
      if (method === "server/discover") return { capabilities: events };
      return { events: page++ === 0 ? [{ name: "build", delivery: ["poll"] }] : [], nextCursor: "c1" };
    });
    expect(methods).toEqual(["server/discover", "events/list", "events/list"]);
    expect(input).toMatchObject({ methodOutcomes: {
      "events/list": { status: "truncated", complete: false, pages: 2, retained: 1 },
    } });
    expect(snapshot.warnings).toEqual([expect.stringContaining("repeated cursor")]);
    expect(selectVerifiedMcpEventDescriptor(snapshot, { serverId: "example" })).toBeNull();
    expect(selectVerifiedMcpEventDescriptor(snapshot, { serverId: "example", eventName: "build" })?.delivery).toEqual(["poll"]);
  });

  test("rejects non-string, empty and oversized cursors without another request", async () => {
    for (const nextCursor of [null, 42, "  ", "x".repeat(1025)]) {
      const { methods, snapshot } = await probe(method => method === "server/discover"
        ? { capabilities: { tools: true } } : { tools: [], nextCursor });
      expect(methods).toEqual(["server/discover", "tools/list"]);
      expect(snapshot.warnings).toEqual([expect.stringContaining("cursor")]);
    }
  });

  test("bounds pages and retained entries per method and across the whole server", async () => {
    let page = 0;
    const { methods, input, snapshot } = await probe(method => {
      if (method === "server/discover") return { capabilities: { tools: {}, prompts: {}, resources: {}, ...events } };
      if (method === "tools/list") return { tools: [], nextCursor: String(++page) };
      if (method === "resources/list") return { resources: [{ uri: "one" }], nextCursor: "more" };
      if (method === "prompts/list") return { prompts: [{ name: "a" }, { name: "b" }, { name: "c" }] };
      throw new Error(method);
    }, { maxPagesPerMethod: 1, maxToolListPages: 2, maxItemsPerMethod: 2, maxItemsPerServer: 3 });
    expect(methods).toEqual(["server/discover", "tools/list", "tools/list", "resources/list", "prompts/list"]);
    expect(input).toMatchObject({ methodOutcomes: {
      "tools/list": { status: "truncated", pages: 2 },
      "resources/list": { status: "truncated", pages: 1, retained: 1 },
      "prompts/list": { status: "truncated", returned: 3, retained: 2 },
      "events/list": { status: "truncated", pages: 0 },
    } });
    expect(snapshot.warnings).toHaveLength(4);
    expect(snapshot.capabilities).toHaveLength(3);
    expect(snapshot.capabilities.every(c => c.readiness.state === "degraded")).toBe(true);
  });

  test("bounds retained metadata, drops bad schemas and rejects unsafe or ambiguous event descriptors", async () => {
    const oversized = { title: "🟡".repeat(4100) };
    const { input, snapshot } = await probe(method => {
      if (method === "server/discover") return { capabilities: { tools: {}, prompts: {}, resources: {}, ...events } };
      if (method === "tools/list") return { tools: [
        { name: "x".repeat(201) }, { name: " tool ", inputSchema: oversized, outputSchema: {}, unknown: oversized },
      ] };
      if (method === "resources/list") return { resources: [
        { uri: "" }, { uri: "x".repeat(513) }, { uri: "r", title: "t".repeat(257), mimeType: "m".repeat(257) },
      ] };
      if (method === "prompts/list") return { prompts: [{ name: "p", description: "d".repeat(2049), outputSchema: [] }] };
      return { events: [
        { name: "oversize", delivery: ["poll"], payloadSchema: oversized },
        { name: "bad", delivery: ["poll"], inputSchema: null },
        { name: "deep", delivery: ["poll"], inputSchema: { value: JSON.parse("[".repeat(100) + "]".repeat(100)) } },
        { name: "not valid", delivery: ["poll"] }, { name: "unknown", delivery: ["post"] },
        { name: "dup", delivery: ["poll"] }, { name: "dup", delivery: ["webhook"] },
      ] };
    });
    expect(snapshot.warnings).toHaveLength(4);
    expect(snapshot.capabilities).toHaveLength(3);
    const [tool, resource, prompt] = snapshot.capabilities;
    expect(tool.methods[0]).toMatchObject({ outputSchema: {}, metadata: { mcpToolName: "tool", schemaTruncated: true } });
    expect(tool.methods[0].inputSchema).toBeUndefined();
    expect(resource.displayName.length).toBe(256);
    expect(resource.methods[0].metadata!.mimeType).toHaveLength(256);
    expect(prompt.description).toHaveLength(2048);
    expect(prompt.methods[0].metadata?.schemaTruncated).toBe(true);
    expect(prompt.methods[0].outputSchema).toBeUndefined();
    expect(JSON.stringify([input, snapshot])).not.toContain("🟡");
    expect(listVerifiedMcpEventDescriptors(snapshot)).toEqual([]);
  });

  test("falls back only on negotiation errors and never retries a pinned version or a dead transport", async () => {
    for (const code of [-32600, -32022]) {
      const { methods } = await probe(method => {
        if (method === "server/discover") throw new McpDiscoveryRpcError(code, "legacy");
        return { capabilities: {} };
      });
      expect(methods).toEqual(["server/discover", "initialize"]);
    }
    for (const [error, requestedProtocolVersion] of [
      [new McpDiscoveryRpcError(-32601, "unsupported protocol"), "2026-07-28"],
      [new McpDiscoveryRpcError(-32603, "method not found")],
      [new Error("MCP transport closed.")],
      [new Error("MCP request timed out. stderr: unknown method")],
    ] as const) {
      const { methods, input } = await probe(() => { throw error; }, { requestedProtocolVersion });
      expect(methods).toEqual(["server/discover"]);
      expect(input.kind).toBe("runtime_probe");
    }
  });

  test("aborting an inventory closes its transport and stops the catalog walk", async () => {
    const transport = new FakeMcpTransport(method => {
      if (method === "server/discover") return { capabilities: { tools: true, prompts: true } };
      throw new DOMException("aborted", "AbortError");
    });
    const opened: string[] = [];
    await expect(discoverConfiguredMcpServers({
      servers: ["a", "b"].map(id => ({ id, command: "ignored" })),
      createTransport(server) { opened.push(server.id); return transport; },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(opened).toEqual(["a"]);
    expect(transport.requests.map(r => r.method)).toEqual(["server/discover", "tools/list"]);
    expect(transport.closed).toBe(true);
  });

  test("stdio keeps RPC codes and data, and limits individual frames in UTF-8 bytes even without a newline", async () => {
    const script = `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { method, id } = JSON.parse(line);
        if (method === "server/discover") {
          const error = { code: -32601, message: "legacy", data: { legacy: true } };
          const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" });
          console.log(notification + "\\n" + JSON.stringify({ jsonrpc: "2.0", id, error }));
        } else {
          process.stdout.write("🌲".repeat(33));
        }
      }
    `;
    const transport = createStdioMcpDiscoveryTransport(
      { id: "test", command: process.execPath, args: ["-e", script] },
      { maxMessageBytes: 128, requestTimeoutMs: 2000, env: {} },
    );
    try {
      await expect(transport.request("server/discover")).rejects.toMatchObject({
        name: "McpDiscoveryRpcError", code: -32601, message: "legacy", data: { legacy: true },
      });
      await expect(transport.request("initialize")).rejects.toThrow("exceeds 128 bytes");
      await expect(transport.request("initialize")).rejects.toThrow("closed");
    } finally {
      await transport.close();
    }
  });

  test("records disabled servers as probe inputs without creating a transport", async () => {
    let created = false;
    const result = await discoverConfiguredMcpServers({
      now: () => 1710000001002,
      servers: [{
        id: "disabled",
        command: "ignored",
        disabled: true,
      }],
      createTransport: () => {
        created = true;
        throw new Error("should not be called");
      },
    });

    expect(created).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.inputs).toEqual([{
      kind: "runtime_probe",
      id: "mcp:disabled",
      name: undefined,
      capturedAt: 1710000001002,
      raw: {
        target: "mcp_server",
        serverId: "disabled",
        state: "disabled",
        reason: "MCP server is disabled.",
      },
    }]);
  });

  test("records failed servers as warnings and probe inputs", async () => {
    const result = await discoverConfiguredMcpServers({
      now: () => 1710000001003,
      servers: [{
        id: "broken",
        name: "Broken",
        command: "ignored",
      }],
      createTransport: () => new FakeMcpTransport((method) => {
        if (method === "initialize") {
          throw new Error("connection refused");
        }
        throw new Error(`unexpected method ${method}`);
      }),
    });

    expect(result.warnings).toEqual([
      "MCP server broken discovery failed: connection refused",
    ]);
    expect(result.inputs).toEqual([{
      kind: "runtime_probe",
      id: "mcp:broken",
      name: "Broken",
      capturedAt: 1710000001003,
      raw: {
        target: "mcp_server",
        serverId: "broken",
        state: "failed",
        reason: "connection refused",
      },
    }]);
  });

  test("records transport creation failures per server and continues", async () => {
    const servers: RuntimeMcpServerConfig[] = [
      { id: "throws", command: "ignored" },
      { id: "works", command: "ignored" },
    ];

    const result = await discoverConfiguredMcpServers({
      now: () => 1710000001004,
      servers,
      createTransport: (server) => {
        if (server.id === "throws") {
          throw new Error("missing binary");
        }
        return new FakeMcpTransport((method) => {
          if (method === "initialize") {
            return { protocolVersion: "2025-11-25", capabilities: { tools: {} } };
          }
          if (method === "tools/list") {
            return { tools: [{ name: "ok" }] };
          }
          throw new Error(`unexpected method ${method}`);
        });
      },
    });

    expect(result.warnings).toEqual([
      "MCP server throws discovery failed: missing binary",
    ]);
    expect(result.inputs.map((input) => input.kind)).toEqual([
      "runtime_probe",
      "mcp_server",
    ]);
  });
});
