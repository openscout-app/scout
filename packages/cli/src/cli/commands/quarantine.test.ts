import { afterEach, expect, test } from "bun:test";
import { createScoutCommandContext } from "../context.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import { renderScoutHelp } from "../help.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { loadScoutCommandHandler } from "./index.ts";
import { parseQuarantineCommandOptions, readQuarantine, renderQuarantineCommandHelp, runQuarantineCommand } from "./quarantine.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function context(json = false) {
  const output: string[] = [];
  return {
    output,
    value: createScoutCommandContext({
      env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:1" },
      outputMode: json ? "json" : "plain",
      stdout: line => output.push(line),
    }),
  };
}

test("quarantine is discoverable and diagnostic operations never restart the broker", async () => {
  expect(findScoutCommandRegistration("quarantine")?.summary).toContain("preserved");
  expect(await loadScoutCommandHandler("quarantine")).toBe(runQuarantineCommand);
  expect(renderScoutHelp()).not.toContain("quarantine");
  expect(renderScoutHelp("test", true)).toContain("quarantine");
  expect(renderQuarantineCommandHelp()).toContain("never retries work");
  expect(shouldEnsureBrokerUptodateForCommand("quarantine")).toBe(false);
  expect(shouldEnsureBrokerUptodateForCommand("quarantine", ["acknowledge", "id"])).toBe(false);
});

test("list defaults and invalid limits, status or extra operands fail before requests", async () => {
  expect(parseQuarantineCommandOptions([])).toMatchObject({ command: "list", status: "open", limit: 50 });
  for (const args of [
    ["--limit", "0"], ["--limit=101"], ["--limit", "1.5"], ["--status", "done"],
    ["--session"], ["show"], ["show", "id", "extra"], ["acknowledge", "id", "--status", "open"], ["list", "id"], ["--unknown"],
  ]) {
    expect(() => parseQuarantineCommandOptions(args)).toThrow();
  }
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("no request expected"); }) as unknown as typeof fetch;
  const output = context();
  await runQuarantineCommand(output.value, ["--help"]);
  expect(calls).toBe(0);
  expect(output.output[0]).toContain("scout quarantine show");
});

test("retired quarantine list returns 0 open records without calling deleted /v1/quarantine routes", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("retired route must not be called"); }) as unknown as typeof fetch;

  const plain = context(false);
  await runQuarantineCommand(plain.value, ["list"]);
  expect(calls).toBe(0);
  expect(plain.output[0]).toContain("0 open");
  expect(plain.output[0]).toContain("retired");

  const jsonOut = context(true);
  await runQuarantineCommand(jsonOut.value, ["list", "--json"]);
  expect(calls).toBe(0);
  expect(JSON.parse(jsonOut.output[0]!)).toMatchObject({
    retired: true,
    records: [],
    status: { openCount: 0, acknowledgedCount: 0, deferredCount: 0, resolvedCount: 0, samples: [] },
  });

  const direct = await readQuarantine(context().value);
  expect(direct.retired).toBe(true);
  expect(direct.records).toEqual([]);
});

test("retired quarantine item subcommands report retirement cleanly without hitting 404 routes", async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("retired route must not be called"); }) as unknown as typeof fetch;
  for (const sub of ["show", "acknowledge", "defer", "retry"]) {
    await expect(runQuarantineCommand(context().value, [sub, "record-one"])).rejects.toThrow(/retired/i);
  }
  expect(calls).toBe(0);
});
