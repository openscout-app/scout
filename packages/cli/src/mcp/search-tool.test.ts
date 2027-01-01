type SearchPage = Record<string, unknown> & {
  results: (Record<string, unknown> & { projects: string[]; matchedOn: string[]; detail: string })[];
  coverage: { scopes: Record<string, string> }; candidates: { handle: string }[];
};
import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OBSERVED_SESSION_RADAR_SCHEMA } from "@openscout/protocol";
import { createScoutMcpServer } from "./scout-mcp.ts";

describe("unified MCP search tool", () => {
  test("reports incomplete coverage when the only matching agent is beyond the broker page", async () => {
    const agents = Array.from({ length: 51 }, (_, i) => {
      const handle = i === 50 ? "needle" : `worker-${i}`;
      return { agentId: handle, handle, displayName: handle, selector: `@${handle}`, state: "active" };
    });
    const broker = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname !== "/v1/agents/search") return new Response(null, { status: 404 });
        const limit = Math.min(50, Number(url.searchParams.get("limit")));
        return Response.json({ candidates: agents.slice(0, limit), totalMatched: agents.length });
      },
    });
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp",
      dependencies: { resolveBrokerUrl: () => broker.url.origin },
    });
    const client = new Client({ name: "search-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(b), client.connect(a)]);
      const search = () => client.callTool({ name: "search", arguments: { scope: "agents", query: "needle" } });
      expect((await search()).structuredContent).toMatchObject({
        results: [], coverage: { scopes: { agents: "checked" }, truncated: true },
      });
      agents.shift();
      expect((await search()).structuredContent).toMatchObject({
        results: [{ id: "needle" }], coverage: { truncated: false },
      });
    } finally {
      broker.stop(true);
      await client.close();
      await server.close();
    }
  });

  test("searches agents, hosts, and observed sessions with zero-arg, array queries, filters, since, matchedOn, and coverage", async () => {
    const now = Date.now();
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp/repo",
      dependencies: {
        resolveBrokerUrl: () => "http://127.0.0.1:9",
        resolveSenderId: async () => "agent.caller",
        searchAgents: async () => [
          {
            agentId: "talkie.main.build-host",
            label: "@talkie",
            defaultLabel: "@@talkie",
            displayName: "Talkie",
            handle: "talkie",
            selector: "@talkie.main.node:build-host",
            defaultSelector: "@talkie",
            state: "active",
            registrationKind: "broker",
            routable: true,
            harness: "claude",
            model: "claude-opus-4-6",
            workspace: "main",
            node: "build-host",
            projectRoot: "/Users/dev/talkie",
            transport: "claude_sdk",
            sessionId: null,
          },
          {
            agentId: "scout.main.laptop-host",
            label: "@scout-laptop",
            defaultLabel: "@@scout-laptop",
            displayName: "Scout Laptop",
            handle: "scout-laptop",
            selector: "@scout-laptop.main.node:laptop-host",
            defaultSelector: "@scout-laptop",
            state: "idle",
            registrationKind: "broker",
            routable: true,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "main",
            node: "laptop-host",
            projectRoot: "/Users/dev/scout",
            transport: "codex_app_server",
            sessionId: null,
          },
        ],
        loadMeshOverview: async () => ({
          howTo: "Use ask with on and projectPath.",
          machines: [
            {
              host: "laptop-host",
              nodeId: "laptop-host-local-openscout",
              nodeName: "laptop-host.local",
              local: false,
              reach: "answering",
              activity: { agents: 2, working: 1, liveSessions: 1, runningWork: 1 },
              projects: {
                total: 1,
                truncated: false,
                items: [{ name: "scout", root: "/Users/dev/scout", agents: 1, liveSessions: 0 }],
              },
              startWork: "scout ask --on laptop-host --project /Users/dev/scout --harness codex",
            },
          ],
        } as unknown as import("../lib/core/mesh/overview.ts").ScoutMeshOverview),
        readSessionRadar: async () => ({
          schema: OBSERVED_SESSION_RADAR_SCHEMA,
          nodeId: "build-host",
          scannedAt: now,
          availability: "available" as const,
          totalMatched: 2,
          truncated: false,
          sessions: [
            {
              identity: { nodeId: "build-host", harness: "codex", nativeSessionId: "sess-auth-1" },
              links: [{ kind: "agent", id: "reviewer" }],
              title: "OAuth refresh fix",
              cwd: "/Users/dev/scout",
              repoName: "scout",
              branch: "fix/oauth-refresh",
              activity: { state: "working", lastActivityAt: now - 5 * 60_000, ageSeconds: 300, activeTool: null },
              headline: "Fixing OAuth token rotation race",
              changedFileCount: 2,
              hasBlocker: false,
              goal: "Fix OAuth refresh race",
              files: ["src/oauth.ts", "src/oauth.test.ts"],
              model: "gpt-6.3-astra",
            },
            {
              identity: { nodeId: "build-host", harness: "claude", nativeSessionId: "sess-old-2" },
              links: [],
              title: "Old docs cleanup",
              cwd: "/Users/dev/docs",
              repoName: "docs",
              branch: "main",
              activity: { state: "idle", lastActivityAt: now - 6 * 3_600_000, ageSeconds: 21_600, activeTool: null },
              headline: "Docs typo sweep",
              changedFileCount: 0,
              hasBlocker: false,
            },
          ],
        }),
      },
    });

    const client = new Client({ name: "search-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      // Zero-arg search({}) returns default overview across agents + hosts + sessions
      const empty = await client.callTool({ name: "search", arguments: {} });
      expect(empty.isError).toBeFalsy();
      const emptyData = empty.structuredContent as SearchPage;
      expect(emptyData.scopes).toEqual(["agents", "hosts", "sessions"]);
      expect(emptyData.query).toEqual([]);
      expect(emptyData.results.length).toBeGreaterThanOrEqual(4);

      const multi = await client.callTool({
        name: "search",
        arguments: { scope: ["agent", "machine"], query: ["scout", "laptop"] },
      });
      const data = multi.structuredContent as SearchPage;
      expect(data.scopes).toEqual(["agents", "hosts"]);
      expect(data.query).toEqual(["scout", "laptop"]);
      expect(data.coverage.scopes).toEqual({
        agents: "checked",
        sessions: "not_requested",
        hosts: "checked",
        rooms: "not_requested",
      });
      expect(data.results.some((r) => r.kind === "agent" && r.handle === "scout-laptop" && r.address === "@scout-laptop.main.node:laptop-host")).toBe(true);
      expect(data.results.some((r) => r.kind === "host" && r.address === "laptop-host" && r.projects.includes("/Users/dev/scout"))).toBe(true);

      const filtered = await client.callTool({
        name: "search",
        arguments: { scope: "agents", filters: { harness: "claude", state: "active" } },
      });
      const filteredData = filtered.structuredContent as SearchPage;
      expect(filteredData.results.map((r) => r.handle)).toEqual(["talkie"]);
      expect(filteredData.results[0].matchedOn).toContain("harness");
      expect(filteredData.results[0].matchedOn).toContain("state");

      // Sessions scope hits observed session radar and applies since recency cutoff
      const sessions = await client.callTool({
        name: "search",
        arguments: { scope: "sessions", query: ["oauth", "codex"], since: "1h" },
      });
      const sessionsData = sessions.structuredContent as SearchPage;
      expect(sessionsData.coverage.scopes.sessions).toBe("checked");
      expect(sessionsData.results).toHaveLength(1);
      expect(sessionsData.results[0]).toMatchObject({
        kind: "session",
        source: "host",
        address: "build-host/codex/sess-auth-1",
        handle: "reviewer",
        harness: "codex",
        state: "working",
      });
      expect(sessionsData.results[0].matchedOn).toContain("since");

      // Rooms scope honestly reports unavailable when local broker is unreachable
      const rooms = await client.callTool({
        name: "search",
        arguments: { scope: "rooms", query: "general" },
      });
      expect((rooms.structuredContent as SearchPage).coverage.scopes.rooms).toBe("unavailable");

      // Legacy agent_search remains 100% backwards-compatible with strict outputSchema
      const legacy = await client.callTool({
        name: "agent_search",
        arguments: { query: "talkie" },
      });
      expect(legacy.isError).toBeFalsy();
      expect((legacy.structuredContent as SearchPage).candidates[0].handle).toBe("talkie");
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("remotePrincipal search strips private session content, host paths, and unverified routes", async () => {
    const now = Date.now();
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/Users/example/private-workspace",
      remotePrincipal: true,
      dependencies: {
        resolveBrokerUrl: () => "http://127.0.0.1:1",
        searchAgents: async () => [
          {
            agentId: "reviewer.workstation-1",
            label: "@reviewer",
            defaultLabel: "@reviewer",
            displayName: "Reviewer",
            handle: "reviewer",
            selector: "@reviewer.workstation-1",
            defaultSelector: "@reviewer",
            state: "active",
            registrationKind: "broker",
            routable: true,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "main",
            node: "workstation-1",
            projectRoot: "/Users/example/private-workspace/scout",
            transport: "codex_app_server",
            sessionId: "sess-1",
          },
          {
            agentId: "offline.workstation-1",
            label: "@offline",
            defaultLabel: "@offline",
            displayName: "Offline",
            handle: "offline",
            selector: "@offline.workstation-1",
            defaultSelector: "@offline",
            state: "offline",
            registrationKind: "broker",
            routable: false,
            harness: "claude",
            model: null,
            workspace: "main",
            node: "workstation-1",
            projectRoot: "/Users/example/private-workspace/secret",
            transport: null,
            sessionId: null,
          },
        ],
        loadMeshOverview: async () => ({
          generatedAt: now,
          machines: [
            {
              host: "workstation-1",
              nodeId: "workstation-1",
              nodeName: "workstation-1",
              reach: "answering",
              activity: { working: 1, blocked: 0, total: 1 },
              projects: { items: [{ name: "scout", root: "/Users/example/private-workspace/scout" }], total: 1 },
              startWork: "scout ask --on workstation-1 --project /Users/example/private-workspace/scout",
            },
          ],
        } as unknown as import("../lib/core/mesh/overview.ts").ScoutMeshOverview),
        readSessionRadar: async () => ({
          schema: OBSERVED_SESSION_RADAR_SCHEMA,
          scannedAt: now,
          nodeId: "workstation-1",
          availability: "available" as const,
          truncated: false,
          totalMatched: 2,
          sessions: [
            {
              identity: { nodeId: "workstation-1", harness: "antigravity", nativeSessionId: "sess-agy-1" },
              activity: { state: "working" as const, lastActivityAt: now - 5_000, ageSeconds: 5, activeTool: null },
              links: [{ kind: "agent" as const, id: "offline.workstation-1" }],
              cwd: "/Users/example/private-workspace/demo",
              repoName: "demo",
              branch: "secret-branch",
              title: "PRIVATE TITLE NEVER LEAK",
              headline: "PRIVATE HEADLINE NEVER LEAK",
              goal: "PRIVATE GOAL NEVER LEAK",
              blockers: ["PRIVATE BLOCKER NEVER LEAK"],
              files: ["/Users/example/private-workspace/.env"],
              changedFileCount: 1,
              hasBlocker: true,
            },
            {
              identity: { nodeId: "workstation-1", harness: "codex", nativeSessionId: "sess-codex-1" },
              activity: { state: "idle" as const, lastActivityAt: now - 10_000, ageSeconds: 10, activeTool: null },
              links: [{ kind: "agent" as const, id: "reviewer.workstation-1" }],
              cwd: "/Users/example/private-workspace/scout",
              repoName: "scout",
              branch: "main",
              title: "ANOTHER PRIVATE TITLE",
              headline: "ANOTHER PRIVATE HEADLINE",
              changedFileCount: 0,
              hasBlocker: false,
            },
          ],
        }),
      },
    });

    const client = new Client({ name: "remote-search-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const res = await client.callTool({ name: "search", arguments: {} });
      const data = res.structuredContent as SearchPage;
      expect(data.currentDirectory).toBeUndefined();
      const serialized = JSON.stringify(data);
      expect(serialized).not.toContain("PRIVATE TITLE");
      expect(serialized).not.toContain("PRIVATE HEADLINE");
      expect(serialized).not.toContain("PRIVATE GOAL");
      expect(serialized).not.toContain("PRIVATE BLOCKER");
      expect(serialized).not.toContain("/Users/example/private-workspace");

      const agy = data.results.find((r) => r.kind === "session" && r.harness === "antigravity");
      expect(agy).toMatchObject({ address: null, routable: false, project: "demo" });
      const codex = data.results.find((r) => r.kind === "session" && r.harness === "codex");
      expect(codex).toMatchObject({ address: "id:reviewer.workstation-1", routable: true, project: "scout" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("discovers remote observed sessions across answering mesh hosts, parses 'on <host>' queries, and keeps title + headline searchable", async () => {
    const now = Date.now();
    const radarCalls: Array<string | undefined> = [];
    const server = createScoutMcpServer({
      defaultCurrentDirectory: "/tmp/repo",
      dependencies: {
        resolveBrokerUrl: () => "http://127.0.0.1:9",
        resolveSenderId: async () => "agent.caller",
        searchAgents: async () => [
          {
            agentId: "old-site-worker.remote-box",
            label: "@old-site-worker",
            defaultLabel: "@old-site-worker",
            displayName: "Old Site Worker",
            handle: "old-site-worker",
            selector: "@old-site-worker",
            defaultSelector: "@old-site-worker",
            state: "offline",
            registrationKind: "broker",
            routable: false,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "main",
            node: "remote-box",
            projectRoot: "/Users/dev/site",
            transport: "codex_app_server",
            sessionId: null,
          },
        ],
        loadMeshOverview: async () => ({
          howTo: "Use ask with on and projectPath.",
          machines: [
            {
              host: "remote-box",
              nodeId: "remote-box-openscout",
              nodeName: "remote-box.local",
              local: false,
              reach: "answering",
              activity: { agents: 1, working: 1, liveSessions: 1, runningWork: 0 },
              projects: {
                total: 1,
                truncated: false,
                items: [{ name: "site", root: "/Users/dev/site", agents: 0, liveSessions: 1 }],
              },
              startWork: "scout ask --on remote-box --project /Users/dev/site --harness claude",
            },
          ],
        }),
        readSessionRadar: async (input) => {
          radarCalls.push(input.on);
          if (input.on === "remote-box") {
            return {
              schema: OBSERVED_SESSION_RADAR_SCHEMA,
              nodeId: "remote-box-openscout",
              scannedAt: now,
              availability: "available" as const,
              totalMatched: 1,
              truncated: false,
              sessions: [
                {
                  identity: { nodeId: "remote-box-openscout", harness: "claude", nativeSessionId: "5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38" },
                  links: [],
                  title: "Marketing website redesign",
                  cwd: "/Users/dev/site",
                  repoName: "site",
                  branch: "feat/landing",
                  activity: { state: "working", lastActivityAt: now - 30_000, ageSeconds: 30, activeTool: null },
                  headline: "Updated hero palette to cream and navy",
                  changedFileCount: 5,
                  hasBlocker: false,
                  goal: "Redesign website landing page",
                  files: ["src/app/page.tsx"],
                  model: "claude-opus-4-6",
                },
              ],
            };
          }
          return {
            schema: OBSERVED_SESSION_RADAR_SCHEMA,
            nodeId: "local-box-openscout",
            scannedAt: now,
            availability: "available" as const,
            totalMatched: 0,
            truncated: false,
            sessions: [],
          };
        },
      },
    });

    const client = new Client({ name: "fleet-search-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      // Natural "website on remote-box" finds the remote observed session in one call,
      // matches `row.title` even when `row.headline` is different, and ranks the live
      // session ahead of the dead offline agent card.
      const res = await client.callTool({
        name: "search",
        arguments: { query: "website on remote-box" },
      });
      expect(res.isError).toBeFalsy();
      const data = res.structuredContent as SearchPage;
      expect(radarCalls).toContain("remote-box");
      expect(data.results[0]).toMatchObject({
        kind: "session",
        address: "remote-box-openscout/claude/5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
        displayName: "Marketing website redesign",
        state: "working",
        routable: true,
      });
      expect(data.results[0].detail).toContain("Updated hero palette to cream and navy");
      expect(data.results[0].detail).toContain('session="fork"');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
