import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutCommandContext } from "../../../cli/context.ts";
import { runAskCommand } from "../../../cli/commands/ask.ts";
import { runStatusCommand } from "../../../cli/commands/status.ts";
import { runWaitCommand } from "../../../cli/commands/wait.ts";

test("remote ask → status → wait uses one send and an instance-local credential-free receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-remote-receipts-"));
  const path = join(dir, "a2a-remote-tasks.json");
  const calls: string[] = [];
  const token = "osa2a_test_secret";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
      const rpc = await request.json() as { method: string; params: { id?: string } };
      calls.push(rpc.method);
      if (rpc.method === "GetTask" && rpc.params.id !== "task-42") return new Response(null, { status: 400 });
      const state = calls.length === 3 ? "TASK_STATE_COMPLETED" : "TASK_STATE_WORKING";
      const task = { id: "task-42", contextId: "ctx", status: { state },
        artifacts: [{ parts: [{ text: "private output" }] }] };
      return Response.json({ result: rpc.method === "SendMessage" ? { task } : task });
    },
  });
  try {
    const env: NodeJS.ProcessEnv = { OPENSCOUT_STATE_DIR: dir, OPENSCOUT_AGENT: "test-peer" };
    const lines: string[] = [];
    const context = (outputMode: "plain" | "json") => createScoutCommandContext({ env, outputMode, stdout: line => lines.push(line) });
    await runAskCommand(context("json"), [server.url.href, "--a2a-token", token, "private question"]);
    expect(JSON.parse(lines.pop()!)).toMatchObject({ transport: "a2a", taskId: "task-42", timedOut: false,
      outputText: "private output", nextAction: "scout wait task-42" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toMatch(/private|osa2a_/);
    env.OPENSCOUT_A2A_TOKEN = token;
    await expect(runWaitCommand(context("json"), ["task-42"])).rejects.toThrow(/OPENSCOUT_A2A_TOKEN_ORIGIN/);
    env.OPENSCOUT_A2A_TOKEN_ORIGIN = server.url.origin;
    await runStatusCommand(context("plain"), ["a2a:task-42"]);
    expect(lines.pop()).toMatch(/task-42.*state=TASK_STATE_WORKING\nprivate output\nNext: scout wait task-42/);
    await runWaitCommand(context("json"), ["task-42"]);
    expect(JSON.parse(lines.pop()!)).toMatchObject({ state: "TASK_STATE_COMPLETED", nextAction: null });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject([{ state: "TASK_STATE_COMPLETED" }]);
    expect(calls).toEqual(["SendMessage", "GetTask", "GetTask"]);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
