import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCommandSenderId } from "./sender.ts";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

test("a CLI write always names a sender: explicit, the agent's own id, or the operator for a person", async () => {
  const directory = mkdtempSync(join(tmpdir(), "acme-app-"));
  directories.push(directory);
  expect(await resolveCommandSenderId("  reviewer ", directory, {})).toBe("reviewer");
  // A person at a terminal claims the operator; the client signs it or rewrites it.
  expect(await resolveCommandSenderId(undefined, directory, {})).toBe("operator");
  expect(await resolveCommandSenderId(undefined, directory, { OPENSCOUT_AGENT: "builder" })).toBe("builder");
  const agentId = await resolveCommandSenderId(undefined, directory, { CLAUDECODE: "1" });
  expect(agentId).not.toBe("operator");
  expect(agentId).toContain("acme-app");
});
