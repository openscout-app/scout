import { required } from "../../lib/shared/errors.ts";
import { describe, expect, test } from "bun:test";

import { EXECUTE_TOOL_DESCRIPTION, registerExecuteTool } from "./execute-tool.ts";

type Handler = (input: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown }>;

function register(response: unknown) {
  let handler: Handler | undefined;
  let name = "";
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  const server = {
    registerTool: (toolName: string, _config: unknown, fn: Handler) => { name = toolName; handler = fn; },
  };
  registerExecuteTool(server as never, {
    resolveBrokerUrl: () => "http://127.0.0.1:43110",
    resolveRequesterId: async (cwd) => `agent@${cwd ?? "default"}`,
    request: async <T>(_url: string, path: string, init: { method: "GET" | "POST"; body?: unknown }) => {
      calls.push({ path, method: init.method, ...(init.body !== undefined ? { body: init.body } : {}) });
      return (init.method === "GET"
        ? { schema: "scout.execute-catalog/v1", operations: [{ op: "profiles.add", summary: "Add a launch profile.", access: "agent", args: { type: "object" } }] }
        : response) as T;
    },
  });
  return { name, handler: required(handler, "handler"), calls };
}

describe("execute MCP tool", () => {
  test("registers as execute and never points callers at another tool", () => {
    expect(register({}).name).toBe("execute");
    expect(EXECUTE_TOOL_DESCRIPTION).toContain("execute({})");
    expect(EXECUTE_TOOL_DESCRIPTION).not.toMatch(/`query`|scout_query/u);
  });

  test("execute({}) returns the catalog", async () => {
    const { handler, calls } = register({});
    const result = await handler({});
    expect(calls).toEqual([{ path: "/v1/execute", method: "GET" }]);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("- profiles.add: Add a launch profile.");
    expect(result.structuredContent).toMatchObject({ ok: true, operations: [{ op: "profiles.add" }] });
  });

  test("refuses args without an op", async () => {
    const { handler, calls } = register({});
    const result = await handler({ args: { id: "x" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: "invalid_request", field: "op" });
    expect(calls).toHaveLength(0);
  });

  test("runs an op as the resolved caller", async () => {
    const { handler, calls } = register({ ok: true, op: "profiles.add", dryRun: false, result: { action: "add", id: "review-bot" } });
    const result = await handler({ op: "profiles.add", args: { id: "review-bot", runtime: "codex" }, requestId: "k1", currentDirectory: "/code" });
    expect(calls).toEqual([{
      path: "/v1/execute",
      method: "POST",
      body: { op: "profiles.add", args: { id: "review-bot", runtime: "codex" }, requestId: "k1", requesterId: "agent@/code" },
    }]);
    expect(result.content[0].text).toStartWith("profiles.add done");
    expect(result.structuredContent).toMatchObject({ ok: true, result: { id: "review-bot" } });
  });

  test("returns a refusal as a tool error with its structure", async () => {
    const { handler } = register({ ok: false, error: "unknown_operation", message: 'unknown execute operation "profiles.ad"', field: "op" });
    const result = await handler({ op: "profiles.ad", dryRun: true });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('execute profiles.ad error: unknown execute operation "profiles.ad" (op)');
    expect(result.structuredContent).toMatchObject({ ok: false, error: "unknown_operation" });
  });
});
