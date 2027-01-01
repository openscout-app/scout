import { required } from "../../lib/shared/errors.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { type MemoryRadarQuery, type MemoryRadarHostReport } from "@openscout/protocol";
import { MemoryStore } from "@openscout/runtime/memory";
import { LOCAL_MCP_TOOL_GROUPS } from "../local-tool-profile.ts";
import { registerMemoryTools, SCOUT_MEMORY_TOOLS, type MemoryToolDependencies } from "./memory-tools.ts";

let dir: string;
let client: Client;
let server: McpServer;
let deps: MemoryToolDependencies;
const queries: MemoryRadarQuery[] = [];
const hosts: MemoryRadarHostReport[] = [
  { hostId: "one", status: "live", digestCount: 1 },
  { hostId: "two", status: "cloud_fallback", ageMs: 3500, digestCount: 0 },
  { hostId: "three", status: "unreachable", digestCount: 0 },
];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "scout-memory-mcp-"));
  server = new McpServer({ name: "memory-test", version: "1" });
  queries.length = 0;
  deps = {
    env: { OPENSCOUT_HOME: dir },
    fetchFleetRadar: async query => {
      queries.push(query);
      if (query.scope === "room:offline") throw new Error("private transport detail");
      return {
        scope: query.scope, hosts, bytes: 300, maxBytes: required(query.maxBytes, "query"), nextCursor: "123", truncated: false,
        headers: [{ scope: query.scope, hostId: "one", id: "note", pointer: "note", title: "Note", trust: "receipt",
          kind: "concept", summary: "", bytes: 9, writtenAt: 123, contentSha256: "a".repeat(64) }],
      };
    },
  };
  registerMemoryTools(server, deps);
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
  const text = response.content[0].text;
  return { isError: response.isError === true, text, value: response.isError ? undefined : JSON.parse(text) };
}

describe("memory MCP tools", () => {
  test("registers the tools with honest annotations, all in the memory profile group", async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect([...byName.keys()].sort()).toEqual([...SCOUT_MEMORY_TOOLS].sort());
    expect([...LOCAL_MCP_TOOL_GROUPS.memory].sort()).toEqual([...SCOUT_MEMORY_TOOLS].sort());
    expect(required(byName.get("memory_radar"), "byName").annotations).toMatchObject({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true,
    });
    expect(required(byName.get("memory_search"), "byName").annotations?.readOnlyHint).toBe(true);
    expect(required(byName.get("memory_history"), "byName").annotations?.readOnlyHint).toBe(true);
    expect(byName.has("memory_undo")).toBe(false);
    expect(byName.has("memory_redact")).toBe(false);
    expect(required(byName.get("memory_get"), "byName").annotations?.readOnlyHint).toBe(true);
    expect(required(byName.get("memory_put"), "byName").inputSchema.properties?.scope).toMatchObject({
      description: expect.stringContaining("repo:<owner>/<name>"),
    });
    expect(required(byName.get("memory_put"), "byName").annotations?.readOnlyHint).toBe(false);
    expect(required(byName.get("memory_forget"), "byName").annotations?.destructiveHint).toBe(true);
  });

  test("MCP cannot claim an operator or change policy, even without a harness", async () => {
    const scope = "operator";
    const input = { scope, title: "Note", body: "text", sourceRef: "operator" };
    expect((await call("memory_put", { ...input, writer: { kind: "operator" } })).isError).toBe(true);
    const { id, writers } = (await call("memory_put", input)).value;
    expect(writers.created).toEqual({ kind: "agent" });
    const operator = new MemoryStore({ env: deps.env, writer: { kind: "operator" } });
    try { operator.setAgentWrites(scope, false); } finally { operator.close(); }
    expect((await call("memory_policy", { scope, agentWrites: true })).isError).toBe(true);
    expect((await call("memory_policy", { scope })).value).toEqual({ scope, agentWrites: false });
    expect((await call("memory_put", input)).text).toContain("agent_writes_frozen");
    expect((await call("memory_supersede", { id, title: "edit", body: "text" })).text).toContain("agent_writes_frozen");
    expect((await call("memory_forget", { id })).text).toContain("agent_writes_frozen");
    expect((await call("memory_get", { id })).value.writers).toEqual(writers);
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
    const { revision } = (await call("memory_get", { id })).value;
    expect(revision).toMatch(/^[a-f0-9]{64}$/);

    const next = await call("memory_supersede", { id, ifRevision: revision, title: "Reply style", body: "Bullets; detail on request." });
    expect(next.value.superseded.supersededBy).toBe(next.value.entry.id);
    expect(next.value.entry.pinned).toBe(true);

    expect((await call("memory_forget", { id, ifRevision: revision })).text).toContain("revision_conflict");
    const forgotten = await call("memory_forget", { id: next.value.entry.id });
    const history = await call("memory_history", { entryId: id, scope: put.value.scope, limit: 1 });
    expect(history.value.mutations).toMatchObject([{ action: "supersede", entryId: id, writer: { kind: "agent" } }]);
    expect(history.text).not.toContain("Bullets");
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
    expect((await call("memory_radar", { scopes, fleet: false })).text).toBe(pack.text);
    expect(queries).toEqual([]);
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

  test("fleet radar deduplicates scopes, keeps budgets per scope and preserves host freshness", async () => {
    const scopes = ["repo:org/demo", "room:demo"];
    const options = { fleet: true, limit: 3, maxBytes: 800, fanoutTimeoutMs: 250 };
    const pack = await call("memory_radar", { ...options, scopes: [...scopes, scopes[0]] });
    expect(pack.isError).toBe(false);
    expect(pack.text).not.toContain("\n");
    expect(pack.value).toMatchObject({ mode: "fleet", scopes, results: scopes.map(scope => ({
      scope, hosts, bytes: 300, truncated: false, nextCursor: "123", headers: [{ scope, pointer: "note", hostId: "one" }],
    })) });
    expect(queries).toMatchObject(scopes.map(scope => ({ scope, maxHeaders: 3, maxBytes: 800, fanoutTimeoutMs: 250 })));
    const resumed = await call("memory_radar", { ...options, scopes: [scopes[0], scopes[0]], sinceCursor: "123" });
    expect(resumed.isError).toBe(false);
    expect(queries).toHaveLength(3);
    expect(queries[2]).toMatchObject({ scope: scopes[0], sinceCursor: "123" });
  });

  test("a remote principal cannot trigger fleet fan-out even with the tool registered", async () => {
    deps.remotePrincipal = true;
    const response = await call("memory_radar", { fleet: true, scopes: ["repo:demo"] });
    expect(response.isError).toBe(true);
    expect(response.text).toContain("(local_only)");
    expect(queries).toEqual([]);
  });

  test("fleet radar validates every scope and rejects shared cursors before making any request", async () => {
    for (const scope of ["operator", "project:demo", "room:../other"]) {
      const response = await call("memory_radar", { fleet: true, scopes: ["repo:demo", scope] });
      expect(response.isError).toBe(true);
      expect(response.text).toContain("(invalid_scope)");
    }
    const response = await call("memory_radar", { fleet: true, scopes: ["room:a", "room:b"], sinceCursor: "1" });
    expect(response.isError).toBe(true);
    expect(response.text).toContain("exactly one");
    for (const options of [{ scopes: Array(17).fill("role:a") }, { fanoutTimeoutMs: 49 }, { fanoutTimeoutMs: 5001 },
      { sinceCursor: "" }, { sinceCursor: "abc" }, { sinceCursor: "1".repeat(65) }, { fleet: false, sinceCursor: "0" },
      { fleet: false, fanoutTimeoutMs: 200 }]) {
      expect((await call("memory_radar", { fleet: true, scopes: ["room:a"], ...options })).isError).toBe(true);
    }
    expect(queries).toEqual([]);
  });

  test("a failed fleet scope fails the call rather than serving partial or local results", async () => {
    await call("memory_put", { scope: "room:offline", title: "Local note", body: "private" });
    const response = await call("memory_radar", { fleet: true, scopes: ["room:demo", "room:offline"] });
    expect(response.isError).toBe(true);
    expect(response.text).toContain("Local runtime unavailable");
    expect(response.text).toContain("without fleet=true");
    expect(response.text).not.toMatch(/private|Local note|"mode"/);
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
