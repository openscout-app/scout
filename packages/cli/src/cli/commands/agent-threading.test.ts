import { expect, test } from "bun:test";
import { createScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { runAgentThreadingCommand, type AgentThreadingRequest } from "./agent-threading.ts";

function harness(outputMode: "plain" | "json" = "plain") {
  const chunks: string[] = [];
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  const ctx = createScoutCommandContext({ outputMode, stdout: (line) => { chunks.push(line); } });
  const request: AgentThreadingRequest = async <T>(path: string, init: { method: "GET" | "POST"; body?: unknown }) => {
    calls.push({ path, ...init });
    const body = init.body as { threading?: string | null; scope?: string; dryRun?: boolean } | undefined;
    return {
      agentId: "coder",
      agent: body?.scope === "agent" ? body.threading ?? null : null,
      dm: { conversationId: "dm-coder", threading: body?.scope === "dm" ? body.threading ?? null : null },
      effective: body?.threading ? { threading: body.threading, source: body.scope === "dm" ? "conversation" : "agent" } : { threading: "off", source: "default" },
      ...(body ? { scope: body.scope, previous: null, next: body.threading ?? null, changed: body.threading !== null, dryRun: body.dryRun } : {}),
    } as T;
  };
  return { ctx, calls, request, output: () => chunks.join("\n") };
}

test("shows the agent's threading values and which wins", async () => {
  const h = harness();
  await runAgentThreadingCommand(h.ctx, ["@coder"], h.request);
  expect(h.calls).toEqual([{ path: "/v1/agents/%40coder/threading", method: "GET" }]);
  expect(h.output()).toContain("In effect: off (from the default)");
});

test("sets the agent or the DM value, with a dry run", async () => {
  const h = harness();
  await runAgentThreadingCommand(h.ctx, ["coder", "fork", "--dry-run"], h.request);
  await runAgentThreadingCommand(h.ctx, ["coder", "clear", "--dm"], h.request);
  expect(h.calls.map((call) => call.body)).toEqual([
    { threading: "fork", scope: "agent", dryRun: true },
    { threading: null, scope: "dm", dryRun: false },
  ]);
  expect(h.output()).toContain("Would set agent threading for coder: unset → fork");
});

test("json output is the runtime's answer", async () => {
  const h = harness("json");
  await runAgentThreadingCommand(h.ctx, ["coder", "fork"], h.request);
  expect(JSON.parse(h.output())).toMatchObject({ agentId: "coder", effective: { threading: "fork", source: "agent" } });
});

test("bad input fails before calling the runtime", async () => {
  const h = harness();
  await expect(runAgentThreadingCommand(h.ctx, ["coder", "sometimes"], h.request)).rejects.toBeInstanceOf(ScoutCliError);
  await expect(runAgentThreadingCommand(h.ctx, ["coder", "--dm"], h.request)).rejects.toThrow("need a value");
  await expect(runAgentThreadingCommand(h.ctx, [], h.request)).rejects.toThrow("Usage");
  expect(h.calls).toHaveLength(0);
});
