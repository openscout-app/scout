import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

import {
  LIVE_OPERATOR_BROKER_PORT,
  LIVE_OPERATOR_WEB_PORT,
  createVerifyEnvironment,
  validateFeatureMap,
} from "./verify-env.ts";

describe("isolated verify-env harness", () => {
  test("isolates HOME, OPENSCOUT_HOME, support dir, and ports from the operator's live environment", async () => {
    const verify = await createVerifyEnvironment({ brokerPort: 29410, webPort: 29420 });
    try {
      const env = verify.env();
      expect(env.HOME).not.toBe(homedir());
      expect(env.OPENSCOUT_HOME).toStartWith(verify.rootDir);
      expect(env.OPENSCOUT_SUPPORT_DIRECTORY).toStartWith(verify.rootDir);
      expect(env.OPENSCOUT_INSTANCE).toStartWith("verify-");
      expect(Number(env.OPENSCOUT_BROKER_PORT)).not.toBe(LIVE_OPERATOR_BROKER_PORT);
      expect(Number(env.OPENSCOUT_WEB_PORT)).not.toBe(LIVE_OPERATOR_WEB_PORT);

      const sessionPath = await verify.seedClaudeSession({
        pid: 98765,
        sessionId: "11111111-2222-4333-8444-555555555555",
        cwd: "/tmp/demo-project",
        status: "waiting",
        waitingFor: "permission prompt",
      });
      const seededSession = JSON.parse(await readFile(sessionPath, "utf8"));
      expect(seededSession).toMatchObject({
        pid: 98765,
        sessionId: "11111111-2222-4333-8444-555555555555",
        status: "waiting",
      });

      const policyPath = await verify.seedContinuationPolicy({
        allowModel: false,
        grants: [{ scope: "project", path: "/tmp/demo-project", level: "workspace" }],
      });
      const seededPolicy = JSON.parse(await readFile(policyPath, "utf8"));
      expect(seededPolicy).toMatchObject({ version: 1, allowModel: false });
    } finally {
      await verify.cleanup();
    }
    expect(existsSync(verify.rootDir)).toBe(false);
  });

  test("refuses to allocate live operator ports", async () => {
    await expect(createVerifyEnvironment({ brokerPort: LIVE_OPERATOR_BROKER_PORT })).rejects.toThrow("live operator ports");
    await expect(createVerifyEnvironment({ webPort: LIVE_OPERATOR_WEB_PORT })).rejects.toThrow("live operator ports");
  });
});

describe("selector-free feature-map validation", () => {
  test("every journey file has required sections and zero brittle selectors or source file paths", async () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const result = await validateFeatureMap(repoRoot);
    expect(result.errors).toEqual([]);
    expect(result.files.length).toBeGreaterThanOrEqual(5);
  });
});
