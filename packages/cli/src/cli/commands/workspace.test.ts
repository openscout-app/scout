import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkspaceWatchConfig } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { runWorkspaceCommand } from "./workspace.ts";

function makeContext() {
  const lines: string[] = [];
  let lastValue: unknown;
  const context = {
    output: {
      writeText(text: string) {
        lines.push(text);
      },
      writeValue(value: unknown, render?: (v: unknown) => string) {
        lastValue = value;
        lines.push(render ? render(value) : JSON.stringify(value));
      },
    },
  } as unknown as ScoutCommandContext;
  return { context, lines, getLastValue: () => lastValue };
}

describe("scout workspace CLI", () => {
  test("init writes strict allowlist config and doctor reports readiness", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-ws-cli-"));
    try {
      const configPath = join(dir, "workspace-watch.json");
      const mcpConfigPath = join(dir, "mcp_config.json");
      writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { gmail: { serverUrl: "https://gmail.googleapis.com/mcp" } } }));

      const initCtx = makeContext();
      await runWorkspaceCommand(
        initCtx.context,
        [
          "init",
          "--account", "acct-main",
          "--allow", "alice@example.com,bob@example.com",
          "--labels", "VIP",
          "--spaces", "spaces/AAAA1234",
          "--lane", "scout-core:Scout Core",
          "--engine", "vercel-gateway-zdr",
          "--jev",
          "--enable",
        ],
        { configPath },
      );

      const saved = loadWorkspaceWatchConfig(configPath);
      expect(saved.enabled).toBe(true);
      expect(saved.engine).toBe("vercel-gateway-zdr");
      expect(saved.useJevGate).toBe(true);
      expect(saved.lanes).toEqual([{ id: "scout-core", displayName: "Scout Core" }]);
      expect(saved.rules).toHaveLength(2);

      const docCtx = makeContext();
      await runWorkspaceCommand(docCtx.context, ["doctor"], {
        configPath,
        mcpConfigPath,
        env: { VERCEL_AI_GATEWAY_API_KEY: "gw-test", TYPESAFE_API_KEY: "jev-test" },
      });
      const diag = docCtx.getLastValue() as Record<string, unknown>;
      expect(diag.engineReady).toBe(true);
      expect(diag.jevReady).toBe(true);
      expect(diag.activeRules).toBe(2);
      expect((diag.workspaceMcpServers as unknown[]).length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ingest, list, copy, steer, and dismiss talk to runtime endpoints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-ws-ingest-"));
    try {
      const file = join(dir, "mail.json");
      writeFileSync(file, JSON.stringify({ source: "gmail", accountId: "acct-1", id: "m1", threadId: "t1", plainText: "Hello" }));

      const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
      const fetchJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
        calls.push({ path, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (path.startsWith("/v1/workspace/suggestions?")) {
          return {
            suggestions: [
              {
                id: "wsug_1",
                version: "ver_1",
                status: "open",
                provenance: { source: "gmail", fromDisplay: "alice@example.com", replyToMismatch: false },
                suggestion: { kind: "reply_draft", title: "Reply", text: "Checking now.", agentCategory: "scout-core" },
              },
            ],
          } as T;
        }
        if (path === "/v1/workspace/ingest") {
          return {
            status: "suggested",
            record: { id: "wsug_1", suggestion: { title: "Reply" } },
          } as T;
        }
        return {
          ok: true,
          suggestion: {
            id: path.includes("/steer") ? "wsug_2" : "wsug_1",
            status: path.includes("/dismiss") ? "dismissed" : path.includes("/copied") ? "copied" : "open",
            suggestion: { title: "Revised", text: "Short reply." },
          },
        } as T;
      };

      const ingestCtx = makeContext();
      await runWorkspaceCommand(ingestCtx.context, ["ingest", "--file", file], { fetchJson });
      expect(ingestCtx.lines.join("\n")).toContain("suggested wsug_1");

      const copyCtx = makeContext();
      await runWorkspaceCommand(copyCtx.context, ["copy", "wsug_1"], { fetchJson });
      expect(copyCtx.lines.join("\n")).toContain("Review carefully before sending");

      const steerCtx = makeContext();
      await runWorkspaceCommand(steerCtx.context, ["steer", "wsug_1", "--note", "Keep it shorter"], { fetchJson });
      expect(steerCtx.lines.join("\n")).toContain("Revised suggestion wsug_2");

      const dismissCtx = makeContext();
      await runWorkspaceCommand(dismissCtx.context, ["dismiss", "wsug_1", "--version", "ver_1"], { fetchJson });
      expect(dismissCtx.lines.join("\n")).toContain("Dismissed wsug_1");

      expect(calls.map((c) => c.path)).toEqual([
        "/v1/workspace/ingest",
        "/v1/workspace/suggestions?limit=100",
        "/v1/workspace/suggestions/wsug_1/copied",
        "/v1/workspace/suggestions?limit=100",
        "/v1/workspace/suggestions/wsug_1/steer",
        "/v1/workspace/suggestions/wsug_1/dismiss",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
