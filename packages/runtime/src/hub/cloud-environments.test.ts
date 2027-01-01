import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCOUT_RUNTIME_CATALOG } from "@openscout/protocol";

import { cloudEnvironmentModels, readCloudEnvironments } from "./cloud-environments.js";
import { saveCodexCloudConfig, type CodexCloudExecFn } from "./codex-cloud.js";

const homes: string[] = [];
function hubHome(): string {
  const home = mkdtempSync(join(tmpdir(), "scout-cloud-environments-"));
  homes.push(home);
  return home;
}
afterEach(() => { while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true }); });

function codexCli(version: string, login: string): CodexCloudExecFn {
  return async (_bin, args) => ({ stdout: args[0] === "--version" ? `codex-cli ${version}\n` : login, stderr: "", exitCode: 0 });
}

async function read(options: { home?: string; env?: NodeJS.ProcessEnv; cli?: CodexCloudExecFn } = {}) {
  const [claude, codex] = await readCloudEnvironments({
    home: options.home ?? hubHome(),
    env: options.env ?? {},
    execCommand: options.cli ?? codexCli("0.180.0", "Logged in using ChatGPT"),
  });
  return { claude: claude!, codex: codex! };
}

describe("cloud environments", () => {
  test("each is available on its own connection", async () => {
    const codexOnly = await read();
    expect(codexOnly.claude).toMatchObject({ provider: "managed-agents", label: "Claude Managed Agents", harness: "claude", available: false });
    expect(codexOnly.codex).toMatchObject({ provider: "codex-cloud", label: "Codex Cloud", harness: "codex", available: true });
    const claudeOnly = await read({ env: { ANTHROPIC_API_KEY: "test-key" }, cli: codexCli("0.180.0", "Not signed in") });
    expect([claudeOnly.claude.available, claudeOnly.codex.available]).toEqual([true, false]);
    expect((await read({ cli: codexCli("0.100.0", "Logged in") })).codex.available).toBe(false);
  });

  test("reports the saved Codex environment, and the one from the host's settings without it", async () => {
    const env = { OPENSCOUT_CODEX_CLOUD_ENV_ID: "env_host" };
    expect((await read()).codex.defaultEnvironmentId).toBeNull();
    expect((await read({ env })).codex.defaultEnvironmentId).toBe("env_host");
    const home = hubHome();
    saveCodexCloudConfig({ v: 1, label: "openai", defaultEnvId: "env_saved", createdAt: "" }, home);
    expect((await read({ home, env })).codex.defaultEnvironmentId).toBe("env_saved");
  });

  test("a Codex connection file that does not parse means no start, not an error", async () => {
    const home = hubHome();
    writeFileSync(join(home, "codex-cloud.json"), "{");
    expect((await read({ home })).codex.available).toBe(false);
  });

  test("lists each provider's own models by name, with the provider's default marked", async () => {
    const { claude, codex } = await read({ env: { ANTHROPIC_API_KEY: "test-key", OPENSCOUT_MANAGED_AGENTS_MODEL: "claude-sonnet-5-5" } });
    const claudeModels = cloudEnvironmentModels(claude, SCOUT_RUNTIME_CATALOG);
    expect(claudeModels.length).toBeGreaterThan(1);
    expect(claudeModels.every((model) => model.id.startsWith("claude-") && model.label !== model.id)).toBe(true);
    expect(claudeModels.filter((model) => model.isDefault).map((model) => model.id)).toEqual(["claude-sonnet-5-5"]);
    // The Codex CLI picks its own default, so none is named here.
    const codexModels = cloudEnvironmentModels(codex, SCOUT_RUNTIME_CATALOG);
    expect(codexModels.length).toBeGreaterThan(0);
    expect(codexModels.some((model) => model.isDefault || model.id.startsWith("claude-"))).toBe(false);
  });

  test("still offers a default model the catalog does not know", async () => {
    const { claude } = await read({ env: { ANTHROPIC_API_KEY: "test-key", OPENSCOUT_MANAGED_AGENTS_MODEL: "claude-next" } });
    expect(cloudEnvironmentModels(claude, SCOUT_RUNTIME_CATALOG)[0]).toMatchObject({ id: "claude-next", isDefault: true });
  });
});
