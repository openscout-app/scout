import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGitHubMirrorStore } from "@openscout/runtime";
import { createScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { runScopeCommand } from "./scope.ts";

function makeTestContext(outputMode: "plain" | "json" = "plain") {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    context: createScoutCommandContext({
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      outputMode,
      isTty: false,
    }),
  };
}

describe("scout scope CLI", () => {
  test("never triggers broker auto-restart and respects context.outputMode === json", async () => {
    expect(shouldEnsureBrokerUptodateForCommand("scope", ["validate", "*"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("scope", ["materialize", "ios-ts-bugs"])).toBe(false);

    // Simulates parseScoutArgv stripping --json and setting context.outputMode = "json"
    const jsonCtx = makeTestContext("json");
    await runScopeCommand(jsonCtx.context, ["validate", "repo.* & platform.ios"]);
    const parsed = JSON.parse(jsonCtx.out[0]!);
    expect(parsed.ok).toBe(true);
    expect(parsed.normalized).toBe("repo.* & platform.ios");
  });

  test("validates expressions and rejects invalid enum values with suggestions", async () => {
    const okCtx = makeTestContext();
    await runScopeCommand(okCtx.context, ["validate", "repo.* & platform.ios & lang.typescript & kind.bug"]);
    expect(okCtx.out[0]).toContain("ok: repo.* & platform.ios & lang.typescript & kind.bug");

    const badCtx = makeTestContext();
    await expect(runScopeCommand(badCtx.context, ["validate", "repo.* & lang.ts"])).rejects.toThrow(ScoutCliError);
  });

  test("matches mirrored PRs and materializes an Eve role end-to-end", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "scout-scope-cli-"));
    const agentsDir = join(tmp, "agents");
    const roleDir = join(agentsDir, "ios-ts-bugs");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(
      join(roleDir, "agent.ts"),
      `export default { title: "iOS TS Bug Lead", scope: "repo.* & platform.ios & lang.typescript & kind.bug" };`,
      "utf8",
    );
    writeFileSync(
      join(roleDir, "routine.ts"),
      `export default {
        mode: "script",
        materialize({ live }) {
          return { payload: { count: live.prs.length, titles: live.prs.map((p) => p.title) } };
        },
      };`,
      "utf8",
    );

    const prevEnv = {
      OPENSCOUT_HOME: process.env.OPENSCOUT_HOME,
      OPENSCOUT_GLOBAL_AGENTS_DIR: process.env.OPENSCOUT_GLOBAL_AGENTS_DIR,
    };
    process.env.OPENSCOUT_HOME = join(tmp, "openscout-home");
    process.env.OPENSCOUT_GLOBAL_AGENTS_DIR = agentsDir;

    try {
      const mirror = openGitHubMirrorStore();
      mirror.replaceRepoPullRequests("acme/mobile", [
        {
          number: 7,
          title: "Fix TS crash in iOS checkout",
          state: "OPEN",
          isDraft: false,
          author: "alice",
          headBranch: "fix/ios-checkout",
          baseBranch: "main",
          url: "https://github.com/acme/mobile/pull/7",
          labels: ["bug"],
          changedPaths: ["apps/ios/src/Checkout.tsx"],
          updatedAt: Date.now(),
        },
      ]);
      mirror.close();

      const matchCtx = makeTestContext();
      await runScopeCommand(matchCtx.context, ["match", "repo.* & platform.ios & lang.typescript & kind.bug", "--json"]);
      const matched = JSON.parse(matchCtx.out[0]!);
      expect(matched.live.prs).toHaveLength(1);
      expect(matched.live.prs[0].number).toBe(7);

      const matCtx = makeTestContext();
      await runScopeCommand(matCtx.context, ["materialize", "ios-ts-bugs", "--preview", "--json"]);
      const mat = JSON.parse(matCtx.out[0]!);
      expect(mat.preview).toBe(true);
      expect(mat.published).toBe(false);
      expect(mat.ran).toBe(true);
      expect(mat.stage.materialized.data).toEqual({
        count: 1,
        titles: ["Fix TS crash in iOS checkout"],
      });
    } finally {
      if (prevEnv.OPENSCOUT_HOME === undefined) delete process.env.OPENSCOUT_HOME;
      else process.env.OPENSCOUT_HOME = prevEnv.OPENSCOUT_HOME;
      if (prevEnv.OPENSCOUT_GLOBAL_AGENTS_DIR === undefined) delete process.env.OPENSCOUT_GLOBAL_AGENTS_DIR;
      else process.env.OPENSCOUT_GLOBAL_AGENTS_DIR = prevEnv.OPENSCOUT_GLOBAL_AGENTS_DIR;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
