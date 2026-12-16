import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readLocalAgentThreading, setLocalAgentThreading } from "./local-agents.js";
import { readRelayAgentOverrides } from "./setup.js";

const originalSupportDirectory = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
const temp: string[] = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalSupportDirectory === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  else process.env.OPENSCOUT_SUPPORT_DIRECTORY = originalSupportDirectory;
});

async function seedAgent(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "openscout-threading-"));
  temp.push(dir);
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = dir;
  const projectRoot = join(dir, "project");
  mkdirSync(projectRoot);
  writeFileSync(join(dir, "relay-agents.json"), JSON.stringify({ version: 1, agents: { coder: { agentId: "coder", projectRoot } } }));
  const ids = Object.keys(await readRelayAgentOverrides());
  expect(ids).toHaveLength(1);
  return ids[0]!;
}

test("sets, reads and clears an agent's threading on its override", async () => {
  const agentId = await seedAgent();
  expect(await readLocalAgentThreading(agentId)).toBeUndefined();

  expect(await setLocalAgentThreading(agentId, "fork")).toEqual({ agentId, previous: null, next: "fork", changed: true });
  expect(await readLocalAgentThreading(agentId)).toBe("fork");
  expect((await readRelayAgentOverrides())[agentId]?.threading).toBe("fork");

  expect(await setLocalAgentThreading(agentId, null)).toMatchObject({ previous: "fork", next: null, changed: true });
  expect(await readLocalAgentThreading(agentId)).toBeUndefined();
});

test("a dry run reports the change and leaves the registry alone", async () => {
  const agentId = await seedAgent();
  expect(await setLocalAgentThreading(agentId, "fork", { dryRun: true })).toMatchObject({ next: "fork", changed: true });
  expect(await readLocalAgentThreading(agentId)).toBeUndefined();
});

test("refuses unknown values; an unknown agent returns null", async () => {
  await seedAgent();
  await expect(setLocalAgentThreading("someone", "maybe")).rejects.toThrow("threading must be");
  expect(await setLocalAgentThreading("someone", "fork")).toBeNull();
});
