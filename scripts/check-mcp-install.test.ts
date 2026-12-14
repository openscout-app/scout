import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { HOSTED_CHAT_MCP_URL, SHIPPED_RELEASE_BASELINE } from "./check-mcp-install.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CHECK_SCRIPT = join(REPO_ROOT, "scripts/check-mcp-install.ts");

async function runScript(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, CHECK_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

test("scripts/check-mcp-install.ts exits 0 on current repo and reports separate checkout and shipped sections", async () => {
  const result = await runScript(["--json"]);
  expect(result.exitCode).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.ok).toBe(true);
  const { version } = JSON.parse(readFileSync(join(REPO_ROOT, "packages/cli/package.json"), "utf8"));
  expect(report.checkout.version).toBe(version);
  expect(report.checkout.registry.stdioLauncher).toBe(`bunx @openscout/scout@${version} mcp`);
  expect(report.shipped.version).toBe(SHIPPED_RELEASE_BASELINE.version);
  expect(report.checkout.registry.remoteUrl).toBe("https://mcp.openscout.app");
  expect(report.shipped.remoteCandidatePublished).toBe(false);
});

test("scripts/check-mcp-install.ts exits nonzero when given a broken server.json candidate", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "scout-check-mcp-cli-"));
  try {
    const base = JSON.parse(readFileSync(join(REPO_ROOT, "packages/cli/server.json"), "utf8"));
    const cases: Array<{ name: string; mutate: (candidate: Record<string, unknown>) => void; match: RegExp }> = [
      {
        name: "chat-substituted",
        mutate: (candidate) => {
          candidate.remotes = [{ type: "streamable-http", url: HOSTED_CHAT_MCP_URL }];
        },
        match: /Hosted Chat/,
      },
      {
        name: "reordered-args",
        mutate: (candidate) => {
          (candidate.packages as Array<Record<string, unknown>>)[0]!.packageArguments = [
            { type: "named", name: "--profile", value: "default" },
            { type: "positional", value: "mcp" },
          ];
        },
        match: /place positional "mcp" first/,
      },
      {
        name: "extra-package-identifier",
        mutate: (candidate) => {
          const packages = candidate.packages as Array<Record<string, unknown>>;
          packages.push({ ...packages[0]!, identifier: "scout-mcp" });
        },
        match: /not the exact package "@openscout\/scout"/,
      },
      {
        name: "shipped-rejected-profile",
        mutate: (candidate) => {
          // This case exercises the published launcher's grammar even after a checkout version bump.
          const pkg = (candidate.packages as Array<Record<string, unknown>>)[0]!;
          pkg.version = SHIPPED_RELEASE_BASELINE.version;
          pkg.packageArguments = [
            { type: "positional", value: "mcp" },
            { type: "named", name: "--profile", value: "default,chat,routing,operator,tasks" },
          ];
        },
        match: /which that release rejects/,
      },
      {
        name: "version-drift",
        mutate: (candidate) => {
          candidate.version = "0.8.3";
        },
        match: /version/i,
      },
    ];

    for (const testCase of cases) {
      const candidate = structuredClone(base) as Record<string, unknown>;
      testCase.mutate(candidate);
      const filePath = join(tempDir, `${testCase.name}.json`);
      writeFileSync(filePath, JSON.stringify(candidate, null, 2));

      const result = await runScript(["--server-json", filePath]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(testCase.match);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("scripts/check-mcp-install.ts --shipped-cli probes an offline shipped 0.8.4 binary via dry-run fallback", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "scout-shipped-mock-"));
  try {
    const mockCli = join(tempDir, "scout-shipped");
    writeFileSync(
      mockCli,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.8.4"
  exit 0
fi
if [ "$1" = "mcp" ] && [ "$2" = "describe" ]; then
  echo "Unexpected argument for scout mcp: describe" >&2
  exit 1
fi
if [ "$1" = "mcp" ] && [ "$2" = "install" ]; then
  profile=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "--profile" ]; then
      profile="$2"
      shift 2
      continue
    fi
    shift
  done
  case "$profile" in
    *tasks*|*coordination*)
      echo "Invalid MCP profile \\"$profile\\"" >&2
      exit 1
      ;;
    *)
      echo "Skipped codex: executable not found."
      exit 0
      ;;
  esac
fi
exit 1
`,
    );
    chmodSync(mockCli, 0o755);

    const result = await runScript(["--shipped-cli", mockCli, "--json"]);
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.shipped.mode).toBe("cli-probe");
    expect(report.shipped.version).toBe("0.8.4");
    const byProfile = new Map<string, { shippedCompatible: boolean }>(
      report.shipped.profileCompatibility.map((entry: { profile: string; shippedCompatible: boolean }) => [
        entry.profile,
        entry,
      ]),
    );
    expect(byProfile.get("default")?.shippedCompatible).toBe(true);
    expect(byProfile.get("default,chat,routing,operator")?.shippedCompatible).toBe(true);
    expect(byProfile.get("coordination")?.shippedCompatible).toBe(false);
    expect(byProfile.get("default,chat,routing,operator,tasks")?.shippedCompatible).toBe(false);
    expect(byProfile.get("default,chat,routing,operator,apps,tasks")?.shippedCompatible).toBe(false);

    const strict = await runScript(["--shipped-cli", mockCli, "--strict-shipped"]);
    expect(strict.exitCode).toBe(1);
    expect(strict.stderr).toContain("Strict shipped gate failed");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
