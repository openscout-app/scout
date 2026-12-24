import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { LOCAL_MCP_TOOL_GROUPS } from "../local-tool-profile.ts";
import { registerMemoryTools, SCOUT_MEMORY_TOOLS } from "./memory-tools.ts";

let dir: string;
let client: Client;
let server: McpServer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "scout-memory-mcp-"));
  server = new McpServer({ name: "memory-test", version: "1" });
  registerMemoryTools(server, { env: { OPENSCOUT_HOME: dir } });
  client = new Client({ name: "memory-test-client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
});

afterEach(async () => {
  await client.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
  const text = response.content[0]!.text;
  return { isError: response.isError === true, text, value: response.isError ? undefined : JSON.parse(text) };
}

describe("memory MCP tools", () => {
  test("registers the tools with honest annotations, all in the memory profile group", async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect([...byName.keys()].sort()).toEqual([...SCOUT_MEMORY_TOOLS].sort());
    expect([...LOCAL_MCP_TOOL_GROUPS.memory].sort()).toEqual([...SCOUT_MEMORY_TOOLS].sort());
    expect(byName.get("memory_radar")!.annotations).toMatchObject({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true,
    });
    expect(byName.get("memory_search")!.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("memory_get")!.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("memory_put")!.inputSchema.properties?.scope).toMatchObject({
      description: expect.stringContaining("repo:<owner>/<name>"),
    });
    expect(byName.get("memory_put")!.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("memory_forget")!.annotations?.destructiveHint).toBe(true);
  });

  test("put, search, get, supersede, forget", async () => {
    const put = await call("memory_put", {
      scope: "role:scoutbot", title: "Reply style", body: "Short bullets, outcome first.",
      tags: ["style"], pinned: true, trust: "explicit", sourceRef: "operator", ttlHours: 1,
    });
    expect(put.isError).toBe(false);
    expect(put.value).toMatchObject({ scope: "role:scoutbot", pinned: true, sourceRef: "operator" });
    expect(put.value.ttlAt).toBeGreaterThan(Date.now() + 3_500_000);
    const id = put.value.id as string;
    expect((await call("memory_get", { id })).value.id).toBe(id);

    const next = await call("memory_supersede", { id, title: "Reply style", body: "Bullets; detail on request." });
    expect(next.value.superseded.supersededBy).toBe(next.value.entry.id);
    expect(next.value.entry.pinned).toBe(true);

    const forgotten = await call("memory_forget", { id: next.value.entry.id });
    expect(forgotten.value.forgottenAt).toEqual(expect.any(Number));
  });

  test("search finds active entries and honours scopes", async () => {
    const a = (await call("memory_put", { scope: "project:scout", title: "Dev ports", body: "Runtime 24400" })).value;
    await call("memory_put", { scope: "operator", title: "Ports", body: "Prefers high ports" });
    const hits = await call("memory_search", { query: "ports", scopes: ["project:scout"] });
    expect(hits.value.hits.map((hit: { id: string }) => hit.id)).toEqual([a.id]);
    expect((await call("memory_search", { query: "ports" })).value.hits.length).toBe(2);
  });

  test("radar returns only active scoped headers and provenance, bounded by count and UTF-8 bytes", async () => {
    const repo = "repo:" + "a".repeat(100) + "/" + "b".repeat(100);
    const scopes = [repo, "room:demo"];
    const body = "Private body · π";
    const pinned = (await call("memory_put", {
      scope: repo, title: 'Résultat "✓"', body, pinned: true, trust: "receipt", sourceRef: "commit abc",
    })).value;
    const room = (await call("memory_put", { scope: "room:demo", title: "Room", body })).value;
    await call("memory_put", { scope: "workspace:demo", title: "Other scope", body });
    const old = (await call("memory_put", { scope: "room:demo", title: "Old", body })).value;
    await call("memory_forget", { id: old.id });

    const pack = await call("memory_radar", { scopes });
    expect(pack.text).not.toContain(body);
    expect(pack.value).toMatchObject({
      maxBytes: 4096, truncated: false,
      headers: [
        { id: pinned.id, scope: pinned.scope, trust: "receipt", sourceRef: "commit abc", verifiedAt: pinned.verifiedAt,
          title: pinned.title, bodyBytes: Buffer.byteLength(body) },
        { id: room.id, scope: room.scope },
      ],
    });
    expect(pack.value.bytes).toBe(Buffer.byteLength(JSON.stringify(pack.value.headers)));
    const limited = (await call("memory_radar", { scopes, limit: 1 })).value;
    expect(limited).toMatchObject({ truncated: true, headers: [{ id: pinned.id }] });
    const exact = (await call("memory_radar", { scopes, maxBytes: limited.bytes })).value;
    expect(exact.headers).toEqual(limited.headers);
    const small = await call("memory_radar", { scopes: [repo], maxBytes: limited.bytes - 1 });
    expect(small.value).toMatchObject({ headers: [], bytes: 0, truncated: true });
    // Strict prefix monotonicity: never skip an oversized pinned entry to pack a smaller unpinned one behind it.
    const prefixCheck = await call("memory_radar", { scopes, maxBytes: limited.bytes - 1 });
    expect(prefixCheck.value).toMatchObject({ headers: [], bytes: 0, truncated: true });
  });

  test("radar rejects empty or invalid scopes and excessive budgets", async () => {
    for (const args of [{}, { scopes: [] }, { scopes: ["wrong"] }, { scopes: ["operator"], maxBytes: 16_385 }]) {
      expect((await call("memory_radar", args)).isError).toBe(true);
    }
  });

  test("validation failures come back as tool errors with a code", async () => {
    const badScope = await call("memory_put", { scope: "everyone", title: "t", body: "b" });
    expect(badScope.isError).toBe(true);
    expect(badScope.text).toContain("(invalid_scope)");

    const missing = await call("memory_get", { id: "mem_missing" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("(not_found)");

    const unknownKey = await client.callTool({ name: "memory_get", arguments: { id: "x", extra: 1 } }) as { isError?: boolean };
    expect(unknownKey.isError).toBe(true);
  });
});
