import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createScoutCommandContext } from "../context.ts";
import { runConfigCommand } from "./config.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "scout-config-cli-"));
  roots.push(root);
  const home = join(root, "home");
  const openscoutHome = join(home, ".openscout");
  const stateDir = join(openscoutHome, "state");
  const repo = join(root, "repo");
  mkdirSync(openscoutHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(repo, ".openscout"), { recursive: true });
  return {
    root,
    home,
    openscoutHome,
    stateDir,
    repo,
    env: {
      HOME: home,
      OPENSCOUT_HOME: openscoutHome,
      OPENSCOUT_STATE_DIR: stateDir,
    },
  };
}

describe("scout config show --effective", () => {
  test("prints effective values, layers, source paths, and issues in plain text", async () => {
    const fixture = createFixture();
    const globalPath = join(fixture.openscoutHome, "settings.json");
    const projectPath = join(fixture.repo, ".openscout", "settings.json");
    const localPath = join(fixture.repo, ".openscout", "settings.local.json");

    writeFileSync(globalPath, JSON.stringify({
      defaultHarness: "claude",
      mcpProfile: "compact",
      routing: { channel: "general", retries: 2 },
    }), "utf8");
    writeFileSync(projectPath, JSON.stringify({
      defaultHarness: "codex",
      relayUrl: "https://disallowed.example",
      hooks: { preAsk: "echo hi" },
      routing: { retries: 5 },
    }), "utf8");
    writeFileSync(localPath, JSON.stringify({
      defaultProfile: "fast",
    }), "utf8");

    const lines: string[] = [];
    const context = createScoutCommandContext({
      cwd: fixture.repo,
      env: { ...fixture.env, OPENSCOUT_DEFAULT_MODEL: "gpt-5.4" },
      stdout: (line) => lines.push(line),
    });

    await runConfigCommand(context, ["show", "--effective"]);
    const output = lines.join("\n");

    expect(output).toContain(`projectRoot: ${resolve(fixture.repo)}`);
    expect(output).toContain(`defaultHarness = "codex" [project] (${resolve(projectPath)})`);
    expect(output).toContain(`defaultProfile = "fast" [project-local] (${resolve(localPath)})`);
    expect(output).toContain(`defaultModel = "gpt-5.4" [env] (OPENSCOUT_DEFAULT_MODEL)`);
    expect(output).toContain(`mcpProfile = "compact" [global] (${resolve(globalPath)})`);
    expect(output).toContain(`routing.channel = "general" [global] (${resolve(globalPath)})`);
    expect(output).toContain(`routing.retries = 5 [project] (${resolve(projectPath)})`);
    expect(output).toContain("config.project-disallowed-key");
    expect(output).toContain("config.untrusted-definition");
  });

  test("emits structured JSON with provenance and redacts sensitive host values", async () => {
    const fixture = createFixture();
    const globalPath = join(fixture.openscoutHome, "settings.json");
    const projectPath = join(fixture.repo, ".openscout", "settings.json");

    writeFileSync(globalPath, JSON.stringify({
      defaultHarness: "claude",
      tokens: { relay: "super-sensitive-host-ref" },
    }), "utf8");
    writeFileSync(projectPath, JSON.stringify({
      defaultHarness: "codex",
      routing: { leaked: "sk-project-secret-999999" },
    }), "utf8");

    const lines: string[] = [];
    const context = createScoutCommandContext({
      cwd: fixture.repo,
      env: fixture.env,
      stdout: (line) => lines.push(line),
    });

    await runConfigCommand(context, ["show", "--effective", "--json"]);
    const raw = lines.join("\n");
    expect(raw).not.toContain("super-sensitive-host-ref");
    expect(raw).not.toContain("sk-project-secret-999999");

    const payload = JSON.parse(raw) as {
      schema: string;
      projectRoot: string;
      effective: Record<string, unknown>;
      provenance: Record<string, { value: unknown; layer: string; file: string | null }>;
      issues: Array<{ code: string; key?: string }>;
    };

    expect(payload.schema).toBe("scout.config.effective/v1");
    expect(payload.projectRoot).toBe(resolve(fixture.repo));
    expect(payload.effective.defaultHarness).toBe("codex");
    expect(payload.effective.tokens).toBe("[redacted]");
    expect(payload.provenance.defaultHarness).toMatchObject({
      value: "codex",
      layer: "project",
      file: resolve(projectPath),
    });
    expect(payload.issues).toEqual([
      expect.objectContaining({
        code: "config.secret-in-project",
        key: "routing.leaked",
      }),
    ]);
  });

  test("--help documents show --effective", async () => {
    const lines: string[] = [];
    const context = createScoutCommandContext({
      stdout: (line) => lines.push(line),
    });
    await runConfigCommand(context, ["--help"]);
    expect(lines.join("\n")).toContain("scout config show --effective [--json]");
  });

  test("routes set/get JSON output through context.output without corrupting values and throws ScoutCliError on unknown ids", async () => {
    const fixture = createFixture();
    const priorHome = process.env.OPENSCOUT_HOME;
    const priorSupport = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
    process.env.OPENSCOUT_HOME = fixture.openscoutHome;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = fixture.stateDir;
    try {
      const setLines: string[] = [];
      const setContext = createScoutCommandContext({
        cwd: fixture.repo,
        env: fixture.env,
        outputMode: "json",
        stdout: (line) => setLines.push(line),
      });
      await runConfigCommand(setContext, ["set", "name", "Ada", "--json"]);
      const setPayload = JSON.parse(setLines.join("\n")) as { ok: boolean; id: string; value: string };
      expect(setPayload).toMatchObject({ ok: true, id: "name", value: "Ada" });

      const getLines: string[] = [];
      const getContext = createScoutCommandContext({
        cwd: fixture.repo,
        env: fixture.env,
        outputMode: "json",
        stdout: (line) => getLines.push(line),
      });
      await runConfigCommand(getContext, ["get", "name"]);
      expect(JSON.parse(getLines.join("\n"))).toMatchObject({ ok: true, id: "name", value: "Ada" });

      await expect(runConfigCommand(getContext, ["get", "no-such-key"])).rejects.toThrow("unknown config id: no-such-key");
    } finally {
      if (priorHome === undefined) delete process.env.OPENSCOUT_HOME;
      else process.env.OPENSCOUT_HOME = priorHome;
      if (priorSupport === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      else process.env.OPENSCOUT_SUPPORT_DIRECTORY = priorSupport;
    }
  });
});
