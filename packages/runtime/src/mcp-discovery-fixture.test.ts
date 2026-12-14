import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { evaluateScoutCapabilityAvailability } from "@openscout/protocol";

import {
  buildRuntimeCapabilityMatrixSnapshot,
  listVerifiedMcpEventDescriptors,
  selectVerifiedMcpEventDescriptor,
  type RuntimeMcpServerDiscoveryInput,
} from "./capability-matrix.js";
import {
  createStdioMcpDiscoveryTransport,
  discoverConfiguredMcpServers,
} from "./mcp-discovery.js";
import { loadRuntimeMcpServerCatalog } from "./mcp-server-catalog.js";

const FIXTURE_SERVER_SOURCE = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const FORBIDDEN = new Set([
  "tools/call",
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe",
  "resources/templates/list",
  "prompts/get",
  "events/poll",
  "events/subscribe",
  "events/unsubscribe",
  "events/stream",
]);

writeFileSync(config.startedFile, "started\\n", "utf8");

function reply(id, payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\\n");
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  appendFileSync(
    config.logFile,
    JSON.stringify({
      method: message.method,
      hasId: "id" in message,
      params: message.params,
    }) + "\\n",
    "utf8",
  );

  if (!("id" in message)) continue;
  const { id, method, params } = message;

  if (FORBIDDEN.has(method)) {
    appendFileSync(config.sideEffectsFile, JSON.stringify({ method, params }) + "\\n", "utf8");
    reply(id, { error: { code: -32601, message: "Forbidden side-effect method: " + method } });
    continue;
  }

  if (config.profile === "resource-only-2025") {
    if (method === "server/discover") {
      reply(id, { error: { code: -32601, message: "Method not found" } });
    } else if (method === "initialize") {
      reply(id, {
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { resources: { listChanged: true, subscribe: true } },
          serverInfo: { name: "docs-2025", title: "Docs 2025", version: "1.0.0" },
        },
      });
    } else if (method === "resources/list") {
      if (params?.cursor === "r-page-2") {
        reply(id, { result: { resources: [{ uri: "docs://guide/b", name: "guide-b", mimeType: "text/markdown" }] } });
      } else {
        reply(id, {
          result: {
            resources: [{ uri: "docs://guide/a", title: "Guide A", mimeType: "text/plain" }],
            nextCursor: "r-page-2",
          },
        });
      }
    } else {
      reply(id, { error: { code: -32601, message: "Unexpected method: " + method } });
    }
    continue;
  }

  if (config.profile === "event-only-2026") {
    if (method === "server/discover") {
      reply(id, {
        result: {
          supportedVersions: ["2026-07-28"],
          capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
          serverInfo: "",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "ci-events", title: "CI Events", version: "2.0.0" } },
        },
      });
    } else if (method === "events/list") {
      reply(id, {
        result: {
          events: [{
            name: "ci.check.failed",
            description: "CI check failed on a branch.",
            delivery: ["poll"],
            inputSchema: { type: "object", properties: { repo: { type: "string" } } },
            payloadSchema: { type: "object", properties: { runId: { type: "string" } } },
          }],
        },
      });
    } else {
      reply(id, { error: { code: -32601, message: "Unexpected method: " + method } });
    }
    continue;
  }

  if (config.profile === "mixed-partial-and-cursor") {
    if (method === "server/discover") {
      reply(id, {
        result: {
          supportedVersions: ["2026-07-28"],
          capabilities: {
            tools: { listChanged: true },
            resources: { listChanged: false, subscribe: false },
            prompts: { listChanged: true },
            logging: {},
            extensions: {
              "io.modelcontextprotocol/events": {},
              "example.com/custom": {},
            },
          },
          serverInfo: { name: "mixed-srv", version: "3.1.0" },
        },
      });
    } else if (method === "tools/list") {
      reply(id, {
        result: {
          tools: [{
            name: "status_check",
            description: "Check service status.",
            annotations: { readOnlyHint: true, idempotentHint: true },
          }],
        },
      });
    } else if (method === "resources/list") {
      if (params?.cursor === "res-2") {
        reply(id, { error: { code: -32603, message: "storage offline" } });
      } else {
        reply(id, {
          result: {
            resources: [{ uri: "doc://intro", name: "intro", mimeType: "text/plain" }],
            nextCursor: "res-2",
          },
        });
      }
    } else if (method === "prompts/list") {
      reply(id, { result: { prompts: [] } });
    } else if (method === "events/list") {
      if (params?.cursor === "loop-1") {
        reply(id, { result: { events: [], nextCursor: "loop-1" } });
      } else {
        reply(id, {
          result: {
            events: [{ name: "deploy.started", delivery: ["poll", "webhook"] }],
            nextCursor: "loop-1",
          },
        });
      }
    } else {
      reply(id, { error: { code: -32601, message: "Unexpected method: " + method } });
    }
    continue;
  }

  if (config.profile === "events-page2-fail") {
    if (method === "server/discover") {
      reply(id, {
        result: {
          supportedVersions: ["2026-07-28"],
          capabilities: {
            tools: {},
            extensions: { "io.modelcontextprotocol/events": {} },
          },
          serverInfo: { name: "partial-events" },
        },
      });
    } else if (method === "tools/list") {
      reply(id, { result: { tools: [{ name: "ping", annotations: { readOnlyHint: true } }] } });
    } else if (method === "events/list") {
      if (params?.cursor === "ev-2") {
        reply(id, { error: { code: -32603, message: "event page two unavailable" } });
      } else {
        reply(id, {
          result: {
            events: [{ name: "build.done", delivery: ["poll"] }],
            nextCursor: "ev-2",
          },
        });
      }
    } else {
      reply(id, { error: { code: -32601, message: "Unexpected method: " + method } });
    }
    continue;
  }

  reply(id, { error: { code: -32601, message: "Unknown profile" } });
}
`;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixtureHarness() {
  const dir = mkdtempSync(join(tmpdir(), "openscout-mcp-fixture-"));
  tempDirs.push(dir);
  const serverScript = join(dir, "fixture-server.mjs");
  writeFileSync(serverScript, FIXTURE_SERVER_SOURCE, "utf8");

  function defineServer(id: string, profile: string) {
    const configPath = join(dir, `${id}.config.json`);
    const startedFile = join(dir, `${id}.started`);
    const logFile = join(dir, `${id}.wire.jsonl`);
    const sideEffectsFile = join(dir, `${id}.side-effects.jsonl`);
    writeFileSync(
      configPath,
      JSON.stringify({ profile, startedFile, logFile, sideEffectsFile }),
      "utf8",
    );
    return {
      id,
      configPath,
      startedFile,
      logFile,
      sideEffectsFile,
      entry: { id, command: process.execPath, args: [serverScript, configPath] },
      readWireLog: (): Array<{ method: string; hasId: boolean; params?: unknown }> =>
        existsSync(logFile)
          ? readFileSync(logFile, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line))
          : [],
    };
  }

  return { dir, defineServer };
}

describe("independent stdio MCP discovery fixture", () => {
  test("exercises zero-tools, mixed, empty-list, method-failure, repeated-cursor, disabled, and legacy tools-only paths without side effects", async () => {
    const harness = makeFixtureHarness();
    const docs = harness.defineServer("resource-only-2025", "resource-only-2025");
    const events = harness.defineServer("event-only-2026", "event-only-2026");
    const mixed = harness.defineServer("mixed-partial-and-cursor", "mixed-partial-and-cursor");
    const disabled = harness.defineServer("disabled-server", "event-only-2026");

    const catalogPath = join(harness.dir, "mcp-servers.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({
        version: 1,
        servers: [
          docs.entry,
          events.entry,
          mixed.entry,
          { ...disabled.entry, disabled: false },
          { ...disabled.entry, id: " disabled-server ", disabled: true },
        ],
      }),
      "utf8",
    );

    const catalog = await loadRuntimeMcpServerCatalog({ path: catalogPath });
    expect(catalog.servers.map((server) => [server.id, server.disabled])).toEqual([
      ["resource-only-2025", false],
      ["event-only-2026", false],
      ["mixed-partial-and-cursor", false],
      ["disabled-server", true],
    ]);
    expect(catalog.warnings).toEqual([
      expect.stringContaining('Duplicate MCP server id "disabled-server" at entry 4'),
    ]);

    const discovery = await discoverConfiguredMcpServers({
      servers: catalog.servers,
      scope: { machineId: "fixture-node" },
      now: () => 1710000100000,
    });

    // Combine new mcp_server discovery results with the backward-compatible legacy mcp_tools path.
    const snapshot = buildRuntimeCapabilityMatrixSnapshot({
      generatedAt: 1710000100000,
      scope: { machineId: "fixture-node" },
      inputs: [
        ...discovery.inputs,
        {
          kind: "mcp_tools",
          serverId: "legacy-tools",
          serverName: "Legacy Tools",
          protocolVersion: "2025-11-25",
          tools: [{ name: "legacy_echo", annotations: { readOnlyHint: true } }],
        },
      ],
      warnings: [...catalog.warnings, ...discovery.warnings],
    });

    // 1. Disabled server was never spawned; enabled servers were spawned and had zero side effects.
    expect(existsSync(disabled.startedFile)).toBe(false);
    expect(existsSync(docs.startedFile)).toBe(true);
    expect(existsSync(events.startedFile)).toBe(true);
    expect(existsSync(mixed.startedFile)).toBe(true);
    for (const fixture of [docs, events, mixed, disabled]) {
      expect(existsSync(fixture.sideEffectsFile)).toBe(false);
    }

    // 2. Inspect exact wire JSON-RPC calls on each spawned server.
    const docsWire = docs.readWireLog();
    expect(docsWire.map((entry) => entry.method)).toEqual([
      "server/discover",
      "initialize",
      "notifications/initialized",
      "resources/list",
      "resources/list",
    ]);
    expect(docsWire[2]?.hasId).toBe(false);
    expect(docsWire[3]?.params).toBeUndefined();
    expect(docsWire[4]?.params).toEqual({ cursor: "r-page-2" });
    expect(docsWire.some((entry) => entry.method === "tools/list")).toBe(false);

    const eventsWire = events.readWireLog();
    expect(eventsWire.map((entry) => entry.method)).toEqual([
      "server/discover",
      "events/list",
    ]);
    expect(eventsWire[1]?.params).toMatchObject({
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { "io.modelcontextprotocol/events": {} },
        },
      },
    });
    expect(eventsWire.some((entry) => entry.method === "tools/list")).toBe(false);

    const mixedWire = mixed.readWireLog();
    expect(mixedWire.map((entry) => entry.method)).toEqual([
      "server/discover",
      "tools/list",
      "resources/list",
      "resources/list",
      "prompts/list",
      "events/list",
      "events/list",
    ]);
    expect(mixedWire[3]?.params).toMatchObject({ cursor: "res-2" });
    expect(mixedWire[6]?.params).toMatchObject({ cursor: "loop-1" });

    // 3. Verify separate changeNotifications and reconnect metadata on sources.
    const docsSource = snapshot.sources.find((s) => s.kind === "mcp_server" && s.id === "resource-only-2025");
    const eventsSource = snapshot.sources.find((s) => s.kind === "mcp_server" && s.id === "event-only-2026");
    const mixedSource = snapshot.sources.find((s) => s.kind === "mcp_server" && s.id === "mixed-partial-and-cursor");
    const disabledSource = snapshot.sources.find((s) => s.kind === "runtime_probe" && s.id === "mcp:disabled-server");

    expect(docsSource?.metadata).toMatchObject({
      supportedMethods: ["resources/list", "resources/read", "resources/subscribe", "resources/unsubscribe"],
      changeNotifications: {
        toolsListChanged: false,
        resourcesListChanged: true,
        resourcesSubscribe: true,
        promptsListChanged: false,
      },
      reconnect: {
        transportMode: "ephemeral_stdio_probe",
        handshakeMethod: "initialize",
        resumableSession: false,
        catalogRefreshStrategy: "explicit_rediscovery",
      },
    });
    expect(eventsSource?.name).toBe("CI Events");
    expect(eventsSource?.metadata).toMatchObject({
      supportedMethods: ["events/list", "events/poll"],
      changeNotifications: {
        toolsListChanged: false,
        resourcesListChanged: false,
        resourcesSubscribe: false,
        promptsListChanged: false,
      },
      reconnect: {
        transportMode: "ephemeral_stdio_probe",
        handshakeMethod: "server/discover",
        resumableSession: false,
        catalogRefreshStrategy: "explicit_rediscovery",
      },
    });
    expect(mixedSource?.metadata).toMatchObject({
      unsupportedCapabilities: ["extensions.example.com/custom", "logging"],
      changeNotifications: {
        toolsListChanged: true,
        resourcesListChanged: false,
        resourcesSubscribe: false,
        promptsListChanged: true,
      },
      reconnect: {
        transportMode: "ephemeral_stdio_probe",
        handshakeMethod: "server/discover",
        resumableSession: false,
        catalogRefreshStrategy: "explicit_rediscovery",
      },
      methodOutcomes: {
        "tools/list": { status: "ok", complete: true, pages: 1, returned: 1, retained: 1 },
        "resources/list": { status: "failed", complete: false, pages: 1, returned: 1, retained: 1, error: "storage offline" },
        "prompts/list": { status: "ok", complete: true, pages: 1, returned: 0, retained: 0 },
        "events/list": { status: "truncated", complete: false, pages: 2, returned: 1, retained: 1 },
      },
    });
    expect(disabledSource?.raw).toMatchObject({
      target: "mcp_server",
      serverId: "disabled-server",
      state: "disabled",
    });

    // 4. Verify warnings: catalog duplicate + mixed resources failure + mixed repeated cursor (zero warnings for empty prompts or unsupported capabilities).
    expect(snapshot.warnings).toEqual([
      expect.stringContaining('Duplicate MCP server id "disabled-server"'),
      "MCP server mixed-partial-and-cursor resources/list failed: storage offline",
      "MCP server mixed-partial-and-cursor events/list truncated: invalid or repeated cursor",
    ]);

    // 5. Verify Hub intake verified event descriptor selection and isolation.
    const persistedSnapshot = JSON.parse(JSON.stringify(snapshot));
    const hubEvent = selectVerifiedMcpEventDescriptor(persistedSnapshot, {
      serverId: "event-only-2026",
      requiredDelivery: "poll",
    });
    expect(hubEvent).toEqual({
      capabilityId: "cap:mcp:event-only-2026:event:ci.check.failed",
      serverId: "event-only-2026",
      serverName: "CI Events",
      protocolVersion: "2026-07-28",
      handshakeMethod: "server/discover",
      eventName: "ci.check.failed",
      description: "CI check failed on a branch.",
      delivery: ["poll"],
      inputSchema: { type: "object", properties: { repo: { type: "string" } } },
      payloadSchema: { type: "object", properties: { runId: { type: "string" } } },
      observedAt: 1710000100000,
      scope: { machineId: "fixture-node" },
      untrustedExternalContent: true,
    });

    // Mutating the returned descriptor must not affect the snapshot.
    hubEvent!.delivery.push("webhook");
    expect(
      selectVerifiedMcpEventDescriptor(persistedSnapshot, {
        serverId: "event-only-2026",
        requiredDelivery: "poll",
      })?.delivery,
    ).toEqual(["poll"]);

    // Repeated-cursor incomplete events forbid implicit selection without eventName, allow explicit name.
    expect(
      selectVerifiedMcpEventDescriptor(persistedSnapshot, {
        serverId: "mixed-partial-and-cursor",
        requiredDelivery: "poll",
      }),
    ).toBeNull();
    expect(
      selectVerifiedMcpEventDescriptor(persistedSnapshot, {
        serverId: "mixed-partial-and-cursor",
        eventName: "deploy.started",
        requiredDelivery: "poll",
      })?.delivery,
    ).toEqual(["poll", "webhook"]);
    expect(selectVerifiedMcpEventDescriptor(persistedSnapshot, { serverId: "disabled-server" })).toBeNull();
    expect(selectVerifiedMcpEventDescriptor(persistedSnapshot, { serverId: "legacy-tools" })).toBeNull();

    // 6. Verify old tools-only path & protocol availability evaluation across all capability types.
    expect(snapshot.capabilities.map((c) => c.id)).toEqual([
      "cap:mcp:resource-only-2025:resource:docs%3A%2F%2Fguide%2Fa",
      "cap:mcp:resource-only-2025:resource:docs%3A%2F%2Fguide%2Fb",
      "cap:mcp:event-only-2026:event:ci.check.failed",
      "cap:mcp:mixed-partial-and-cursor:tool:status_check",
      "cap:mcp:mixed-partial-and-cursor:resource:doc%3A%2F%2Fintro",
      "cap:mcp:mixed-partial-and-cursor:event:deploy.started",
      "cap:mcp:legacy-tools:tool:legacy_echo",
    ]);
    expect(
      evaluateScoutCapabilityAvailability(snapshot, {
        capabilityId: "cap:mcp:resource-only-2025:resource:docs%3A%2F%2Fguide%2Fa",
      }),
    ).toMatchObject({ decision: "allow", methodName: "read" });
    expect(
      evaluateScoutCapabilityAvailability(snapshot, {
        capabilityId: "cap:mcp:event-only-2026:event:ci.check.failed",
        methodName: "poll",
      }),
    ).toMatchObject({ decision: "allow", methodName: "poll" });
    expect(
      evaluateScoutCapabilityAvailability(snapshot, {
        capabilityId: "cap:mcp:mixed-partial-and-cursor:resource:doc%3A%2F%2Fintro",
      }),
    ).toMatchObject({ decision: "downgrade", reason: "readiness_degraded" });
    expect(
      evaluateScoutCapabilityAvailability(snapshot, {
        capabilityId: "cap:mcp:mixed-partial-and-cursor:event:deploy.started",
        methodName: "subscribe",
      }),
    ).toMatchObject({ decision: "require_approval", reason: "method_requires_approval" });
  });

  test("handles partial pagination failure on events/list over real stdio while keeping sibling tools ready", async () => {
    const harness = makeFixtureHarness();
    const partial = harness.defineServer("partial-events", "events-page2-fail");

    const discovery = await discoverConfiguredMcpServers({
      servers: [partial.entry],
      now: () => 1710000200000,
    });
    const snapshot = buildRuntimeCapabilityMatrixSnapshot(discovery);

    expect(existsSync(partial.sideEffectsFile)).toBe(false);
    expect(partial.readWireLog().map((entry) => entry.method)).toEqual([
      "server/discover",
      "tools/list",
      "events/list",
      "events/list",
    ]);
    expect(snapshot.warnings).toEqual([
      "MCP server partial-events events/list failed: event page two unavailable",
    ]);
    expect(snapshot.sources[0]?.metadata).toMatchObject({
      readiness: { state: "degraded" },
      methodOutcomes: {
        "tools/list": { status: "ok", complete: true, pages: 1, returned: 1, retained: 1 },
        "events/list": {
          status: "failed",
          complete: false,
          pages: 1,
          returned: 1,
          retained: 1,
          error: "event page two unavailable",
        },
      },
    });
    expect(snapshot.capabilities.map((c) => [c.id, c.readiness.state])).toEqual([
      ["cap:mcp:partial-events:tool:ping", "ready"],
      ["cap:mcp:partial-events:event:build.done", "degraded"],
    ]);
    expect(
      selectVerifiedMcpEventDescriptor(snapshot, {
        serverId: "partial-events",
        requiredDelivery: "poll",
      }),
    ).toBeNull();
    expect(
      selectVerifiedMcpEventDescriptor(snapshot, {
        serverId: "partial-events",
        eventName: "build.done",
        requiredDelivery: "poll",
      }),
    ).toMatchObject({
      eventName: "build.done",
      delivery: ["poll"],
      untrustedExternalContent: true,
    });
  });

  test("fails fast on real stdio spawn ENOENT without hanging and continues to healthy servers", async () => {
    const harness = makeFixtureHarness();
    const healthy = harness.defineServer("healthy-events", "event-only-2026");

    const missingCommand = join(harness.dir, "does-not-exist-mcp-binary");
    const discovery = await discoverConfiguredMcpServers({
      servers: [
        { id: "missing-bin", command: missingCommand },
        healthy.entry,
      ],
      now: () => 1710000300000,
    });

    expect(discovery.inputs.map((input) => input.kind)).toEqual(["runtime_probe", "mcp_server"]);
    expect(discovery.inputs[0]).toMatchObject({
      kind: "runtime_probe",
      id: "mcp:missing-bin",
      raw: { target: "mcp_server", serverId: "missing-bin", state: "failed" },
    });
    expect(discovery.warnings).toHaveLength(1);
    expect(discovery.warnings[0]).toContain("MCP server missing-bin discovery failed:");

    // Direct stdio transport also fails fast after spawn error instead of waiting for requestTimeoutMs.
    const transport = createStdioMcpDiscoveryTransport(
      { id: "missing-direct", command: missingCommand },
      { requestTimeoutMs: 5_000 },
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await expect(transport.request("server/discover")).rejects.toThrow();
    } finally {
      await transport.close();
    }
  });

  test("rejects tampered persisted event descriptors with unknown delivery modes or invalid fields", () => {
    const baseInput: RuntimeMcpServerDiscoveryInput = {
      kind: "mcp_server",
      serverId: "feed",
      serverName: "Feed",
      protocolVersion: "2026-07-28",
      capturedAt: 1710000400000,
      enabled: true,
      readiness: { state: "ready", checkedAt: 1710000400000 },
      serverCapabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
      supportedMethods: ["events/list", "events/poll"],
      unsupportedCapabilities: [],
      methodOutcomes: {
        "events/list": { status: "ok", pages: 1, returned: 1, retained: 1, complete: true },
      },
      changeNotifications: {
        toolsListChanged: false,
        resourcesListChanged: false,
        resourcesSubscribe: false,
        promptsListChanged: false,
      },
      reconnect: {
        transportMode: "ephemeral_stdio_probe",
        handshakeMethod: "server/discover",
        resumableSession: false,
        catalogRefreshStrategy: "explicit_rediscovery",
      },
      tools: { tools: [{ name: " padded_tool ", schemaTruncated: true }] },
      resources: [],
      prompts: [],
      verifiedEvents: [{
        capabilityId: "cap:mcp:feed:event:ci.failed",
        serverId: "feed",
        serverName: "Feed",
        protocolVersion: "2026-07-28",
        handshakeMethod: "server/discover",
        eventName: "ci.failed",
        delivery: ["poll"],
        observedAt: 1710000400000,
        untrustedExternalContent: true,
      }],
    };

    const snapshot = buildRuntimeCapabilityMatrixSnapshot({
      generatedAt: 1710000400000,
      inputs: [baseInput],
    });

    // Trimmed tool name preserves schemaTruncated metadata even for manual inputs.
    const toolCap = snapshot.capabilities.find((c) => c.id === "cap:mcp:feed:tool:padded_tool");
    expect(toolCap?.methods[0]?.metadata?.schemaTruncated).toBe(true);

    // Valid snapshot selects cleanly.
    expect(selectVerifiedMcpEventDescriptor(snapshot, { serverId: "feed" })?.eventName).toBe("ci.failed");

    // Unknown delivery mode in persisted snapshot must be rejected.
    const withUnknownDelivery = JSON.parse(JSON.stringify(snapshot));
    withUnknownDelivery.sources[0].metadata.verifiedEvents[0].delivery = ["poll", "post"];
    expect(listVerifiedMcpEventDescriptors(withUnknownDelivery)).toEqual([]);
    expect(selectVerifiedMcpEventDescriptor(withUnknownDelivery, { serverId: "feed" })).toBeNull();

    // Unknown requiredDelivery filter must return null.
    expect(
      selectVerifiedMcpEventDescriptor(snapshot, {
        serverId: "feed",
        requiredDelivery: "post" as never,
      }),
    ).toBeNull();

    // Invalid event name in persisted snapshot must be rejected.
    const withBadName = JSON.parse(JSON.stringify(snapshot));
    withBadName.sources[0].metadata.verifiedEvents[0].eventName = "bad name!";
    withBadName.sources[0].metadata.verifiedEvents[0].capabilityId = "cap:mcp:feed:event:bad%20name!";
    expect(listVerifiedMcpEventDescriptors(withBadName)).toEqual([]);
  });
});
