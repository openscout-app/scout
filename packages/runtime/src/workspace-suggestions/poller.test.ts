import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceWatchConfigFile } from "@openscout/protocol";
import {
  WorkspaceReadOnlyViolationError,
  WorkspaceSuggestionStore,
  assertReadOnlyWorkspaceMcpTool,
  discoverWorkspaceMcpServers,
  pollWorkspaceMcpOnce,
  type RawWorkspaceInboundInput,
} from "./index.js";

describe("workspace read-only MCP poller", () => {
  test("enforces strict read-only MCP tool allowlist", () => {
    expect(() => assertReadOnlyWorkspaceMcpTool("gmail_list_messages")).not.toThrow();
    expect(() => assertReadOnlyWorkspaceMcpTool("mcp__gmail__get_message")).not.toThrow();
    expect(() => assertReadOnlyWorkspaceMcpTool("chat_list_messages")).not.toThrow();

    expect(() => assertReadOnlyWorkspaceMcpTool("gmail_send_message")).toThrow(WorkspaceReadOnlyViolationError);
    expect(() => assertReadOnlyWorkspaceMcpTool("gmail_create_draft")).toThrow(WorkspaceReadOnlyViolationError);
    expect(() => assertReadOnlyWorkspaceMcpTool("chat_post_message")).toThrow(WorkspaceReadOnlyViolationError);
    expect(() => assertReadOnlyWorkspaceMcpTool("gmail_modify_labels")).toThrow(WorkspaceReadOnlyViolationError);
    expect(() => assertReadOnlyWorkspaceMcpTool("gmail_delete_message")).toThrow(WorkspaceReadOnlyViolationError);
    expect(() => assertReadOnlyWorkspaceMcpTool("arbitrary_unknown_tool")).toThrow(WorkspaceReadOnlyViolationError);
  });

  test("polls allowlisted Gmail and Google Chat rules, caps batch size, and advances watermarks", async () => {
    const store = new WorkspaceSuggestionStore(":memory:");
    try {
      const config: WorkspaceWatchConfigFile = {
        version: 1,
        enabled: true,
        pollIntervalMs: 120_000,
        dailyItemCap: 50,
        engine: "vercel-gateway-zdr",
        useJevGate: false,
        lanes: [{ id: "scout-core", displayName: "Scout Core" }],
        rules: [
          {
            id: "vip-mail",
            enabled: true,
            source: "gmail",
            accountId: "acct-1",
            labelIds: ["VIP"],
            ignoreBulkHeaders: true,
          },
          {
            id: "eng-space",
            enabled: true,
            source: "google-chat",
            accountId: "acct-1",
            spaceIds: ["spaces/AAAA1234"],
            requireMention: true,
            ignoreBots: true,
          },
        ],
      };

      const submitted: RawWorkspaceInboundInput[] = [];
      const calledTools: string[] = [];

      const summary = await pollWorkspaceMcpOnce({
        config,
        store,
        maxResultsPerRule: 100, // should clamp to 20
        now: () => 1_764_500_000_000,
        callTool: async (toolName, args) => {
          calledTools.push(toolName);
          if (toolName === "gmail_list_messages") {
            expect(args.maxResults).toBe(20);
            return { messages: [{ id: "g1", threadId: "t1" }] };
          }
          if (toolName === "gmail_get_message") {
            return {
              id: "g1",
              threadId: "t1",
              labelIds: ["VIP"],
              internalDate: "1764499990000",
              plainText: "Can you check commit a4f91c?",
            };
          }
          if (toolName === "chat_list_messages") {
            expect(args.pageSize).toBe(20);
            return {
              messages: [
                {
                  name: "spaces/AAAA1234/messages/c1",
                  thread: { name: "spaces/AAAA1234/threads/ct1" },
                  sender: { displayName: "Sam", type: "HUMAN" },
                  mentionedOperator: true,
                  createTime: "2026-11-30T00:10:00Z",
                  text: "@art pairing TTL?",
                },
              ],
            };
          }
          throw new Error(`unexpected tool: ${toolName}`);
        },
        onItem: async (item) => {
          submitted.push(item);
        },
      });

      expect(summary).toEqual({
        polledRules: 2,
        fetchedItems: 2,
        submittedItems: 2,
        errors: [],
      });
      expect(calledTools).toEqual(["gmail_list_messages", "gmail_get_message", "chat_list_messages"]);
      expect(submitted).toHaveLength(2);
      expect(store.getWatermark("gmail", "acct-1", "rule:vip-mail")).toBe("1764499990000");
      expect(Number(store.getWatermark("google-chat", "acct-1", "rule:eng-space:spaces/AAAA1234"))).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  test("discovers configured Gmail and Chat MCP servers from mcp_config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-mcp-"));
    try {
      const cfgPath = join(dir, "mcp_config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            gmail: { serverUrl: "https://gmail.googleapis.com/mcp" },
            "google-chat": { serverUrl: "https://chatmcp.googleapis.com" },
            unrelated: { command: "npx some-tool" },
          },
        }),
      );
      const found = discoverWorkspaceMcpServers(cfgPath);
      expect(found.foundConfig).toBe(true);
      expect(found.servers.map((s) => s.kind)).toEqual(["gmail", "google-chat"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
