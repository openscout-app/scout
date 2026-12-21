import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  classifyPath,
  DEFAULT_MANIFEST_PATH,
  detectHarnessSignals,
  globToRegExp,
  renderDeltaMarkdown,
  runExtract,
  type HarnessSyncManifest,
} from "./extract.ts";

describe("tools/harness-sync/extract", () => {
  test("manifest classifies real T3 Code and Orca adapter paths while ignoring tests, mobile, and .repos noise", async () => {
    const manifest = JSON.parse(await readFile(DEFAULT_MANIFEST_PATH, "utf8")) as HarnessSyncManifest;
    const t3 = manifest.upstreams.find((u) => u.id === "t3code")!;
    const orca = manifest.upstreams.find((u) => u.id === "orca")!;

    expect(classifyPath("apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts", t3)).toEqual({
      categories: ["codex"],
      scoutTargets: [
        "packages/agent-sessions/src/adapters/codex/",
        "packages/runtime/src/tail/codex-source.ts",
      ],
    });
    expect(classifyPath("apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.testkit.ts", t3)).toBeNull();
    expect(classifyPath(".repos/alchemy/packages/ai/src/Session.ts", t3)).toBeNull();
    expect(classifyPath("apps/server/src/project/AgentSessionScanner.ts", t3)?.categories).toEqual(["session-control"]);
    expect(classifyPath("apps/server/src/project/AgentSessionImporter.ts", t3)?.categories).toEqual(["session-control"]);
    expect(classifyPath("apps/server/src/provider/Layers/CodexAdapter.ts", t3)?.categories).toEqual(["session-control"]);
    expect(classifyPath("apps/server/src/provider/Layers/CodexAdapter.test.ts", t3)).toBeNull();

    expect(classifyPath("src/main/acp/turns/turn-manager.ts", orca)?.categories).toEqual(["acp"]);
    expect(classifyPath("src/main/codex-cli/launch.ts", orca)?.categories).toEqual(["codex"]);
    expect(classifyPath("src/main/pty/spawn.ts", orca)?.categories).toEqual(["pty-hooks"]);
    expect(classifyPath("mobile/app/h/[hostId]/session/[worktreeId].tsx", orca)).toBeNull();
    expect(classifyPath("src/main/codex/session.test.ts", orca)).toBeNull();
  });

  test("globToRegExp handles single-segment and recursive globs", () => {
    expect(globToRegExp("src/main/codex/**/*.ts").test("src/main/codex/foo.ts")).toBe(true);
    expect(globToRegExp("src/main/codex/**/*.ts").test("src/main/codex/sub/bar.ts")).toBe(true);
    expect(globToRegExp("apps/server/src/codex*.ts").test("apps/server/src/codexModelOptions.ts")).toBe(true);
    expect(globToRegExp("apps/server/src/codex*.ts").test("apps/server/src/sub/codex.ts")).toBe(false);
  });

  test("detectHarnessSignals identifies schema, steer, encryption, and model deltas", () => {
    const signals = detectHarnessSignals(
      "fix(codex): handle thread/resume steer receipts and Fernet gAAAAA ciphertext in rollout jsonl + gpt-5.4 modelOptions",
    );
    expect(signals).toContain("jsonl/transcript schema");
    expect(signals).toContain("encryption/redaction");
    expect(signals).toContain("steer/resume/continuation");
    expect(signals).toContain("model options/pricing");
  });

  test("runExtract groups compare deltas, includes oldest commit via ~1, and renders compact Markdown packet", async () => {
    const compareEndpoints: string[] = [];
    const packet = await runExtract({
      repoFilter: "t3code",
      sinceDays: 7,
      runner: async (args) => {
        const endpoint = args[1] ?? "";
        if (endpoint.includes("/commits?")) {
          return JSON.stringify([
            {
              sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              html_url: "https://github.com/pingdotgg/t3code/commit/bbbbbbbbbb",
              commit: {
                message: "fix(codex): handle thread/resume steer receipts\n\ndetails",
                author: { name: "dev", date: "2026-12-20T12:00:00Z" },
              },
            },
            {
              sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              html_url: "https://github.com/pingdotgg/t3code/commit/aaaaaaaaaa",
              commit: {
                message: "chore(ui): button padding",
                author: { name: "dev", date: "2026-12-18T12:00:00Z" },
              },
            },
          ]);
        }
        compareEndpoints.push(endpoint);
        return JSON.stringify({
          commits: [
            {
              sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              html_url: "https://github.com/pingdotgg/t3code/commit/bbbbbbbbbb",
              commit: {
                message: "fix(codex): handle thread/resume steer receipts",
                author: { name: "dev", date: "2026-12-20T12:00:00Z" },
              },
            },
          ],
          files: [
            {
              filename: "apps/server/src/orchestration-v2/Adapters/CodexSteerReceipts.ts",
              status: "modified",
              additions: 24,
              deletions: 4,
              patch: "@@ -1,3 +1,5 @@\n+handle thread/resume steer receipt",
            },
            {
              filename: "apps/web/src/components/Sidebar.tsx",
              status: "modified",
              additions: 120,
              deletions: 10,
            },
          ],
        });
      },
    });

    expect(compareEndpoints).toEqual([
      "repos/pingdotgg/t3code/compare/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa~1...bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    ]);
    expect(packet.upstreams).toHaveLength(1);
    const up = packet.upstreams[0]!;
    expect(up.categories).toHaveLength(1);
    expect(up.categories[0]!.id).toBe("codex");
    expect(up.categories[0]!.files).toHaveLength(1);
    expect(up.signals).toContain("steer/resume/continuation");

    const md = renderDeltaMarkdown(packet);
    expect(md).toContain("CodexSteerReceipts.ts");
    expect(md).not.toContain("Sidebar.tsx");
    expect(md).toContain("packages/agent-sessions/src/adapters/codex/");
  });

  test("runExtract falls back from oldest~1 to oldest when ~1 fails on a root commit", async () => {
    const compareEndpoints: string[] = [];
    const packet = await runExtract({
      repoFilter: "t3code",
      sinceDays: 7,
      runner: async (args) => {
        const endpoint = args[1] ?? "";
        if (endpoint.includes("/commits?")) {
          return JSON.stringify([
            {
              sha: "2222222222222222222222222222222222222222",
              html_url: "https://github.com/pingdotgg/t3code/commit/2222222222",
              commit: {
                message: "fix(codex): add adapter",
                author: { name: "dev", date: "2026-12-20T12:00:00Z" },
              },
            },
            {
              sha: "1111111111111111111111111111111111111111",
              html_url: "https://github.com/pingdotgg/t3code/commit/1111111111",
              commit: {
                message: "init",
                author: { name: "dev", date: "2026-12-18T12:00:00Z" },
              },
            },
          ]);
        }
        compareEndpoints.push(endpoint);
        if (endpoint.includes("~1...")) {
          throw new Error("gh api failed (exit 1): Not Found");
        }
        return JSON.stringify({
          commits: [
            {
              sha: "2222222222222222222222222222222222222222",
              html_url: "https://github.com/pingdotgg/t3code/commit/2222222222",
              commit: {
                message: "fix(codex): add adapter",
                author: { name: "dev", date: "2026-12-20T12:00:00Z" },
              },
            },
          ],
          files: [
            {
              filename: "apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts",
              status: "added",
              additions: 10,
              deletions: 0,
            },
          ],
        });
      },
    });

    expect(compareEndpoints).toEqual([
      "repos/pingdotgg/t3code/compare/1111111111111111111111111111111111111111~1...2222222222222222222222222222222222222222",
      "repos/pingdotgg/t3code/compare/1111111111111111111111111111111111111111...2222222222222222222222222222222222222222",
    ]);
    expect(packet.upstreams[0]!.baseRef).toBe("111111111111 (7d window)");
    expect(packet.upstreams[0]!.categories[0]!.files).toHaveLength(1);
  });
});
