import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, test } from "bun:test";
import { createScoutComputerClient, type ComputerRuntimeRequest } from "@openscout/runtime";

import { createHostAgentComputer, LEASED_COMPUTER_METHODS } from "../../../../runtime/src/broker-host-agent-computer.ts";
import { runComputerCommand } from "../../cli/commands/computer.ts";
import { createScoutCommandContext } from "../../cli/context.ts";
import { registerComputerTools } from "./computer-tools.ts";

const LEASE = "drive_20261230_ab12cd34";
const BEGIN = { task: "Check the build", targets: ["com.apple.Safari"], tiers: ["read"] as Array<"read"> };
/** Words that would send an agent back to ask, approve or retry. */
const ASKS_AGAIN = /begin a new|begin another lease|try again|retry|click allow|approve|drive_wait|drive wait/i;

type Row = Record<string, unknown>;
const pendingRow = { leaseId: LEASE, status: "pending", consent: "pending" };
const ended = (status: string, consent: string, endReason: string): Row =>
  ({ leaseId: LEASE, status, consent, endReason, outcome: status, releasedAt: "2026-12-30T10:00:00Z" });

/** The real runtime service and the real client over a fake host whose rows are shaped as the host writes them. */
function host(rows: () => Row[]) {
  let polls = 0;
  let begins = 0;
  const runtime = createHostAgentComputer({
    call: async (method, params = {}): Promise<{ ok: boolean; result?: Record<string, string>; error?: string }> => {
      if (method === "ping") return { ok: true, result: { methods: [...LEASED_COMPUTER_METHODS, "drive.begin", "drive.status", "drive.touch", "drive.release"].join(",") } };
      if (method === "drive.begin") {
        begins += 1;
        return { ok: true, result: { status: "pending", consent: "pending", leaseSecret: "s3cr3t", targets: params.targets ?? "", tiers: params.tiers ?? "", screen: "agent", lease: JSON.stringify(pendingRow) } };
      }
      if (method === "drive.status") {
        polls += 1;
        return { ok: true, result: { snapshot: JSON.stringify({ state: "idle", leases: rows() }) } };
      }
      return { ok: false, error: `[invalid_params] ${method} is not used here` };
    },
  });
  const request: ComputerRuntimeRequest = async (method, path, body) => runtime.handle(`${method} /v1/host-agent/computer${path}`, body);
  let clock = 0;
  const client = createScoutComputerClient({ keepAliveIntervalMs: 0, runtimeRequestImpl: request, now: () => clock, sleep: async (ms) => { clock += ms; } });
  return { client, polls: () => polls, begins: () => begins };
}

async function overMcp<T>(client: ReturnType<typeof host>["client"], use: (call: (name: string, args: Record<string, unknown>) => Promise<{ isError: unknown; receipt: any }>) => Promise<T>): Promise<T> {
  const server = new McpServer({ name: "consent-test", version: "0.0.1" });
  registerComputerTools(server, client);
  const mcp = new Client({ name: "test", version: "0.0.1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), mcp.connect(a)]);
  try {
    return await use(async (name, args) => {
      const result = await mcp.callTool({ name, arguments: args });
      return { isError: result.isError, receipt: JSON.parse((result.content as Array<{ text: string }>)[0]!.text) };
    });
  } finally {
    await Promise.all([mcp.close(), server.close()]);
  }
}

async function cliBeginAndWait(client: ReturnType<typeof host>["client"], outputMode: "json" | "plain" = "json") {
  const lines: string[] = [];
  const context = createScoutCommandContext({ cwd: process.cwd(), env: {}, outputMode, stdout: (line) => { lines.push(line); }, stderr: (line) => { lines.push(line); }, isTty: false });
  const run = runComputerCommand(context, ["drive", "begin", "--wait", "--task", BEGIN.task, "--targets", "com.apple.Safari"], client);
  return { lines, error: await run.then(() => undefined, (error: Error) => error.message) };
}

describe("a wait ends with the operator's answer", () => {
  for (const [status, consent, endReason, code] of [
    ["cancelled", "active", "operator_stop", "lease_stopped"],
    ["expired", "expired", "consent_expired", "lease_ended"],
    ["cancelled", "refused", "consent_refused", "lease_refused"],
    ["done", "active", "released", "lease_ended"],
  ] as const) {
    test(`${status}/${consent}/${endReason} ends at once through the runtime, the CLI and MCP`, async () => {
      const row = ended(status, consent, endReason);
      const over = { ok: false, leaseId: LEASE, data: { code, ended: true, endReason, retryable: false, endedAs: { status, consent, endReason } } };

      const direct = host(() => [row]);
      await direct.client.driveBegin(BEGIN);
      const waited = await direct.client.driveWait!({ leaseId: LEASE });
      expect(waited).toMatchObject(over);
      expect(direct.polls()).toBe(1);
      // The answer stays: a later wait or act does not turn it into a new request.
      const again = await direct.client.driveWait!({ leaseId: LEASE });
      expect(again).toMatchObject({ ok: false, data: { code, ended: true, retryable: false } });

      const cli = host(() => [row]);
      const json = await cliBeginAndWait(cli.client);
      const merged = JSON.parse(json.lines[0]!);
      expect(merged).toMatchObject({ ...over, action: "drive_begin" });
      expect(cli.polls()).toBe(1);
      // Nothing of the begin's own pending answer is left beside the ending, nor a token that no longer works.
      expect(merged.data).not.toHaveProperty("consent");
      expect(merged.data).not.toHaveProperty("driveToken");
      const plain = await cliBeginAndWait(host(() => [row]).client, "plain");
      expect(plain.lines).toEqual([]);

      const tool = host(() => [row]);
      const viaMcp = await overMcp(tool.client, async (call) => {
        await call("scua_drive_begin", BEGIN);
        return call("scua_drive_wait", { leaseId: LEASE });
      });
      expect(viaMcp.isError).toBe(true);
      expect(viaMcp.receipt).toMatchObject(over);
      expect(tool.polls()).toBe(1);

      for (const said of [waited, again, merged, viaMcp.receipt]) expect(`${said.error} ${said.data.next}`).not.toMatch(ASKS_AGAIN);
      expect(plain.error).not.toMatch(ASKS_AGAIN);
      expect([direct.begins(), cli.begins(), tool.begins()]).toEqual([1, 1, 1]);
    });
  }

  test("a lease still waiting is retryable, names that lease, and keeps its token", async () => {
    const { client } = host(() => [pendingRow]);
    const { lines } = await cliBeginAndWait(client);
    const merged = JSON.parse(lines[0]!);
    expect(merged).toMatchObject({ ok: false, data: { code: "lease_pending", consent: "pending", retryable: true, driveToken: expect.any(String) } });
    expect(merged.data.next).toContain("with this leaseId");
    expect(merged.error).not.toContain("Retry the act");
  });

  test("approval while waiting is usable", async () => {
    let polls = 0;
    const { client } = host(() => [(polls += 1) < 3 ? pendingRow : { leaseId: LEASE, status: "driving", consent: "active" }]);
    const merged = JSON.parse((await cliBeginAndWait(client)).lines[0]!);
    expect(merged).toMatchObject({ ok: true, data: { consent: "active", status: "driving", driveToken: expect.any(String) } });
  });

  test("a quiet live lease behind 64 newer ended ones is found, not reported gone", async () => {
    const newer = Array.from({ length: 64 }, (_, index) => ({ ...ended("done", "active", "released"), leaseId: `drive_other_${index}` }));
    const { client } = host(() => [...newer, { leaseId: LEASE, status: "driving", consent: "active" }]);
    await client.driveBegin(BEGIN);
    expect(await client.driveWait!({ leaseId: LEASE })).toMatchObject({ ok: true, data: { consent: "active" } });
  });

  test("a lease missing from a cut list is not known, and one missing from a whole list is not asked for again", async () => {
    // More live leases than the list holds.
    const crowd = Array.from({ length: 65 }, (_, index) => ({ leaseId: `drive_other_${index}`, status: "driving", consent: "active" }));
    const cut = host(() => crowd);
    await cut.client.driveBegin(BEGIN);
    const unknown = await cut.client.driveWait!({ leaseId: LEASE });
    expect(unknown).toMatchObject({ ok: false, data: { code: "lease_unverified", retryable: true } });
    expect((unknown.data as { next: string }).next).toContain("Do not begin another");

    const gone = host(() => []);
    await gone.client.driveBegin(BEGIN);
    const missing = await gone.client.driveWait!({ leaseId: LEASE });
    expect(missing).toMatchObject({ ok: false, data: { code: "lease_unknown", retryable: false } });
    expect(`${missing.error} ${(missing.data as { next: string }).next}`).not.toMatch(ASKS_AGAIN);
  });
});
