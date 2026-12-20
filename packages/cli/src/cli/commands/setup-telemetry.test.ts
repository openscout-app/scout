import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScoutCommandContext } from "../context.ts";
import { runSetupCommand } from "./setup.ts";
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  SETUP_TELEMETRY_HELP,
  applyTelemetrySetup,
  inspectTelemetrySetup,
  mergeClaudeTelemetrySettings,
  mergeCodexOtelToml,
  parseSetupTelemetryArgs,
  planTelemetrySetup,
  renderUnifiedDiff,
} from "./setup-telemetry.ts";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-setup-telemetry-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeContext(homeDir: string): {
  context: ScoutCommandContext;
  texts: string[];
  values: unknown[];
} {
  const texts: string[] = [];
  const values: unknown[] = [];
  const context = {
    env: { HOME: homeDir },
    cwd: homeDir,
    output: {
      mode: "text" as const,
      writeText(text: string) {
        texts.push(text);
      },
      writeValue(value: unknown, format: (v: any) => string) {
        values.push(value);
        texts.push(format(value));
      },
    },
  } as unknown as ScoutCommandContext;
  return { context, texts, values };
}

describe("scout setup telemetry argument parsing", () => {
  test("defaults to --status with default endpoint", () => {
    expect(parseSetupTelemetryArgs([])).toEqual({
      help: false,
      mode: "status",
      endpoint: DEFAULT_TELEMETRY_ENDPOINT,
    });
  });

  test("parses --dry-run, --apply, and --endpoint forms and strips trailing slashes", () => {
    expect(parseSetupTelemetryArgs(["--dry-run", "--endpoint", "http://127.0.0.1:43199/"])).toEqual({
      help: false,
      mode: "dry-run",
      endpoint: "http://127.0.0.1:43199",
    });
    expect(parseSetupTelemetryArgs(["--apply", "--endpoint=http://localhost:43160//"])).toEqual({
      help: false,
      mode: "apply",
      endpoint: "http://localhost:43160",
    });
    expect(parseSetupTelemetryArgs(["--help"])).toMatchObject({ help: true });
  });

  test("rejects conflicting modes, bad endpoints, and unknown flags", () => {
    expect(() => parseSetupTelemetryArgs(["--dry-run", "--apply"])).toThrow("cannot combine");
    expect(() => parseSetupTelemetryArgs(["--endpoint"])).toThrow("missing value for --endpoint");
    expect(() => parseSetupTelemetryArgs(["--endpoint", "ftp://127.0.0.1:43160"])).toThrow("http:// or https://");
    expect(() => parseSetupTelemetryArgs(["--endpoint", "not-a-url"])).toThrow("invalid telemetry endpoint");
    expect(() => parseSetupTelemetryArgs(["--bogus"])).toThrow("unexpected argument");
  });
});

describe("Codex TOML and Claude JSON mergers", () => {
  test("preserves all other TOML sections, comments, and keys when adding or updating [otel]", () => {
    const initialToml = [
      "# Top comment",
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.scout]",
      'command = "scout"',
      'args = ["mcp", "serve"]',
      "",
      "[projects.\"/tmp/demo\"]",
      'trust_level = "trusted"',
      "",
    ].join("\n");

    const added = mergeCodexOtelToml(initialToml, DEFAULT_TELEMETRY_ENDPOINT);
    expect(added.change).toBe("updated");
    expect(added.configured).toBe(false);
    expect(added.after).toContain("# Top comment");
    expect(added.after).toContain('model = "gpt-5.4"');
    expect(added.after).toContain("[mcp_servers.scout]");
    expect(added.after).toContain('[projects."/tmp/demo"]');
    expect(added.after).toContain("[otel]");
    expect(added.after).toContain('exporter = { otlp-http = { endpoint = "http://127.0.0.1:43160/v1/logs", protocol = "binary" } }');
    expect(added.after).toContain('trace_exporter = { otlp-http = { endpoint = "http://127.0.0.1:43160/v1/traces", protocol = "binary" } }');
    expect(added.after).toContain('metrics_exporter = { otlp-http = { endpoint = "http://127.0.0.1:43160/v1/metrics", protocol = "binary" } }');

    // Second pass is strictly idempotent.
    const second = mergeCodexOtelToml(added.after, DEFAULT_TELEMETRY_ENDPOINT);
    expect(second.change).toBe("unchanged");
    expect(second.configured).toBe(true);
    expect(second.after).toBe(added.after);
  });

  test("updates an existing middle [otel] section without disturbing sibling sections or custom [otel] keys", () => {
    const existing = [
      'model = "gpt-5.4"',
      "",
      "[otel]",
      "# Keep my comment",
      "log_user_prompt = true",
      'environment = "dev"',
      'exporter = { otlp-http = { endpoint = "http://127.0.0.1:9999/v1/logs", protocol = "binary" } }',
      "",
      "[features]",
      "multi_agent = true",
      "",
    ].join("\n");

    const updated = mergeCodexOtelToml(existing, "http://127.0.0.1:43210");
    expect(updated.change).toBe("updated");
    expect(updated.currentEndpoint).toBe("http://127.0.0.1:9999");
    expect(updated.after).toContain("# Keep my comment");
    expect(updated.after).toContain("log_user_prompt = true");
    expect(updated.after).toContain('environment = "dev"');
    expect(updated.after).toContain('endpoint = "http://127.0.0.1:43210/v1/logs"');
    expect(updated.after).toContain('endpoint = "http://127.0.0.1:43210/v1/traces"');
    expect(updated.after).toContain('endpoint = "http://127.0.0.1:43210/v1/metrics"');
    expect(updated.after).toContain("[features]\nmulti_agent = true");
  });

  test("preserves all existing Claude settings and env vars, and rejects malformed JSON safely", () => {
    const existing = JSON.stringify({
      model: "claude-opus-4-6",
      permissions: { allow: ["mcp__scout__whoami"] },
      env: { EXISTING_VAR: "keep-me" },
    }, null, 2);

    const merged = mergeClaudeTelemetrySettings(existing, DEFAULT_TELEMETRY_ENDPOINT);
    expect(merged.change).toBe("updated");
    expect(merged.configured).toBe(false);
    const parsed = JSON.parse(merged.after);
    expect(parsed.model).toBe("claude-opus-4-6");
    expect(parsed.permissions).toEqual({ allow: ["mcp__scout__whoami"] });
    expect(parsed.env).toEqual({
      EXISTING_VAR: "keep-me",
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:43160",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    });

    const idempotent = mergeClaudeTelemetrySettings(merged.after, DEFAULT_TELEMETRY_ENDPOINT);
    expect(idempotent.change).toBe("unchanged");
    expect(idempotent.configured).toBe(true);

    expect(() => mergeClaudeTelemetrySettings("{not-json", DEFAULT_TELEMETRY_ENDPOINT)).toThrow("failed to parse Claude settings.json");
  });
});

describe("scout setup telemetry end-to-end with isolated temp home", () => {
  test("--status and --dry-run are strictly read-only and produce diffs", () => {
    const home = makeTempHome();
    const codexPath = join(home, ".codex", "config.toml");
    const claudePath = join(home, ".claude", "settings.json");

    const status = inspectTelemetrySetup({ homeDir: home });
    expect(status.configured).toBe(false);
    expect(status.targets.map((t) => t.status)).toEqual(["missing", "missing"]);
    expect(existsSync(codexPath)).toBe(false);
    expect(existsSync(claudePath)).toBe(false);

    const plan = planTelemetrySetup({ homeDir: home });
    expect(plan.targets[0]!.diff).toContain("+[otel]");
    expect(plan.targets[1]!.diff).toContain("CLAUDE_CODE_ENABLE_TELEMETRY");
    expect(existsSync(codexPath)).toBe(false);
    expect(existsSync(claudePath)).toBe(false);
    expect(renderUnifiedDiff("same.txt", "a\n", "a\n")).toBe("");
  });

  test("--apply writes atomically, creates .bak backups for existing files, and is idempotent", () => {
    const home = makeTempHome();
    const codexDir = join(home, ".codex");
    const claudeDir = join(home, ".claude");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const codexPath = join(codexDir, "config.toml");
    const claudePath = join(claudeDir, "settings.json");
    const origCodex = 'model = "gpt-5.4"\n';
    const origClaude = `${JSON.stringify({ theme: "dark", env: { FOO: "bar" } }, null, 2)}\n`;
    writeFileSync(codexPath, origCodex, "utf8");
    writeFileSync(claudePath, origClaude, "utf8");

    const firstApply = applyTelemetrySetup({ homeDir: home });
    expect(firstApply.configured).toBe(true);
    expect(firstApply.targets.every((t) => t.applied)).toBe(true);
    expect(firstApply.targets[0]!.backupPath).toBe(`${codexPath}.bak`);
    expect(firstApply.targets[1]!.backupPath).toBe(`${claudePath}.bak`);

    expect(readFileSync(`${codexPath}.bak`, "utf8")).toBe(origCodex);
    expect(readFileSync(`${claudePath}.bak`, "utf8")).toBe(origClaude);

    const newCodex = readFileSync(codexPath, "utf8");
    expect(newCodex).toContain('model = "gpt-5.4"');
    expect(newCodex).toContain("[otel]");

    const newClaude = JSON.parse(readFileSync(claudePath, "utf8"));
    expect(newClaude.theme).toBe("dark");
    expect(newClaude.env.FOO).toBe("bar");
    expect(newClaude.env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1");
    expect(newClaude.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_TELEMETRY_ENDPOINT);
    expect(newClaude.env.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/json");

    // Second apply is a no-op.
    const secondApply = applyTelemetrySetup({ homeDir: home });
    expect(secondApply.configured).toBe(true);
    expect(secondApply.targets.every((t) => !t.applied && t.change === "unchanged" && t.backupPath === null)).toBe(true);

    const status = inspectTelemetrySetup({ homeDir: home });
    expect(status.configured).toBe(true);
    expect(status.targets.every((t) => t.status === "configured")).toBe(true);
  });

  test("runSetupCommand routes `scout setup telemetry` cleanly", async () => {
    const home = makeTempHome();

    const helpRun = makeContext(home);
    await runSetupCommand(helpRun.context, ["telemetry", "--help"]);
    expect(helpRun.texts[0]).toBe(SETUP_TELEMETRY_HELP);

    const applyRun = makeContext(home);
    await runSetupCommand(applyRun.context, ["telemetry", "--apply", "--endpoint", "http://127.0.0.1:43177"]);
    expect(applyRun.values).toHaveLength(1);
    const report = applyRun.values[0] as ReturnType<typeof applyTelemetrySetup>;
    expect(report.mode).toBe("apply");
    expect(report.endpoint).toBe("http://127.0.0.1:43177");
    expect(report.configured).toBe(true);
    // Freshly created files should not create spurious .bak files.
    expect(existsSync(join(home, ".codex", "config.toml.bak"))).toBe(false);
    expect(existsSync(join(home, ".claude", "settings.json.bak"))).toBe(false);
  });
});
