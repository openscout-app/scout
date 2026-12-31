import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BrokerMcpEvents, createLoopbackAuthority, eventsKeyFile, LOOPBACK_PROOF_HEADER, publishLoopbackKey } from "@openscout/runtime/client";
import { handleBrokerMcpEvents } from "../../../../runtime/src/broker-mcp-event-routes.ts";
import { startSharedScoutMcpServer } from "./shared-http.ts";

const version = "2026-07-28";
const extension = "io.modelcontextprotocol/events";
const agentId = "agent:tester";
const _meta = {
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.348" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
};

function eventBroker(directory: string) {
  const db = new Database(":memory:");
  const flight = { id: "f", requesterId: agentId, targetAgentId: "b", invocationId: "i", state: "completed" as const };
  const events = new BrokerMcpEvents(db, { flight: () => flight, work: () => undefined, channel: () => undefined });
  const authority = createLoopbackAuthority("mcp-events");
  publishLoopbackKey(eventsKeyFile(directory), authority.key);
  const listener = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.text();
      if (new URL(req.url).pathname === "/v1/skills/run") {
        return Response.json({ receipt: { invocationId: "i", flightId: "f", workId: "w" }, followUrl: "http://runtime.test/work/w" });
      }
      const path = "/v1/mcp-events";
      if (new URL(req.url).pathname !== path || !authority.verify(req.headers.get(LOOPBACK_PROOF_HEADER), { method: req.method, path, body })) {
        return new Response(null, { status: 403 });
      }
      const request = Object.assign(new PassThrough(), { headers: {}, transportContext: { transport: "loopback", mcpEventsProof: true } });
      let status = 0, payload = "";
      const response = { writeHead(code: number) { status = code; }, end(data: string) { payload = data; } };
      request.end(body);
      await handleBrokerMcpEvents(request as never, response as never, events);
      return new Response(payload, { status });
    },
  });
  return {
    url: listener.url.origin,
    complete: () => events.capture([{ kind: "flight.record", flight }]),
    close: () => { listener.stop(true); db.close(); },
  };
}

for (const mode of ["stdio", "shared"]) test(`Claude Code event negotiation reaches the signed local broker over ${mode}`, async () => {
  const directory = mkdtempSync(join(tmpdir(), "scout-local-events-"));
  const broker = eventBroker(directory);
  const env = { HOME: directory, OPENSCOUT_STATE_DIR: directory, OPENSCOUT_BROKER_URL: broker.url,
    OPENSCOUT_AGENT: agentId, CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS: "1", CLAUDE_CODE_SESSION_ID: "session-a" };
  const stdio = new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "../../main.ts"), "mcp"], env });
  const shared = mode === "shared" ? await startSharedScoutMcpServer({ env,
    resolveIdentity: async pid => ({ pid, harnessPid: pid, harness: "claude", processName: "claude", sessionId: "session-a", cwd: directory, env }),
  }) : null;
  let id = 0;
  async function rpc(method: string, params: Record<string, unknown> = {}) {
    const request = { jsonrpc: "2.0" as const, id: ++id, method, params: { ...params, _meta } };
    if (shared) {
      const response = await fetch(shared.url, { method: "POST", headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json",
        "mcp-protocol-version": version, "mcp-method": method, ...(params.name ? { "mcp-name": String(params.name) } : {}),
      }, body: JSON.stringify(request) });
      return response.json() as Promise<{ result: { tools: unknown[]; events: unknown[]; cursor: string; id: string } }>;
    }
    const result = new Promise<{ result: { tools: unknown[]; events: unknown[]; cursor: string; id: string } }>((resolve, reject) => {
      stdio.onmessage = message => resolve(message as unknown as Parameters<typeof resolve>[0]);
      stdio.onerror = reject;
      stdio.onclose = () => reject(new Error("stdio closed before response"));
    });
    await stdio.send(request);
    return result;
  }
  try {
    if (!shared) await stdio.start();
    expect(await rpc("server/discover")).toMatchObject({ result: { supportedVersions: [version], capabilities: { extensions: { [extension]: {} } } } });
    expect((await rpc("tools/list")).result.tools.length).toBeGreaterThan(0);
    expect(await rpc("tools/call", { name: "whoami", arguments: {} })).toMatchObject({
      result: { structuredContent: { defaultSenderId: agentId } },
    });
    expect((await rpc("events/list")).result.events).toContainEqual(expect.objectContaining({ name: "flight.completed", delivery: ["poll"] }));
    const filter = { name: "flight.completed", arguments: {}, cursor: null };
    // Claude starts by polling. Explicit Scout subscriptions use the same queue.
    const first = await rpc("events/poll", { ...filter, maxEvents: 100 });
    expect(first.result.cursor).toBeString();
    const explicit = shared ? await rpc("events/subscribe", { ...filter, delivery: { mode: "poll" } }) : null;
    broker.complete();
    const next = await rpc("events/poll", { ...filter, cursor: first.result.cursor, maxEvents: 100 });
    expect(next).toMatchObject({ result: { truncated: false, hasMore: false, nextPollMs: expect.any(Number),
      events: [{ name: filter.name, eventId: expect.any(String), data: { flight_id: "f" } }] } });
    if (explicit) {
      expect(explicit.result.cursor).not.toBe(first.result.cursor);
      const page = await rpc("events/poll", { ...filter, cursor: explicit.result.cursor, maxEvents: 100 });
      expect(page.result.events).toEqual(next.result.events);
      expect(await rpc("events/unsubscribe", { subscriptionId: explicit.result.id })).toMatchObject({ result: { resultType: "complete" } });
    }
  } finally {
    if (shared) await shared.stop();
    else await stdio.close();
    broker.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test("an opted-in stdio launch still serves initialize-only clients without advertising events", async () => {
  const directory = mkdtempSync(join(tmpdir(), "scout-legacy-"));
  const broker = eventBroker(directory);
  const client = new Client({ name: "legacy", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(import.meta.dir, "../../main.ts"), "mcp"],
      env: { HOME: directory, OPENSCOUT_STATE_DIR: directory, OPENSCOUT_BROKER_URL: broker.url,
        OPENSCOUT_AGENT: agentId, CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS: "1",
        OPENSCOUT_MCP_PROFILE: "work", OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1" },
    }));
    expect(client.getServerCapabilities()).not.toHaveProperty("extensions");
    await client.listTools();
    const receipt = await client.callTool({ name: "skill_run", arguments: { name: "review", brief: "Review" } });
    expect(receipt.structuredContent).toMatchObject({
      ok: true, ids: { flightId: "f" }, delivery: "none", notification: { status: "not_scheduled" },
    });
  } finally {
    await client.close();
    broker.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);
